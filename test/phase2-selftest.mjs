import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'



const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-p2-'))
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
  id: 'session-p2',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '请记住这条阶段二测试记忆。' }] }]
  },
}

const ctx = {
  storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
  get: () => undefined,
  effect: (cb) => { cb() },
  on: () => () => {},
  systemPrompt: {
    section: (s) => { registered.section = s; return () => {} },
    context: (c) => { registered.context = c; return () => {} },
  },
  tools: { register: (def) => { registered.tool = def; return () => {} } },
}
ctx.createSnapshot = async (reason) => ({ name: `test-${reason.replace(/\W+/g, '-')}`, files: 1, tables: { memories: 1 } })

apply(ctx, { promptBudgetChars: 260, maxPromptRecords: 3, identityBlock: true }, {
  createSnapshot: async (reason) => ({ name: `test-${reason.replace(/\W+/g, '-')}`, files: 1, tables: { memories: 1 } }),
  onStore: (store) => { registered.store = store },
})
await new Promise((r) => setTimeout(r, 80))
const exec = { agent: { id: 'session-p2', session } }
const run = (args) => registered.tool.execute(args, exec)

// Identity block is separate from the memory budget.
await run({ action: 'save', title: '关系锚点', content: '这是一个定义关系的关键时刻，应该始终被记住，不需要证据也不会倒。', anchor: true, confirm: true, importance: 5 })
const identityContext = registered.context.text()
assert.match(identityContext, /## Identity anchors/)
assert.match(identityContext, /关系锚点/)

// Structural records are packed within the budget and max record count.
const structuralFacts = [
  ['部署流程', '生产环境使用 Node 24 与 pnpm 构建，发布由 CI 完成，回滚需要保留上一版镜像。'],
  ['代码风格', 'TypeScript 代码统一使用两空格缩进，导入按字母排序，提交前运行类型检查。'],
  ['测试策略', '每个插件至少覆盖写入闸门、归档恢复和合并日志三条路径，测试文件放在 test 目录。'],
  ['发布检查', '发布前确认版本号、变更日志、备份目录和回滚脚本，四项齐全才允许上线。'],
]
for (const [title, content] of structuralFacts) {
  await run({
    action: 'save',
    title,
    content,
    tags: ['用户偏好'],
    importance: 5,
    layer: 'structural',
  })
}
const packed = registered.context.text()
assert.match(packed, /## Recalled memories \(showing \d+ of \d+ active/)
assert.match(packed, /showing [0-3]/)
assert.ok(!['部署流程', '代码风格', '测试策略', '发布检查'].every((title) => packed.includes(title)), 'budget limits visible records')

// Explicit layer validation.
const badStructural = await run({ action: 'save', title: '层级测试', content: '这条记录想当结构层，但 importance 只有 3，应该被拒绝。', importance: 3, layer: 'structural' })
assert.equal(badStructural.count, 0)
assert.match(badStructural.message, /structural/)
const badSelf = await run({ action: 'save', title: '自我测试', content: '这条记录想当自我层，但没有 anchor，应该被拒绝。', importance: 5, layer: 'self' })
assert.equal(badSelf.count, 0)
assert.match(badSelf.message, /self/)

// Demoting a record to knowledge removes it from prompt recall.
const target = await run({ action: 'list', status: 'active', limit: 50 })
const structural = target.memories.find((memory) => memory.title === '部署流程')
assert.ok(structural)
await run({ action: 'update', id: structural.id, layer: 'knowledge' })
assert.equal((await run({ action: 'get', id: structural.id })).memories[0].tier, 'normal')
assert.ok(!registered.context.text().includes('部署流程'))

// Conflict save queues a pending record; approve makes it active, reject deletes it.
const base = await run({ action: 'save', title: '冲突主题', content: '这是一个会持续很久的团队约定，内容足够长以便触发差异冲突检查，并且明确说明适用范围。', importance: 4 })
const conflict = await run({ action: 'save', title: '冲突主题', content: '这是一段完全不同的天气描述，讲的是明天适合出门散步、购买水果和牛奶，晚上再整理房间。', importance: 4 })
assert.equal(conflict.count, 1)
assert.match(conflict.message, /pending_review/)
const pendingId = conflict.memories[0].id
assert.equal((await run({ action: 'review' })).count, 1)

// A pending conflict is immutable until the explicit review decision. Both a
// direct update and bulk metadata changes must not silently clear `review`.
const blockedUpdate = await run({ action: 'update', id: pendingId, importance: 5 })
assert.equal(blockedUpdate.count, 0)
assert.match(blockedUpdate.message, /pending review/)
const blockedSaveById = await run({ action: 'save', id: pendingId, content: '尝试绕过待审状态的显式 id 更新。', importance: 5 })
assert.equal(blockedSaveById.count, 0)
assert.match(blockedSaveById.message, /pending review/)
assert.equal((await run({ action: 'get', id: pendingId })).memories[0].review, 'pending')
const blockedBulk = await run({ action: 'bulk', operation: 'retag', ids: [pendingId], tags: ['测试标签'], confirm: true })
assert.equal(blockedBulk.count, 0)
assert.ok(blockedBulk.bulk.skipped.some((entry) => entry.id === pendingId && /pending review/.test(entry.reason)))
assert.equal((await run({ action: 'get', id: pendingId })).memories[0].review, 'pending')

await run({ action: 'approve', id: pendingId })
assert.equal((await run({ action: 'review' })).count, 0)
const approved = await run({ action: 'get', id: base.memories[0].id })
assert.equal(approved.memories[0].review, 'none')
assert.match(approved.memories[0].content, /天气描述/)
const approvedHistory = await run({ action: 'history', id: base.memories[0].id })
assert.ok(approvedHistory.count >= 1, 'approve must preserve the target version before replacing it')
assert.match(approvedHistory.history[0].contentPreview, /团队约定/, 'history must retain the pre-approval content')
assert.equal(approvedHistory.history[0].reason, 'approve', 'history records why the target version was captured')

const conflict2 = await run({ action: 'save', title: '冲突主题', content: '周末打算去电影院看新上映的片子，之后和朋友一起吃火锅，再顺便买些日用品回家。', importance: 4 })
assert.match(conflict2.message, /pending_review/)
await run({ action: 'reject', id: conflict2.memories[0].id })
assert.equal((await run({ action: 'review' })).count, 0)

// A resident write that cannot reach the block says so in its own receipt. This
// is the case the plugin used to report as a clean "Saved memory" and then never
// showed: pinned structural records outrank an unpinned one and hold all 3 slots,
// so the new resident ranks below the cut.
for (const [index, title] of ['占位常驻甲', '占位常驻乙', '占位常驻丙'].entries()) {
  await run({
    action: 'save',
    title,
    // Deliberately unrelated sentences: a shared template made the three saves
    // auto-merge into one record, which is exactly what the overlap rule is for.
    content: [
      '星图观测记录：猎户座腰带三星在十一月末午夜接近正南，透明度好时可分辨出 M42 的旋臂。',
      '烘焙笔记：可颂折叠三次、每次冷藏二十分钟，最后一次擀到四毫米厚再切三角形。',
      '方言调查：本地方言把下雨说成落水，声调从阳去变阳平，多见于老年人口中。',
    ][index],
    tags: ['用户偏好'],
    importance: 5,
    layer: 'structural',
    pinned: true,
  })
}
const overflow = await run({
  action: 'save',
  title: '溢出常驻四条',
  content: '这条记录会超过 maxPromptRecords 的上限，回执必须说明它没有进入注入块，而不是只说保存成功。',
  tags: ['用户偏好'],
  importance: 5,
  layer: 'structural',
})
assert.match(overflow.message, /Not injected: the resident block already holds \d+ of at most 3 cards/)
assert.match(overflow.message, /stored and searchable/)
// The receipt is not decoration: the record really is absent from the block.
assert.ok(!registered.context.text().includes('溢出常驻四条'), 'an over-cap record is not injected')

console.log('memory phase2 self-test: OK, records:', (await run({ action: 'list', status: 'all', limit: 50 })).count)
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})
