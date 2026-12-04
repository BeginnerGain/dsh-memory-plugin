/**
 * Operations-layer fault injection.
 *
 * `lib/operations.js` wires the write path, the review queue, lifecycle
 * transitions, merging, links, usage and rescoring onto one store. These tests
 * drive those operations through the real tool surface while the backend fails
 * underneath them, and check the two things that matter after any failure:
 * the caller is told, and no record is left in a half-mutated state.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

/** One backend whose behaviour a test can break on purpose. */
function createUnit() {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  let failOpen = 0
  let failPut = false
  let failDelete = false
  const unit = {
    async loadAll() {
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) {
      if (failPut) {
        failPut = false
        tables[table].set(key, value)
        throw Object.assign(new Error('putRecord injected post-commit failure'), { code: 'EIO' })
      }
      tables[table].set(key, value)
    },
    async deleteRecord(table, key) {
      if (failDelete) {
        failDelete = false
        tables[table].delete(key)
        throw Object.assign(new Error('deleteRecord injected post-commit failure'), { code: 'EIO' })
      }
      tables[table].delete(key)
    },
    async close() {},
  }
  return {
    tables,
    unit,
    failNextOpen(n = 1) { failOpen = n },
    failNextPut() { failPut = true },
    failNextDelete() { failDelete = true },
    takeOpenFailure() {
      if (failOpen <= 0) return false
      failOpen -= 1
      return true
    },
  }
}

/** Install the plugin against one harness and return the tool entry points. */
async function install(home, harness) {
  process.env.DSH_HOME = home
  const registration = { section: null, context: null, tools: {}, effects: [] }
  const ctx = {
    storage: {
      backend: {
        get: () => ({
          kv: {
            open: async () => {
              if (harness.takeOpenFailure()) throw new Error('kv.open injected failure')
              return harness.unit
            },
          },
        }),
      },
    },
    get: () => undefined,
    effect: (callback) => { const dispose = callback(); registration.effects.push(dispose); return dispose },
    on: () => () => {},
    systemPrompt: {
      section: (section) => { registration.section = section; return () => {} },
      context: (context) => { registration.context = context; return () => {} },
    },
    tools: {
      register: (definition) => { registration.tools[definition.name] = definition; return () => {} },
    },
  }
  let store
  apply(ctx, {}, { onStore: (created) => { store = created } })
  await store.ready
  await new Promise((resolve) => setTimeout(resolve, 120))
  const exec = { agent: { id: 'session-fault-ops', session: { id: 'session-fault-ops', header: {}, deriveMessages: () => [] } } }
  return {
    store,
    run: (args) => registration.tools.memory.execute(args, exec),
    admin: (args) => registration.tools.memory_admin.execute(args, exec),
  }
}

/** Run one scenario in its own home so nothing leaks between cases. */
async function scenario(name, body) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-ops-'))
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

// 1. A post-commit write failure must fence the store, not silently continue.
await scenario('write failure fences the store instead of pretending to succeed', async ({ harness, run, store }) => {
  const first = await run({ action: 'save', title: 'w1', content: '第一条记录，用来占位并确认正常写入可用。' })
  assert.equal(first.count, 1, 'a healthy write lands')
  harness.failNextPut()
  let refused = false
  try {
    await run({ action: 'save', title: 'w2', content: '第二条记录，写盘注入失败，应当被报告。' })
  } catch (error) {
    refused = true
    assert.match(String(error.message), /fail|unknown|recover/i, 'the error explains the failure')
  }
  assert.ok(refused, 'a failed write must be reported to the caller')
  assert.notEqual(store.unknownState, '', 'the store is fenced after a durability-unknown write')
})

// 2. Updating a record that is not there is an error, and it changes nothing.
await scenario('update of a missing record is an error and mutates nothing', async ({ run, store }) => {
  const saved = await run({ action: 'save', title: 'w1', content: '原始内容，用于确认失败操作不会改动它。' })
  const id = saved.memories[0].id
  const before = JSON.stringify([...store.records.entries()])
  await assert.rejects(() => run({ action: 'update', id: 'm-does-not-exist', content: '不该写进去的内容。' }), /no record|not found/i)
  assert.equal(JSON.stringify([...store.records.entries()]), before, 'the store is byte-identical after a failed update')
  assert.ok(store.records.has(id), 'the real record is untouched')
})

// 3. Merging a missing target must not consume the surviving record.
await scenario('merge with a missing target leaves the other record intact', async ({ run, store }) => {
  const saved = await run({ action: 'save', title: 'merge A', content: '要被合并的第一条记录，内容足够长以便参与去重。' })
  const id = saved.memories[0].id
  // The merge refuses before touching anything: it cannot snapshot a target that
  // is not there, and a lost snapshot is not a safe starting point.
  await assert.rejects(
    () => run({ action: 'merge', ids: [id, 'm-absent-target'], confirm: true }),
    /snapshot|no record|not found/i,
  )
  assert.ok(store.records.has(id), 'the present record survives a failed merge')
})

// 4. Lifecycle actions on an absent id are errors, not silent no-ops.
await scenario('archive and invalidate of a missing id are reported', async ({ run }) => {
  await assert.rejects(() => run({ action: 'archive', id: 'm-missing' }), /no record|not found/i)
  // invalidate checks the confirm flag before it looks for the record; a missing
  // id is still refused once the flag is supplied.
  await assert.rejects(
    () => run({ action: 'invalidate', id: 'm-missing', reason: 'x', confirm: true }),
    /no record|not found/i,
  )
})

// 5. Review of a record that is not pending is refused.
await scenario('approving a record with no pending conflict is refused', async ({ run }) => {
  const saved = await run({ action: 'save', title: 'review A', content: '这条记录没有冲突，批准它不是一次有效的审核动作。' })
  const id = saved.memories[0].id
  let refused = false
  try {
    await run({ action: 'approve', id })
  } catch (error) {
    refused = true
    assert.ok(String(error.message).length > 0, 'the refusal carries a reason')
  }
  assert.ok(refused, 'approving a non-pending record must not silently succeed')
})

// 6. Dangling links are tolerated: a record may point at one that is gone.
await scenario('dangling relatedTo entries do not break a save or the graph', async ({ run, store }) => {
  const saved = await run({
    action: 'save',
    title: 'link A',
    content: '这条记录指向一个不存在的关联目标，写入与图构建都不应该因此失败。',
    relatedTo: ['m-nowhere'],
  })
  assert.equal(saved.count, 1, 'the save succeeds despite a dangling link')
  const held = [...store.records.values()].find((record) => record.id === saved.memories[0].id)
  assert.deepEqual(held.relatedTo, ['m-nowhere'], 'the link is stored as given, not invented into a record')
})

// 7. Sweeping an empty store is a no-op, not a failure.
await scenario('sweep of an empty store reports zero and does not throw', async ({ admin }) => {
  const swept = await admin({ action: 'sweep' })
  assert.equal(swept.count, 0, 'nothing to sweep means zero, not an error')
})

// 8. A delete failure during archive must not claim success.
await scenario('archive whose delete fails does not claim the record is gone', async ({ harness, run, store }) => {
  const saved = await run({ action: 'save', title: 'del A', content: '归档需要重写存储，注入删除失败后不应当报告成功。' })
  const id = saved.memories[0].id
  harness.failNextDelete()
  let reported = false
  try {
    await run({ action: 'archive', id })
  } catch {
    reported = true
  }
  // Either it reports the failure, or the record is still readable as active.
  const record = store.records.get(id)
  if (!reported) {
    assert.ok(record, 'a silent success must at least leave the record readable')
  }
})

console.log('memory ops-fault self-test: OK')
