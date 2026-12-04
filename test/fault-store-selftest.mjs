/**
 * Turn-loop, prompt-block and counter fault injection.
 *
 * These sit directly on the request path: a throw here loses the whole turn's
 * memory block or, worse, the whole answer. Every failure must be recorded and
 * degraded, never propagated — and an empty result must stay a legitimate one.
 */
import assert from 'node:assert/strict'
import { createTurnLoop } from '../lib/turn-loop.js'
import { createPromptInjection } from '../lib/prompt-injection.js'
import { createInjectionCounter } from '../lib/injection-counter.js'
import { noteInjection, takeInjectionBatch, applyInjectionBatch } from '../lib/inject-count.js'
import { buildToolParameters, buildAdminToolParameters, CORE_ACTIONS, ADMIN_ACTIONS } from '../lib/tool-schema.js'
import { Faults, errorText } from '../lib/faults.js'

const quiet = () => {}
const rec = (id, extra = {}) => ({
  id, title: `title ${id}`, content: `body of ${id} about 柏拉图 与 存在`,
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, tags: [], importance: 3, ...extra,
})
const settings = {
  dynamicMaxRecords: 3, dynamicCooldownTurns: 0, dynamicAdmission: true,
  residentCategories: ['身份锚点', '用户偏好'],
}
const sessionOf = (messages) => ({ id: 's-1', deriveMessages: () => messages })

const ok = (name) => console.log(`  ok   ${name}`)

// --- turn loop: an index that throws degrades the block, not the turn --------
{
  const faults = new Faults()
  const records = new Map([['m-a', rec('m-a')]])
  const loop = createTurnLoop({
    memIndex: { ready: true, search: () => { throw new Error('index file corrupt') } },
    records,
    settings,
    faults,
    debugLog: quiet,
    onCompletedTurn: quiet,
  })
  assert.deepEqual(loop.dynamicIds(), [], 'no refresh yet means no cards')
  assert.doesNotThrow(() => loop.refresh(sessionOf([{ role: 'user', content: '接着读柏拉图吧，上次说到存在' }]), '接着读柏拉图吧'), 'a throwing index does not escape refresh')
  assert.ok(faults.entries.has('dynamic'), 'the failure is recorded where the digest can report it')
  assert.deepEqual(loop.dynamicIds(), [], 'a failed refresh leaves the cards empty, not stale')
}
ok('turn loop: a throwing index is recorded and degrades to no cards')

// --- turn loop: an unready index and a throwing transcript ------------------
{
  const faults = new Faults()
  const unready = createTurnLoop({
    memIndex: { ready: false, search: () => { throw new Error('must not be called') } },
    records: new Map(),
    settings,
    faults,
    debugLog: quiet,
    onCompletedTurn: quiet,
  })
  assert.doesNotThrow(() => unready.refresh(sessionOf([]), '随便说点什么内容'), 'an unready index is a quiet no-op')
  assert.equal(faults.entries.has('dynamic'), false, 'an unready index is not an error')

  const throwingSession = { id: 's-bad', deriveMessages: () => { throw new Error('transcript gone') } }
  const loop = createTurnLoop({
    memIndex: { ready: true, search: () => [] },
    records: new Map(),
    settings,
    faults,
    debugLog: quiet,
    onCompletedTurn: quiet,
  })
  assert.doesNotThrow(() => loop.refresh(throwingSession, '这条消息本身是正常的，长度够'), 'a broken transcript does not escape refresh')
  assert.ok(faults.entries.has('dynamic'), 'the transcript failure is recorded')
}
ok('turn loop: unready index is silent, broken transcript is recorded')

// --- turn loop: a real admission still works and marks the turn ------------
{
  const faults = new Faults()
  const records = new Map([['m-a', rec('m-a')]])
  const loop = createTurnLoop({
    memIndex: { ready: true, search: () => ['m-a'] },
    records,
    settings,
    faults,
    debugLog: quiet,
    onCompletedTurn: quiet,
  })
  loop.refresh(sessionOf([{ role: 'user', content: '接着读柏拉图吧，上次说到存在' }]), '接着读柏拉图吧，上次说到存在')
  assert.deepEqual(loop.dynamicIds(), ['m-a'], 'a healthy path still admits the card')
  assert.equal(faults.entries.has('dynamic'), false, 'a healthy path clears the fault')
}
ok('turn loop: the healthy path still admits and clears the fault')

// --- prompt block: a digest that cannot be built degrades to the fault line --
{
  const faults = new Faults()
  faults.set('dynamic', '动态召回失败：index corrupt')
  const brokenRecords = {
    size: 1,
    values: () => { throw new Error('records exploded') },
    get: () => undefined,
  }
  const injection = createPromptInjection({
    store: { digestVersion: 1 },
    records: brokenRecords,
    settings,
    faults,
    debugLog: quiet,
    dynamicIds: () => [],
    onShown: quiet,
  })
  let text = ''
  assert.doesNotThrow(() => { text = injection.text() }, 'a broken digest does not break the request')
  assert.equal(typeof text, 'string', 'the block is still a string')
  assert.ok(faults.entries.has('digest'), 'the digest failure is recorded')
}
ok('prompt block: a broken digest degrades to a visible fault line')

// --- prompt block: the resident half is rebuilt only when it changed --------
{
  const faults = new Faults()
  let builds = 0
  const records = new Map([['m-a', rec('m-a')]])
  const countingRecords = {
    size: records.size,
    values: () => { builds += 1; return records.values() },
    get: (id) => records.get(id),
  }
  const injection = createPromptInjection({
    store: { digestVersion: 1 },
    records: countingRecords,
    settings,
    faults,
    debugLog: quiet,
    dynamicIds: () => [],
    onShown: quiet,
  })
  injection.text()
  const afterFirst = builds
  injection.text()
  assert.equal(builds, afterFirst, 'an unchanged digest version does not rebuild the resident half')
}
ok('prompt block: the resident cache is version-keyed')

// --- counters: an unwritable store is reported, not thrown ------------------
{
  const errors = []
  const counter = createInjectionCounter({
    store: {
      async mutate() { throw new Error('store down') },
    },
    onWriteError: (error) => errors.push(error),
    flushMs: 5,
  })
  assert.doesNotThrow(() => counter.noteShown(['m-a']), 'noting a card does not throw')
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(errors.length > 0, 'the write error reaches the caller through onWriteError')
  assert.ok(counter.blocked(), 'the counter blocks further writes after a failure')
  assert.ok(counter.pendingCount() >= 1, 'the failed delta is kept for a later attempt')
}
ok('injection counter: a failed flush is reported through onWriteError')

// --- inject-count: bad shapes are ignored ----------------------------------
assert.equal(noteInjection(null, ['m-a'], 1), 0, 'a null pending map accepts nothing')
assert.equal(noteInjection(new Map(), 'm-a', 1), 0, 'a non-array id list accepts nothing')
const pending = new Map()
assert.equal(noteInjection(pending, ['m-a', 'm-b'], 1), 2, 'valid ids are accepted')
assert.equal(noteInjection(pending, ['m-a'], 2), 1, 'the same id accumulates')
assert.deepEqual(takeInjectionBatch(null), [], 'draining a null map yields nothing')
const batch = takeInjectionBatch(pending)
assert.equal(batch.length, 2, 'the batch holds both ids')
assert.equal(pending.size, 0, 'draining empties the map')
assert.deepEqual(applyInjectionBatch(null), [], 'applying a null batch yields nothing')
assert.equal(applyInjectionBatch([['m-a', { count: 1 }], [42, { count: 1 }], ['m-b', { count: 0 }]]).length, 1, 'only well-formed positive deltas apply')
ok('inject-count tolerates null maps, wrong types and empty deltas')

// --- tool schema: an empty or hostile category list still builds -----------
assert.doesNotThrow(() => buildToolParameters([]), 'an empty category list still builds a schema')
assert.doesNotThrow(() => buildAdminToolParameters([]), 'an empty admin category list still builds')
const params = buildToolParameters(['项目事实', '阅读记录'])
const actions = params.properties?.action?.enum ?? []
assert.deepEqual([...actions].sort(), [...CORE_ACTIONS].sort(), 'the core action enum is exactly CORE_ACTIONS')
const adminParams = buildAdminToolParameters(['项目事实'])
assert.deepEqual([...(adminParams.properties?.action?.enum ?? [])].sort(), [...ADMIN_ACTIONS].sort(), 'the admin enum is exactly ADMIN_ACTIONS')
assert.equal(params.additionalProperties, false, 'the schema forbids unknown properties')
assert.equal(adminParams.additionalProperties, false, 'the admin schema forbids unknown properties')
ok('tool schema: enums stay exact and an empty category list is safe')

// --- faults: the surface itself -------------------------------------------
{
  const faults = new Faults()
  assert.equal(faults.summary(), '', 'a clean fault list summarises to nothing')
  faults.set('dynamic', 'a')
  faults.set('digest', 'b')
  assert.equal(faults.summary(), 'dynamic, digest', 'the summary lists the broken subsystems by key')
  assert.deepEqual(faults.list(), ['a', 'b'], 'the list carries the human-readable text')
  faults.clear('dynamic')
  assert.ok(!faults.entries.has('dynamic'), 'clear removes one entry')
  assert.equal(faults.entries.size, 1, 'the other entry survives')
  faults.clear('digest')
  assert.equal(faults.entries.size, 0, 'clearing each key empties the map')
  assert.equal(errorText(new Error('x')), 'x', 'an Error reports its message')
  assert.equal(errorText('plain'), 'plain', 'a non-Error stringifies')
  assert.equal(errorText(null), 'null', 'null stringifies rather than throwing')
}
ok('faults: set, clear, summary and errorText behave')

console.log('memory store-fault self-test: OK')
