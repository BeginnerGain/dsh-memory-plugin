/**
 * Index fault-injection self-test.
 *
 * The search index is derived state: it is allowed to be wrong on disk, as long
 * as the plugin notices, rebuilds, and keeps answering from the full scan in
 * the meantime. What it is not allowed to do is crash, return a silently
 * incomplete result, or hide a failed disk write behind a healthy self-check.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { bootstrapStore } from '../lib/bootstrap.js'
import { Faults } from '../lib/faults.js'
import { MemoryIndex, computeIndexHash } from '../lib/search.js'
import { INDEX_VERSION } from '../lib/constants.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-index-'))
process.env.DSH_HOME = testHome
const storageDir = join(testHome, 'storages', 'memory')
const indexPath = join(storageDir, 'memory-index.json')

const results = []
async function check(name, body) {
  try {
    await body()
    results.push({ name, ok: true })
    console.log(`  ok   ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  FAIL ${name}: ${error?.message ?? error}`)
  }
}

const recordsFixture = (now) => {
  const out = new Map()
  for (let index = 0; index < 12; index += 1) {
    out.set(`m-fixture-${String(index).padStart(2, '0')}`, {
      id: `m-fixture-${String(index).padStart(2, '0')}`,
      title: `索引夹具记录 ${index}`,
      content: `第 ${index} 条用于索引重建测试的记录，包含可检索的关键词。`,
      summary: '', relatedTo: [], invalidatedAt: '', invalidatedReason: '',
      tags: index % 3 === 0 ? ['身份锚点'] : [], pinned: false, anchor: false,
      importance: 3, origin: 'agent', layer: 'knowledge', review: 'none',
      archived: false, evidence: [], truncatedFrom: 0, injectCount: 0,
      lastInjectedAt: null, useCount: 0, lastUsedAt: null, expiresAt: null,
      gate: { version: 1, status: 'committed', checks: [], committedAt: now },
      createdAt: now, updatedAt: now, contentHash: '0'.repeat(64), schemaVersion: 2,
    })
  }
  return out
}

/**
 * Install the plugin over an in-memory backend, with on-disk index files.
 * @param {object} tables - backend tables.
 * @returns {Promise<{run: Function, store: object, admin: Function}>} plugin.
 */
async function install(tables) {
  const registration = { tools: {} }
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
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
    get: () => undefined,
    effect: (callback) => { callback(); return () => {} },
    on: () => () => {},
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: (definition) => { registration.tools[definition.name] = definition; return () => {} } },
  }
  let store
  apply(ctx, undefined, { onStore: (created) => { store = created } })
  await store.ready
  await new Promise((resolve) => setTimeout(resolve, 150))
  const exec = { agent: { id: 'session-fault-index', session: { id: 'session-fault-index', header: {}, deriveMessages: () => [] } } }
  return {
    store,
    run: (args) => registration.tools.memory.execute(args, exec),
    admin: (args) => registration.tools.memory_admin.execute(args, exec),
  }
}

const freshTables = () => ({ memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() })

// ---------------------------------------------------------------------------
// 1. A corrupted index file is detected, rebuilt, and rewritten.
// ---------------------------------------------------------------------------
{
  await mkdir(storageDir, { recursive: true })
  await writeFile(indexPath, '{ this is not valid json at all', 'utf8')
  const tables = freshTables()
  const now = Date.now()
  for (const [id, record] of recordsFixture(now)) tables.memories.set(id, record)
  const { run, store, admin } = await install(tables)
  await check('corruption: a garbage index file is detected and rebuilt', async () => {
    const debug = await admin({ action: 'debug' })
    assert.equal(debug.debug.ready, true, 'the index must be rebuilt and ready')
    assert.equal(debug.debug.degradedReason, '')
    assert.ok(debug.debug.indexedRecords >= 12)
  })
  await check('corruption: search works after the rebuild', async () => {
    const found = await run({ action: 'search', query: '可检索的关键词' })
    assert.ok(found.count > 0)
  })
  await check('corruption: the index file on disk is valid JSON again', async () => {
    const raw = JSON.parse(await readFile(indexPath, 'utf8'))
    assert.equal(raw.version, INDEX_VERSION)
    assert.equal(raw.storeHash, computeIndexHash(store.records))
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 2. A version-mismatched index is rebuilt, not trusted.
// ---------------------------------------------------------------------------
{
  await mkdir(storageDir, { recursive: true })
  await writeFile(indexPath, JSON.stringify({ version: 999, tagIndex: { stale: ['m-ghost'] }, keywordIndex: {}, categoryIndex: {} }), 'utf8')
  const tables = freshTables()
  const now = Date.now()
  for (const [id, record] of recordsFixture(now)) tables.memories.set(id, record)
  const { admin, run } = await install(tables)
  await check('version: an older/newer index version forces a rebuild', async () => {
    const debug = await admin({ action: 'debug' })
    assert.equal(debug.debug.ready, true)
    assert.ok(debug.debug.indexedRecords >= 12)
    assert.equal(debug.debug.hashMatches, true)
  })
  await check('version: the stale ghost entry no longer resolves', async () => {
    const found = await run({ action: 'search', query: 'stale' })
    assert.equal(found.count, 0)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 3. A structurally damaged but version-matching index (lists point nowhere)
//    must be caught by the self-check and rebuilt.
// ---------------------------------------------------------------------------
{
  await mkdir(storageDir, { recursive: true })
  await writeFile(indexPath, JSON.stringify({
    version: INDEX_VERSION,
    storeHash: 'deadbeefdeadbeefdeadbeefdeadbeef',
    categoryIndex: null,
    tagIndex: 'not-a-map',
    keywordIndex: null,
  }), 'utf8')
  const tables = freshTables()
  const now = Date.now()
  for (const [id, record] of recordsFixture(now)) tables.memories.set(id, record)
  const { admin, run } = await install(tables)
  await check('drift: a structurally broken index is rebuilt from the records', async () => {
    const debug = await admin({ action: 'debug' })
    assert.equal(debug.debug.ready, true)
    assert.equal(debug.debug.missingCount, 0)
    assert.equal(debug.debug.hashMatches, true)
    const found = await run({ action: 'search', query: '索引夹具记录', limit: 50 })
    assert.equal(found.count, 12)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 4. Index drift beyond 10% blocks trust: the bootstrap rebuilds instead of
//    serving a list that has quietly lost most of the store.
// ---------------------------------------------------------------------------
{
  const now = Date.now()
  const records = recordsFixture(now)
  const index = new MemoryIndex(storageDir)
  index.buildFull(new Map([[...records.entries()][0]]))
  await mkdir(storageDir, { recursive: true })
  await index.saveNow(records) // hash of the full store, but only one record indexed
  // Restore the full store's hash so only the drift (not the hash) can catch it.
  const payload = JSON.parse(await readFile(indexPath, 'utf8'))
  index.storeHash = computeIndexHash(records)
  await writeFile(indexPath, JSON.stringify({ ...payload, storeHash: index.storeHash }), 'utf8')
  const tables = freshTables()
  for (const [id, record] of records) tables.memories.set(id, record)
  const { admin } = await install(tables)
  await check('drift: >10% missing records force a rebuild', async () => {
    const debug = await admin({ action: 'debug' })
    assert.equal(debug.debug.ready, true)
    assert.equal(debug.debug.indexedRecords, 12)
    assert.equal(debug.debug.missingCount, 0)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 5. saveNow against an unwritable path: the write rejects, the debounced
//    save() never throws, and the bootstrap reports the failure as a fault.
// ---------------------------------------------------------------------------
{
  await mkdir(testHome, { recursive: true })
  const blocker = join(testHome, 'blocker-file')
  await writeFile(blocker, 'not a directory', 'utf8')
  const index = new MemoryIndex(join(blocker, 'memory'))
  await check('write: saveNow rejects when the index directory cannot be created', async () => {
    index.buildFull(recordsFixture(Date.now()))
    await assert.rejects(() => index.saveNow(), /ENOTDIR|EEXIST|not a directory|EACCES|EPERM/)
  })
  await check('write: the debounced save() swallows the same failure', async () => {
    index.save(undefined, 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  await check('write: bootstrap reports the failed index write as a fault', async () => {
    const faults = new Faults()
    const records = recordsFixture(Date.now())
    const memIndex = {
      ready: false,
      degradedReason: 'index file absent',
      storeHash: '',
      _saveTimer: null,
      async load() {},
      buildFull(store) { this.ready = true; this.storeHash = computeIndexHash(store) },
      async saveNow() { throw new Error('disk full') },
      diagnostics() {
        return {
          ready: true, degradedReason: '', version: INDEX_VERSION, lastSavedAt: 0, saveCount: 0,
          tagCount: 1, keywordCount: 1, categoryCount: 0, indexedRecords: records.size,
          activeRecords: records.size, missingFromIndex: [], missingCount: 0, hashMatches: true,
        }
      },
    }
    const logs = []
    await bootstrapStore({
      ctx: { get: () => undefined },
      store: { ready: Promise.resolve(), unit: {}, ensureBaseline: async () => {} },
      records,
      memIndex,
      faults,
      debugLog: (text) => logs.push(text),
      extractionStats: { attempts: 0, saved: 0, pending: [], failures: {}, timing: {} },
      settings: { readOnly: false },
      state: { disposed: false },
      ops: {},
    })
    assert.ok(faults.list().some((line) => /索引写盘失败/.test(line)), 'a failed index write must stay visible')
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 6. A leftover .tmp file from a crash mid-write does not block the index.
// ---------------------------------------------------------------------------
{
  await mkdir(storageDir, { recursive: true })
  await writeFile(`${indexPath}.tmp`, 'partial write, process died here', 'utf8')
  const tables = freshTables()
  const now = Date.now()
  for (const [id, record] of recordsFixture(now)) tables.memories.set(id, record)
  const { admin } = await install(tables)
  await check('crash: a stale .tmp file does not prevent index rebuild', async () => {
    const debug = await admin({ action: 'debug' })
    assert.equal(debug.debug.ready, true)
    assert.ok(debug.debug.indexedRecords >= 12)
  })
  await rm(testHome, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter((item) => !item.ok)
console.log(`\nindex fault self-test: ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const item of failed) console.error(`- ${item.name}: ${item.error?.stack ?? item.error}`)
  process.exitCode = 1
}
await rm(testHome, { recursive: true, force: true }).catch(() => {})