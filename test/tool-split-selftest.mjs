/**
 * Tool surface self-test — verifies the `memory` / `memory_admin` split.
 *
 * Rules pinned here:
 * - Both `memory` (daily read/write) and `memory_admin` (maintenance/governance)
 *   are registered as distinct tools.
 * - Their action enums are disjoint and together cover every implemented action
 *   with zero overlap and zero omission.
 * - Each tool's parameter schema only carries the fields its own actions need
 *   (e.g. `memory` has no `dryRun`/`operation`/`target`/`depth`, `memory_admin`
 *   has no `query`/`pinned`/`anchor`/`layer`/`relatedTo`).
 * - Both tools execute against the same underlying store and see each other's writes.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { CORE_ACTIONS, ADMIN_ACTIONS, TOOL_PARAMETERS, ADMIN_TOOL_PARAMETERS } from '../lib/tool-schema.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-tools-'))
process.env.DSH_HOME = testHome

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
const tools = new Map()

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
  id: 'session-tool-split',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '测试 memory 与 memory_admin 工具面拆分。' }] }]
  },
}

apply({
  storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
  get: () => undefined,
  effect: (cb) => { cb() },
  on: () => () => {},
  systemPrompt: {
    section: () => () => {},
    context: () => () => {},
  },
  tools: { register: (def) => { tools.set(def.name, def); return () => {} } },
})
await new Promise((r) => setTimeout(r, 80))

// 1. Both tools are registered
assert.ok(tools.has('memory'), 'memory tool must be registered')
assert.ok(tools.has('memory_admin'), 'memory_admin tool must be registered')
assert.equal(tools.size, 2, 'exactly two tools should be registered')

// 2. Action sets are disjoint and match the exact 30-action inventory
const coreSet = new Set(CORE_ACTIONS)
const adminSet = new Set(ADMIN_ACTIONS)
for (const act of coreSet) {
  assert.ok(!adminSet.has(act), `action "${act}" must not appear in both tools`)
}
assert.equal(coreSet.size, 10, 'core tool should expose 10 daily actions')
assert.equal(adminSet.size, 20, 'admin tool should expose 20 maintenance actions')
assert.deepEqual(TOOL_PARAMETERS.properties.action.enum, CORE_ACTIONS)
assert.deepEqual(ADMIN_TOOL_PARAMETERS.properties.action.enum, ADMIN_ACTIONS)

// 3. Parameter schemas stay lean and focused
const coreProps = new Set(Object.keys(TOOL_PARAMETERS.properties))
const adminProps = new Set(Object.keys(ADMIN_TOOL_PARAMETERS.properties))
for (const adminOnly of ['operation', 'removeTags', 'dryRun', 'create', 'target', 'depth', 'at', 'keep', 'ids', 'all', 'block']) {
  assert.ok(!coreProps.has(adminOnly), `memory schema should not include admin-only param "${adminOnly}"`)
  assert.ok(adminProps.has(adminOnly), `memory_admin schema must include "${adminOnly}"`)
}
for (const coreOnly of ['query', 'summary', 'pinned', 'importance', 'anchor', 'layer', 'expiresAt', 'origin', 'status', 'includeArchived', 'allowSensitive', 'relatedTo']) {
  assert.ok(coreProps.has(coreOnly), `memory schema must include "${coreOnly}"`)
  assert.ok(!adminProps.has(coreOnly), `memory_admin schema should not include core-only param "${coreOnly}"`)
}

// 4. Shared state: write via `memory`, inspect & maintain via `memory_admin`
const exec = { agent: { id: 'session-tool-split', session } }
const mem = (args) => tools.get('memory').execute(args, exec)
const admin = (args) => tools.get('memory_admin').execute(args, exec)

const saved = await mem({
  action: 'save',
  title: '工具拆分验证记录',
  content: '通过 memory 工具写入的记录，应当能被 memory_admin 的 stats 和 debug 立即看到。',
  importance: 3,
})
assert.equal(saved.count, 1)
const id = saved.memories[0].id

const stats = await admin({ action: 'stats' })
assert.equal(stats.count, 1)
assert.match(stats.message, /1 stored/)

const debug = await admin({ action: 'debug' })
assert.equal(debug.count, 1)
assert.match(debug.message, /Health: all subsystems ok\./)

const got = await mem({ action: 'get', id })
assert.equal(got.memories[0].title, '工具拆分验证记录')

console.log('memory tool-split self-test: OK')
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})
