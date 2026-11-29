import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-p1-'))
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
  id: 'session-a',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '请记住：这个项目使用 pnpm 构建，不要用 npm。' }] }]
  },
}

function contextFor(config = {}) {
  return {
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
}

apply(contextFor())
await new Promise((r) => setTimeout(r, 100))
const exec = { agent: { id: 'session-a', session } }
const run = (args) => registered.tool.execute(args, exec)

// Normal save commits and records evidence, layer, hash, and audit.
const saved = await run({ action: 'save', title: '构建约定', content: '这个项目使用 pnpm 构建，不要用 npm；发布由 CI 完成，提交前要跑测试。', importance: 4 })
assert.equal(saved.count, 1)
assert.equal(saved.memories[0].layer, 'knowledge')
const stored = tables.memories.get(saved.memories[0].id)
assert.equal(stored.schemaVersion, 2)
assert.equal(stored.gate.status, 'committed')
assert.equal(stored.evidence.length, 1)
assert.match(stored.evidence[0].quote, /pnpm/)
assert.match(stored.contentHash, /^[a-f0-9]{64}$/)

// Secret-looking content is rejected and nothing is written.
const secret = await run({ action: 'save', title: '密钥', content: 'api key sk-1234567890abcdefghijklmn' })
assert.equal(secret.count, 0)
assert.match(secret.message, /rejected/)
assert.ok(![...tables.memories.values()].some((record) => record.title === '密钥'))

// Same title with very different content is held for review, then accepted with confirm.
const pending = await run({ action: 'save', title: '构建约定', content: '明天天气不错，适合出去散步，顺便买点水果和牛奶回来，晚上再整理房间。' })
assert.equal(pending.count, 1)
assert.match(pending.message, /pending_review/)
const confirmed = await run({ action: 'save', title: '构建约定', content: '明天天气不错，适合出去散步，顺便买点水果和牛奶回来，晚上再整理房间。', confirm: true })
assert.equal(confirmed.count, 1)

// Update cannot create a second active record with the same title.
const renameConflict = await run({ action: 'update', id: confirmed.memories[0].id, title: '构建约定' })
assert.equal(renameConflict.count, 1, 'keeping the current title remains valid')
const otherTitle = await run({ action: 'save', title: '部署约定', content: '生产环境使用 Node 24 部署服务，发布前需要备份数据库并检查回滚流程。' })
const duplicateRename = await run({ action: 'update', id: otherTitle.memories[0].id, title: '构建约定' })
assert.equal(duplicateRename.count, 0, 'renaming to another active record title must be rejected')
assert.match(duplicateRename.message, /already used/)
assert.equal((await run({ action: 'get', id: otherTitle.memories[0].id })).memories[0].title, '部署约定', 'rejected rename leaves the old title intact')

// Destructive forget requires confirm.
await assert.rejects(() => run({ action: 'forget', id: saved.memories[0].id }), /permanent/)
const forgotten = await run({ action: 'forget', id: saved.memories[0].id, confirm: true })
assert.equal(forgotten.count, 1)
assert.match(forgotten.message, /storages.*memory.*memories/)
assert.match(forgotten.message, /Related history remains at .*history/)
assert.match(forgotten.message, /pre-forget snapshot remains at .*snapshots/)
assert.match(forgotten.message, /blocked the topic at .*forgotten/)

// Audit verifies the chain.
const audit = await run({ action: 'audit' })
assert.equal(audit.count > 0, true)
assert.match(audit.message, /valid/)

// Tampering with a durable entry breaks the chain on the next audit.
const firstKey = [...tables.write_log.keys()][0]
const firstEntry = tables.write_log.get(firstKey)
tables.write_log.set(firstKey, { ...firstEntry, hash: '0'.repeat(64) })
const tampered = await run({ action: 'audit' })
assert.match(tampered.message, /INVALID/)

// Export writes a mirror under DSH_HOME.
await run({ action: 'save', title: '导出测试', content: '这条记录只用于验证 Markdown 导出功能。' })
const home = await mkdtemp(join(tmpdir(), 'dsh-memory-export-'))
process.env.DSH_HOME = home
const exported = await run({ action: 'export' })
assert.ok(exported.count >= 1)
const index = await readFile(join(home, 'storages', 'memory', 'export', 'index.md'), 'utf8')
assert.match(index, /Memory export/)
await rm(home, { recursive: true, force: true })

// Read-only mode blocks writes.
registered = {}
apply(contextFor(), { readOnly: true })
await new Promise((r) => setTimeout(r, 80))
await assert.rejects(() => registered.tool.execute({ action: 'save', title: 'x', content: 'read only test content' }, exec), /read-only/)

console.log('memory phase1 self-test: OK, write-log entries:', tables.write_log.size)
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})
