/**
 * Stale-inference self-test — a hypothesis must stop being recalled on its own.
 *
 * Why this exists: a wrong diagnosis was stored as a finding, recalled on a
 * later turn, and acted on as if it were verified. The record was marked
 * `[推断]`, but it read like a conclusion. The rules pinned here:
 *
 * - an unconfirmed `contextual` record ages out of dynamic recall;
 * - a user statement or a tool observation confirms it and stops the clock;
 * - an explicit `expiresAt` applies to any layer;
 * - nothing is deleted — `search` still finds it.
 */
import assert from 'node:assert/strict'
import { isStaleInference } from '../lib/tier.js'
import { INFERRED_TTL_MS } from '../lib/constants.js'

const now = 1_800_000_000_000
const base = { id: 'm-x', layer: 'contextual', createdAt: now, expiresAt: null, evidence: [] }

assert.equal(isStaleInference({ ...base }, now), false, 'a fresh hypothesis is recallable')
assert.equal(
  isStaleInference({ ...base, createdAt: now - INFERRED_TTL_MS - 1 }, now),
  true,
  'an unconfirmed hypothesis ages out after the TTL',
)
assert.equal(
  isStaleInference({ ...base, createdAt: now - INFERRED_TTL_MS - 1, evidence: [{ kind: 'user_statement', quote: '原话' }] }, now),
  false,
  'a user statement confirms it',
)
assert.equal(
  isStaleInference({ ...base, createdAt: now - INFERRED_TTL_MS - 1, evidence: [{ kind: 'tool_observation' }] }, now),
  false,
  'a tool observation confirms it',
)
assert.equal(
  isStaleInference({ ...base, createdAt: now - INFERRED_TTL_MS - 1, evidence: [{ kind: 'model_inference' }] }, now),
  true,
  'the model citing itself is not confirmation',
)
assert.equal(
  isStaleInference({ ...base, layer: 'knowledge', createdAt: now - INFERRED_TTL_MS - 1 }, now),
  false,
  'a confirmed layer is not aged by the inference TTL',
)
assert.equal(
  isStaleInference({ ...base, layer: 'knowledge', expiresAt: now - 1 }, now),
  true,
  'an explicit expiry applies to any layer',
)
assert.equal(
  isStaleInference({ ...base, layer: 'knowledge', expiresAt: now + 1 }, now),
  false,
  'a future expiry does not expire anything',
)
assert.equal(isStaleInference({ ...base, expiresAt: 0 }, now), false, 'expiresAt 0 means no expiry')
assert.equal(isStaleInference(null, now), false, 'a missing record is not stale')

console.log('memory stale-inference self-test: OK')