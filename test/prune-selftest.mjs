import assert from 'node:assert/strict'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

// Throwaway DSH_HOME inside the OS temp directory so the real store is never touched.
const root = join(tmpdir(), 'dsh-memory-prune-selftest-home')
const exportDir = join(root, 'storages', 'memory', 'export')
const recordsDir = join(exportDir, 'records')
await rm(root, { recursive: true, force: true })
await mkdir(recordsDir, { recursive: true })
process.env.DSH_HOME = root

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
const registered = {}
const unit = {
  async loadAll () {
    const out = {}
    for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
    return { tables: out, global: null }
  },
  async putRecord (table, key, value) { tables[table].set(key, value) },
  async deleteRecord (table, key) { tables[table].delete(key) },
  async setGlobal () {},
  async close () {},
}
const session = { id: 'session-prune', header: {}, deriveMessages: () => [] }
const ctx = {
  storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
  get: () => undefined,
  effect: (cb) => { cb() },
  on: () => () => {},
  systemPrompt: {
    section: () => () => {},
    context: (c) => { registered.context = c; return () => {} },
  },
  tools: { register: (def) => { registered.tool = def; return () => {} } },
}

apply(ctx, {})
await new Promise((resolve) => setTimeout(resolve, 80))
const exec = { agent: { id: 'session-prune', session } }
const run = (args) => registered.tool.execute(args, exec)
const mirror = async () => (await readdir(recordsDir)).filter((name) => name.endsWith('.md')).sort()

const doomed = await run({
  action: 'save',
  title: '待删除的甲记录',
  content: '这条记录会在导出之后被删除，用来验证镜像不会留下已经不存在记录的孤儿文件。',
  importance: 3,
})
const keeper = await run({
  action: 'save',
  title: '长期保留的乙记录',
  content: '这条记录一直存在，用来验证 prune 不会误删仍然存在的记录镜像。',
  importance: 3,
})

const first = await run({ action: 'export' })
assert.match(first.message, /pruned 0/, 'a clean mirror must report zero pruning')
assert.deepEqual(await mirror(), [`${doomed.memories[0].id}.md`, `${keeper.memories[0].id}.md`].sort())

// Plant a stale file, exactly what a merged-away record used to leave behind.
await writeFile(join(recordsDir, 'm-deadbeef00.md'), '---\nid: "m-deadbeef00"\n---\n\nstale\n', 'utf8')
await run({ action: 'forget', id: doomed.memories[0].id, confirm: true })

const second = await run({ action: 'export' })
assert.match(second.message, /pruned 2/, 'the deleted record and the planted orphan must both go')
assert.deepEqual(await mirror(), [`${keeper.memories[0].id}.md`])

// index.md lives one level up and must survive pruning.
const topLevel = await readdir(exportDir)
assert.ok(topLevel.includes('index.md'), 'index.md must not be pruned')

console.log('memory prune self-test: OK |', second.message)
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(root, { recursive: true, force: true }).catch(() => {})
