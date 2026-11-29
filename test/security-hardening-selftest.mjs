/**
 * Security-hardening self-test — regressions for the release-review findings.
 *
 * Pins: the shutdown counter flush, safe inverted-index keys, sentinel stripping,
 * debug-log redaction, profile-only secret gate, read-only mode, merge write
 * gates, snapshot restore confinement, and relation links after auto-merge.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { apply } from '../index.js'
import { MemoryIndex } from '../lib/search.js'
import { categoryCounts } from '../lib/graph.js'
import { stripInjectedDigest } from '../lib/admission.js'
import { redactSecrets } from '../lib/gates.js'
import { createSnapshot, restoreSnapshot } from '../lib/snapshot.js'
import { findSessionFile, readSessionEvents } from '../lib/session-transcript.js'

const CUTOFF = 1795219200000
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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

function record(overrides = {}) {
  return {
    id: overrides.id ?? 'm-' + Math.random().toString(16).slice(2, 10),
    title: overrides.title ?? '测试记忆',
    content: overrides.content ?? '这是一条足够长、可用于验证索引与注入行为的测试记忆正文，包含完整的句子。',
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
    lastInjectedAt: null,
    evidence: [],
    createdAt: CUTOFF - 1000,
    updatedAt: CUTOFF - 1000,
    relatedTo: overrides.relatedTo ?? [],
  }
}

function boot({ config, initial = [], hooks = {} } = {}) {
  const tables = {
    memories: new Map(initial.map((item) => [item.id, item])),
    archive_log: new Map(),
    write_log: new Map(),
    forgotten: new Map(),
  }
  const writes = []
  const tools = new Map()
  const cleanups = []
  const registered = { section: null, context: null }
  let closed = false
  const unit = {
    async loadAll() {
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) {
      writes.push({ table, key, afterClose: closed })
      if (hooks.delay) await hooks.delay(table)
      tables[table].set(key, value)
    },
    async deleteRecord(table, key) {
      if (hooks.failDelete?.table === table) {
        hooks.failDelete = null
        throw Object.assign(new Error('injected delete failure'), { code: 'EIO' })
      }
      tables[table].delete(key)
    },
    async setGlobal() {},
    async close() { closed = true; hooks.onClose?.() },
  }
  apply({
    storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
    get: () => undefined,
    effect: (cb) => { const off = cb(); if (typeof off === 'function') cleanups.push(off) },
    on: () => () => {},
    systemPrompt: {
      section: (value) => { registered.section = value; return () => {} },
      context: (value) => { registered.context = value; return () => {} },
    },
    tools: { register: (def) => { tools.set(def.name, def); return () => {} } },
  }, config, hooks.deps)
  return { tables, writes, tools, cleanups, registered }
}

const session = {
  id: 'session-hardening',
  header: {},
  deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '这是一条普通的测试用户消息。' }] }],
}
const exec = { agent: { id: 'session-hardening', session } }

// ---------------------------------------------------------------------------
await check('shutdown: every injection-counter delta lands before storage closes', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-shutdown-'))
  const initial = ['a', 'b', 'c'].map((id) => record({
    id, title: `身份锚点 ${id}`, layer: 'self', anchor: true, importance: 5,
  }))
  const app = boot({ initial, hooks: { delay: () => wait(5) } })
  await wait(120)
  app.registered.context.text()
  for (const off of app.cleanups) off()
  await wait(300)
  assert.deepEqual(['a', 'b', 'c'].map((id) => app.tables.memories.get(id).injectCount), [1, 1, 1])
  const counterWrites = app.writes.filter((entry) => entry.table === 'memories')
  assert.equal(counterWrites.length, 3)
  assert.ok(counterWrites.every((entry) => !entry.afterClose), 'no counter write may race with close()')
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

await check('index: user tags cannot pollute Object.prototype', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-memory-tags-'))
  const index = new MemoryIndex(join(home, 'index'))
  index._addToIndex('m-x', { tags: ['__proto__'], title: 't', content: 'content' })
  assert.equal(Object.getPrototypeOf(index.tagIndex), null)
  assert.ok(Object.prototype.hasOwnProperty.call(index.tagIndex, '__proto__'))
  const counts = categoryCounts(
    new Map([['m-y', record({ id: 'm-y', tags: ['用户偏好/__proto__'] })]]),
    ['用户偏好'],
  )
  assert.equal(Object.prototype.active, undefined)
  assert.ok(counts['用户偏好'].sub['__proto__'])
  await rm(home, { recursive: true, force: true })
})

await check('digest: a fake end sentinel inside a card cannot leak the injected block', async () => {
  const polluted = '用户原文\n<!-- dsh-memory:begin -->\n## Recalled memories (showing 1 of 1 active)\n'
    + '- [m-1] card <!-- dsh-memory:end -->\n- [m-2] leaked card\n<!-- dsh-memory:end -->\n尾巴'
  const stripped = stripInjectedDigest(polluted)
  assert.ok(stripped.includes('用户原文'))
  assert.ok(!stripped.includes('leaked'), `injected block survived: ${stripped}`)
  assert.ok(!stripped.includes('dsh-memory'))
  assert.equal(stripInjectedDigest('帮我看看\n## Recalled memories (showing 1 of 1 active)\n- [m-x] 内容'), '帮我看看')
})

await check('logging: secret-looking user text is redacted before it reaches the log', async () => {
  assert.equal(redactSecrets('password: hunter2 是密码'), '[redacted] 是密码')
  assert.equal(redactSecrets('普通消息没有密钥'), '普通消息没有密钥')
})

await check('gates: a per-call allowSensitive flag cannot bypass the secret gate', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-allow-'))
  const app = boot()
  await wait(100)
  const secret = 'password: hunter2 这条内容不应被手动写入记忆库。'
  const rejected = await app.tools.get('memory').execute({ action: 'save', title: '密钥测试', content: secret, allowSensitive: true }, exec)
  assert.match(rejected.message, /secret/i)
  // The refusal must point at the only switch that actually works.
  assert.match(rejected.message, /profile-level/)
  assert.doesNotMatch(rejected.message, /pass allowSensitive,/)
  assert.equal(app.tables.memories.size, 0)
  const allowed = boot({ config: { allowSensitive: true } })
  await wait(100)
  const saved = await allowed.tools.get('memory').execute({ action: 'save', title: '密钥测试', content: secret }, exec)
  assert.match(saved.message, /Saved/)
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

await check('read-only: no storage writes, no export, no baseline', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-readonly-'))
  const app = boot({ config: { readOnly: true }, initial: [record({ id: 'm-ro0001', title: '只读测试' })] })
  await wait(100)
  assert.equal(app.writes.filter((entry) => entry.table === 'write_log').length, 0, 'startup must not write a baseline')
  const before = app.writes.length
  await app.tools.get('memory').execute({ action: 'search', query: '只读' }, exec)
  assert.equal(app.writes.length, before, 'search must not bump usage counters')
  await assert.rejects(() => app.tools.get('memory_admin').execute({ action: 'export' }, exec), /read-only/)
  assert.deepEqual(
    await readdir(process.env.DSH_HOME),
    [],
    'read-only mode must not write the index, a log, or any other file',
  )
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

await check('merge: a content override still passes the write gates', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-merge-gate-'))
  const initial = [
    record({ id: 'm-aaaa1111', title: '合并甲', content: '第一条用于验证合并闸门的正常记忆内容，长度足够通过检查。' }),
    record({ id: 'm-bbbb2222', title: '合并乙', content: '第二条用于验证合并闸门的正常记忆内容，长度足够通过检查。' }),
  ]
  const app = boot({
    initial,
    hooks: {
      deps: {
        createSnapshot: async () => ({ name: '20260101-000000-abcdef01', tables: { memories: 2 }, files: 1 }),
      },
    },
  })
  await wait(100)
  await assert.rejects(
    () => app.tools.get('memory_admin').execute({
      action: 'merge', ids: ['m-aaaa1111', 'm-bbbb2222'], confirm: true,
      content: 'password: hunter2 这是合并覆盖内容，不应落盘。',
    }, exec),
    /secret/,
  )
  assert.equal(app.tables.memories.size, 2, 'a rejected merge must not touch either record')
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

await check('snapshot: restore target must stay inside DSH_HOME', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-memory-restore-'))
  process.env.DSH_HOME = home
  const snap = await createSnapshot('target-test')
  await assert.rejects(
    () => restoreSnapshot(snap.name, join(tmpdir(), 'dsh-memory-outside-target')),
    /inside \$DSH_HOME/,
  )
  await assert.rejects(
    () => restoreSnapshot(snap.name, join(home, 'storages', 'memory')),
    /live memory store/,
  )
  const restored = await restoreSnapshot(snap.name, join(home, 'restored'))
  assert.ok(Number.isFinite(restored.restored))
  assert.deepEqual(restored.failed, [], 'a clean restore reports no failed tables')
  await rm(home, { recursive: true, force: true })
})

await check('auto-merge: a failed snapshot skips the merge, not the save', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-merge-snap-'))
  const content = '这条记忆用于验证自动合并的快照闸门失败时，已完成的保存仍然成功返回。'
  const app = boot({
    initial: [record({ id: 'm-snap0001', title: '原记录', content })],
    hooks: {
      deps: {
        createSnapshot: async () => { throw new Error('snapshot disk full') },
      },
    },
  })
  await wait(100)
  const saved = await app.tools.get('memory').execute({ action: 'save', title: '另一个标题', content }, exec)
  assert.match(saved.message, /Saved/)
  assert.equal(app.tables.memories.size, 2, 'the merge was skipped, leaving both records')
  await wait(700)
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

await check('auto-merge: a partial failure names the recovery snapshot on the next call', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-partial-'))
  const content = '这条记忆用于验证自动合并中途失败后，已提交的保存仍然成功，并且后续调用会同时报告存储状态未知与恢复快照名。'
  const app = boot({
    initial: [record({ id: 'm-part0001', title: '原记录', content })],
    hooks: {
      deps: { createSnapshot: async () => ({ name: '20260101-000000-abcdef03', tables: { memories: 1 }, files: 1 }) },
      failDelete: { table: 'memories' },
    },
  })
  await wait(120)
  const saved = await app.tools.get('memory').execute({ action: 'save', title: '新记录', content }, exec)
  assert.match(saved.message, /Saved/, 'the already-committed save must still succeed')
  let message = ''
  try {
    await app.tools.get('memory').execute({ action: 'list' }, exec)
  } catch (error) {
    message = error.message
  }
  assert.match(message, /state is unknown/)
  assert.match(message, /recovery snapshot: 20260101-000000-abcdef03/, `expected the snapshot name, got: ${message}`)
  await wait(700)
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

await check('transcript: replay ids cannot escape the sessions directory', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-memory-transcript-'))
  process.env.DSH_HOME = home
  const id = '05b023d7-24e7-44f0-81c3-1e066ef28db4'
  const dir = join(home, 'sessions', 'workspace', `session-${id}`)
  await mkdir(dir, { recursive: true })
  const header = JSON.stringify({ type: 'session', header: { version: 4 } })
  const event = JSON.stringify({
    type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${header}\n${event}\n`)))
  const read = await readSessionEvents(id)
  assert.equal(read.ok, true, read.reason ?? '')
  assert.equal(read.events.length, 1)
  assert.equal(findSessionFile('../../outside'), null, 'a traversal id must not resolve to a file')
  const escaped = await readSessionEvents('../../outside')
  assert.equal(escaped.ok, false, 'a traversal id must be refused, not read')
  await rm(home, { recursive: true, force: true })
})

await check('links: auto-merge keeps both sides of a relation', async () => {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-memory-links-'))
  const content = '这条记忆描述一个会与后续相似内容自动合并的长期事实，足够长以通过写入闸门。'
  const initial = [
    record({ id: 'm-rel0001', title: '关联甲' }),
    record({ id: 'm-rel0002', title: '关联乙' }),
    record({ id: 'm-tgt0001', title: '合并目标', content, relatedTo: ['m-rel0001'] }),
  ]
  const app = boot({ initial })
  await wait(100)
  const saved = await app.tools.get('memory').execute({
    action: 'save', title: '另一标题', content, relatedTo: ['m-rel0002'],
  }, exec)
  assert.match(saved.message, /Saved/)
  const merged = app.tables.memories.get(saved.memories[0].id)
  assert.deepEqual(
    [...merged.relatedTo].sort(), ['m-rel0001', 'm-rel0002'],
    'the merged record must keep both the old and the new link',
  )
  // The index save is debounced; let it land before removing the scratch home.
  await wait(700)
  await rm(process.env.DSH_HOME, { recursive: true, force: true })
})

const failed = results.filter((item) => !item.ok)
console.log(`\nsecurity hardening self-test: ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
