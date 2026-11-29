/**
 * Injection self-test — what the model is made to read, and what a write
 * receipt is allowed to claim.
 *
 * Rules pinned here:
 * - a tag already visible in the title or summary is not repeated on the card;
 * - at most `PROMPT_TAGS` tags per card, and no `[tags: …]` segment at all when
 *   nothing survives;
 * - the digest header carries no budget bookkeeping, only how much of the store
 *   is being shown;
 * - omission is stated as non-deletion, and only when something was omitted;
 * - a resident write that does not reach the block says so in its receipt,
 *   computed by the same packer the next request will use.
 */
import assert from 'node:assert/strict'
import {
  promptDigest, formatPromptLine, promptTags, PROMPT_TAGS,
  injectionStatusOf, capacityNotice, OMITTED_NOTE,
} from '../lib/tiers.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: overrides.id ?? `m-${Math.random().toString(16).slice(2, 10)}`,
    title: overrides.title ?? '测试记录',
    content: overrides.content ?? '这是一条用于验证注入装配的测试记录，长度足够产生一行卡片。',
    summary: overrides.summary ?? '',
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    anchor: overrides.anchor ?? false,
    layer: overrides.layer ?? 'knowledge',
    importance: overrides.importance ?? 3,
    review: 'none',
    archived: false,
    useCount: 0,
    lastUsedAt: null,
    invalidatedAt: '',
    invalidatedReason: '',
    evidence: [],
    createdAt: overrides.createdAt ?? CUTOFF - 1000,
    updatedAt: overrides.updatedAt ?? CUTOFF - 1000,
  }
}

function storeOf(list) {
  const map = new Map()
  for (const item of list) map.set(item.id, item)
  return map
}

// A resident record: structural + top importance + a resident category tag.
function resident(id, overrides = {}) {
  return record({
    id,
    layer: 'structural',
    importance: 5,
    tags: ['用户偏好'],
    ...overrides,
  })
}

// 1. Tags that repeat the title or summary are not repeated on the card.
const titled = record({
  title: '用户语言偏好',
  summary: '回复用简体中文',
  tags: ['用户偏好', '语言', '简体中文', '多余一', '多余二', '多余三'],
})
// `语言` and `简体中文` are already readable in the title/summary; `用户偏好` is
// not a substring of `用户语言偏好`, so it stays — the rule is "already visible",
// not "about the same thing".
const shownTags = promptTags(titled)
assert.deepEqual(shownTags, ['用户偏好', '多余一', '多余二'], 'visible words are dropped, the cap applies')
assert.ok(!shownTags.includes('语言'), 'a tag inside the title is dropped')
assert.ok(!shownTags.includes('简体中文'), 'a tag inside the summary is dropped')
assert.equal(shownTags.length, PROMPT_TAGS)
const titledLine = formatPromptLine(titled, 220)
assert.ok(titledLine.includes('[tags: 用户偏好, 多余一, 多余二]'), 'the surviving tags are shown')
assert.ok(!titledLine.includes('简体中文,') && !titledLine.includes('语言,'), 'visible words are not repeated')

// 2. A card whose tags are all already visible shows no tags segment at all.
const allDup = record({ title: '记忆系统评估', tags: ['记忆系统', '评估'] })
assert.deepEqual(promptTags(allDup), [])
assert.ok(!formatPromptLine(allDup, 220).includes('[tags:'), 'no empty brackets')
assert.ok(!formatPromptLine(allDup, 220).includes('[]'), 'no empty brackets')

// 2b. Parent and child of the same category: the child already says the parent.
const nested = record({ title: '别的东西', tags: ['技术架构', '技术架构/记忆系统', '记忆系统/评估'] })
assert.deepEqual(promptTags(nested), ['技术架构/记忆系统', '记忆系统/评估'], 'a parent tag is dropped when its child is present')

// 3. Header: how much of the store is shown, and nothing about budgets.
const one = resident('m-one', { title: '常驻一条' })
const alone = promptDigest(storeOf([one]), { promptBudgetChars: 400 })
assert.match(alone, /## Recalled memories \(showing 1 of 1 active\)/)
assert.doesNotMatch(alone, /budget \d+\//, 'budget numbers moved to `debug`')
assert.ok(!alone.includes(OMITTED_NOTE), 'nothing was omitted, so nothing is said')

// 4. Omission is named as non-deletion, and only when it happened.
const two = resident('m-two', { title: '常驻两条', updatedAt: CUTOFF - 2000 })
const trimmed = promptDigest(storeOf([one, two]), { promptBudgetChars: 400, maxPromptRecords: 1, identityBlock: false })
assert.match(trimmed, /dropped 1/)
assert.ok(trimmed.includes(OMITTED_NOTE), 'the drop must be explained as "still stored"')

// 5. Receipt: a resident write inside the cap is injected, past it is not.
const settings = { maxPromptRecords: 2, identityBlock: false }
const a = resident('m-a', { title: '甲', updatedAt: CUTOFF - 100 })
const b = resident('m-b', { title: '乙', updatedAt: CUTOFF - 200 })
const c = resident('m-c', { title: '丙', updatedAt: CUTOFF - 300 })
const store = storeOf([a, b, c])
assert.equal(injectionStatusOf(store, a, settings).injected, true, 'the top card is injected')
const overCap = injectionStatusOf(store, c, settings)
assert.equal(overCap.injected, false)
assert.equal(overCap.block, 'memory')
assert.equal(overCap.shown, 2)
assert.equal(overCap.cap, 2)
assert.equal(overCap.reason, 'over-cap')
const notice = capacityNotice(overCap)
assert.match(notice, /Not injected: the resident block already holds 2 of at most 2 cards/)
assert.match(notice, /stored and searchable/)

// 6. Search-only records are silent: the receipt must not apologise for the design.
const knowledge = record({ id: 'm-k', title: '普通一条', layer: 'knowledge', importance: 3 })
const knowledgeStatus = injectionStatusOf(storeOf([knowledge]), knowledge, {})
assert.equal(knowledgeStatus.reason, 'search-only')
assert.equal(capacityNotice(knowledgeStatus), '', 'a knowledge record says nothing')

// 7. Identity block: a self record that loses the identity cut may still be
//    injected from the memory block; only one that makes neither block is
//    reported, and the notice names the identity block.
const selfA = record({ id: 'm-self-a', title: '锚点甲', layer: 'self', anchor: true, pinned: true, importance: 5, updatedAt: CUTOFF - 100 })
const selfB = record({ id: 'm-self-b', title: '锚点乙', layer: 'self', anchor: true, pinned: true, importance: 5, updatedAt: CUTOFF - 200 })
const selfC = record({ id: 'm-self-c', title: '锚点丙', layer: 'self', anchor: true, pinned: true, importance: 5, updatedAt: CUTOFF - 300 })
const selfSettings = { identityRecords: 1, maxPromptRecords: 1 }
const selfStore = storeOf([selfA, selfB, selfC])
assert.equal(injectionStatusOf(selfStore, selfA, selfSettings).block, 'identity')
assert.equal(injectionStatusOf(selfStore, selfA, selfSettings).injected, true)
assert.equal(injectionStatusOf(selfStore, selfB, selfSettings).block, 'memory', 'the spill keeps it visible')
assert.equal(injectionStatusOf(selfStore, selfB, selfSettings).injected, true)
const selfOver = injectionStatusOf(selfStore, selfC, selfSettings)
assert.equal(selfOver.injected, false)
assert.equal(selfOver.block, 'identity')
assert.match(capacityNotice(selfOver), /identity block/)

// 8. Archived / pending records are not "over capacity" and get no notice.
const archived = { ...resident('m-arch', { title: '归档一条' }), archived: true }
assert.equal(capacityNotice(injectionStatusOf(storeOf([archived]), archived, settings)), '')
const pending = { ...resident('m-pend', { title: '待审一条' }), review: 'pending' }
assert.equal(capacityNotice(injectionStatusOf(storeOf([pending]), pending, settings)), '')

console.log('memory injection self-test: OK')
