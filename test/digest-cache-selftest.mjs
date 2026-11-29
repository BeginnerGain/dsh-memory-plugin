/**
 * Digest cache self-test — `store.digestVersion` and the resident/compose split.
 *
 * The rule this pins: the prompt block may only be reused while nothing that can
 * change it has been written. Two failures are possible and both are silent:
 *
 * - a missed bump  → the block goes stale (a new anchor never reaches the model);
 * - a spurious bump → every search invalidates the cache, so the cache costs more
 *   than it saves.
 *
 * `touchRecords()` is the second kind: it persists a bumped `useCount` after every
 * search and get, so `digestKeyOf` must ignore `useCount` / `lastUsedAt`.
 */
import assert from 'node:assert/strict'
import { createStore } from '../lib/store.js'
import { digestKeyOf, residentDigest, composeDigest, promptDigest } from '../lib/tiers.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: 'm-cache01',
    title: '缓存测试',
    content: '这是一条用于验证缓存失效的测试记录。',
    tags: [],
    pinned: false,
    anchor: false,
    layer: 'self',
    importance: 5,
    review: 'none',
    archived: false,
    archiveReason: '',
    expiresAt: null,
    truncatedFrom: 0,
    useCount: 0,
    lastUsedAt: null,
    evidence: [],
    createdAt: CUTOFF - 1000,
    updatedAt: CUTOFF - 1000,
    ...overrides,
  }
}

function storeOf(list) {
  const map = new Map()
  for (const item of list) map.set(item.id, item)
  return map
}

// ---------------------------------------------------------------------------
// 1. digestKeyOf: every digest-relevant field changes the key
// ---------------------------------------------------------------------------
const base = record()
const baseKey = digestKeyOf(base)
assert.equal(digestKeyOf(record()), baseKey, 'the key is deterministic')

const mutations = {
  title: '改标题',
  content: '改正文',
  tags: ['新标签'],
  pinned: true,
  anchor: true,
  layer: 'knowledge',
  importance: 3,
  review: 'pending',
  archived: true,
  archiveReason: '过期了',
  expiresAt: CUTOFF,
  truncatedFrom: 4000,
  evidence: [{ kind: 'model_inference', quote: '推断', sessionId: 's1', at: CUTOFF }],
  createdAt: CUTOFF - 2000,
  updatedAt: CUTOFF - 2000,
}
for (const [field, value] of Object.entries(mutations)) {
  assert.notEqual(digestKeyOf(record({ [field]: value })), baseKey, `changing ${field} must change the key`)
}

// 2. …but a recall bump must NOT: `touchRecords` does this after every search.
assert.equal(digestKeyOf(record({ useCount: 7 })), baseKey, 'useCount must not change the key')
assert.equal(digestKeyOf(record({ lastUsedAt: CUTOFF })), baseKey, 'lastUsedAt must not change the key')
assert.equal(digestKeyOf(record({ useCount: 7, lastUsedAt: CUTOFF })), baseKey, 'both together must not change it')

// 3. Missing record.
assert.equal(digestKeyOf(undefined), '')

// 4. The store funnel: persist / remove bump; mutate applies to the newest value
//    once its turn reaches the serialized write queue.
const rows = new Map()
let releasePut
let onPutEntered
const putEntered = new Promise((resolve) => { onPutEntered = resolve })
let pauseNextPut = false
const fakeUnit = {
  putRecord: async (table, key, value) => {
    if (table === 'memories' && pauseNextPut) {
      pauseNextPut = false
      onPutEntered()
      await new Promise((resolve) => { releasePut = resolve })
    }
    rows.set(`${table}/${key}`, value)
  },
  deleteRecord: async (table, key) => { rows.delete(`${table}/${key}`) },
  loadAll: async () => ({ tables: {} }),
  close: async () => {},
}
const ctx = { storage: { backend: { get: () => ({ kv: { open: async () => fakeUnit } }) } } }
const store = createStore(ctx, { auditLogLimit: 500 })
await store.ready

const first = record()
await store.persist(first)
assert.equal(store.digestVersion, 1, 'writing a new record bumps the version')

await store.persist({ ...first, useCount: 1, lastUsedAt: CUTOFF })
assert.equal(store.digestVersion, 1, 'a recall touch must not bump the version')

// Hold a content edit inside the backend call. The mutate request is queued
// behind it and must patch the newly committed record, not the stale map value.
pauseNextPut = true
const edit = store.persist({ ...store.records.get(first.id), content: '正文变了。' })
await putEntered
const touch = store.mutate(first.id, (current) => ({ ...current, useCount: current.useCount + 1, lastUsedAt: CUTOFF + 1 }))
releasePut()
await Promise.all([edit, touch])
assert.equal(store.records.get(first.id).content, '正文变了。')
assert.equal(rows.get(`memories/${first.id}`).content, '正文变了。')
assert.equal(store.records.get(first.id).useCount, 2)
assert.equal(store.digestVersion, 2, 'counter mutation does not invalidate the digest')

await store.persist({ ...store.records.get(first.id), content: '正文又变了。' })
assert.equal(store.digestVersion, 3, 'changing content bumps the version')

await store.persist({ ...store.records.get(first.id), evidence: [] })
assert.equal(store.digestVersion, 3, 'writing an identical record does not bump')

await store.remove(first.id)
assert.equal(store.digestVersion, 4, 'removing a record bumps the version')
await store.unit.close()

const unknownRows = new Map()
let failAfterCommit = false
const uncertainUnit = {
  putRecord: async (table, key, value) => {
    unknownRows.set(`${table}/${key}`, value)
    if (table === 'memories' && failAfterCommit) {
      failAfterCommit = false
      throw Object.assign(new Error('simulated fsync error after replace'), { code: 'EIO' })
    }
  },
  deleteRecord: async (table, key) => { unknownRows.delete(`${table}/${key}`) },
  loadAll: async () => ({ tables: {} }),
  close: async () => {},
}
const unknownStore = createStore({ storage: { backend: { get: () => ({ kv: { open: async () => uncertainUnit } }) } } }, { auditLogLimit: 500 })
await unknownStore.ready
await unknownStore.persist(record({ id: 'm-unknown' }))
failAfterCommit = true
await assert.rejects(() => unknownStore.persist({ ...unknownStore.records.get('m-unknown'), content: 'disk may now differ' }), /simulated fsync error/)
assert.equal(unknownStore.records.get('m-unknown').content, '这是一条用于验证缓存失效的测试记录。', 'failed write does not publish a speculative value to memory')
assert.equal(unknownRows.get('memories/m-unknown').content, 'disk may now differ', 'fake backend confirms the write may already have landed')
await assert.rejects(() => unknownStore.mutate('m-unknown', (current) => ({ ...current, useCount: current.useCount + 1 })), /state is unknown/, 'poisoned store blocks subsequent mutations')
await unknownStore.unit.close()

// ---------------------------------------------------------------------------
// 5. residentDigest is deterministic, and composeDigest(promptDigest wrapper)
//    reproduces the exact same string.
// ---------------------------------------------------------------------------
const identity = record({ id: 'm-id', title: '身份', anchor: true, layer: 'self' })
const resident = record({ id: 'm-res', title: '常驻', layer: 'structural', importance: 5, tags: ['用户偏好'], createdAt: CUTOFF - 5000 })
const knowledge = record({ id: 'm-know', title: '知识', layer: 'knowledge', importance: 3 })
const store5 = storeOf([identity, resident, knowledge])

const a = residentDigest(store5, {})
const b = residentDigest(store5, {})
assert.deepEqual(a, b, 'residentDigest must be deterministic for the same input')

const scenarios = [
  [{}, {}],
  [{}, { dynamicIds: ['m-know'] }],
  [{ identityBlock: false }, {}],
  [{ promptBudgetChars: 120, maxPromptRecords: 2 }, {}],
  [{ promptBudgetChars: 10 }, {}],
]
for (const [settings, context] of scenarios) {
  assert.equal(
    composeDigest(residentDigest(store5, settings), store5, settings, context),
    promptDigest(store5, settings, context),
    `wrapper must equal the split for ${JSON.stringify({ settings, context })}`,
  )
}

// 6. Empty store and empty-active store both produce an empty digest.
assert.equal(promptDigest(new Map(), {}, {}), '')
assert.equal(promptDigest(storeOf([{ ...identity, archived: true }]), {}, {}), '')
assert.deepEqual(residentDigest(new Map(), {}), { empty: true })

// 7. The dynamic half is not cached: the same resident block composes two
//    different digests when the dynamic ids change.
const cached = residentDigest(store5, {})
const withDynamic = composeDigest(cached, store5, {}, { dynamicIds: ['m-know'] })
const withoutDynamic = composeDigest(cached, store5, {}, { dynamicIds: [] })
assert.notEqual(withDynamic, withoutDynamic, 'the dynamic section must follow dynamicIds')
assert.ok(withDynamic.includes('## Context-relevant memories'))

console.log('memory digest cache self-test: OK')
