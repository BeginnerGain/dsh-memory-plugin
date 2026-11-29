/**
 * Truncation self-test.
 *
 * The rule: a write must never lose content silently. Manual writes over the
 * 4000-character limit are rejected; cuts that are unavoidable (summary markers
 * eating the same budget, merges, automatic extraction) are stored with a
 * `truncatedFrom` length so the loss is visible.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { MAX_CONTENT } from '../lib/constants.js'
import { saveExtracted } from '../lib/extract.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-trunc-'))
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
  id: 'session-truncation',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '请记住这条截断测试。' }] }]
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
await new Promise((r) => setTimeout(r, 80))
const exec = { agent: { id: 'session-truncation', session } }
const run = (args) => registered.tool.execute(args, exec)

// 1. Manual save over the limit is rejected, nothing is stored
const overLong = '超'.repeat(MAX_CONTENT + 1)
const rejected = await run({ action: 'save', title: '超限保存', content: overLong })
assert.equal(rejected.count, 0, 'over-long save must be rejected')
assert.match(rejected.message, new RegExp(`over the ${MAX_CONTENT} limit`))
assert.equal((await run({ action: 'list', status: 'all', limit: 50 })).count, 0)

// 2. Manual update over the limit is rejected and leaves the record untouched
const saved = await run({ action: 'save', title: '正常记录', content: '这是一条正常长度的记忆内容，用于验证更新边界。', importance: 3 })
assert.equal(saved.count, 1)
const id = saved.memories[0].id
const before = (await run({ action: 'get', id })).memories[0]
const updateRejected = await run({ action: 'update', id, content: overLong })
assert.equal(updateRejected.count, 0, 'over-long update must be rejected')
const after = (await run({ action: 'get', id })).memories[0]
assert.equal(after.content, before.content, 'rejected update must not change the record')
assert.equal(after.truncatedFrom, 0)

// 3. Top-level metadata (`summary`) no longer eats the 4000-char body budget
const nearLimit = '近上限正文'.repeat(796) // 3980 chars
const marked = await run({
  action: 'save',
  title: '摘要不占预算',
  summary: '这是一段用于测试摘要不再挤压正文长度上限的文本。',
  content: nearLimit,
  importance: 3,
})
assert.equal(marked.count, 1)
assert.equal(marked.memories[0].content.length, nearLimit.length, '3980-char body must stay intact alongside summary')
assert.equal(marked.memories[0].truncatedFrom, 0, 'summary must not trigger body truncation')

// 4. A merge that overflows records the pre-merge length
const bigA = '甲部内容。'.repeat(500) // 2500 chars
const bigB = '乙部内容。'.repeat(500)
const a = await run({ action: 'save', title: '合并甲', content: bigA, importance: 3 })
const b = await run({ action: 'save', title: '合并乙', content: bigB, importance: 3 })
assert.equal(a.count, 1)
assert.equal(b.count, 1)
const merged = await run({ action: 'merge', ids: [a.memories[0].id, b.memories[0].id], keep: a.memories[0].id, confirm: true })
assert.equal(merged.count, 1, 'merge returns the surviving record')
assert.match(merged.message, /Merged 2 records/)
const mergedRecord = (await run({ action: 'get', id: a.memories[0].id })).memories[0]
assert.ok(mergedRecord.content.length <= MAX_CONTENT)
assert.ok(mergedRecord.truncatedFrom > MAX_CONTENT, `merge overflow must be recorded, got ${mergedRecord.truncatedFrom}`)

// 5. Automatic extraction truncates but keeps the original length
let captured = null
const storeLike = { records: new Map() }
await saveExtracted(
  session,
  { title: '抽取超长', content: '抽'.repeat(MAX_CONTENT + 120), importance: 3, tags: ['测试'] },
  storeLike,
  async (args) => { captured = args },
)
assert.ok(captured, 'extraction must still save a truncated candidate')
assert.equal(captured.content.length, MAX_CONTENT)
assert.equal(captured.truncatedFrom, MAX_CONTENT + 120)

// 6. stats surfaces the count of records that lost content
const stats = await run({ action: 'stats' })
assert.match(stats.message, /Truncated: 1 record\(s\)/, `expected one truncated record (from merge overflow), got: ${stats.message}`)

console.log('memory truncation self-test: OK')
await registered.store.flushHistory()
// The search-index save is debounced too; a late write must not make cleanup fail.
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})