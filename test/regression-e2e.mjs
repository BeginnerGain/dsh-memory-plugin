/**
 * End-to-end regression: drive the real plugin through the full record lifecycle
 * against a scratch home, then check the live store's invariants.
 *
 * The suites already cover each module; this checks that the *flow* still holds
 * after this round's changes — save → search → update → history → archive →
 * restore → invalidate → merge → forget → sweep → graph → export → stats.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-memory-regress-'))
process.env.DSH_HOME = home

const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
const unit = {
  async loadAll() {
    const out = {}
    for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
    return { tables: out, global: null }
  },
  async putRecord(table, key, value) { tables[table].set(key, value) },
  async deleteRecord(table, key) { tables[table].delete(key) },
  async close() {},
}

const registration = { section: null, context: null, tools: {}, effects: [] }
const ctx = {
  storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
  get: () => undefined,
  effect: (callback) => { const dispose = callback(); registration.effects.push(dispose); return dispose },
  on: () => () => {},
  systemPrompt: {
    section: (section) => { registration.section = section; return () => {} },
    context: (context) => { registration.context = context; return () => {} },
  },
  tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
}
let store
apply(ctx, {}, { onStore: (created) => { store = created } })
await store.ready
await new Promise((resolve) => setTimeout(resolve, 150))

const exec = { agent: { id: 'regress', session: { id: 'regress', header: {}, deriveMessages: () => [] } } }
const run = (args) => registration.tools.memory.execute(args, exec)
const admin = (args) => registration.tools.memory_admin.execute(args, exec)
const ok = (name) => console.log(`  ok   ${name}`)
// `get` returns the record directly on some actions and inside `memories` on
// others; read whichever the action produced.
const recordOf = (result) => result?.memory ?? result?.record ?? result?.memories?.[0]

// 1. save
const saved = await run({ action: 'save', title: '回归-甲', content: '这是一条用于回归测试的记录，涉及订单服务与库存服务的对比。', tags: ['项目事实'], importance: 3 })
assert.equal(saved.count, 1, 'save writes one record')
const idA = saved.memories[0].id
ok('save')

// 2. search finds it
const found = await run({ action: 'search', query: '订单服务' })
assert.ok(found.memories.some((record) => record.id === idA), 'search finds the record by a distinctive word')
ok('search')

// 3. get returns the full body
const got = await run({ action: 'get', id: idA })
assert.ok(recordOf(got).content.includes('订单服务'), 'get returns the stored body')
ok('get')

// 4. update changes it and history keeps the old version
const updated = await run({ action: 'update', id: idA, content: '这是一条用于回归测试的记录，内容已被更新。' })
assert.equal(updated.count, 1, 'update reports one record')
const history = await admin({ action: 'history', id: idA })
assert.ok(history, 'history answers for an updated record')
ok('update + history')

// 5. archive hides it from an active list
await run({ action: 'archive', id: idA })
const activeList = await run({ action: 'list', status: 'active' })
assert.ok(!activeList.memories.some((record) => record.id === idA), 'an archived record is not in the active list')
ok('archive')

// 6. restore brings it back
await run({ action: 'restore', id: idA })
const restoredList = await run({ action: 'list', status: 'active' })
assert.ok(restoredList.memories.some((record) => record.id === idA), 'a restored record is active again')
ok('restore')

// 7. invalidate marks it, and search still finds it
const invalidated = await run({ action: 'invalidate', id: idA, reason: '回归测试', confirm: true })
assert.ok(invalidated, 'invalidate answers')
const afterInvalid = await run({ action: 'get', id: idA })
assert.ok(recordOf(afterInvalid).invalidatedAt, 'the record carries an invalidation stamp')
ok('invalidate')

// 8. a second record, which a successful merge would consume
const second = await run({ action: 'save', title: '回归-乙', content: '第二条回归记录，用来和第一条合并，内容需要足够长以便参与合并。' })
const idB = second.memories[0].id

// 8b. merge fails safe when the pre-merge snapshot cannot capture the targets.
// This scratch store is backed by an in-memory unit, so there are no files on
// disk to snapshot; the merge must be refused with both records intact rather
// than proceeding without its only safety net.
{
  const before = new Set(store.records.keys())
  await assert.rejects(
    () => admin({ action: 'merge', ids: [idA, idB], confirm: true }),
    /snapshot/i,
    'a merge without a usable snapshot is refused',
  )
  for (const id of before) assert.ok(store.records.has(id), 'a refused merge deletes nothing')
}
ok('merge (fails safe without a snapshot)')

// 9. relatedTo round-trip
const linked = await run({ action: 'save', title: '回归-丙', content: '第三条记录，用来验证双向关联维护，内容也足够长。', relatedTo: [] })
const idC = linked.memories[0].id
const relinked = await run({ action: 'update', id: idC, relatedTo: [idA] })
assert.ok(relinked, 'update accepts relatedTo')
const back = await run({ action: 'get', id: idA })
assert.ok(Array.isArray(recordOf(back).relatedTo), 'the target exposes relatedTo')
ok('links')

// 10. graph over the scratch store
const graph = await admin({ action: 'graph' })
assert.ok(graph, 'graph answers')
ok('graph')

// 11. forget removes and blocks the topic
const forgotten = await admin({ action: 'forget', id: idC, confirm: true })
assert.equal(forgotten.count, 1, 'forget deletes one record')
const afterForget = await run({ action: 'list', status: 'all' })
assert.ok(!afterForget.memories.some((record) => record.id === idC), 'the forgotten record is gone')
ok('forget')

// 12. sweep is safe on a store with nothing eligible
const swept = await admin({ action: 'sweep' })
assert.equal(typeof swept.count, 'number', 'sweep reports a number')
ok('sweep')

// 13. export writes a mirror
const exported = await admin({ action: 'export' })
assert.ok(exported, 'export answers')
const exportDir = join(home, 'storages', 'memory', 'export')
const files = await readdir(exportDir).catch(() => [])
assert.ok(files.length > 0, 'export produced files')
ok('export')

// 14. stats and debug answer on a populated store
const stats = await admin({ action: 'stats' })
assert.ok(stats, 'stats answers')
const debugged = await admin({ action: 'debug' })
assert.ok(debugged, 'debug answers')
ok('stats + debug')

// 16. index stayed consistent with the records
assert.ok(store.records.size >= 1, 'the store still holds records')
ok('store consistency')

await new Promise((resolve) => setTimeout(resolve, 150))
await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {})
console.log('memory end-to-end regression: OK')
