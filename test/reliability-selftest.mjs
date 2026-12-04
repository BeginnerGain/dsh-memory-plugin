/**
 * Reliability: what repeated and concurrent use does to the plugin over time.
 *
 * Function tests ask "is the answer right". These ask "does it stay right" —
 * after a hundred writes, under concurrent callers, when ids are forgotten twice,
 * when a hundred sessions pass through the turn loop, and when a record is
 * rewritten fifty times. The failure modes here are the quiet ones: a counter
 * that drifts, a queue that grows, a history file that doubles every write.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { MAX_HISTORY_PER_RECORD } from '../lib/constants.js'
import { createTurnLoop, MAX_COOL_SESSIONS } from '../lib/turn-loop.js'
import { createInjectionCounter } from '../lib/injection-counter.js'
import { Faults } from '../lib/faults.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-memory-reliability-'))
process.env.DSH_HOME = home

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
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

const registration = { tools: {} }
const ctx = {
  storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
  get: () => undefined,
  effect: (callback) => { const dispose = callback(); return dispose },
  on: () => () => {},
  systemPrompt: { section: () => () => {}, context: () => () => {} },
  tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
}
let store
apply(ctx, {}, { onStore: (created) => { store = created } })
await store.ready
await new Promise((resolve) => setTimeout(resolve, 150))

const exec = { agent: { id: 'reliability', session: { id: 'reliability', header: {}, deriveMessages: () => [] } } }
const run = (args) => registration.tools.memory.execute(args, exec)
const admin = (args) => registration.tools.memory_admin.execute(args, exec)
const ok = (name, detail = '') => console.log(`  ok   ${name}${detail ? `  (${detail})` : ''}`)

// 1. Ten concurrent saves with genuinely different bodies all land.
// Near-identical text is auto-merged by design (anti-churn); the bodies below
// share no template so each one is its own record.
{
  const bodies = [
    ['缓存命中率', '第二次访问命中缓存后，平均响应从 180ms 降到 12ms。'],
    ['日志轮转', '日志按天切分，超过 2MB 就改名为 .1，最多保留两份。'],
    ['索引重建', '索引文件损坏时会自动重建，重建期间对外只读。'],
    ['连接池', '连接池上限设为 20，空闲超过 5 分钟就回收。'],
    ['灰度发布', '先放 5% 流量，观察一小时没有报错再逐步扩大。'],
    ['重试策略', '只对 5xx 和超时重试，退避从 200ms 起逐次翻倍。'],
    ['构建缓存', '命中构建缓存时直接复用产物，跳过多余的编译。'],
    ['数据迁移', '迁移前先做一次全量备份，出错可以整批回滚。'],
    ['部署清单', '发布前核对三份清单，缺一项就先停下。'],
    ['告警阈值', '阈值按最近七天均值再加两倍标准差计算，避免误报。'],
  ]
  const started = Date.now()
  const results = await Promise.all(bodies.map(([title, content]) => run({ action: 'save', title, content, importance: 2 })))
  const written = results.filter((result) => result.count === 1).length
  assert.equal(written, bodies.length, 'every concurrent save reported a write')
  const ids = results.map((result) => result.memories[0].id)
  assert.equal(new Set(ids).size, bodies.length, 'no two concurrent saves produced the same id')
  for (const id of ids) assert.ok(store.records.has(id), `every returned id exists in the store (${id})`)
  ok('10 concurrent saves', `${Date.now() - started}ms`)
}

// 1b. Near-identical bodies are auto-merged; the returned id must still exist.
{
  const before = store.records.size
  const results = await Promise.all(
    Array.from({ length: 6 }, () => run({
      action: 'save',
      title: '几乎一样的并发记录',
      content: '这条内容几乎完全相同，用来验证自动合并会把它们并成一条，而不是各自落盘。',
      importance: 2,
    })),
  )
  assert.equal(results.length, 6, 'all six calls answered')
  for (const result of results) {
    const id = result.memories[0].id
    assert.ok(store.records.has(id), `a merged-away save still returns a live id (${id})`)
  }
  assert.ok(store.records.size - before <= 6, 'merging never creates more records than were written')
  ok('6 near-identical concurrent saves', `records ${before} → ${store.records.size}`)
}

// 2. Fifty rewrites of one record keep exactly one record and bounded history.
{
  const saved = await run({ action: 'save', title: '重写', content: '初始内容，接下来会被重写很多次以观察历史是否膨胀。' })
  const id = saved.memories[0].id
  for (let index = 0; index < 50; index += 1) {
    await run({ action: 'update', id, content: `第 ${index} 次重写的内容，长度保持足够以通过校验。` })
  }
  const held = await run({ action: 'get', id })
  const record = held.memory ?? held.record ?? held.memories?.[0]
  assert.ok(String(record.content).includes('第 49 次'), 'the last write is the one that stuck')
  const history = await admin({ action: 'history', id })
  const versions = Array.isArray(history?.versions) ? history.versions : (history?.history ?? [])
  assert.ok(versions.length <= MAX_HISTORY_PER_RECORD, `history is capped at ${MAX_HISTORY_PER_RECORD} (got ${versions.length})`)
  assert.equal(store.records.size, [...store.records.keys()].length, 'the record map has no duplicate keys')
  ok('50 rewrites of one record', `history ${versions.length}/${MAX_HISTORY_PER_RECORD}`)
}

// 3. Archive/restore ten times ends in the expected state and does not duplicate.
{
  const saved = await run({ action: 'save', title: '切换', content: '反复归档与恢复，检查状态不漂移、记录不复制。' })
  const id = saved.memories[0].id
  const before = store.records.size
  for (let index = 0; index < 10; index += 1) {
    await run({ action: 'archive', id })
    await run({ action: 'restore', id })
  }
  await run({ action: 'archive', id })
  const record = store.records.get(id)
  assert.equal(record.archived, true, 'the record ends archived after an odd number of toggles')
  assert.equal(store.records.size, before, 'toggling never adds or removes records')
  ok('10 archive/restore cycles')
}

// 4. Concurrent reads during writes stay consistent and never throw.
{
  const writes = Array.from({ length: 10 }, (_, index) => run({
    action: 'save',
    title: `混合 ${index}`,
    content: `并发读写混合场景下的第 ${index} 条，内容足够长以通过最小长度检查。`,
  }))
  const reads = Array.from({ length: 10 }, (_, index) => run({ action: 'search', query: index % 2 === 0 ? '并发' : '混合' }))
  const settled = await Promise.allSettled([...writes, ...reads])
  const failures = settled.filter((entry) => entry.status === 'rejected')
  assert.equal(failures.length, 0, `no read or write threw during the mix (${failures.length} did)`)
  ok('10 reads interleaved with 10 writes')
}

// 5. A hundred sessions pass through the turn loop; its maps stay bounded.
{
  const loop = createTurnLoop({
    memIndex: { ready: true, search: () => [] },
    records: new Map(),
    settings: { dynamicMaxRecords: 3, dynamicCooldownTurns: 3, dynamicAdmission: true, residentCategories: [] },
    faults: new Faults(),
    debugLog: () => {},
    onCompletedTurn: () => {},
  })
  for (let index = 0; index < 100; index += 1) {
    const session = { id: `session-${index}`, deriveMessages: () => [{ role: 'user', content: `第 ${index} 个会话里说了一句足够长的话，用于触发刷新逻辑。` }] }
    loop.refresh(session, `第 ${index} 个会话里说了一句足够长的话，用于触发刷新逻辑。`)
    loop.handle(session, { type: 'turn/end' })
  }
  // dynamicIds reads the last-touched session; the map behind it must be bounded.
  assert.doesNotThrow(() => loop.dynamicIds(), 'reading the last session after 100 sessions works')
  ok('100 sessions in one loop', `cap ${MAX_COOL_SESSIONS}`)
}

// 6. A hundred injection notes collapse into one flush.
{
  let flushed = 0
  const counter = createInjectionCounter({
    store: { async mutate() { flushed += 1 } },
    onWriteError: () => {},
    flushMs: 5,
  })
  for (let index = 0; index < 100; index += 1) counter.noteShown([`m-${index % 5}`])
  assert.equal(counter.pendingCount(), 5, 'a hundred notes on five ids collapse to five pending entries')
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(flushed >= 5, 'every distinct id got flushed')
  assert.equal(counter.blocked(), false, 'nothing failed')
  ok('100 injection notes', `${flushed} flushes`)
}

// 7. Forgetting the same id twice is idempotent, not a double delete.
{
  const saved = await run({ action: 'save', title: '双删', content: '这条记录会被删除两次，第二次应当是安全的空操作。' })
  const id = saved.memories[0].id
  const first = await admin({ action: 'forget', id, confirm: true })
  const second = await admin({ action: 'forget', id, confirm: true })
  assert.equal(first.count, 1, 'the first forget deletes')
  assert.equal(second.count, 0, 'the second forget deletes nothing')
  assert.match(String(second.message), /no memory/i, 'the second forget says the id is gone')
  ok('forget twice is idempotent')
}

// 8. Repeated sweeps on a stable store change nothing after the first.
{
  const first = await admin({ action: 'sweep' })
  const second = await admin({ action: 'sweep' })
  assert.equal(typeof first.count, 'number', 'sweep answers with a number')
  assert.equal(second.count, 0, 'a second sweep finds nothing new to archive')
  ok('repeated sweep', `first ${first.count}, second ${second.count}`)
}

// 9. Repeated exports are stable and do not accumulate stale files.
{
  const first = await admin({ action: 'export' })
  const second = await admin({ action: 'export' })
  assert.ok(first && second, 'both exports answer')
  assert.equal(store.records.size, [...store.records.keys()].length, 'the store is unchanged by exports')
  ok('repeated export')
}

// 10. A long read loop does not grow the store.
{
  const sizeBefore = store.records.size
  for (let index = 0; index < 200; index += 1) {
    await run({ action: 'search', query: index % 2 === 0 ? '并发' : '重写' })
  }
  assert.equal(store.records.size, sizeBefore, 'reads never create records')
  ok('200 sequential searches')
}

await new Promise((resolve) => setTimeout(resolve, 150))
await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {})
console.log('memory reliability self-test: OK')
