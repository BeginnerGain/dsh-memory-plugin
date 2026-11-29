/**
 * Preview self-test — the card body used by multi-result tool actions.
 *
 * Rules pinned here:
 * - A preview keeps the record's identity and replaces **only** `content`, so it
 *   stays schema-compatible with the full view (the tool output schema did not
 *   change; the renderer decides whether to print the "use get" hint).
 * - The preview body is the same `cardBody` the prompt digest uses — one source
 *   of truth, so the two can never drift.
 * - A `summary` is shown whole (it is already the short form).
 * - `truncatedFrom` is **not** reused to signal a display cut: that field means
 *   storage really lost content, and `stats` counts it.
 */
import assert from 'node:assert/strict'
import { toView, toPreview, cardBody, formatPromptLine } from '../lib/tiers.js'
import { PROMPT_CONTENT_CHARS } from '../lib/constants.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: overrides.id ?? 'm-preview01',
    title: overrides.title ?? '预览测试',
    content: overrides.content ?? '这是一条用于验证预览的测试记录。',
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    anchor: overrides.anchor ?? false,
    layer: overrides.layer ?? 'self',
    importance: overrides.importance ?? 5,
    review: 'none',
    archived: false,
    archiveReason: '',
    expiresAt: null,
    truncatedFrom: overrides.truncatedFrom ?? 0,
    useCount: 0,
    lastUsedAt: null,
    evidence: overrides.evidence ?? [],
    createdAt: overrides.createdAt ?? CUTOFF - 1000,
    updatedAt: overrides.updatedAt ?? CUTOFF - 1000,
  }
}

// 1. A long body is clipped in the preview and whole in the full view.
const longBody = `${'甲'.repeat(60)}。${'乙'.repeat(200)}`
const rec = record({ content: longBody })
const full = toView(rec)
const preview = toPreview(rec)
assert.equal(full.content, longBody, 'toView keeps the full content')
assert.ok(
  preview.content.length <= PROMPT_CONTENT_CHARS,
  `preview length ${preview.content.length} must fit ${PROMPT_CONTENT_CHARS}`,
)
assert.ok(preview.content.endsWith('…'), 'a display cut must end with an ellipsis')
assert.ok(preview.content.includes('。'), 'clipping should prefer a punctuation boundary')
assert.equal(preview.content, cardBody(rec, PROMPT_CONTENT_CHARS), 'preview body comes from cardBody')

// 2. Same key set as the full view: the output schema needs no new field.
assert.deepEqual(
  Object.keys(preview).sort(),
  Object.keys(full).sort(),
  'a preview must be shape-compatible with the full view',
)

// 3. The prompt digest uses the very same body.
assert.ok(
  formatPromptLine(rec, PROMPT_CONTENT_CHARS).endsWith(cardBody(rec, PROMPT_CONTENT_CHARS)),
  'formatPromptLine must end with cardBody',
)

// 4. A summary is shown whole, not clipped.
const summaryText = '丙'.repeat(180)
const summaryRecord = record({ content: `<!-- summary: ${summaryText} -->\n${'丁'.repeat(500)}` })
assert.equal(toPreview(summaryRecord).content, summaryText)

// 5. A display cut never writes itself into truncatedFrom.
const alreadyCut = record({ content: longBody, truncatedFrom: 5000 })
assert.equal(toPreview(alreadyCut).truncatedFrom, 5000, 'truncatedFrom is preserved')
assert.equal(toPreview(rec).truncatedFrom, 0, 'a preview cut does not set truncatedFrom')

// 6. Short bodies are untouched.
const short = record({ content: '短正文。' })
assert.equal(toPreview(short).content, '短正文。')
assert.ok(!toPreview(short).content.includes('…'))

// 7. An explicit cap is honoured (options object, not a positional number).
const tight = toPreview(record({ content: longBody }), { chars: 40 })
assert.ok(tight.content.length <= 40, `tight preview ${tight.content.length} <= 40`)

// 8. Empty records do not throw.
assert.equal(toPreview(record({ content: '' })).content, '')

// 9. Regression: `map(toPreview)` must not read the array index as a cap.
//    This shipped broken once — record 0 rendered as "…" and record 2 as "2…".
const three = [record({ id: 'm-a', content: longBody }), record({ id: 'm-b', content: longBody }), record({ id: 'm-c', content: longBody })]
const viaMap = three.map(toPreview)
const viaArrow = three.map((item) => toPreview(item))
assert.deepEqual(viaMap, viaArrow, 'map(toPreview) must equal map(item => toPreview(item))')
for (const [index, item] of viaMap.entries()) {
  assert.ok(item.content.length > 100, `record ${index} must keep a real body, got ${JSON.stringify(item.content.slice(0, 8))}`)
}
assert.equal(toPreview(record({ content: longBody }), 0).content.length > 100, true, 'a stray positional argument falls back to the default cap')
assert.equal(toPreview(record({ content: longBody }), 2).content.length > 100, true, 'a stray index does not shrink the body')

// 10. Stored header markers never reach the model.
const marked = record({
  content: '<!-- summary: 一句话摘要 -->\n<!-- related: m-other -->\n正文第一句。正文第二句。',
})
const markedView = toView(marked)
assert.ok(!markedView.content.includes('<!--'), 'content must not expose storage markers')
assert.equal(markedView.summary, '一句话摘要', 'the summary is surfaced as a field')
assert.deepEqual(markedView.relatedTo, ['m-other'], 'related ids stay available as a field')
assert.match(markedView.content, /正文第一句/, 'the body itself survives the strip')

// 11. Renderer: an explicit `summary` field prints only when it differs from the body.
const { TOOL_OUTPUT } = await import('../lib/tool-schema.js')
const renderOne = (args, memory) => TOOL_OUTPUT.render(
  args,
  { action: args.action, count: 1, message: '', memories: [memory] },
)[0].text
assert.ok(renderOne({ action: 'get' }, markedView).includes('summary: 一句话摘要'), 'full view shows the summary')
assert.ok(!renderOne({ action: 'search' }, toPreview(marked)).includes('summary: 一句话摘要'), 'preview must not repeat it')

// 12. Renderer: the hint prints once per result, and only for preview actions.
const one = { ...full, content: '截断后的正文…' }
const render = (args) => TOOL_OUTPUT.render(args, { action: args.action, count: 1, message: 'Found 1 memory', memories: [one] })[0].text

const searchText = render({ action: 'search' })
assert.ok(searchText.includes('preview only'), 'search result must say it is a preview')
assert.equal(searchText.split('preview only').length - 1, 1, 'the hint appears once, not per record')
assert.ok(!render({ action: 'search', full: true }).includes('preview only'), 'full: true suppresses the hint')
assert.ok(!render({ action: 'get' }).includes('preview only'), 'single-record actions get no hint')
for (const action of ['list', 'browse', 'review', 'bulk']) {
  assert.ok(render({ action }).includes('preview only'), `${action} is a preview action`)
}

console.log('memory preview self-test: OK')
