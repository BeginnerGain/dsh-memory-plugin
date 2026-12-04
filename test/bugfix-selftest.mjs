import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { createSnapshot } from '../lib/snapshot.js'
import { MAX_CONTENT } from '../lib/constants.js'
import { normalizeStored } from '../lib/normalize.js'
import { saveExtracted } from '../lib/extract.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-bugfix-'))
process.env.DSH_HOME = testHome

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
let registered = {}

const unit = {
  async loadAll() {
    const out = {}
    for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
    return { tables: out, global: null }
  },
  async putRecord(table, key, value) { tables[table].set(key, value) },
  async deleteRecord(table, key) { tables[table].delete(key) },
  async setGlobal() {},
  async close() {},
}

const session = {
  id: 'session-bugfix',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '测试记忆插件 bug 修复回归用例。' }] }]
  },
}

apply({
  storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
  get: () => undefined,
  effect: (cb) => { cb() },
  on: () => () => {},
  systemPrompt: {
    section: (s) => { registered.section = s; return () => {} },
    context: (c) => { registered.context = c; return () => {} },
  },
  tools: { register: (def) => { registered.tool = def; return () => {} } },
}, undefined, {
  createSnapshot: async (reason) => ({ name: `test-${reason.replace(/\W+/g, '-')}`, files: 1, tables: { memories: 1 } }),
  onStore: (store) => { registered.store = store },
})
await new Promise((r) => setTimeout(r, 100))
const exec = { agent: { id: 'session-bugfix', session } }
const run = (args) => registered.tool.execute(args, exec)

// 1. autoMergeAfterSave & overlaps must skip invalidated records
const oldRec = await run({
  action: 'save',
  title: '旧版构建方式',
  content: '这个项目之前一直使用 webpack 5 进行打包构建和本地热更新调试，配置文件放在 config 目录。',
  importance: 3,
})
await run({ action: 'invalidate', id: oldRec.memories[0].id, confirm: true, reason: '已迁移' })
const newRec = await run({
  action: 'save',
  title: '新版构建方式',
  content: '这个项目之前一直使用 webpack 5 进行打包构建和本地热更新调试，现在已经改为 vite，配置文件放在 config 目录。',
  importance: 4,
})
assert.notEqual(newRec.memories[0].id, oldRec.memories[0].id, 'new save must not merge into invalidated record')
assert.equal(newRec.memories[0].invalidatedAt, '', 'new save must not inherit invalidated marker')
const overlaps = await run({ action: 'overlaps' })
assert.equal(overlaps.count, 0, 'overlaps must exclude invalidated records')

// 2. Sub-category tags (e.g. 环境配置/构建) must be indexed under parent category,
//    and category fallback search must respect the category filter.
const build = await run({
  action: 'save',
  title: '构建缓存参数',
  content: '本地构建时加上 no-cache 参数，否则会复用旧的缓存产物。',
  tags: ['环境配置/构建'],
  importance: 3,
})
const other = await run({
  action: 'save',
  title: '调试说明',
  content: '调试时留意环境变量和日志输出。',
  tags: ['项目事实/调试'],
  importance: 3,
})
const subCatHits = await run({ action: 'search', query: '构建', category: '环境配置' })
assert.equal(subCatHits.count, 1)
assert.equal(subCatHits.memories[0].id, build.memories[0].id)

// Search for a term present only in 项目事实 while filtering category=环境配置 -> must return 0, not fallback to 项目事实
const crossCatMiss = await run({ action: 'search', query: '环境变量', category: '环境配置' })
assert.equal(crossCatMiss.count, 0, 'category search miss must not fall back to other categories')

// 3. update with new content (without relatedTo) must preserve existing relatedTo links
const linked = await run({
  action: 'save',
  title: '关联源记录',
  content: '这是关联源记录的初始正文内容。',
  relatedTo: [other.memories[0].id],
  importance: 3,
})
assert.deepEqual(linked.memories[0].relatedTo, [other.memories[0].id])
const updated = await run({
  action: 'update',
  id: linked.memories[0].id,
  content: '这是关联源记录修改后的新正文内容，没有传 relatedTo 参数。',
})
assert.deepEqual(updated.memories[0].relatedTo, [other.memories[0].id], 'update without relatedTo must keep existing links')

// 4. Over-long content is rejected instead of silently cut
const longBody = '长正文内容'.repeat(900) // 4500 chars
const rejected = await run({
  action: 'save',
  title: '超长正文测试',
  content: longBody,
  importance: 3,
})
assert.equal(rejected.count, 0, 'over-long content must not be stored')
assert.match(rejected.message, /over the 4000 limit/)

// 4b. Top-level metadata (`summary`, `relatedTo`) no longer eats the 4000-char
//     content budget, and stored `content` carries no HTML comment markers.
const nearLimit = '近上限正文'.repeat(796) // 3980 chars
const marked = await run({
  action: 'save',
  title: '标记不占预算测试',
  summary: '这是一段用于验证摘要不再占用正文预算的文本。',
  content: nearLimit,
  relatedTo: [other.memories[0].id],
  importance: 3,
})
assert.equal(marked.memories[0].content.length, nearLimit.length, 'summary/relatedTo must not truncate a 3980-char body')
assert.equal(marked.memories[0].truncatedFrom, 0, 'no truncation should occur when body <= MAX_CONTENT')
const rawStored = tables.memories.get(marked.memories[0].id)
assert.ok(!rawStored.content.includes('<!--'), 'stored content must not embed HTML comment markers')
assert.equal(rawStored.summary, '这是一段用于验证摘要不再占用正文预算的文本。')
assert.deepEqual(rawStored.relatedTo, [other.memories[0].id])

// 5. Lazy migration: legacy on-disk record with HTML comment markers loads cleanly
//    into top-level fields and preserves positive `truncatedFrom` across restarts.
const legacyRaw = {
  title: '旧格式注释头记录',
  content: '<!-- summary: 旧摘要 -->\n<!-- invalidated: 2026-11-20T00:00:00.000Z | 旧口径 -->\n<!-- related: m-ref1,m-ref2 -->\n这是旧格式记录的正文内容。',
  tags: ['测试'],
  importance: 3,
  truncatedFrom: 3980,
  createdAt: Date.now(),
  updatedAt: Date.now(),
}
const reloaded = normalizeStored('m-legacy01', legacyRaw)
assert.equal(reloaded.summary, '旧摘要')
assert.equal(reloaded.invalidatedAt, '2026-11-20T00:00:00.000Z')
assert.equal(reloaded.invalidatedReason, '旧口径')
assert.deepEqual(reloaded.relatedTo, ['m-ref1', 'm-ref2'])
assert.equal(reloaded.content, '这是旧格式记录的正文内容。')
assert.equal(reloaded.truncatedFrom, 3980, 'positive truncatedFrom must survive normalizeStored')

// 6. save updating an existing record by title preserves summary and writes history
const withSummary = await run({
  action: 'save',
  title: '带摘要可覆盖记录',
  summary: '原始摘要必须保留。',
  content: '这是一条带有摘要的初始记忆内容，稍后会通过同名 save 更新。',
  importance: 3,
})
const overwritten = await run({
  action: 'save',
  title: '带摘要可覆盖记录',
  content: '这是一条带有摘要的初始记忆内容，现在补充了新的上下文细节。',
  importance: 3,
})
assert.equal(overwritten.memories[0].id, withSummary.memories[0].id)
assert.equal(overwritten.memories[0].summary, '原始摘要必须保留。', 'same-title save without summary must keep existing summary')
await new Promise((r) => setTimeout(r, 50))
const hist = await run({ action: 'history', id: withSummary.memories[0].id })
assert.ok(hist.count >= 1, 'same-title save must snapshot history before overwriting')

// 7. saveExtracted deduplicates against plain body even when stored record has markers
let extractSaved = false
const dedupResult = await saveExtracted(
  session,
  { title: '重复抽取', content: '这是一条带有摘要的初始记忆内容，现在补充了新的上下文细节。', importance: 3 },
  { records: new Map([[withSummary.memories[0].id, tables.memories.get(withSummary.memories[0].id)]]) },
  async () => { extractSaved = true },
)
assert.equal(dedupResult, false, 'saveExtracted must skip exact body match even when stored record carries markers')
assert.equal(extractSaved, false)

// 8. merge repoints third-party relatedTo links and preserves invalidated state when all inputs are invalidated
const mA = await run({ action: 'save', title: '合并源甲', content: '合并源甲的独立内容，用于验证合并后反向链接重指。', importance: 3 })
const mB = await run({ action: 'save', title: '合并源乙', content: '合并源乙的独立内容，会被合并到甲中。', importance: 3 })
const mC = await run({
  action: 'save',
  title: '第三方关联记录',
  content: '第三方记录原本指向合并源乙，合并后应自动改指向合并源甲。',
  relatedTo: [mB.memories[0].id],
  importance: 3,
})
await run({ action: 'merge', ids: [mA.memories[0].id, mB.memories[0].id], keep: mA.memories[0].id, confirm: true })
const mCAfter = await run({ action: 'links', id: mC.memories[0].id })
assert.ok(Array.isArray(mCAfter.links), 'links action must return structured links array')
assert.equal(mCAfter.links.length, 1)
assert.equal(mCAfter.links[0].id, mA.memories[0].id, 'third-party link must repoint to surviving merged id')
assert.equal(mCAfter.links[0].exists, true)

const inv1 = await run({ action: 'save', title: '失效记录甲', content: '旧版本采用本地 SQLite 配置文件存储，现已停用。', importance: 2 })
const inv2 = await run({ action: 'save', title: '失效记录乙', content: '早期实验脚本依赖 Python 3.8 虚拟环境运行，已废弃。', importance: 2 })
await run({ action: 'invalidate', id: inv1.memories[0].id, confirm: true, reason: '旧口径' })
await run({ action: 'invalidate', id: inv2.memories[0].id, confirm: true, reason: '旧口径' })
const mergedInv = await run({ action: 'merge', ids: [inv1.memories[0].id, inv2.memories[0].id], keep: inv1.memories[0].id, confirm: true })
assert.ok(mergedInv.memories[0].invalidatedAt.length > 0, 'merging all-invalidated records must preserve invalidation')

// 9. bulk retag protects sub-category residency tags (e.g. 用户偏好/语言)
const subRes = await run({
  action: 'save',
  title: '二级常驻标签保护',
  content: '这条记录只带二级常驻分类标签，应受 bulk retag 保护。',
  tags: ['用户偏好/语言'],
  importance: 5,
})
assert.equal(subRes.memories[0].tier, 'resident')
const bulkDry = await run({
  action: 'bulk',
  operation: 'retag',
  ids: [subRes.memories[0].id],
  removeTags: ['用户偏好/语言'],
  dryRun: true,
})
assert.equal(bulkDry.count, 0, 'bulk retag must protect sub-category residency tag')
assert.equal(bulkDry.bulk.skipped.length, 1)

// 10. sweep skips pending_review records (consistent with dryRun)
const baseConflict = await run({
  action: 'save',
  title: '低优待审冲突题',
  content: '这是一条原始内容，长度超过三十个字符，用于触发同题冲突进入待审队列。',
  importance: 1,
})
const pendingConflict = await run({
  action: 'save',
  title: '低优待审冲突题',
  content: '完全不相干的另一段超过三十字的全新描述，用来生成 importance 为 1 的待审记录。',
  importance: 1,
})
assert.equal(pendingConflict.memories[0].review, 'pending')
const pendingId = pendingConflict.memories[0].id
const sweepRes = await run({ action: 'sweep' })
assert.ok(!sweepRes.message.includes(pendingId), 'sweep must not archive pending_review records')
const pendingAfter = await run({ action: 'get', id: pendingId })
assert.equal(pendingAfter.memories[0].archived, false, 'pending_review record must remain unarchived after sweep')

console.log('memory bugfix self-test: OK')
await registered.store?.flushHistory?.()
// The search-index save is debounced; a late write must not make cleanup fail.
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})
