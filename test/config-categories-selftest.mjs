/**
 * Custom categories & residentCategories config self-test.
 *
 * The plugin's default category list is the profile's own set. A distribution
 * profile (or anyone with a different tagging scheme) can replace both lists
 * through `config`. This test proves the override reaches every reader: the
 * tool schema enums, browse, search, residency, bulk retag protection, and the
 * injected digest.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-catcfg-'))
process.env.DSH_HOME = testHome

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
const tools = new Map()
let promptContext = null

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
  id: 'session-catcfg',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '测试自定义分类配置。' }] }]
  },
}

apply({
  storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
  get: () => undefined,
  effect: (cb) => { cb() },
  on: () => () => {},
  systemPrompt: {
    section: () => () => {},
    context: (c) => { promptContext = c; return () => {} },
  },
  tools: { register: (def) => { tools.set(def.name, def); return () => {} } },
}, {
  categories: ['Architecture', 'Runbook', 'Preferences'],
  residentCategories: ['Preferences'],
})
await new Promise((r) => setTimeout(r, 100))

const memTool = tools.get('memory')
const adminTool = tools.get('memory_admin')
assert.deepEqual(memTool.parameters.properties.category.enum, ['Architecture', 'Runbook', 'Preferences'])
assert.deepEqual(adminTool.parameters.properties.category.enum, ['Architecture', 'Runbook', 'Preferences'])

const exec = { agent: { id: 'session-catcfg', session } }
const mem = (args) => memTool.execute(args, exec)
const admin = (args) => adminTool.execute(args, exec)

// 1. A custom residentCategory promotes structural i=5 records to resident.
const pref = await mem({
  action: 'save',
  title: 'Custom Resident Rule',
  content: 'Always use strict TypeScript settings across workspace packages.',
  tags: ['Preferences/CodeStyle'],
  importance: 5,
  layer: 'structural',
})
assert.equal(pref.memories[0].tier, 'resident')

// 2. A non-resident custom category stays normal even at structural i=5.
const arch = await mem({
  action: 'save',
  title: 'Database Engine Choice',
  content: 'Primary analytical queries run against DuckDB snapshots.',
  tags: ['Architecture/Storage'],
  importance: 5,
  layer: 'structural',
})
assert.equal(arch.memories[0].tier, 'normal')

// 3. browse & search work with custom categories and sub-tags.
const overview = await mem({ action: 'browse' })
assert.equal(overview.count, 3)
const filtered = await mem({ action: 'browse', category: 'Architecture' })
assert.equal(filtered.count, 1)
assert.equal(filtered.memories[0].id, arch.memories[0].id)

const searched = await mem({ action: 'search', query: 'DuckDB', category: 'Architecture' })
assert.equal(searched.count, 1)
assert.equal(searched.memories[0].id, arch.memories[0].id)

// 4. bulk retag protects a custom residentCategory sub-tag.
const protectedRetag = await admin({
  action: 'bulk',
  operation: 'retag',
  ids: [pref.memories[0].id],
  removeTags: ['Preferences/CodeStyle'],
  dryRun: true,
})
assert.equal(protectedRetag.count, 0)
assert.equal(protectedRetag.bulk.skipped.length, 1)

// 5. The digest includes the custom resident record and not the non-resident one.
const digest = promptContext.text()
assert.match(digest, /Custom Resident Rule/)
assert.doesNotMatch(digest, /Database Engine Choice/)

// 6. The persisted index records the configured categories, so switching the
//    list later invalidates it instead of serving stale buckets.
const indexRaw = JSON.parse(await readFile(join(testHome, 'storages', 'memory', 'memory-index.json'), 'utf8'))
assert.deepEqual(indexRaw.categories, ['Architecture', 'Runbook', 'Preferences'])

console.log('memory config-categories self-test: OK')
// Version snapshots are written off the hot path; let them land before the
// scratch home is removed, or Windows reports ENOTEMPTY mid-write.
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})