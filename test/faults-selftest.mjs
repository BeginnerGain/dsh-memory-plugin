/**
 * Faults self-test — the "what is still broken" list and its three places.
 *
 * Rules pinned here:
 * - An entry means **still broken**: the next success clears it, so nothing has
 *   to age out or be timestamped.
 * - The digest header carries the summary only while something is broken, and
 *   the line lives **inside** the sentinels so the next turn's seed never eats it.
 * - A store that cannot be read still produces a block (the fault line), rather
 *   than silently injecting nothing.
 */
import assert from 'node:assert/strict'
import { Faults, errorText } from '../lib/faults.js'
import { residentDigest, composeDigest } from '../lib/tiers.js'
import { DIGEST_SENTINEL_BEGIN, DIGEST_SENTINEL_END } from '../lib/constants.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: 'm-fault01',
    title: '故障可见性测试',
    content: '这是一条用于验证故障可见性的测试记录。',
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

// 1. Fresh list is empty and says so.
const faults = new Faults()
assert.deepEqual(faults.list(), [])
assert.deepEqual(faults.keys(), [])
assert.equal(faults.summary(), '')

// 2. A set key shows up in both the detailed list and the one-line summary.
faults.set('dynamic', '动态召回失败：boom')
assert.deepEqual(faults.keys(), ['dynamic'])
assert.equal(faults.summary(), 'dynamic')
assert.deepEqual(faults.list(), ['动态召回失败：boom'])

// 3. Setting the same key again replaces the text instead of appending.
faults.set('dynamic', '动态召回失败：again')
assert.equal(faults.list().length, 1)
assert.match(faults.list()[0], /again/)

// 4. Clear by key, and clear many at once.
faults.set('extract', '自动提炼失败：boom')
assert.equal(faults.summary(), 'dynamic, extract')
faults.clear('dynamic')
assert.equal(faults.summary(), 'extract')
faults.clear('extract', 'index')
assert.equal(faults.summary(), '')
assert.deepEqual(faults.list(), [])

// 5. errorText handles both an Error and a thrown string.
assert.equal(errorText(new Error('nope')), 'nope')
assert.equal(errorText('plain'), 'plain')

// 6. No fault → the digest is byte-identical to the faultless one.
const store = new Map()
store.set('m-fault01', record())
const resident = residentDigest(store, {})
const clean = composeDigest(resident, store, {}, { faultLine: '' })
assert.ok(!clean.includes('记忆子系统降级'), 'a healthy digest must not mention faults')
assert.equal(clean, composeDigest(resident, store, {}, {}))

// 7. A fault adds exactly one line, inside the sentinels, before the cards.
const degraded = composeDigest(resident, store, {}, { faultLine: 'dynamic, extract' })
assert.ok(degraded.includes('记忆子系统降级：dynamic, extract'))
assert.equal(degraded.split('记忆子系统降级').length - 1, 1, 'the line appears once')
const beginAt = degraded.indexOf(DIGEST_SENTINEL_BEGIN)
const endAt = degraded.indexOf(DIGEST_SENTINEL_END)
const lineAt = degraded.indexOf('记忆子系统降级')
assert.ok(lineAt > beginAt && lineAt < endAt, 'the fault line must sit inside the sentinels')

// 8. The line is stable: the same fault twice produces the same text (a
//    timestamp or counter here would invalidate the provider cache every turn).
assert.equal(
  composeDigest(resident, store, {}, { faultLine: 'dynamic' }),
  composeDigest(resident, store, {}, { faultLine: 'dynamic' }),
)

// 9. A store that cannot be read still reports itself.
const empty = residentDigest(new Map(), {})
assert.equal(composeDigest(empty, new Map(), {}, {}), '', 'nothing to say when healthy')
const unavailable = composeDigest(empty, new Map(), {}, { faultLine: 'store' })
assert.ok(unavailable.includes('unavailable'), 'the header says the block is unavailable')
assert.ok(unavailable.includes('记忆子系统降级：store'))

console.log('memory faults self-test: OK')
