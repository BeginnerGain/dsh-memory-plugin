/**
 * Anchor gate self-test — pins the rule that `anchor` is a deliberate, manual
 * decision, never something the automated paths can grant.
 *
 * Rules pinned here:
 * - Granting `anchor: true` through `save`/`update` requires `confirm: true`
 *   on the same call; without it the write is rejected and nothing is stored.
 * - Updating a record that is already anchored needs no confirmation — the
 *   anchor is preserved, not re-granted.
 * - Automated extraction never anchors and never picks a resident layer: the
 *   record is handed to `saveMemory` as `anchor: false` + `layer: contextual`,
 *   and `capAutomatedLayer` caps it at `knowledge` even if evidence promotes it.
 * - `rescore` cannot add an anchor (it may only keep the existing one). That is
 *   checked at the source level below, since rescore needs a live model call.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { saveExtracted } from '../lib/extract.js'
import { capAutomatedLayer } from '../lib/tiers.js'

const testHome = await mkdtemp(join(tmpdir(), 'dsh-memory-anchor-'))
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
  id: 'session-anchor-gate',
  header: {},
  deriveMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: '测试 anchor 需要 confirm 的闸门。' }] }]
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

const exec = { agent: { id: 'session-anchor-gate', session } }
const mem = (args) => tools.get('memory').execute(args, exec)
const admin = (args) => tools.get('memory_admin').execute(args, exec)

// 1. Granting an anchor without confirm is rejected and stores nothing.
const refused = await mem({
  action: 'save',
  title: '不该成为锚点的记录',
  content: '这是一段本应被拒绝的内容，用来验证没有 confirm 时 anchor 无法生效。',
  anchor: true,
})
assert.equal(refused.count, 0, 'anchor without confirm must be rejected')
assert.match(refused.message, /anchor/, 'rejection must name the anchor gate')
const stats0 = await admin({ action: 'stats' })
assert.match(stats0.message, /0 stored/, 'rejected anchor write must not store a record')

// 2. The same write with confirm becomes an anchored self record.
const anchored = await mem({
  action: 'save',
  title: '确认过的锚点',
  content: '这是一条通过 confirm 明确授予 anchor 的记录，只用于测试。',
  anchor: true,
  confirm: true,
})
assert.equal(anchored.count, 1, 'confirmed anchor write must succeed')
assert.equal(anchored.memories[0].anchor, true)
assert.equal(anchored.memories[0].layer, 'self')

// 3. Editing an already-anchored record needs no confirmation.
const edited = await mem({
  action: 'update',
  id: anchored.memories[0].id,
  content: '这是一条通过 confirm 明确授予 anchor 的记录，后来补充了半句话。',
})
assert.equal(edited.count, 1, 'updating an anchored record must not require confirm again')
assert.equal(edited.memories[0].anchor, true, 'the anchor must be preserved')

// 4. Adding an anchor to an ordinary record by update is rejected too.
const plain = await mem({
  action: 'save',
  title: '普通记录',
  content: '普通记录不应该被悄悄提升成身份层。',
})
assert.equal(plain.count, 1)
const badUpdate = await mem({ action: 'update', id: plain.memories[0].id, anchor: true })
assert.equal(badUpdate.count, 0, 'update must not grant an anchor without confirm')
assert.match(badUpdate.message, /anchor/)

// 6. Extracted content similar to a protected identity stays separate instead
//    of being auto-appended to it by saveMemory's overlap merge.
const protectedAnchor = await mem({
  action: 'save',
  title: '睡眠环境偏好',
  content: '我喜欢在深夜里工作和写作，喜欢安静的环境，讨厌早晨被打扰。',
  anchor: true,
  confirm: true,
})
const protectedContent = protectedAnchor.memories[0].content
const extractedOverlap = await mem({
  action: 'save',
  title: '抽取到的偏好',
  content: '喜欢安静的环境，讨厌早晨被打扰。',
  importance: 1,
  layer: 'contextual',
  origin: 'extracted',
  anchor: false,
})
assert.notEqual(extractedOverlap.memories[0].id, protectedAnchor.memories[0].id, 'extraction does not merge into the anchor')
assert.equal((await mem({ action: 'get', id: protectedAnchor.memories[0].id })).memories[0].content, protectedContent, 'the protected anchor body is unchanged')

// 7. Extraction strips the anchor and hides the layer decision.
const captured = []
await saveExtracted(
  { id: 'session-anchor-gate' },
  { title: '提取器想加锚点', content: '提取器试图给自己加锚点并指定图的层。', importance: 5, anchor: true, evidence_kind: 'user_statement' },
  { records: new Map() },
  async (args) => { captured.push(args) },
)
assert.equal(captured.length, 1, 'saveExtracted must hand the record to saveMemory once')
assert.equal(captured[0].anchor, false, 'extraction must never pass anchor: true')
assert.equal(captured[0].layer, 'contextual', 'extraction must not pick a resident layer')
assert.equal(captured[0].origin, 'extracted')

// 6. capAutomatedLayer keeps extracted writes out of self/structural.
assert.equal(capAutomatedLayer('structural', 'extracted'), 'knowledge')
assert.equal(capAutomatedLayer('self', 'extracted'), 'knowledge')
assert.equal(capAutomatedLayer('contextual', 'extracted'), 'contextual')
assert.equal(capAutomatedLayer('knowledge', 'extracted'), 'knowledge')
assert.equal(capAutomatedLayer('structural', 'agent'), 'structural', 'manual writes keep their layer')
assert.equal(capAutomatedLayer('self', undefined), 'self', 'no origin means a manual write')

// 7. rescore keeps an anchor but cannot add one (source-level check: it has no
//    model in this harness, so the invariant is pinned where it is written).
const operationsSource = await readFile(new URL('../lib/ops-rescore.js', import.meta.url), 'utf8')
assert.match(
  operationsSource,
  /const nextAnchor = record\.anchor === true/,
  'rescore must read only the existing anchor',
)
assert.doesNotMatch(
  operationsSource,
  /record\.anchor \|\| item\.anchor/,
  'rescore must not OR in the model-supplied anchor',
)

console.log('memory anchor-gate self-test: OK')
// Version snapshots are written off the hot path; let them land before the
// scratch home is removed, or Windows reports ENOTEMPTY mid-write.
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(testHome, { recursive: true, force: true }).catch(() => {})
