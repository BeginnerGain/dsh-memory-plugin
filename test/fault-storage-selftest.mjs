/**
 * Storage fault-injection self-test.
 *
 * These tests hold the plugin against the failures a real backend produces:
 * an open that fails on the first attempt, a write that reports an error after
 * it may have reached disk, a delete that fails, concurrent writers through one
 * write chain, a disposed store that is still asked to work, and corrupted
 * on-disk records. Every case must end in one of two ways — the work succeeds,
 * or the failure is reported and the rest of the process keeps running. A hang,
 * a silent wrong answer, or an unhandled rejection is a defect.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-storage-'))
process.env.DSH_HOME = testHome

/**
 * Build one backend unit whose behavior each test can break on purpose.
 * @returns {object} harness.
 */
function createUnit() {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  const calls = []
  let openAttempts = 0
  let openFailuresLeft = 0
  let loadFailuresLeft = 0
  let failPut = null
  let failDelete = null
  const unit = {
    async loadAll() {
      if (loadFailuresLeft > 0) {
        loadFailuresLeft -= 1
        throw Object.assign(new Error('loadAll injected failure'), { code: 'EIO' })
      }
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) {
      calls.push({ type: 'put', table, key })
      if (failPut && failPut.table === table) {
        failPut = null
        // Commit first, then fail: this is the "durability unknown" shape.
        tables[table].set(key, value)
        throw Object.assign(new Error('putRecord injected post-commit failure'), { code: 'EIO' })
      }
      tables[table].set(key, value)
    },
    async deleteRecord(table, key) {
      calls.push({ type: 'delete', table, key })
      if (failDelete && failDelete.table === table) {
        failDelete = null
        tables[table].delete(key)
        throw Object.assign(new Error('deleteRecord injected post-commit failure'), { code: 'EIO' })
      }
      tables[table].delete(key)
    },
    async close() { calls.push({ type: 'close' }) },
  }
  return {
    tables,
    calls,
    unit,
    failOpen(n) { openFailuresLeft = n },
    failLoad(n) { loadFailuresLeft = n },
    failNextPut(table) { failPut = { table } },
    failNextDelete(table) { failDelete = { table } },
    countOpens() { openAttempts += 1; return openAttempts },
    consumeOpenFailure() {
      if (openFailuresLeft <= 0) return false
      openFailuresLeft -= 1
      return true
    },
  }
}

/**
 * Install the plugin against a harness unit.
 * @param {object} harness - unit harness.
 * @param {object} [config] - plugin config.
 * @returns {Promise<{run: Function, store: object, registration: object}>} wired plugin.
 */
async function install(harness, config) {
  const registration = { section: null, context: null, tools: {}, effects: [] }
  const ctx = {
    storage: {
      backend: {
        get: () => ({
          kv: {
            open: async () => {
              harness.countOpens()
              if (harness.consumeOpenFailure()) throw new Error('kv.open injected failure')
              return harness.unit
            },
          },
        }),
      },
    },
    get: () => undefined,
    effect: (callback) => { const dispose = callback(); registration.effects.push(dispose); return dispose },
    on: () => () => {},
    systemPrompt: {
      section: (section) => { registration.section = section; return () => {} },
      context: (context) => { registration.context = context; return () => {} },
    },
    tools: {
      register: (definition) => { registration.tools[definition.name] = definition; return () => {} },
    },
  }
  let store
  apply(ctx, config, { onStore: (created) => { store = created } })
  await store.ready
  // baseline write + index self-check run after ready; give them a turn.
  await new Promise((resolve) => setTimeout(resolve, 150))
  const exec = { agent: { id: 'session-fault-storage', session: { id: 'session-fault-storage', header: {}, deriveMessages: () => [] } } }
  const run = (args) => registration.tools.memory.execute(args, exec)
  const admin = (args) => registration.tools.memory_admin.execute(args, exec)
  return { run, admin, store, registration }
}

const results = []
const pass = (name) => { results.push({ name, ok: true }); console.log(`  ok   ${name}`) }
const fail = (name, error) => { results.push({ name, ok: false, error }); console.log(`  FAIL ${name}: ${error?.message ?? error}`) }

async function check(name, body) {
  try {
    await body()
    pass(name)
  } catch (error) {
    fail(name, error)
  }
}

// ---------------------------------------------------------------------------
// 1. The first open attempt fails; the retry loop is supposed to survive it.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  harness.failOpen(1)
  const { run, store } = await install(harness)
  await check('open: first kv.open failure is retried, store becomes usable', async () => {
    assert.ok(harness.countOpens() >= 2, 'open must be attempted more than once')
    assert.equal(store.unknownState, '', 'a recovered open must not poison the store')
    const saved = await run({ action: 'save', title: 'open 重试后仍可写', content: '第一次打开失败，第二次成功，随后写入应当正常落盘。', importance: 3 })
    assert.equal(saved.count, 1)
    assert.ok(harness.tables.memories.has(saved.memories[0].id), 'record reached the backend')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 2. loadAll fails once: same retry path, different failing call.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  harness.failLoad(1)
  const { run } = await install(harness)
  await check('open: first loadAll failure is retried, store becomes usable', async () => {
    const saved = await run({ action: 'save', title: 'loadAll 重试后仍可写', content: '第一次读取全量失败，第二次成功，随后写入应当正常落盘。', importance: 3 })
    assert.equal(saved.count, 1)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 3. A write that fails after commit: the record must not be published, the
//    store must be poisoned, and every later call must fail loudly — no
//    speculative in-memory value, no silent continued writing.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const { run, admin, store } = await install(harness)
  await run({ action: 'save', title: '故障前已有记录', content: '这条记录在注入故障之前写入，故障之后应当仍然存在。', importance: 3 })
  harness.failNextPut('memories')
  await check('write: a post-commit failure rejects the save', async () => {
    await assert.rejects(
      () => run({ action: 'save', title: '结果不确定的写入', content: '这次写入在落盘之后报错，结果不确定，不能发布到内存。', importance: 3 }),
      /post-commit failure/,
    )
  })
  await check('write: the uncertain record is not published in memory', async () => {
    const ids = [...store.records.values()].map((record) => record.title)
    assert.ok(!ids.includes('结果不确定的写入'), 'uncertain write must not appear in records')
  })
  await check('write: the store reports unknown state', async () => {
    assert.match(store.unknownState, /post-commit failure/)
  })
  await check('write: later writes are rejected until restart', async () => {
    await assert.rejects(
      () => run({ action: 'save', title: '第二次写入', content: '存储状态未知时不应继续写入任何记录内容。', importance: 3 }),
      /state is unknown/,
    )
  })
  await check('write: reads are rejected too while state is unknown', async () => {
    await assert.rejects(() => run({ action: 'list' }), /state is unknown/)
  })
  await check('write: debug names the unknown state and the cause', async () => {
    await assert.rejects(() => admin({ action: 'debug' }), /state is unknown/)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 4. A delete that fails after commit: the record must stay published (we do
//    not know whether it left the disk) and the store must be poisoned.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const { run, admin, store } = await install(harness)
  const saved = await run({ action: 'save', title: '删除故障记录', content: '这条记录用于验证删除失败后的行为，内存中应保留它。', importance: 3 })
  const id = saved.memories[0].id
  harness.failNextDelete('memories')
  await check('delete: a post-commit failure rejects the forget action', async () => {
    await assert.rejects(
      () => admin({ action: 'forget', id, confirm: true, block: false }),
      /post-commit failure/,
    )
  })
  await check('delete: the record stays in memory after an uncertain delete', async () => {
    assert.ok(store.records.has(id), 'record must not vanish from memory when the delete is uncertain')
  })
  await check('delete: the store is poisoned afterwards', async () => {
    assert.match(store.unknownState, /post-commit failure/)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 5. Concurrent writers through one write chain: no lost record, no cross-talk.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const { run, store } = await install(harness)
  await check('concurrency: 20 simultaneous saves all land durably', async () => {
    const bodies = [
      '部署流程分成三轮：先构建产物并校验哈希，再按批次灰度发布，最后回收旧实例。',
      '测试覆盖率统计使用 c8，报告阈值设在百分之八十，低于阈值的模块会让流水线失败。',
      '文档站用静态生成器构建，导航结构来自目录树，链接检查在每次提交时运行。',
      '构建缓存按依赖锁文件的内容哈希分桶，命中缓存时跳过一次编译循环。',
      '监控看板展示请求延迟分位数和错误率，告警规则由值班表轮转推送。',
      '数据库迁移脚本按版本号顺序执行，每一版都带有对应的回滚语句。',
      '日志采集使用结构化字段，检索面板按服务名和追踪编号过滤。',
      '镜像仓库保留最近三十个标签，更早的标签由定时任务清理。',
      '配置中心把环境变量与密钥分开存放，密钥只在启动时注入进程。',
      '本地代理转发开发域名，证书由内置工具签发并在信任库登记。',
      '打包产物体积超过预算时构建会打印差异报告，供前端团队排查。',
      '任务队列按优先级分三层，长耗时作业走独立的工作进程池。',
      '数据导出为分片文件，每片压缩后上传，清单文件记录校验和。',
      '接口变更需要先写兼容层，旧版本在迁移窗口内继续可用。',
      '性能基准在每个版本发布前运行，结果写入历史数据库做对比。',
      '代码评审要求至少一名维护者批准，并附上变更影响范围的说明。',
      '依赖升级走机器人提交，自动运行单元测试与集成测试两组套件。',
      '错误追踪按指纹聚类，重复事件折叠计数并保留首发样本。',
      '容器编排的探针配置分为存活与就绪两类，阈值随服务分级。',
      '备份任务夜间执行，快照保留三天，恢复演练每季度进行一次。',
    ]
    const titles = Array.from({ length: 20 }, (_, index) => `并发写入记录 ${index}`)
    const saved = await Promise.all(titles.map((title, index) => run({
      action: 'save',
      title,
      content: bodies[index],
      importance: 3,
    })))
    assert.equal(saved.filter((item) => item.count === 1).length, 20)
    const stored = [...harness.tables.memories.values()].filter((record) => titles.includes(record.title))
    assert.equal(stored.length, 20, 'every concurrent save reached the backend')
    assert.equal(new Set(saved.map((item) => item.memories[0].id)).size, 20, 'ids are distinct')
    assert.equal(store.writeChain instanceof Promise, true)
  })
  await check('concurrency: searches during writes do not throw', async () => {
    const queries = ['并发写入记录', '第 1 条', '不存在的内容']
    const hits = await Promise.all(queries.map((query) => run({ action: 'search', query })))
    assert.equal(hits.length, 3)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 5a. Concurrent saves of near-duplicate text race for the same merge target.
//     No save may fail because another writer merged its target away; skipped
//     merges are acceptable, rejected saves are not.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const { run } = await install(harness)
  await check('concurrency: racing auto-merges never reject a save', async () => {
    const base = '本次变更把本地开发环境的依赖管理统一到 pnpm，锁文件必须提交到仓库，安装命令保持不变。'
    const variants = [
      base,
      `${base} 另外补充一点说明。`,
      `${base} 另外补充两点说明。`,
      `${base} 另外补充三点说明。`,
      `${base} 另外补充四点说明。`,
    ]
    const settled = await Promise.allSettled(variants.map((content, index) => run({
      action: 'save',
      title: `并发合并记录 ${index}`,
      content,
      importance: 3,
    })))
    const rejected = settled.filter((item) => item.status === 'rejected')
    assert.deepEqual(rejected.map((item) => item.reason?.message), [], 'no save may be rejected by a merge race')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 5b. Automatic merge after save needs its own recovery point. It must take
//     one and succeed; when a snapshot cannot be taken it must skip the merge
//     rather than fail a save that already committed.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const { run, store, admin } = await install(harness)
  const first = await run({
    action: 'save',
    title: '本地开发环境说明',
    content: '项目的本地开发环境使用 Node 20 运行，依赖管理统一使用 pnpm，锁文件需要提交到仓库。',
    importance: 3,
  })
  await check('auto-merge: a similar save succeeds and merges into one record', async () => {
    const second = await run({
      action: 'save',
      title: '本地开发环境补充',
      content: '项目的本地开发环境使用 Node 20 运行，依赖管理统一使用 pnpm，锁文件需要提交到仓库，不要用 npm。',
      importance: 3,
    })
    assert.equal(second.count, 1, 'the second save must not be rejected by the merge step')
    assert.equal(store.records.size, 1, 'the similar records were auto-merged')
    assert.equal(store.records.get(second.memories[0].id).title, '本地开发环境补充')
    assert.notEqual(first.memories[0].id, second.memories[0].id)
  })
  await check('auto-merge: the pre-merge snapshot exists', async () => {
    const snaps = await admin({ action: 'snapshot' })
    assert.match(snaps.message, /snapshot/i)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 6. A disposed store: the tool must answer with a clear error, not hang and
//    not write into a closed unit.
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const { run, registration } = await install(harness)
  await run({ action: 'save', title: '关闭前记录', content: '这条记录在插件关闭之前写入，关闭后不应再能改动。', importance: 3 })
  await check('dispose: after teardown every call fails with "disposed"', async () => {
    for (const dispose of [...registration.effects].reverse()) {
      if (typeof dispose === 'function') dispose()
    }
    // teardown defers the unit close; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 80))
    await assert.rejects(
      () => run({ action: 'save', title: '关闭后写入', content: '插件已经关闭，这次写入必须被拒绝而不是落进已关闭的存储。', importance: 3 }),
      /disposed|unavailable/,
    )
  })
  await check('dispose: the unit was asked to close', async () => {
    assert.ok(harness.calls.some((call) => call.type === 'close'), 'close must be called during teardown')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 7. Corrupted on-disk records: load must skip what it cannot trust and keep
//    the readable records usable (no crash, no half-record published).
// ---------------------------------------------------------------------------
{
  const harness = createUnit()
  const now = Date.now()
  harness.tables.memories.set('m-good-01', {
    title: '可读记录',
    content: '这是一条结构完整的记录，应当在损坏记录旁边正常加载。',
    tags: ['测试'],
    importance: 3,
    createdAt: now,
    updatedAt: now,
  })
  harness.tables.memories.set('m-bad-tags', {
    title: '标签类型损坏',
    content: '这条记录的 tags 不是数组，加载时应当被规范化成空数组。',
    tags: 'not-an-array',
    importance: 3,
    createdAt: now,
    updatedAt: now,
  })
  harness.tables.memories.set('m-bad-importance', {
    title: '重要度损坏',
    content: '这条记录的 importance 是字符串，加载时应当回落到默认值。',
    importance: 'top',
    createdAt: now,
    updatedAt: now,
  })
  harness.tables.memories.set('m-bad-shape', 'this is not a record at all')
  harness.tables.memories.set('m-bad-null', null)
  const { run, store } = await install(harness)
  await check('corruption: unreadable records are skipped, readable ones load', async () => {
    assert.ok(store.records.has('m-good-01'))
    assert.ok(store.records.has('m-bad-tags'))
    assert.ok(store.records.has('m-bad-importance'))
    assert.ok(!store.records.has('m-bad-shape'), 'a non-object record must be skipped')
    assert.ok(!store.records.has('m-bad-null'), 'a null record must be skipped')
  })
  await check('corruption: normalized fields are safe to read', async () => {
    const tags = store.records.get('m-bad-tags')
    assert.deepEqual(tags.tags, [])
    const importance = store.records.get('m-bad-importance')
    assert.equal(importance.importance, 4, 'invalid importance falls back to DEFAULT_IMPORTANCE')
    assert.equal(typeof importance.content, 'string')
  })
  await check('corruption: search and list work over the repaired records', async () => {
    const listed = await run({ action: 'list', limit: 50 })
    assert.equal(listed.count, 3)
    const found = await run({ action: 'search', query: '损坏' })
    assert.ok(found.count >= 1)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
const failed = results.filter((item) => !item.ok)
console.log(`\nstorage fault self-test: ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const item of failed) console.error(`- ${item.name}: ${item.error?.stack ?? item.error}`)
  process.exitCode = 1
}
await rm(testHome, { recursive: true, force: true }).catch(() => {})