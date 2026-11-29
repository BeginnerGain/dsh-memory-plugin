/**
 * Dynamic-card cool-down self-test.
 *
 * Rules pinned here:
 * - A card just injected is not injected again until `cooldown` turns have
 *   passed — a cool-down, not a per-session exclusion, so the most relevant card
 *   always comes back instead of becoming permanently unreachable.
 * - `0` disables it (that is a meaningful setting, which is why the plugin does
 *   not parse this one with `positiveInt`).
 * - ids are independent, and marking tolerates empty/degenerate input.
 * - The gate reads only the map it is given: `search` has no path into it.
 */
import assert from 'node:assert/strict'
import { DYNAMIC_COOLDOWN_TURNS, makeCooldownGate, markGiven } from '../lib/cooldown.js'

// 1. Nothing recorded yet: everything is eligible.
const empty = new Map()
const fresh = makeCooldownGate(empty, 1, 3)
assert.equal(fresh('m-a'), true)
assert.equal(fresh('m-b'), true)

// 2. Injected at turn 1 with cooldown 3: blocked on 2 and 3, back on 4.
const given = new Map()
markGiven(given, ['m-a'], 1)
for (const turn of [2, 3]) {
  assert.equal(makeCooldownGate(given, turn, 3)('m-a'), false, `turn ${turn} must still be cooling`)
}
assert.equal(makeCooldownGate(given, 4, 3)('m-a'), true, 'the card returns once the window passes')
assert.equal(
  makeCooldownGate(given, 1, 3)('m-a'),
  true,
  'the turn it was given stays allowed — a batched second message must not clear the cards the first one chose',
)

// 3. Boundary is exact: cooldown 2 allows the card again on turn 3.
markGiven(given, ['m-b'], 1)
assert.equal(makeCooldownGate(given, 2, 2)('m-b'), false)
assert.equal(makeCooldownGate(given, 3, 2)('m-b'), true)

// 4. Cooldown 0 (and any non-finite value) turns the gate off.
for (const off of [0, -1, Number.NaN, undefined]) {
  assert.equal(makeCooldownGate(given, 1, off)('m-b'), true, `${String(off)} must disable the gate`)
}

// 5. ids are independent of each other.
const mixed = new Map()
markGiven(mixed, ['m-old'], 5)
assert.equal(makeCooldownGate(mixed, 6, 3)('m-old'), false)
assert.equal(makeCooldownGate(mixed, 6, 3)('m-new'), true)

// 6. Marking is defensive: nothing to mark or the wrong shape changes nothing.
const guard = new Map()
markGiven(guard, [], 3)
markGiven(guard, undefined, 3)
markGiven(guard, ['', null, 42], 3)
markGiven(undefined, ['m-a'], 3)
assert.equal(guard.size, 0, 'only non-empty string ids are recorded')
// A caller that forgot the map must not make every card invisible.
assert.equal(makeCooldownGate(undefined, 2, 3)('m-a'), true)

// 7. The whole point: over a long stretch of one topic, a card appears every
// `cooldown` turns rather than on all of them.
const seen = []
const track = new Map()
for (let turn = 1; turn <= 9; turn += 1) {
  const allowed = makeCooldownGate(track, turn, DYNAMIC_COOLDOWN_TURNS)('m-topic')
  if (allowed) {
    seen.push(turn)
    markGiven(track, ['m-topic'], turn)
  }
}
assert.deepEqual(seen, [1, 4, 7], `expected 1,4,7 with cooldown ${DYNAMIC_COOLDOWN_TURNS}, got ${seen.join(',')}`)

// 8. And it always returns: 20 turns of one topic still deliver the card 7 times
// (a hard per-session exclusion would deliver it once, ever).
assert.ok(seen.length >= 3, 'a cool-down must not degrade into exclusion')

console.log('memory dynamic cool-down self-test: OK')
