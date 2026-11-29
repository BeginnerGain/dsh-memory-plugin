/**
 * Digest self-test — fixed-budget packing.
 *
 * Rules pinned here:
 * - A card is shortened once at a natural boundary instead of being skipped in
 *   favour of a later (lesser) record.
 * - When the budget cannot hold a meaningful card, nothing is force-inserted and
 *   the digest says so.
 * - `dropped` is reported, so "not injected" is never invisible.
 */
import assert from 'node:assert/strict'
import { promptDigest, formatPromptLine, clipAtBoundary, MIN_CARD_CHARS, OMITTED_NOTE } from '../lib/tiers.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: overrides.id ?? `m-${Math.random().toString(16).slice(2, 10)}`,
    title: overrides.title ?? '测试记录',
    content: overrides.content ?? '这是一条用于验证注入装配的测试记录，长度足够产生一行卡片。',
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    anchor: overrides.anchor ?? false,
    layer: overrides.layer ?? 'self',
    importance: overrides.importance ?? 5,
    review: 'none',
    archived: false,
    useCount: 0,
    lastUsedAt: null,
    evidence: overrides.evidence ?? [],
    createdAt: overrides.createdAt ?? CUTOFF - 1000,
    updatedAt: overrides.updatedAt ?? CUTOFF - 1000,
  }
}

function storeOf(list) {
  const map = new Map()
  for (const item of list) map.set(item.id, item)
  return map
}

// 1. Boundary clipping keeps punctuation and reports the cut
const longText = `${'甲'.repeat(60)}。${'乙'.repeat(60)}`
const clipped = clipAtBoundary(longText, 80)
assert.ok(clipped.length <= 80, `clipped length ${clipped.length}`)
assert.ok(clipped.endsWith('…'), 'a cut must end with an ellipsis')
assert.ok(clipped.includes('。'), 'clipping should prefer a punctuation boundary')
assert.equal(clipAtBoundary('短文本', 80), '短文本', 'short text is untouched')

// 2. formatPromptLine clips the body, not the framing
const line = formatPromptLine(record({ content: '丙'.repeat(400) }), 50)
assert.ok(line.includes('…'), 'long body must be clipped')
assert.ok(line.length < 200, 'the card stays small')

// 3. Budget packing: body stays inside the budget and reports drops
// (structural + grandfathered createdAt -> resident, so they land in the memory
//  block instead of the identity block)
const many = Array.from({ length: 6 }, (_, index) => record({
  id: `m-pack${index}`,
  title: `注入测试${index}`,
  layer: 'structural',
  importance: 5,
  content: '这是一段比较长的正文，用来把注入预算吃满，从而让后面的记录放不进来。'.repeat(3),
  updatedAt: CUTOFF - 1000 - index,
}))
const digest = promptDigest(storeOf(many), { promptBudgetChars: 400, maxPromptRecords: 6, identityBlock: false })
// Framing (header, omission note) is not part of the card budget, exactly as the
// header never was; only the cards are measured against `promptBudgetChars`.
const body = digest.split('\n')
  .filter((line) => !line.startsWith('<!--') && line !== OMITTED_NOTE)
  .slice(1).join('\n')
assert.ok(body.length <= 400, `body ${body.length} must stay inside 400`)
assert.match(digest, /## Recalled memories \(showing \d+ of 6 active/)
assert.match(digest, /dropped [1-9]/, 'dropped count must be visible')
assert.match(digest, /left out of this block are not deleted/, 'omission must be stated as non-deletion')
assert.doesNotMatch(digest, /budget \d+\//, 'budget bookkeeping stays out of the model-facing header')

// 3b. A card whose framing is too fat is skipped, not allowed to block a
//     smaller card behind it (the old "one long record hides everything" bug).
const huge = record({
  id: 'm-huge',
  title: '超长标题'.repeat(30),
  tags: ['很长的标签'.repeat(3), '还有标签'.repeat(3)],
  layer: 'structural',
  importance: 5,
  content: '正文'.repeat(40),
  updatedAt: CUTOFF - 500,
})
const small = record({ id: 'm-small', title: '短标题', layer: 'structural', importance: 5, content: '短正文。', updatedAt: CUTOFF - 900 })
const packed2 = promptDigest(storeOf([huge, small]), { promptBudgetChars: 200, maxPromptRecords: 6, identityBlock: false })
assert.match(packed2, /短标题/, 'a smaller later card must still fit')
assert.match(packed2, /dropped 1/)

// 4. A budget too small for a meaningful card injects nothing and says so
const tiny = promptDigest(storeOf(many), { promptBudgetChars: 40, maxPromptRecords: 6, identityBlock: false })
assert.doesNotMatch(tiny, /^- \[/m, 'no card may be force-inserted')
assert.match(tiny, /none of 6 resident memories fit/, 'the digest must explain the empty block')
assert.match(tiny, new RegExp(`dropped 6`))

// 5. Identity records are not duplicated into the memory block
const identity = record({ id: 'm-identity', title: '身份锚点', anchor: true, layer: 'self' })
const identityDigest = promptDigest(storeOf([identity]), { promptBudgetChars: 400 })
assert.match(identityDigest, /## Identity anchors/)
assert.equal(identityDigest.match(/身份锚点/g).length, 1, 'identity record appears once')

// 6. Dynamic section only appears when something fits
const resident = record({ id: 'm-resident', title: '常驻一条', layer: 'self' })
const dynamic = record({ id: 'm-dynamic', title: '动态一条', layer: 'knowledge', importance: 3 })
const withDynamic = promptDigest(storeOf([resident, dynamic]), { promptBudgetChars: 600 }, { dynamicIds: ['m-dynamic'] })
assert.match(withDynamic, /## Context-relevant memories/)
assert.match(withDynamic, /动态一条/)
const withoutDynamic = promptDigest(storeOf([resident, dynamic]), { promptBudgetChars: 600 }, { dynamicIds: [] })
assert.doesNotMatch(withoutDynamic, /## Context-relevant memories/)
const squeezed = promptDigest(storeOf([resident, dynamic]), { promptBudgetChars: 600 }, { dynamicIds: ['m-dynamic'], dynamicBudget: 50 })
assert.doesNotMatch(squeezed, /## Context-relevant memories/, 'a dynamic card that cannot fit is simply absent')

// 7. Minimum card size is a real floor
assert.ok(MIN_CARD_CHARS >= 40)
console.log('memory digest self-test: OK')