/**
 * Extraction-prompt self-test.
 *
 * Deliberately functional, not "the prompt contains this sentence": prose is
 * policy and only time can show whether a model obeys it. What *can* be pinned
 * is everything the prompt must make machine-actionable:
 *
 * - the caller's contract holds for empty inputs (both lists collapse to "(none)");
 * - current memories and blocked topics actually reach the model, or it cannot
 *   avoid duplicates and cannot honour a forgotten topic;
 * - the record shape printed at the end **parses as JSON and is a legal
 *   record** — a template the model copies verbatim must not produce an invalid
 *   `evidence_kind`, which is exactly how a real bug got in once;
 * - the record cap is stated, and the conversation passes through unmangled.
 */
import assert from 'node:assert/strict'
import { buildExtractionPrompt } from '../lib/prompts.js'
import { EXTRACT_EVIDENCE_KINDS, EXTRACT_MAX_RECORDS } from '../lib/constants.js'

const CUTOFF = 1795219200000

function existing(overrides = {}) {
  return {
    title: overrides.title ?? '既有记忆',
    content: overrides.content ?? '一条已经存过的记忆正文。',
    importance: overrides.importance ?? 3,
    archived: overrides.archived ?? false,
    updatedAt: overrides.updatedAt ?? CUTOFF,
  }
}

// 1. Empty inputs follow the documented contract: both sections say "(none)".
const empty = buildExtractionPrompt('USER: 随便聊两句', [], [])
assert.equal((empty.match(/\(none\)/g) ?? []).length, 2, 'both lists must render as (none)')

// 2. Current memories reach the model, so it can reuse a title instead of
//    creating a near-duplicate.
const withExisting = buildExtractionPrompt('USER: 接着改那个插件', [existing({ title: '插件配色约定' })], [])
assert.ok(withExisting.includes('插件配色约定'), 'existing titles must be visible to the extractor')

// 3. Archived records are not offered as merge targets.
const archivedOnly = buildExtractionPrompt('USER: x', [existing({ title: '已归档的一条', archived: true })], [])
assert.equal(archivedOnly.includes('已归档的一条'), false, 'archived records must not be offered for merging')

// 4. Blocked topics reach the model — the only way a forgotten topic is honoured.
const blocked = buildExtractionPrompt('USER: x', [], [{ title: '那个话题', updatedAt: CUTOFF }])
assert.ok(blocked.includes('那个话题'), 'blocked topics must be visible to the extractor')

// 5. The printed record shape is legal: it parses, its evidence kind is one the
//    caller accepts, and it never asks for an anchor.
const shapeLine = empty.split('\n').reverse().find((line) => line.trim().startsWith('{"title"'))
assert.ok(shapeLine, 'the prompt must print a record shape')
const shape = JSON.parse(shapeLine)
assert.equal(EXTRACT_EVIDENCE_KINDS.includes(shape.evidence_kind), true, `shape uses an illegal evidence_kind: ${shape.evidence_kind}`)
assert.equal(shape.anchor, false, 'the shape must never suggest an anchor')
assert.equal(typeof shape.expiresAt, 'object', 'expiresAt should be the null default')
assert.ok(1 <= shape.importance && shape.importance <= 5)

// 6. The cap is stated as a number, and non-ASCII conversation text survives.
const prompt = buildExtractionPrompt('USER: 她说「这张专辑很好听」\nASSISTANT: 记下了', [], [])
assert.ok(prompt.includes(String(EXTRACT_MAX_RECORDS)), 'the record cap must be stated')
assert.ok(prompt.includes('这张专辑很好听'), 'conversation text must pass through unmangled')

console.log('memory extraction prompt self-test: OK')
