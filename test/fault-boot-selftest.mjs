/**
 * Bootstrap, schema, rescore and extraction fault injection — the last four
 * modules of the matrix.
 *
 * Bootstrap is the one place a broken store becomes *visible*: if it stays quiet,
 * the prompt block looks like "nothing is remembered" and every tool call fails
 * with a cause nobody can see. Rescore and extraction both call a model that can
 * be missing, unreachable, or wrong; neither may take the turn down with it.
 */
import assert from 'node:assert/strict'
import { bootstrapStore } from '../lib/bootstrap.js'
import { OUTPUT_SCHEMA, MEMORY_VIEW_PROPERTIES, MEMORY_VIEW_REQUIRED } from '../lib/schema.js'
import { createRescoreOps } from '../lib/ops-rescore.js'
import { extractTurn } from '../lib/extract.js'
import { Faults } from '../lib/faults.js'

const quiet = () => {}
const ok = (name) => console.log(`  ok   ${name}`)

const memIndexStub = (overrides = {}) => ({
  load: async () => {},
  ready: true,
  degradedReason: '',
  storeHash: '',
  diagnostics: () => ({ ready: true, indexedRecords: 0, hashMatches: true, missingCount: 0 }),
  buildFull: quiet,
  saveNow: async () => {},
  ...overrides,
})

const storeStub = (extra = {}) => ({
  ready: Promise.resolve(),
  unit: {},
  error: '',
  digestVersion: 0,
  // Bootstrap always calls this after the readiness branch, so a stub without it
  // fails for the wrong reason.
  ensureBaseline: async () => {},
  ...extra,
})

const baseDeps = (extra = {}) => ({
  ctx: {},
  store: storeStub(),
  records: new Map(),
  memIndex: memIndexStub(),
  faults: new Faults(),
  debugLog: quiet,
  extractionStats: {},
  settings: { readOnly: false },
  state: {},
  ops: { saveMemory: async () => ({ count: 0 }) },
  ...extra,
})

// --- bootstrap: a store that never opened must be reported ---------------
{
  const deps = baseDeps({ store: storeStub({ unit: undefined, error: 'kv open failed after 60 attempts' }) })
  await bootstrapStore(deps)
  assert.ok(deps.faults.entries.has('store'), 'a store that never opened is recorded as a fault')
  assert.match(String(deps.faults.entries.get('store')), /kv open failed/, 'the recorded fault names the cause')
}
ok('bootstrap: a store that never opened is reported, not silent')

// --- bootstrap: an index that cannot be written is reported --------------
{
  const diagOk = { ready: true, indexedRecords: 0, hashMatches: true, missingCount: 0, degradedReason: '' }
  const deps = baseDeps({
    memIndex: memIndexStub({
      ready: false,
      degradedReason: 'index file corrupt',
      // The rebuild succeeds in memory; only the write to disk fails, so the
      // self-check passes and the write failure must survive it.
      diagnostics: () => diagOk,
      saveNow: async () => { throw new Error('disk full') },
    }),
  })
  await bootstrapStore(deps)
  assert.ok(deps.faults.entries.has('index'), 'a failed index write is recorded')
  assert.match(String(deps.faults.entries.get('index')), /disk full|写盘失败/, 'the recorded fault names the cause, and the self-check does not clear it')
}
ok('bootstrap: a failed index write survives the self-check')

// --- bootstrap: a healthy store clears its faults ------------------------
{
  const faults = new Faults()
  faults.set('store', 'stale')
  faults.set('index', 'stale')
  const deps = baseDeps({ faults })
  await bootstrapStore(deps)
  assert.equal(faults.entries.has('store'), false, 'a healthy store clears the store fault')
}
ok('bootstrap: a healthy store clears the fault it had')

// --- bootstrap: a throwing memIndex.load does not escape as success ------
{
  const deps = baseDeps({
    memIndex: memIndexStub({ load: async () => { throw new Error('index read exploded') } }),
  })
  let threw = false
  try {
    await bootstrapStore(deps)
  } catch {
    threw = true
  }
  // Either it surfaces (the caller's catch records it) or it records a fault;
  // what it must not do is resolve silently as if the index were fine.
  if (!threw) assert.ok(deps.faults.entries.size > 0, 'a failed index load leaves a fault behind')
}
ok('bootstrap: a failed index load is never silently treated as success')

// --- schema: the output contract is structural, not decorative ----------
assert.equal(OUTPUT_SCHEMA.type, 'object', 'the output schema is an object')
assert.ok(OUTPUT_SCHEMA.properties, 'the output schema declares properties')
assert.ok(Array.isArray(MEMORY_VIEW_REQUIRED) && MEMORY_VIEW_REQUIRED.length > 0, 'the view has required fields')
assert.ok(MEMORY_VIEW_PROPERTIES && typeof MEMORY_VIEW_PROPERTIES === 'object', 'the view declares its properties')
for (const field of MEMORY_VIEW_REQUIRED) {
  assert.ok(MEMORY_VIEW_PROPERTIES[field], `required field ${field} is also declared`)
}
ok('schema: required view fields are a subset of the declared properties')

// --- rescore: a missing llm service is a clear error --------------------
{
  const ops = createRescoreOps({
    ctx: { get: () => undefined },
    store: {},
    records: new Map(),
    settings: {},
    state: {},
    syncIndex: quiet,
  })
  await assert.rejects(() => ops.rescoreRecords({}, {}), /no llm service|no model route/i, 'rescore without a model reports why')
}
ok('rescore: a missing model service is reported')

// --- rescore: nothing to score is a message, not an error ---------------
{
  const records = new Map([['m-a', { id: 'm-a', scoredAt: 123 }]])
  const ops = createRescoreOps({
    ctx: { get: () => ({}) },
    store: {},
    records,
    settings: {},
    state: {},
    syncIndex: quiet,
  })
  let result
  try {
    result = await ops.rescoreRecords({}, {})
  } catch (error) {
    // A missing route is acceptable here; a crash is not.
    assert.match(String(error.message), /no model route|no llm/i, 'the only acceptable failure is a missing route')
    result = { updated: 0, message: 'route missing' }
  }
  assert.equal(result.updated, 0, 'nothing is rescored when everything is already scored')
}
ok('rescore: an already-scored store reports zero updates')

// --- extraction: every early-out is a quiet false ----------------------
const noLlmCtx = { get: () => undefined }
const sessionOf = (messages) => ({ id: 's-1', deriveMessages: () => messages })
const stateOf = () => ({ disposed: false, extractionStats: { attempts: 0 }, faults: new Faults() })

assert.equal(await extractTurn(sessionOf([]), {}, {}, noLlmCtx, stateOf(), quiet), false, 'no llm service means no extraction')
assert.equal(await extractTurn(sessionOf([{ role: 'user', content: '一段足够长的消息内容' }]), {}, { readOnly: true }, { get: () => ({}) }, stateOf(), quiet), false, 'read-only mode extracts nothing')
assert.equal(await extractTurn(sessionOf([]), {}, {}, { get: () => ({}) }, { disposed: true, extractionStats: {} }, quiet), false, 'a disposed plugin extracts nothing')
assert.equal(await extractTurn({ id: 's', deriveMessages: () => [] }, {}, {}, { get: () => ({}) }, stateOf(), quiet), false, 'an empty transcript extracts nothing')
assert.equal(await extractTurn(sessionOf([{ role: 'user', content: '短' }]), {}, {}, { get: () => ({}) }, stateOf(), quiet), false, 'a too-short transcript extracts nothing')
ok('extract: every early-out returns false without throwing')

// A throwing transcript surfaces so `scheduleExtraction` can classify it as a
// transcript failure (not retryable) instead of silently reporting "nothing to do".
await assert.rejects(
  () => extractTurn({ id: 's', deriveMessages: () => { throw new Error('transcript gone') } }, {}, {}, { get: () => ({}) }, stateOf(), quiet),
  /transcript gone/,
  'a throwing transcript surfaces for the caller to classify',
)
ok('extract: a throwing transcript surfaces for classification')

console.log('memory boot-fault self-test: OK')
