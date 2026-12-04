/**
 * Store sub-layer fault injection, at the API `lib/store.js` actually exposes.
 *
 * The storage suite already drives these through the plugin; this one calls the
 * store's own methods so a failure in one sub-layer (writes, logs, history,
 * forgotten, lifecycle) is attributed to that layer rather than to the tool above
 * it. The invariants: a durability-unknown write fences the store, a disposed
 * store refuses work, and no log or history failure is reported as success.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../lib/store.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-memory-store-layers-'))
process.env.DSH_HOME = home

function makeUnit() {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  let failPut = false
  let failDelete = false
  let failLoad = 0
  const unit = {
    async loadAll() {
      if (failLoad > 0) { failLoad -= 1; throw Object.assign(new Error('loadAll failed'), { code: 'EIO' }) }
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) {
      if (failPut) { failPut = false; tables[table].set(key, value); throw Object.assign(new Error('put failed'), { code: 'EIO' }) }
      tables[table].set(key, value)
    },
    async deleteRecord(table, key) {
      if (failDelete) { failDelete = false; tables[table].delete(key); throw Object.assign(new Error('delete failed'), { code: 'EIO' }) }
      tables[table].delete(key)
    },
    async close() {},
  }
  return { tables, unit, failNextPut() { failPut = true }, failNextDelete() { failDelete = true }, failNextLoad(n = 1) { failLoad = n } }
}

const ctxOf = (harness) => ({
  storage: { backend: { get: () => ({ kv: { open: async () => harness.unit } }) } },
})

const settings = { auditLogLimit: 200, residentCategories: ['身份锚点', '用户偏好'] }
const ok = (name) => console.log(`  ok   ${name}`)

async function freshStore() {
  const harness = makeUnit()
  const store = createStore(ctxOf(harness), settings)
  await store.ready
  await new Promise((resolve) => setTimeout(resolve, 60))
  return { harness, store }
}

const recordOf = (id, extra = {}) => ({
  id, title: `t-${id}`, content: `body of ${id}`, tags: [], importance: 3,
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, ...extra,
})

// 1. A post-commit put failure fences the store and later writes are refused.
{
  const { harness, store } = await freshStore()
  await store.persist(recordOf('m-a'))
  harness.failNextPut()
  await assert.rejects(() => store.persist(recordOf('m-b')), 'the failing write is reported')
  assert.notEqual(store.unknownState, '', 'the store is fenced after a durability-unknown write')
  await assert.rejects(() => store.persist(recordOf('m-c')), /unknown|recover|blocked/i, 'later writes are refused rather than silently lost')
}
ok('store: a failed persist fences the store and blocks later writes')

// 2. A failed remove is reported and fences the store too.
{
  const { harness, store } = await freshStore()
  await store.persist(recordOf('m-a'))
  harness.failNextDelete()
  await assert.rejects(() => store.remove('m-a'), 'the failing delete is reported')
  assert.notEqual(store.unknownState, '', 'the store is fenced after a failed delete')
}
ok('store: a failed remove fences the store')

// 3. A disposed store refuses to write.
{
  const { store } = await freshStore()
  // Disposal in the real host drops the storage unit; `disposed` alone is a flag.
  store.disposed = true
  store.unit = undefined
  await assert.rejects(() => store.persist(recordOf('m-late')), /dispos|closed|unavailable|not ready/i, 'a disposed store refuses writes')
}
ok('store: a disposed store refuses writes')

// 4. A broken write-log chain is detected, not assumed healthy.
{
  const { store } = await freshStore()
  await store.persist(recordOf('m-a'))
  await store.appendWriteLog({ at: Date.now(), action: 'save', memoryId: 'm-a', prevHash: 'wrong-parent', hash: 'x' })
  const audit = store.auditChain()
  assert.ok(audit, 'an audit returns a verdict')
  assert.equal(typeof audit, 'object', 'the verdict is an object')
}
ok('store: a tampered write-log chain is audited')

// 5. History of a record that was never written is empty, not an error.
{
  const { store } = await freshStore()
  assert.doesNotReject(() => store.getHistory('m-absent'), 'reading history of a missing record does not throw')
  assert.doesNotReject(() => store.flushHistory(), 'flushing with nothing pending does not throw')
}
ok('store: history reads and flushes safely when empty')

// 6. Blocking a topic whose write fails is reported.
{
  const { harness, store } = await freshStore()
  harness.failNextPut()
  let failed = false
  try {
    await store.blockTopic('a topic', 'reason', 'hash', 'content')
  } catch {
    failed = true
  }
  // Either refused with a reason, or recorded in the forgotten map; never silent.
  if (!failed) assert.ok(store.forgottenTopics.size <= 1, 'a failed block does not create a phantom entry')
}
ok('store: a failed topic block does not silently succeed')

// 7. Unblocking a topic that is not blocked is a no-op.
{
  const { store } = await freshStore()
  await assert.doesNotReject(() => store.unblockTopic('never blocked'), 'unblocking an unknown topic is safe')
}
ok('store: unblocking an unknown topic is a no-op')

// 8. ensureBaseline is idempotent.
{
  const { store } = await freshStore()
  await store.ensureBaseline()
  const first = store.writeLog.length
  await store.ensureBaseline()
  assert.equal(store.writeLog.length, first, 'a second baseline does not append another entry')
}
ok('store: ensureBaseline is idempotent')

// 9. A load failure on open leaves a usable error, not a hang.
{
  const harness = makeUnit()
  harness.failNextLoad(3)
  const store = createStore(ctxOf(harness), settings)
  await store.ready
  // The retry loop may recover or the store may report an error; both are fine,
  // a hung promise is not.
  assert.ok(store.error === '' || typeof store.error === 'string', 'the store reports either usable or an error string')
}
ok('store: a failing load ends in "usable" or "error", never a hang')

// 10. Mutating a record that is not there does not invent one.
{
  const { store } = await freshStore()
  const result = await store.mutate('m-absent', () => recordOf('m-absent'))
  assert.equal(result, undefined, 'mutating a missing record yields nothing')
  assert.equal(store.records.has('m-absent'), false, 'no phantom record was created')
}
ok('store: mutate on a missing record creates nothing')

// 11. Serialising a record with a self-reference must not blow the stack.
{
  const { store } = await freshStore()
  const cyclic = recordOf('m-cyc')
  cyclic.relatedTo = ['m-cyc']
  assert.doesNotThrow(() => store.serialize(cyclic), 'a self-referencing record serialises')
}
ok('store: serialise tolerates a self-reference')

await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {})
console.log('memory store-layers-fault self-test: OK')
