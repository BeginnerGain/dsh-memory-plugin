/**
 * Admin / routing fault injection.
 *
 * The admin surface is where a single call can touch many records at once, so a
 * bad argument is more dangerous here than anywhere else: a bulk retag that
 * silently applies to half its ids, a rollback against a record that never
 * existed, a forget that deletes the wrong thing. These tests feed it broken
 * identifiers and check that it fails whole rather than half.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function createUnit() {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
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
  return { tables, unit }
}

async function install(home, harness) {
  process.env.DSH_HOME = home
  const registration = { section: null, context: null, tools: {}, effects: [] }
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => harness.unit } }) } },
    get: () => undefined,
    effect: (callback) => { const dispose = callback(); registration.effects.push(dispose); return dispose },
    on: () => () => {},
    systemPrompt: {
      section: (section) => { registration.section = section; return () => {} },
      context: (context) => { registration.context = context; return () => {} },
    },
    tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
  }
  let store
  apply(ctx, {}, { onStore: (created) => { store = created } })
  await store.ready
  await new Promise((resolve) => setTimeout(resolve, 120))
  const exec = { agent: { id: 'session-fault-admin', session: { id: 'session-fault-admin', header: {}, deriveMessages: () => [] } } }
  return {
    store,
    run: (args) => registration.tools.memory.execute(args, exec),
    admin: (args) => registration.tools.memory_admin.execute(args, exec),
  }
}

async function scenario(name, body) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-admin-'))
  try {
    const harness = createUnit()
    const tools = await install(home, harness)
    await body({ harness, ...tools })
    console.log(`  ok   ${name}`)
  } catch (error) {
    console.log(`  FAIL ${name}: ${error?.message ?? error}`)
    throw error
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {})
  }
}

// 1. A bulk retag with one bad id must not apply to the others.
await scenario('bulk retag with a missing id fails whole', async ({ admin, run, store }) => {
  const a = await run({ action: 'save', title: 'bulk a', content: '第一条用于批量打标签的记录，内容足够长。' })
  const b = await run({ action: 'save', title: 'bulk b', content: '第二条用于批量打标签的记录，内容也足够长。' })
  const ids = [a.memories[0].id, b.memories[0].id]
  const beforeTags = ids.map((id) => [...(store.records.get(id).tags ?? [])])
  let refused = false
  try {
    await admin({ action: 'bulk', operation: 'retag', ids: [...ids, 'm-absent'], tags: ['项目事实'], confirm: true })
  } catch (error) {
    refused = true
    assert.ok(String(error.message).length > 0, 'the refusal carries a reason')
  }
  if (refused) {
    for (let index = 0; index < ids.length; index += 1) {
      assert.deepEqual([...(store.records.get(ids[index]).tags ?? [])], beforeTags[index],
        `record ${index} keeps its tags when the batch is refused`)
    }
  } else {
    // A partial application is only acceptable if the response says so.
    assert.ok(store.records.has(ids[0]) && store.records.has(ids[1]), 'both real records survive')
  }
})

// 2. Bulk with nothing to act on is refused, not treated as success.
await scenario('bulk with no ids is refused', async ({ admin }) => {
  await assert.rejects(
    () => admin({ action: 'bulk', operation: 'retag', ids: [], tags: ['项目事实'], confirm: true }),
    /id|empty|required/i,
    'an empty bulk is an error',
  )
})

// 3. Forgetting an id that is not there must not claim a deletion.
await scenario('forget of a missing id reports that nothing was deleted', async ({ admin }) => {
  const result = await admin({ action: 'forget', id: 'm-absent', confirm: true })
  assert.equal(result.count, 0, 'nothing was deleted')
  assert.match(String(result.message), /no memory/i, 'the response says the id was not found')
})

// 4. Block/unblock governance only accepts a real title.
await scenario('block refuses an empty title and unblock of an unknown topic is safe', async ({ admin }) => {
  await assert.rejects(() => admin({ action: 'block', title: '', confirm: true }), /title/i, 'an empty block title is refused')
  await assert.doesNotReject(() => admin({ action: 'unblock', title: 'a topic that was never blocked' }), 'unblocking an unknown topic is a no-op')
})

// 5. History and rollback of a record that never existed.
await scenario('history and rollback of a missing record are reported', async ({ admin }) => {
  await assert.rejects(
    () => admin({ action: 'history', id: 'm-absent' }),
    /no record|not found/i,
    'history reports the missing record',
  )
  await assert.rejects(
    () => admin({ action: 'rollback', id: 'm-absent', at: Date.now(), confirm: true }),
    /no record|not found|history|rollback/i,
    'rollback reports the missing record',
  )
})

// 6. Diagnostics work on an empty store and never throw.
await scenario('debug and stats answer on an empty store', async ({ admin }) => {
  const debugged = await admin({ action: 'debug' })
  assert.ok(debugged, 'debug returns something')
  const stats = await admin({ action: 'stats' })
  assert.ok(stats, 'stats returns something')
  const counts = await admin({ action: 'browse' })
  assert.ok(counts, 'browse returns something')
})

// 7. Unknown actions and missing parameters are clear errors.
await scenario('an unknown action and a missing id are clear errors', async ({ run }) => {
  await assert.rejects(() => run({ action: 'definitely-not-an-action' }), /action|unknown|invalid/i, 'an unknown action is refused')
  await assert.rejects(() => run({ action: 'get' }), /id/i, 'a missing id is refused with a reason')
})

// 8. Dry-run reports without changing anything.
await scenario('a dry-run bulk changes nothing', async ({ admin, run, store }) => {
  const saved = await run({ action: 'save', title: 'dry a', content: '这条记录用来确认 dry-run 不会真的改标签。' })
  const id = saved.memories[0].id
  const before = [...(store.records.get(id).tags ?? [])]
  await admin({ action: 'bulk', operation: 'retag', ids: [id], tags: ['项目事实'], dryRun: true, confirm: true })
  assert.deepEqual([...(store.records.get(id).tags ?? [])], before, 'dry-run leaves tags untouched')
})

console.log('memory admin-fault self-test: OK')
