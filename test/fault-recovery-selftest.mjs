/**
 * Recovery-gate fault-injection self-test.
 *
 * These tests cover the states that are worse than an error: a store that never
 * opened, a multi-record operation that may be half-applied, a required safety
 * snapshot that could not be taken, and read-only mode. In all four the plugin
 * must stop writing rather than guess, and must say why.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-recovery-'))
process.env.DSH_HOME = testHome

const results = []
async function check(name, body) {
  try {
    await body()
    results.push({ name, ok: true })
    console.log(`  ok   ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  FAIL ${name}: ${error?.message ?? error}`)
  }
}

/**
 * Install the plugin with a controllable backend and optional dependency stubs.
 * @param {object} options - `{ failDelete, createSnapshot, config }`.
 * @returns {Promise<object>} wired plugin.
 */
async function install(options = {}) {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  let failDelete = null
  const unit = {
    async loadAll() {
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) { tables[table].set(key, value) },
    async deleteRecord(table, key) {
      if (failDelete && failDelete.table === table) {
        const error = failDelete.error
        failDelete = null
        tables[table].delete(key)
        throw error
      }
      tables[table].delete(key)
    },
    async close() {},
  }
  const registration = { tools: {} }
  const handlers = {}
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
    get: () => undefined,
    effect: (callback) => { callback(); return () => {} },
    on: (name, handler) => { handlers[name] = handler; return () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
  }
  let store
  const deps = { onStore: (created) => { store = created } }
  if (options.createSnapshot) deps.createSnapshot = options.createSnapshot
  apply(ctx, options.config, deps)
  await store.ready
  await new Promise((resolve) => setTimeout(resolve, 150))
  const exec = { agent: { id: 'session-fault-recovery', session: { id: 'session-fault-recovery', header: {}, deriveMessages: () => [] } } }
  return {
    tables,
    store,
    handlers,
    run: (args) => registration.tools.memory.execute(args, exec),
    admin: (args) => registration.tools.memory_admin.execute(args, exec),
    failNextDelete(table) {
      failDelete = { table, error: Object.assign(new Error('deleteRecord injected failure'), { code: 'EIO' }) }
    },
  }
}

const goodSnapshot = {
  name: '20261129-000000-abcdef01',
  at: new Date().toISOString(),
  reason: 'injected',
  files: 2,
  tables: { memories: 2, forgotten: 0, archive_log: 0, write_log: 0 },
}

// ---------------------------------------------------------------------------
// 1. A required snapshot that cannot be taken stops the action before it starts.
// ---------------------------------------------------------------------------
{
  const plugin = await install({
    createSnapshot: async () => { throw new Error('snapshot disk full') },
  })
  const first = await plugin.run({ action: 'save', title: '快照失败甲', content: '第一条待合并的记录，内容用于验证快照失败时合并不会开始。', importance: 3 })
  const second = await plugin.run({ action: 'save', title: '快照失败乙', content: '第二条待合并的记录，内容与甲不同，合并前必须先有恢复点。', importance: 3 })
  await check('snapshot: a failed required snapshot rejects merge before touching records', async () => {
    await assert.rejects(
      () => plugin.admin({ action: 'merge', ids: [first.memories[0].id, second.memories[0].id], keep: first.memories[0].id, confirm: true }),
      /snapshot failed; operation not started/,
    )
  })
  await check('snapshot: both records are untouched after the refusal', async () => {
    assert.equal(plugin.store.records.size, 2)
    assert.ok(plugin.store.records.has(first.memories[0].id))
    assert.ok(plugin.store.records.has(second.memories[0].id))
    assert.equal(plugin.store.recoveryRequired, false, 'a refused-before-start action needs no recovery')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 2. A merge that fails halfway closes the write gate and names the snapshot.
// ---------------------------------------------------------------------------
{
  const plugin = await install({ createSnapshot: async () => goodSnapshot })
  const first = await plugin.run({ action: 'save', title: '半途合并甲', content: '第一条半途合并记录，内容用于验证多记录操作失败后的写闸门。', importance: 3 })
  const second = await plugin.run({ action: 'save', title: '半途合并乙', content: '第二条半途合并记录，删除它时注入故障，合并只完成一半。', importance: 3 })
  plugin.failNextDelete('memories')
  await check('recovery: a half-applied merge rejects the merge itself', async () => {
    await assert.rejects(
      () => plugin.admin({ action: 'merge', ids: [first.memories[0].id, second.memories[0].id], keep: first.memories[0].id, confirm: true }),
      /may be partially applied|state is unknown/,
    )
  })
  await check('recovery: the store now requires recovery and names the snapshot', async () => {
    assert.equal(plugin.store.recoveryRequired, true)
    assert.equal(plugin.store.recoveryOperation, 'merge')
    assert.equal(plugin.store.recoverySnapshot, goodSnapshot.name)
  })
  await check('recovery: every later call is refused instead of writing over the half state', async () => {
    await assert.rejects(
      () => plugin.run({ action: 'save', title: '恢复后写入', content: '合并半途中断后，任何新写入都必须被拒绝直到人工核对。', importance: 3 }),
      /state is unknown|incomplete merge/,
    )
    await assert.rejects(() => plugin.admin({ action: 'debug' }), /state is unknown|incomplete merge/)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 3. Read-only mode: reads work, writes are refused, extraction never runs.
// ---------------------------------------------------------------------------
{
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  let llmCalls = 0
  const llm = { async *stream() { llmCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } } } }
  const unit = {
    async loadAll() {
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) { tables[table].set(key, value) },
    async deleteRecord(table, key) { tables[table].delete(key) },
    async close() {},
  }
  const registration = { tools: {} }
  const handlers = {}
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
    get: (name) => (name === 'llm' ? llm : undefined),
    effect: (callback) => { callback(); return () => {} },
    on: (name, handler) => { handlers[name] = handler; return () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
  }
  apply(ctx, { readOnly: true }, {
    onStore: (created) => {
      created.records.set('m-seeded', {
        id: 'm-seeded', title: '只读模式预置记录', content: '只读模式下这条记录可以读，但任何写操作都不允许。',
        tags: [], pinned: false, anchor: false, importance: 3, layer: 'knowledge', review: 'none',
        archived: false, evidence: [], createdAt: 1, updatedAt: 1, useCount: 0, lastUsedAt: null,
        injectCount: 0, lastInjectedAt: null, summary: '', relatedTo: [], invalidatedAt: '', invalidatedReason: '',
        expiresAt: null, truncatedFrom: 0, origin: 'agent', gate: { version: 1, status: 'committed', checks: [], committedAt: 1 },
        contentHash: '0'.repeat(64), schemaVersion: 2, scoredAt: 0,
      })
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const exec = { agent: { id: 'session-readonly', session: { id: 'session-readonly', header: {}, deriveMessages: () => [] } } }
  const run = (args) => registration.tools.memory.execute(args, exec)
  await check('read-only: reads still work', async () => {
    const got = await run({ action: 'get', id: 'm-seeded' })
    assert.equal(got.count, 1)
    const listed = await run({ action: 'list' })
    assert.equal(listed.count, 1)
  })
  await check('read-only: writes are refused', async () => {
    await assert.rejects(() => run({ action: 'save', title: '只读写入', content: '只读模式下这条写入必须被拒绝。', importance: 3 }), /read-only mode/)
  })
  await check('read-only: extraction is never scheduled', async () => {
    handlers['session/event']({ id: 'session-readonly', header: { origin: 'agent' }, deriveMessages: () => [] }, {
      type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } },
    })
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(llmCalls, 0, 'a read-only plugin must not call the model')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 4. A store that never opens: startup must not crash, the tool must say the
//    store is unavailable, and the prompt must not pretend nothing is stored.
// ---------------------------------------------------------------------------
{
  const registration = { tools: {}, contexts: [] }
  const ctx = {
    storage: {
      backend: {
        get: () => ({
          kv: { open: async () => { throw Object.assign(new Error('backend permanently down'), { code: 'EIO' }) } },
        }),
      },
    },
    get: () => undefined,
    effect: (callback) => { callback(); return () => {} },
    on: () => () => {},
    systemPrompt: {
      section: () => () => {},
      context: (registration_) => { registration.contexts.push(registration_); return () => {} },
    },
    tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
  }
  const startedAt = Date.now()
  let store
  apply(ctx, undefined, { onStore: (created) => { store = created } })
  await check('unavailable: startup survives 60 failed open attempts', async () => {
    await store.ready
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed >= 5500, `the retry window must have been used (took ${elapsed}ms)`)
    assert.equal(store.unit, undefined)
  })
  await check('unavailable: the tool reports the unavailable store instead of hanging', async () => {
    const exec = { agent: { id: 'session-down', session: { id: 'session-down', header: {}, deriveMessages: () => [] } } }
    await assert.rejects(() => registration.tools.memory.execute({ action: 'list' }, exec), /memory storage is unavailable/)
  })
  await check('unavailable: the prompt block says the store is unavailable', async () => {
    assert.ok(registration.contexts.length > 0)
    const text = registration.contexts[0].text()
    assert.ok(text.includes('unavailable'), text)
    assert.ok(text.includes('store'), text)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter((item) => !item.ok)
console.log(`\nrecovery fault self-test: ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const item of failed) console.error(`- ${item.name}: ${item.error?.stack ?? item.error}`)
  process.exitCode = 1
}
await rm(testHome, { recursive: true, force: true }).catch(() => {})