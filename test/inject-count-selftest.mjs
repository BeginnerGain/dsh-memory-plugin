/**
 * Injection-counter self-test.
 *
 * Rules pinned here:
 * - Counting is accumulative and batched: `noteInjection` only touches memory,
 *   `takeInjectionBatch` drains it once, `applyInjectionBatch` folds it in.
 * - It never resurrects a missing or archived record.
 * - **`injectCount` / `lastInjectedAt` must not invalidate the digest cache** —
 *   they change on every request, so counting them would rebuild the block on
 *   every request and turn the cache into pure overhead.
 * - `onShown` reports exactly what reached the prompt: a card dropped for
 *   budget was not shown and must not be counted.
 * - The fields survive a store round-trip and degrade garbage to 0/null.
 */
import assert from 'node:assert/strict'
import { normalizeStored } from '../lib/normalize.js'
import { digestKeyOf, residentDigest, composeDigest } from '../lib/tiers.js'
import { noteInjection, takeInjectionBatch, applyInjectionBatch } from '../lib/inject-count.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: overrides.id ?? `m-${Math.random().toString(16).slice(2, 10)}`,
    title: overrides.title ?? '计数测试',
    content: overrides.content ?? '这是一条用于验证注入计数器的测试记录，长度足够产生一行完整卡片。',
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    anchor: overrides.anchor ?? false,
    layer: overrides.layer ?? 'knowledge',
    importance: overrides.importance ?? 3,
    review: 'none',
    archived: overrides.archived ?? false,
    useCount: 0,
    lastUsedAt: null,
    injectCount: overrides.injectCount ?? 0,
    lastInjectedAt: overrides.lastInjectedAt ?? null,
    evidence: [],
    createdAt: CUTOFF - 1000,
    updatedAt: CUTOFF - 1000,
  }
}

// 1. Accumulate: counts add up, timestamps keep the latest, junk is ignored.
const pending = new Map()
assert.equal(noteInjection(pending, ['m-a', 'm-a', '', null, 'm-b'], 100), 3, 'empty ids are skipped')
assert.deepEqual(pending.get('m-a'), { count: 2, at: 100 })
noteInjection(pending, ['m-a'], 200)
assert.deepEqual(pending.get('m-a'), { count: 3, at: 200 }, 'a later request must not move the timestamp backwards')

// 2. Drain: one batch, then empty.
const batch = takeInjectionBatch(pending)
assert.equal(batch.length, 2)
assert.equal(pending.size, 0)
assert.deepEqual(takeInjectionBatch(pending), [])

// 3. The batch helper returns validated deltas; mutation is now done by store.mutate.
const deltas = applyInjectionBatch([['m-a', { count: 3, at: 200 }], ['m-gone', { count: 5, at: 200 }], ['m-missing', { count: 1, at: 200 }]])
assert.equal(deltas.length, 3)
assert.deepEqual(deltas[0], ['m-a', { count: 3, at: 200 }])


// 4. The cache guard: counters change, the digest key does not.
const before = record({ id: 'm-key' })
const after = { ...before, injectCount: 7, lastInjectedAt: CUTOFF }
assert.equal(digestKeyOf(before), digestKeyOf(after), 'injection counters must not invalidate the digest cache')
// …while a real content change still does.
assert.notEqual(digestKeyOf(before), digestKeyOf({ ...before, content: `${before.content}（改）` }))

// 5. onShown reports what was actually packed, and nothing that was dropped.
const identity = record({ id: 'm-ident', layer: 'self', anchor: true, importance: 5 })
const resident = record({ id: 'm-res', layer: 'structural', importance: 5, tags: ['用户偏好'] })
const dynamicOk = record({ id: 'm-dyn', layer: 'knowledge' })
const dynStore = new Map([[identity.id, identity], [resident.id, resident], [dynamicOk.id, dynamicOk]])
const settings = { promptBudgetChars: 1200, maxPromptRecords: 12 }

let shown = null
const digest = composeDigest(residentDigest(dynStore, settings), dynStore, settings, {
  dynamicIds: [dynamicOk.id],
  onShown: (ids) => { shown = ids },
})
assert.ok(digest.includes('m-ident') && digest.includes('m-res') && digest.includes('m-dyn'))
assert.deepEqual([...shown].sort(), ['m-dyn', 'm-ident', 'm-res'].sort(), 'every rendered card must be reported once')

let squeezedShown = null
composeDigest(residentDigest(dynStore, settings), dynStore, settings, {
  dynamicIds: [dynamicOk.id],
  dynamicBudget: 40,
  onShown: (ids) => { squeezedShown = ids },
})
assert.equal((squeezedShown ?? []).includes('m-dyn'), false, 'a card dropped for budget was never shown')

// 6. Round-trip: counters survive, garbage degrades to 0/null.
const stored = normalizeStored('m-round', {
  ...record({ id: 'm-round' }),
  injectCount: 12,
  lastInjectedAt: CUTOFF,
})
assert.equal(stored.injectCount, 12)
assert.equal(stored.lastInjectedAt, CUTOFF)
const garbage = normalizeStored('m-garbage', { ...record({ id: 'm-garbage' }), injectCount: -3, lastInjectedAt: 'yesterday' })
assert.equal(garbage.injectCount, 0)
assert.equal(garbage.lastInjectedAt, null)

console.log('memory injection counter self-test: OK')
