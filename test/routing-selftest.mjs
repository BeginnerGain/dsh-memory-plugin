/**
 * Routing self-test — every action reaches its grouped module.
 *
 * After splitting the 900-line dispatcher into `actions-core.js` (the ten daily
 * actions `memory` advertises) and `actions-admin.js` (the twenty `memory_admin`
 * advertises), the risk is not a wrong calculation: it is an action that no
 * longer routes anywhere, or routes to a module that forgot an import. So this
 * file calls *every* action once through the real registered tools and asserts
 * the result shape, not the wording.
 *
 * `rescore` is the one action not exercised here: it calls an auxiliary model,
 * and a selftest must not depend on a provider.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'



const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-routing-'))
process.env.DSH_HOME = testHome

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
const registered = {}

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
  id: 'session-routing',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '路由自测的一句话。' }] }]
  },
}

const ctx = {
  storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
  get: () => undefined,
  effect: (cb) => { cb() },
  on: () => () => {},
  systemPrompt: {
    section: () => () => {},
    context: (c) => { registered.context = c; return () => {} },
  },
  tools: {
    register: (def) => {
      registered[def.name] = def
      return () => {}
    },
  },
}
ctx.createSnapshot = async (reason) => ({ name: `test-${reason.replace(/\W+/g, '-')}`, files: 1, tables: { memories: 1 } })

apply(ctx, { promptBudgetChars: 800, maxPromptRecords: 6 }, {
  createSnapshot: async (reason) => ({ name: `test-${reason.replace(/\W+/g, '-')}`, files: 1, tables: { memories: 1 } }),
  onStore: (store) => { registered.store = store },
})
await new Promise((resolve) => setTimeout(resolve, 80))
const exec = { agent: { id: 'session-routing', session } }
const memory = (args) => registered.memory.execute(args, exec)
const admin = (args) => registered.memory_admin.execute(args, exec)

/** Every tool result must identify the action and report a count. */
function ok(result, action) {
  assert.equal(result.action, action, `${action} result must name its action`)
  assert.equal(typeof result.count, 'number', `${action} result must carry a count`)
  assert.equal(typeof result.message, 'string', `${action} result must carry a message`)
  return result
}

// --- core: the ten daily actions ------------------------------------------
const first = ok(await memory({ action: 'save', title: '路由甲', content: '路由自测的第一条记录，内容足够长，避免被当成过短输入。', tags: ['测试'], importance: 3 }), 'save')
const firstId = first.memories[0].id
const second = ok(await memory({ action: 'save', title: '路由乙', content: '路由自测的第二条记录，和第一条主题不同，避免触发自动合并。', tags: ['测试'], importance: 2, relatedTo: [firstId] }), 'save')
const secondId = second.memories[0].id

assert.ok(ok(await memory({ action: 'search', query: '路由自测' }), 'search').count >= 1, 'search finds the records')
assert.ok(ok(await memory({ action: 'list' }), 'list').count >= 2, 'list returns both')
assert.ok(ok(await memory({ action: 'browse' }), 'browse').count >= 1, 'browse returns categories')
ok(await memory({ action: 'get', id: firstId }), 'get')
assert.match(ok(await memory({ action: 'links', id: secondId }), 'links').message, /路由甲|\[.*\]/, 'links reports the relation')
ok(await memory({ action: 'update', id: firstId, title: '路由甲改', importance: 3 }), 'update')
// No sleep here on purpose: history writes are queued and `history` waits for the
// queue, so an update followed immediately by a read must already see the version.
ok(await memory({ action: 'archive', id: secondId }), 'archive')
ok(await memory({ action: 'restore', id: secondId }), 'restore')
ok(await memory({ action: 'invalidate', id: secondId, reason: '路由自测', confirm: true }), 'invalidate')

// --- admin: the twenty maintenance actions ---------------------------------
assert.ok(ok(await admin({ action: 'stats' }), 'stats').count >= 2, 'stats counts the store')
assert.match(ok(await admin({ action: 'debug' }), 'debug').message, /Health:/, 'debug reports health')
assert.match(ok(await admin({ action: 'audit' }), 'audit').message, /Write log/, 'audit verifies the chain')
ok(await admin({ action: 'overlaps' }), 'overlaps')
assert.ok(ok(await admin({ action: 'graph' }), 'graph').count >= 2, 'graph overview lists nodes')
ok(await admin({ action: 'graph', id: firstId, depth: 1 }), 'graph')
ok(await admin({ action: 'history', id: firstId }), 'history')
const versions = await admin({ action: 'history', id: firstId })
assert.ok(versions.history.length >= 1, 'history returns the earlier version')
ok(await admin({ action: 'rollback', id: firstId, at: versions.history[0].at, confirm: true }), 'rollback')
ok(await admin({ action: 'block', title: '路由自测不该记的主题' }), 'block')
ok(await admin({ action: 'unblock', title: '路由自测不该记的主题' }), 'unblock')
ok(await admin({ action: 'forgotten' }), 'forgotten')
assert.equal(ok(await admin({ action: 'sweep', dryRun: true }), 'sweep').count, 0, 'nothing is sweepable yet')
ok(await admin({ action: 'bulk', operation: 'pin', ids: [firstId], dryRun: true }), 'bulk')
ok(await admin({ action: 'snapshot' }), 'snapshot')
ok(await admin({ action: 'snapshot', create: true, reason: 'routing self-test' }), 'snapshot')
assert.match(ok(await admin({ action: 'export' }), 'export').message, /Export|export/, 'export writes the mirror')
ok(await admin({ action: 'forget', id: secondId, confirm: true, block: false }), 'forget')

// Pending review round-trip: the same title with very different content is
// queued instead of overwriting, and both decisions are reachable. A fresh title
// is used because `rollback` above restored the older title.
const base = await memory({ action: 'save', title: '路由丙', content: '关于路由自测的第三条：记录团队发布流程，先冻结分支、再打标签、最后通知值班。', importance: 3 })
const pending = await memory({ action: 'save', title: '路由丙', content: '完全不同的内容：讲的是海边礁石、潮汐时间和观测设备，与原来的记录没有共同话题。', importance: 4 })
assert.match(pending.message, /pending_review/, 'a very different rewrite is queued')
assert.ok(ok(await admin({ action: 'review' }), 'review').count >= 1, 'review lists it')
const pendingId = (await admin({ action: 'review' })).memories[0].id
// `approve` may replace the conflicting record and retire the queued one, so it
// must not be assumed to keep the id it was given — read the surviving record.
ok(await admin({ action: 'approve', id: pendingId }), 'approve')

// Merge is routed independently of the review flow: two unrelated records.
const one = await memory({ action: 'save', title: '路由戊', content: '第一条待合并记录：讲的是城市地铁末班车时间与换乘通道的关闭规律。', importance: 2 })
const two = await memory({ action: 'save', title: '路由己', content: '第二条待合并记录：讲的是冷萃咖啡的粉水比、浸泡时长和过滤方式。', importance: 2 })
ok(await admin({ action: 'merge', ids: [one.memories[0].id, two.memories[0].id], confirm: true }), 'merge')

// --- routing failures -------------------------------------------------------
await assert.rejects(() => memory({ action: 'nope' }), /unknown action/, 'an unknown action fails loudly')
await assert.rejects(() => admin({ action: 'nope' }), /unknown action/, 'and so does it on the admin tool')
// Both tools share one dispatcher, so the split is by module, not by permission:
// the tool *schema* is what narrows the surface. What must still hold is that an
// admin action keeps its own guard when reached from either tool.
await assert.rejects(
  () => memory({ action: 'forget', id: firstId }),
  /confirm/,
  'a destructive action still demands its own confirmation',
)

// The prompt block is still produced by the split plugin.
assert.match(registered.context.text(), /^<!-- dsh-memory:begin -->/, 'the digest still renders')

console.log('memory routing self-test: OK')
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})

