/**
 * Snapshot self-test.
 *
 * Rule: destructive actions (sweep / bulk / forget / merge) take a whole-store
 * snapshot first; only the newest three survive; a restore goes into a NEW
 * directory and never touches the live store.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-memory-snap-'))
process.env.DSH_HOME = home
const base = join(home, 'storages', 'memory')

// Real files on disk: snapshots copy directories, not the in-memory store.
await mkdir(join(base, 'memories'), { recursive: true })
await mkdir(join(base, 'forgotten'), { recursive: true })
for (const index of [0, 1]) {
  await writeFile(join(base, 'memories', `m-seed${index}.json`), JSON.stringify({ record: { title: `seed ${index}`, content: 'x' } }), 'utf8')
}
await writeFile(join(base, 'forgotten', 'f-seed.json'), '{}', 'utf8')

function makeApp() {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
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
  const registered = {}
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => ({ ...unit }) } }) } },
    get: () => undefined,
    effect: (cb) => { cb() },
    on: () => () => {},
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: (def) => { registered.tool = def; return () => {} } },
  }
  return { ctx, registered }
}

const app = makeApp()
apply(app.ctx)
await new Promise((r) => setTimeout(r, 80))
const exec = { agent: { id: 'session-snapshot', session: { id: 'session-snapshot', header: {}, deriveMessages: () => [] } } }
const run = (args) => app.registered.tool.execute(args, exec)

// 1. No snapshots yet
const empty = await run({ action: 'snapshot' })
assert.equal(empty.count, 0)
assert.match(empty.message, /No snapshots yet/)

// 2. Manual create copies the real files
const created = await run({ action: 'snapshot', create: true, reason: 'selftest' })
assert.equal(created.count, 1)
assert.match(created.message, /memories 2/)
const firstName = /Snapshot (\S+) created/.exec(created.message)[1]
assert.equal((await run({ action: 'snapshot' })).count, 1)

// 3. forget takes one automatically
const saved = await run({ action: 'save', title: '快照测试记录', content: '这是一条用于验证忘记前自动快照的测试记忆。', importance: 3 })
assert.equal(saved.count, 1)
const forgot = await run({ action: 'forget', id: saved.memories[0].id, confirm: true, block: false })
assert.match(forgot.message, /pre-forget snapshot remains at .*snapshots/)
assert.equal((await run({ action: 'snapshot' })).count, 2)

// 4. dryRun sweep takes nothing; a real sweep takes one
const low = await run({ action: 'save', title: '低价值记录', content: '用于验证清扫前快照的低价值记忆。', importance: 0 })
assert.equal(low.count, 1)
const dry = await run({ action: 'sweep', dryRun: true })
assert.ok(dry.count >= 1, 'dry run should report at least the low-value record')
assert.equal((await run({ action: 'snapshot' })).count, 2, 'dry run must not snapshot')
const swept = await run({ action: 'sweep' })
assert.ok(swept.count >= 1)
assert.match(swept.message, /Snapshot:/)

// 4b. A sweep with nothing to archive must not churn the snapshot ring
const idleBefore = (await run({ action: 'snapshot' })).count
const idleSweep = await run({ action: 'sweep' })
assert.equal(idleSweep.count, 0)
assert.doesNotMatch(idleSweep.message, /Snapshot:/)
assert.equal((await run({ action: 'snapshot' })).count, idleBefore, 'a no-op sweep must not create a snapshot')

// 5. Retention keeps only the newest three
const listed = await run({ action: 'snapshot' })
assert.equal(listed.count, 3, `expected 3 snapshots, got ${listed.count}`)
const snaps = (await readdir(join(base, 'snapshots'))).sort()
assert.equal(snaps.length, 3)
assert.equal(snaps[0].startsWith('2026'), true)

// 6. Restore goes into a NEW directory and copies the files
const newest = snaps[snaps.length - 1]
const target = join(home, 'restored-copy')
const restored = await run({ action: 'snapshot', id: newest, target, confirm: true })
assert.equal(restored.count, 3, 'two memories + one forgotten entry')
const copiedMemories = await readdir(join(target, 'memories'))
assert.equal(copiedMemories.length, 2)
await access(join(target, 'forgotten', 'f-seed.json'))

// 7. Restoring into a non-empty directory is refused (never overwrite in place)
await assert.rejects(
  () => run({ action: 'snapshot', id: newest, target, confirm: true }),
  /already exists and is not empty/,
)

// 8. Bad snapshot names are refused
await assert.rejects(
  () => run({ action: 'snapshot', id: '../etc', target: join(home, 'x'), confirm: true }),
  /invalid snapshot name/,
)

// 9. Confirmation is required to restore
await assert.rejects(
  () => run({ action: 'snapshot', id: newest, target: join(home, 'y') }),
  /confirm/,
)

// 10. Read-only mode blocks create/restore but still lists
const ro = makeApp()
apply(ro.ctx, { readOnly: true })
await new Promise((r) => setTimeout(r, 80))
const roRun = (args) => ro.registered.tool.execute(args, { agent: { id: 'session-ro', session: { id: 'session-ro', header: {}, deriveMessages: () => [] } } })
assert.equal((await roRun({ action: 'snapshot' })).count, 3)
await assert.rejects(() => roRun({ action: 'snapshot', create: true }), /read-only/)

// 11. The switch turns the automatic snapshot off
const off = makeApp()
apply(off.ctx, { snapshotBeforeBulk: false })
await new Promise((r) => setTimeout(r, 80))
const offRun = (args) => off.registered.tool.execute(args, { agent: { id: 'session-off', session: { id: 'session-off', header: {}, deriveMessages: () => [] } } })
const offSaved = await offRun({ action: 'save', title: '关闭快照测试', content: '验证 snapshotBeforeBulk=false 时不产生快照。', importance: 3 })
const offForget = await offRun({ action: 'forget', id: offSaved.memories[0].id, confirm: true, block: false })
assert.doesNotMatch(offForget.message, /Snapshot taken first/)
assert.equal((await offRun({ action: 'snapshot' })).count, 3, 'no new snapshot should appear')

console.log(`memory snapshot self-test: OK (first snapshot ${firstName})`)
// Several app instances wrote indexes/snapshots here; let debounced writes land.
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(home, { recursive: true, force: true }).catch(() => {})