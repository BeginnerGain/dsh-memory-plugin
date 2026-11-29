/**
 * Runtime fault-injection self-test: prompt assembly, automatic extraction,
 * transcript replay, the debug log, and snapshots.
 *
 * Each subsystem here has a documented failure mode, and the rule is the same:
 * the subsystem may degrade, but the conversation must not break, the failure
 * must be visible where the model and the user look, and recovery must clear
 * the fault by itself.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { Faults } from '../lib/faults.js'
import { createPromptInjection } from '../lib/prompt-injection.js'
import { createDebugLog } from '../lib/debug-log.js'
import { replayPending, MAX_REPLAY_ATTEMPTS } from '../lib/extract.js'
import { createSnapshot, restoreSnapshot } from '../lib/snapshot.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-runtime-'))
process.env.DSH_HOME = testHome

const results = []
async function check(name, body) {
  try {
    await body()
    results.push({ name, ok: true })
    console.log(`  ok   ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  FAIL ${name}: ${error?.message ?? error}`)
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 1. A corrupted record in memory: the digest must degrade to the fault line,
//    not throw out of the prompt callback.
// ---------------------------------------------------------------------------
{
  const records = new Map()
  // A structural record with corrupt tags is tolerated by the residency check;
  // a record whose field access throws is the real digest failure.
  records.set('m-null-tags', {
    id: 'm-null-tags', title: '标签为 null 的记录', content: '这条记录的 tags 是 null，装配常驻层时应当被当作无标签。',
    tags: null, pinned: false, anchor: false, layer: 'structural', importance: 5,
    review: 'none', archived: false, evidence: [], createdAt: 1, updatedAt: 1,
  })
  const broken = {
    id: 'm-broken', title: '字段访问抛错的记录', content: '这条记录的一个字段读取会抛错，用来模拟损坏的内存对象。',
    tags: [], pinned: false, anchor: false, layer: 'self', importance: 5,
    review: 'none', archived: false, evidence: [], createdAt: 1, updatedAt: 1,
  }
  Object.defineProperty(broken, 'invalidatedAt', {
    get() { throw new Error('corrupt field access') },
    configurable: true,
  })
  records.set('m-broken', broken)
  const store = { digestVersion: 1 }
  const faults = new Faults()
  const logs = []
  const injection = createPromptInjection({
    store, records, settings: {}, faults, debugLog: (text) => logs.push(text), dynamicIds: () => [],
  })
  await check('digest: a corrupt record does not throw out of the prompt callback', async () => {
    const text = injection.text()
    assert.equal(typeof text, 'string')
    assert.ok(text.includes('dsh-memory:begin'), 'the block must still be emitted')
  })
  await check('digest: the failure is reported as a digest fault', async () => {
    assert.ok(faults.keys().includes('digest'), `got ${JSON.stringify(faults.keys())}`)
    assert.match(faults.list().join('\n'), /提示词装配失败/)
  })
  await check('digest: the fault line is inside the sentinels, not left as a seed', async () => {
    const text = injection.text()
    const begin = text.indexOf('<!-- dsh-memory:begin -->')
    const end = text.indexOf('<!-- dsh-memory:end -->')
    const line = text.indexOf('记忆子系统降级')
    assert.ok(line > begin && line < end)
  })
  await check('digest: recovery clears the fault and rebuilds', async () => {
    Object.defineProperty(records.get('m-broken'), 'invalidatedAt', { value: '', writable: true })
    store.digestVersion = 2
    const text = injection.text()
    assert.ok(!faults.keys().includes('digest'), 'a successful rebuild must clear the digest fault')
    assert.ok(!text.includes('记忆子系统降级'))
  })
}

// ---------------------------------------------------------------------------
// 2. An unavailable store: the block must say it is unavailable rather than
//    look like "nothing remembered".
// ---------------------------------------------------------------------------
{
  const store = { digestVersion: 0 }
  const faults = new Faults()
  faults.set('store', '记忆存储初始化失败：backend down')
  const injection = createPromptInjection({
    store, records: new Map(), settings: {}, faults, debugLog: () => {}, dynamicIds: () => [],
  })
  await check('digest: an unavailable store yields an "unavailable" block', async () => {
    const text = injection.text()
    assert.ok(text.includes('unavailable'), text)
    assert.ok(text.includes('store'), 'the fault line names the broken subsystem')
  })
}

// ---------------------------------------------------------------------------
// 3. Automatic extraction fails, is parked for replay, then recovers on the
//    next turn and clears both the fault and the queue entry.
// ---------------------------------------------------------------------------
{
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  let llmMode = 'fail'
  const llm = {
    async *stream() {
      if (llmMode === 'fail') throw new Error('model error: injected stream failure')
      yield { type: 'text-delta', text: '[{"title": "自动提炼成功记录", "content": "这条记录由注入的模型输出返回，用来验证提取成功后的故障清除。", "importance": 3}]' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const unit = {
    async loadAll() {
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) { tables[table].set(key, value) },
    async deleteRecord(table, key) { tables[table].delete(key) },
    async close() {},
  }
  const handlers = {}
  const tools = {}
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
    get: (name) => (name === 'llm' ? llm : undefined),
    effect: (callback) => { callback(); return () => {} },
    on: (name, handler) => { handlers[name] = handler; return () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
  }
  let store
  apply(ctx, undefined, { onStore: (created) => { store = created } })
  await store.ready
  await wait(150)
  const exec = { agent: { id: 'session-extract', session: { id: 'session-extract', header: {}, deriveMessages: () => [] } } }
  const admin = (args) => tools.memory_admin.execute(args, exec)
  const session = {
    id: 'session-extract',
    header: { origin: 'agent' },
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '请记住：项目在每次发布前都要先跑一遍完整的回归测试，包括白名单里的两个端到端用例。' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '好的，我记下了发布前跑完整回归测试这条要求，包括白名单里的两个端到端用例。' }],
        source: { provider: 'fake-provider', model: 'fake-model' },
      },
    ],
  }
  await check('extract: a failing model call is reported as a fault', async () => {
    handlers['session/event'](session, { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } })
    await wait(1200)
    const debug = await admin({ action: 'debug' })
    assert.match(debug.message, /自动提炼失败（model_error）/)
    assert.match(debug.message, /Replay queue: 1 pending/)
    assert.equal(store.records.size, 0, 'a failed extraction must not save anything')
  })
  await check('extract: the failing session is parked with its cause recorded', async () => {
    const debug = await admin({ action: 'debug' })
    assert.match(debug.message, /Failures by cause: model_error=1/)
    const stats = JSON.parse(await readFile(join(testHome, 'storages', 'memory', 'extraction-stats.json'), 'utf8'))
    assert.equal(stats.pending.length, 1)
    assert.equal(stats.pending[0].sessionId, 'session-extract')
  })
  await check('extract: the next successful turn clears the fault and the queue', async () => {
    llmMode = 'ok'
    handlers['session/event'](session, { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    await wait(1200)
    const debug = await admin({ action: 'debug' })
    assert.match(debug.message, /Health: all subsystems ok/)
    assert.match(debug.message, /Replay queue: 0 pending/)
    assert.ok(store.records.size >= 1, 'the successful extraction saved a record')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 4. Replay of a session whose transcript is gone: recorded as a failure,
//    retried, and eventually parked as dead instead of looping forever.
// ---------------------------------------------------------------------------
{
  const stats = { attempts: 0, saved: 0, pending: [], failures: {}, timing: {}, lastError: '' }
  const state = { extractionStats: stats, disposed: false }
  const store = { records: new Map(), forgottenTopics: new Map() }
  const settings = { readOnly: false }
  const ctx = { get: (name) => (name === 'llm' ? { stream: async function* () {} } : undefined) }
  stats.pending.push({ sessionId: 'session-gone', attempts: 0, lastError: '', since: Date.now() })
  await check('replay: a missing transcript is a recorded failure, not a throw', async () => {
    const outcome = await replayPending(ctx, store, settings, state, async () => {})
    assert.deepEqual(outcome, { replayed: 0, failed: 1, dead: 0 })
    assert.equal(stats.pending[0].attempts, 1)
    assert.match(stats.pending[0].lastError, /no transcript file/)
    assert.equal(stats.failures.transcript, 1)
  })
  await check('replay: after the retry budget the session is parked as dead', async () => {
    for (let attempt = stats.pending[0].attempts; attempt < MAX_REPLAY_ATTEMPTS; attempt += 1) {
      await replayPending(ctx, store, settings, state, async () => {})
    }
    assert.equal(stats.pending[0].attempts, MAX_REPLAY_ATTEMPTS)
    const outcome = await replayPending(ctx, store, settings, state, async () => {})
    assert.equal(outcome.dead, 1)
  })
}

// ---------------------------------------------------------------------------
// 5. The debug log: an unwritable path never throws, the ring still answers,
//    duplicate keyed lines are suppressed, and size rotation keeps a `.1`.
// ---------------------------------------------------------------------------
{
  const dirAsFile = join(testHome, 'log-dir')
  await mkdir(dirAsFile, { recursive: true })
  await check('log: an unwritable log path never throws and keeps the in-memory ring', async () => {
    const log = createDebugLog({ path: dirAsFile }) // a directory, not a file
    log.debugLog('first line', 'k')
    log.debugLog('first line', 'k')
    log.debugLog('second line', 'k')
    assert.equal(log.ring.length, 2, 'the repeated keyed line is suppressed')
    await wait(30)
    assert.ok(log.ring.every((line) => line.includes('[')))
  })
  await check('log: rotation renames an oversized log to .1', async () => {
    const logPath = join(testHome, 'rotating.log')
    await writeFile(logPath, 'x'.repeat(2048), 'utf8')
    createDebugLog({ path: logPath, rotateBytes: 1024 })
    const rotated = await stat(`${logPath}.1`)
    assert.ok(rotated.size >= 2048)
    await assert.rejects(() => stat(logPath), /ENOENT/)
  })
  await check('log: rotation does not fail when no previous .1 exists', async () => {
    const logPath = join(testHome, 'rotating-twice.log')
    await writeFile(logPath, 'y'.repeat(2048), 'utf8')
    createDebugLog({ path: logPath, rotateBytes: 1024 })
    await writeFile(logPath, 'z'.repeat(2048), 'utf8')
    createDebugLog({ path: logPath, rotateBytes: 1024 })
    const rotated = await readFile(`${logPath}.1`, 'utf8')
    assert.ok(rotated.startsWith('zzzz') || rotated.startsWith('zzz'), 'the newest rotation wins')
  })
}

// ---------------------------------------------------------------------------
// 6. Snapshots: a failed snapshot must stop a required (multi-record) action,
//    and restore must refuse to write somewhere dangerous.
// ---------------------------------------------------------------------------
{
  const base = join(testHome, 'snapshot-base')
  await mkdir(base, { recursive: true })
  await check('snapshot: a snapshot is created and listable', async () => {
    const snap = await createSnapshot('fault-test', { base })
    assert.match(snap.name, /^\d{8}-\d{6}-[0-9a-f]{8}$/)
  })
  await check('snapshot: an unwritable base rejects the snapshot', async () => {
    const blocker = join(testHome, 'snapshot-blocker')
    await writeFile(blocker, 'file, not a directory', 'utf8')
    await assert.rejects(() => createSnapshot('fault-test', { base: join(blocker, 'nested') }), /ENOTDIR|EEXIST|EACCES|EPERM/)
  })
  await check('restore: a path-traversal snapshot name is rejected', async () => {
    await assert.rejects(() => restoreSnapshot('../../evil', join(testHome, 'restore-out')), /invalid snapshot name/)
  })
  await check('restore: a relative target is rejected', async () => {
    const snap = await createSnapshot('restore-test', { base })
    await assert.rejects(() => restoreSnapshot(snap.name, 'relative-target', { base }), /absolute path/)
  })
  await check('restore: a non-empty target is rejected', async () => {
    const snap = await createSnapshot('restore-test-2', { base })
    const target = join(testHome, 'restore-nonempty')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'keep.txt'), 'already here', 'utf8')
    await assert.rejects(
      () => restoreSnapshot(snap.name, target, { base }),
      /already exists and is not empty/,
    )
  })
  await check('restore: a missing snapshot is rejected', async () => {
    await assert.rejects(
      () => restoreSnapshot('20260101-000000-deadbeef', join(testHome, 'restore-missing'), { base }),
      /no snapshot named/,
    )
  })
}

const failed = results.filter((item) => !item.ok)
console.log(`\nruntime fault self-test: ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const item of failed) console.error(`- ${item.name}: ${item.error?.stack ?? item.error}`)
  process.exitCode = 1
}
await rm(testHome, { recursive: true, force: true }).catch(() => {})