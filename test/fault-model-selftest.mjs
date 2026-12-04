/**
 * Auxiliary-model fault injection.
 *
 * Extraction and rescoring depend on a model that can be slow, can be aborted,
 * can refuse the thinking-off override, and can answer with something that is
 * not the JSON we asked for. The parsers must reject rather than guess, the call
 * wrapper must distinguish a timeout from an external abort, and a save path must
 * never turn a bad candidate into a half-written record.
 */
import assert from 'node:assert/strict'
import { parseCandidates, parseScores, buildExtractionPrompt } from '../lib/prompts.js'
import { callModel } from '../lib/model-call.js'
import { saveExtracted } from '../lib/extract-save.js'

const ok = (name) => console.log(`  ok   ${name}`)

// --- parsers: anything that is not the asked-for JSON yields nothing ---------
assert.deepEqual(parseCandidates(null), [], 'null is not a candidate list')
assert.deepEqual(parseCandidates(''), [], 'an empty answer is not a candidate list')
assert.deepEqual(parseCandidates('no json here at all'), [], 'prose without a list yields nothing')
assert.deepEqual(parseCandidates('[{"title": "t"}'), [], 'a truncated array yields nothing')
assert.deepEqual(parseCandidates('[not json]'), [], 'an unparseable array yields nothing')
assert.deepEqual(parseCandidates('{"a":1}'), [], 'an object without a list yields nothing')
// A fence around the JSON is tolerated, because models add one.
const fenced = parseCandidates('```json\n[{"title":"t","content":"c"}]\n```')
assert.equal(fenced.length, 1, 'a fenced JSON array is still parsed')
ok('parseCandidates rejects malformed answers and tolerates a fence')

// --- scores: one bad item must not poison the batch -------------------------
const scored = parseScores(JSON.stringify([
  { id: 'm-a', importance: 4 },
  { id: 42, importance: 3 },
  { id: 'm-b' },
  { id: 'm-c', importance: Number.POSITIVE_INFINITY },
  { id: 'm-d', importance: 2, expiresAt: null },
]))
assert.deepEqual(scored.map((item) => item.id), ['m-a', 'm-d'], 'only items with a usable id and importance survive')
assert.deepEqual(parseScores('[]'), [], 'an empty score list is empty')
ok('parseScores drops individually broken items')

// --- prompt builder: a hostile store must not break the prompt --------------
assert.equal(typeof buildExtractionPrompt([], [], []), 'string', 'an empty store still builds a prompt')
assert.doesNotThrow(
  () => buildExtractionPrompt([{ role: 'user', content: 'x' }], [{ title: null, content: null, importance: 'high', updatedAt: 'soon' }], []),
  'a record with null title content still builds a prompt',
)
ok('buildExtractionPrompt tolerates a broken existing-records list')

// --- model call: every failure mode is reported, never swallowed ------------
const route = { provider: 'p', model: 'm' }
const streamOf = (chunks) => ({ stream: () => (async function* generate() { for (const chunk of chunks) yield chunk })() })

const text = await callModel(streamOf([{ type: 'text-delta', text: 'ab' }, { type: 'text-delta', text: 'cd' }]), route, 'p', 100, 5_000)
assert.equal(text, 'abcd', 'text deltas are concatenated')

await assert.rejects(
  () => callModel(streamOf([{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]), route, 'p', 100, 5_000),
  /model error/i,
  'a model error finish is thrown, not treated as an empty answer',
)
await assert.rejects(
  () => callModel(streamOf([{ type: 'finish', reason: { kind: 'aborted' } }]), route, 'p', 100, 5_000),
  /aborted/i,
  'an external abort is reported as an abort',
)
await assert.rejects(
  () => callModel({ stream: async function* throwing() { throw new Error('socket closed') } }, route, 'p', 100, 5_000),
  /socket closed/i,
  'a stream that throws propagates the error',
)
ok('callModel reports errors, aborts and stream failures')

// A model that rejects reasoningEffort:'off' is retried without it, and the
// fallback is counted so the operator can see it happened.
const state = { extractControllers: new Set(), extractionStats: { thinkingFallbacks: 0 } }
let attempts = 0
const pickyLlm = {
  stream() {
    attempts += 1
    if (attempts === 1) throw new Error('UNSUPPORTED_REASONING_EFFORT: this model cannot disable thinking')
    return (async function* generate() { yield { type: 'text-delta', text: 'retried' } })()
  },
}
const retried = await callModel(pickyLlm, route, 'p', 100, 5_000, state)
assert.equal(retried, 'retried', 'the call succeeds on the retry without thinking-off')
assert.equal(attempts, 2, 'exactly one retry happened')
assert.equal(state.extractionStats.thinkingFallbacks, 1, 'the fallback is counted')
assert.equal(state.extractControllers.size, 0, 'the controller is released even after a retry')
ok('a thinking-off refusal falls back once and the controller is released')

// --- extraction save: a broken candidate must not reach the store -----------
const store = { records: new Map(), forgottenTopics: new Map() }
let saved = 0
const saveMemory = async () => { saved += 1; return { count: 1, memories: [{ id: 'm-x' }] } }

await assert.doesNotReject(
  () => saveExtracted({ sessionId: 's' }, { title: 't', content: 'a normal extracted note' }, store, saveMemory),
  'a normal candidate saves',
)
assert.equal(saved, 1, 'the save callback ran once')
for (const broken of [null, undefined, {}, { title: '', content: '' }, { title: 'x' }, { content: 'y' }]) {
  await assert.doesNotReject(
    () => saveExtracted({ sessionId: 's' }, broken, store, saveMemory),
    `a candidate shaped ${JSON.stringify(broken)} is refused without throwing`,
  )
}
ok('saveExtracted refuses malformed candidates without crashing')

// A failing save inside extraction is reported, not swallowed silently into a
// phantom success.
await assert.rejects(
  () => saveExtracted({ sessionId: 's' }, { title: 't', content: 'a normal extracted note' }, store, async () => { throw new Error('store down') }),
  /store down/i,
  'a failing save inside extraction surfaces',
)
ok('saveExtracted surfaces a failing save')

console.log('memory model-fault self-test: OK')
