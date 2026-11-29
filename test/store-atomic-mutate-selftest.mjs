/**
 * Store atomic-mutate self-test.
 *
 * Pins two contracts:
 * - a queued counter patch reads the latest record after a preceding content
 *   edit, and cannot publish the stale object it originally observed;
 * - if a backend reports failure after a write may have reached disk, this
 *   process poisons the store and refuses subsequent writes until reopened.
 */
import assert from 'node:assert/strict'
import { createStore } from '../lib/store.js'

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
let blockNextMemoryPut = false
let enteredWrite
let releaseWrite
const writeEntered = new Promise((resolve) => { enteredWrite = resolve })
let failAfterCommit = false

const unit = {
  async loadAll() {
    const out = {}
    for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
    return { tables: out, global: null }
  },
  async putRecord(table, key, value) {
    if (table === 'memories' && blockNextMemoryPut) {
      blockNextMemoryPut = false
      enteredWrite()
      await new Promise((resolve) => { releaseWrite = resolve })
    }
    tables[table].set(key, value)
    if (table === 'memories' && failAfterCommit) {
      failAfterCommit = false
      throw Object.assign(new Error('simulated fsync failure after commit'), { code: 'EIO' })
    }
  },
  async deleteRecord(table, key) { tables[table].delete(key) },
  async close() {},
}
const ctx = { storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } } }
const store = createStore(ctx, { auditLogLimit: 500 })
await store.ready

const original = {
  id: 'm-race00001', title: '竞态记录', content: '原正文', summary: '', tags: [],
  pinned: false, anchor: false, importance: 3, layer: 'knowledge', review: 'none',
  archived: false, useCount: 0, lastUsedAt: null, injectCount: 0, lastInjectedAt: null,
  evidence: [], createdAt: 1, updatedAt: 1,
}
await store.persist(original)

// Hold the edit in the backend. A counter mutation queues behind it; it must
// read the newly published record when its queue turn arrives.
blockNextMemoryPut = true
const edit = store.persist({ ...store.records.get(original.id), content: '新版正文', updatedAt: 2 })
await writeEntered
const counter = store.mutate(original.id, (current) => ({ ...current, useCount: current.useCount + 1, lastUsedAt: 3 }))
releaseWrite()
await Promise.all([edit, counter])
assert.equal(store.records.get(original.id).content, '新版正文', 'counter patch preserves the newer content in memory')
assert.equal(tables.memories.get(original.id).content, '新版正文', 'counter patch preserves the newer content durably')
assert.equal(tables.memories.get(original.id).useCount, 1, 'counter patch still applies its own change')

// A rejected write can have committed before its durability error is reported.
// The live map remains unchanged and later writes are blocked until restart.
const beforeUnknown = store.records.get(original.id)
failAfterCommit = true
await assert.rejects(
  () => store.persist({ ...beforeUnknown, content: '结果不确定' }),
  /simulated fsync failure/,
)
assert.equal(store.records.get(original.id).content, '新版正文', 'uncertain write does not publish a speculative map value')
await assert.rejects(
  () => store.persist({ ...beforeUnknown, content: '不应继续写' }),
  /state is unknown/,
  'later writes are rejected rather than based on an uncertain snapshot',
)
console.log('memory store atomic-mutate self-test: OK')
await store.unit.close()

