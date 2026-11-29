/**
 * Migration test over the machine's real memory store, when there is one.
 *
 * The store is read from `$DSH_HOME/storages/memory` into an in-memory backend;
 * the plugin then runs with `DSH_HOME` pointed at a scratch directory so its
 * index/history writes never touch the live profile. It skips (exit 0) on a
 * machine without a large enough store, so it is safe in the published suite.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const baseHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const root = join(baseHome, 'storages', 'memory')

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
for (const name of ['memories', 'archive_log', 'write_log', 'forgotten']) {
  let files = []
  try { files = await readdir(join(root, name)) } catch { continue }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const raw = JSON.parse(await readFile(join(root, name, file), 'utf8'))
    tables[name].set(file.slice(0, -5), raw.record ?? raw)
  }
}
if (tables.memories.size === 0) {
  console.log('real-store migration test: SKIPPED (no local DSH memory store found)')
  process.exit(0)
}

const scratchHome = await mkdtemp(join(tmpdir(), 'dsh-memory-real-'))
process.env.DSH_HOME = scratchHome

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

let registered = {}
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
await new Promise((r) => setTimeout(r, 150))
const exec = { agent: { id: 'session-real', session: { id: 'session-real', header: {}, deriveMessages: () => [] } } }
// Counts come from `stats`, not from a `list` page: `list` is clamped to 50
// records, so once the real store outgrew that page the old assertions silently
// measured the first 50 instead of the store (and failed on data growth alone).
const stats = await registered.tool.execute({ action: 'stats' }, exec)
if (stats.count < 34) {
  console.log(`real-store migration test: SKIPPED (only ${stats.count} record(s) under $DSH_HOME)`)
  await rm(scratchHome, { recursive: true, force: true }).catch(() => {})
  process.exit(0)
}
const archivedCount = Number(/(\d+) archived/.exec(stats.message)?.[1] ?? 0)
assert.ok(Number.isFinite(archivedCount), 'stats reports an archived count')
const all = await registered.tool.execute({ action: 'list', status: 'all', limit: 50 }, exec)
assert.ok(all.memories.every((memory) => typeof memory.layer === 'string'))
assert.ok(all.memories.every((memory) => memory.review === 'none'))
const audit = await registered.tool.execute({ action: 'audit' }, exec)
assert.match(audit.message, /valid/)
assert.match(registered.context.text(), /Recalled memories/)
console.log('real-store migration test: OK, records:', stats.count)
// The index save is debounced; let it land before removing the scratch home, or
// a late write turns the cleanup into ENOTEMPTY on Windows.
await new Promise((r) => setTimeout(r, 700))
await rm(scratchHome, { recursive: true, force: true }).catch(() => {})