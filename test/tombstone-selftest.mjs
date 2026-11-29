import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-tomb-'))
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
  id: 'session-tombstone',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '请记住这条遗忘名单测试。' }] }]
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
})
await new Promise((r) => setTimeout(r, 80))
const exec = { agent: { id: 'session-tombstone', session } }
const run = (args) => registered.tool.execute(args, exec)

const content = '这是一条会被遗忘并加入黑名单的测试记忆，内容足够长以触发完整流程。'
const saved = await run({ action: 'save', title: '遗忘测试主题', content, importance: 3 })
assert.equal(saved.count, 1)

// forget defaults to blocking the topic
const forgotten = await run({ action: 'forget', id: saved.memories[0].id, confirm: true })
assert.equal(forgotten.count, 1)
assert.match(forgotten.message, /blocked the topic at .*forgotten/)
assert.equal((await run({ action: 'list', status: 'all', limit: 50 })).count, 0)
assert.equal((await run({ action: 'forgotten' })).count, 1)

// same title or exact content is rejected
const sameTitle = await run({ action: 'save', title: '遗忘测试主题', content: '完全不同的一段内容，用来验证标题黑名单是否生效。' })
assert.equal(sameTitle.count, 0)
assert.match(sameTitle.message, /forgotten list/)
const sameContent = await run({ action: 'save', title: '换一个标题', content })
assert.equal(sameContent.count, 0)
assert.match(sameContent.message, /content matches a forgotten topic/)

// unblock allows saving again
const unblocked = await run({ action: 'unblock', title: '遗忘测试主题' })
assert.equal(unblocked.count, 1)
const savedAgain = await run({ action: 'save', title: '遗忘测试主题', content, importance: 3 })
assert.equal(savedAgain.count, 1)

// block without a record, then unblock
await run({ action: 'block', title: '只拉黑不存在的主题', reason: 'test' })
assert.equal((await run({ action: 'forgotten' })).count, 1)
const blocked = await run({ action: 'save', title: '只拉黑不存在的主题', content: '这条内容不应该被写入记忆库。' })
assert.equal(blocked.count, 0)
await run({ action: 'unblock', title: '只拉黑不存在的主题' })
assert.equal((await run({ action: 'forgotten' })).count, 0)

// forget with block:false leaves the topic unblocked
const temp = await run({ action: 'save', title: '不拉黑的清理', content: '这条记录删除后不应被加入遗忘名单。', importance: 2 })
await run({ action: 'forget', id: temp.memories[0].id, confirm: true, block: false })
assert.equal((await run({ action: 'forgotten' })).count, 0)
const recreated = await run({ action: 'save', title: '不拉黑的清理', content: '这条记录删除后不应被加入遗忘名单。', importance: 2 })
assert.equal(recreated.count, 1)

const audit = await run({ action: 'audit' })
assert.match(audit.message, /valid/)
console.log('memory tombstone self-test: OK, forgotten:', tables.forgotten.size)
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})
