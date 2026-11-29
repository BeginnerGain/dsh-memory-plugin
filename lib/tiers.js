/**
 * Tiering, residency, evidence ranking, and system-prompt digest assembly.
 * @module lib/tiers
 */

import {
  MAX_IMPORTANCE, RESIDENT_IMPORTANCE, RESIDENT_GRANDFATHER_MS,
  UNUSED_ARCHIVE_MS, DELETE_CANDIDATE_IMPORTANCE,
  MAX_EVIDENCE, EVIDENCE_KIND_RANK, RESIDENT_CATEGORIES,
  PROMPT_RECORDS, PROMPT_CONTENT_CHARS,
  IDENTITY_RECORDS, IDENTITY_CONTENT_CHARS, IDENTITY_BUDGET_CHARS,
  PROMPT_BUDGET_CHARS, DIGEST_SENTINEL_BEGIN, DIGEST_SENTINEL_END,
} from './constants.js'
import { positiveInt, normalizeEvidenceKind } from './normalize.js'
import {
  isInvalidated, invalidationOf, relatedOf, summaryOf, plainContentOf,
} from './markers.js'

/**
 * Effective importance; pinned and anchored records always rank highest.
 * @param {object} record - record.
 * @returns {number} effective 0-5 score.
 */
export function effectiveScore(record) {
  return record.anchor || record.pinned ? MAX_IMPORTANCE : record.importance
}

export function isResidentCategoryTag(tag, residentCategories = RESIDENT_CATEGORIES) {
  const list = residentCategories instanceof Set
    ? residentCategories
    : new Set(Array.isArray(residentCategories) ? residentCategories : RESIDENT_CATEGORIES)
  if (list.has(tag)) return true
  for (const category of list) {
    if (tag.startsWith(`${category}/`)) return true
  }
  return false
}

/**
 * @param {object} record - record.
 * @param {object} [settings] - optional plugin settings (for `residentCategories`).
 * @returns {boolean} whether the record is recalled every turn.
 */
export function isResident(record, settings = {}) {
  if (record.review === 'pending' || record.archived) return false
  if (isInvalidated(record)) return false
  if (record.layer === 'self') return true
  if (record.layer === 'structural') {
    if (record.importance >= RESIDENT_IMPORTANCE) {
      return (record.tags ?? []).some((tag) => isResidentCategoryTag(tag, settings?.residentCategories))
        || (record.createdAt ?? 0) < RESIDENT_GRANDFATHER_MS
    }
  }
  return false
}

/**
 * @param {object} record - record.
 * @param {object} [settings] - optional plugin settings.
 * @returns {'resident'|'normal'|'candidate'|'archived'|'pending'|'invalidated'} recall tier.
 */
export function tierOf(record, settings = {}) {
  if (record.review === 'pending') return 'pending'
  if (record.archived) return 'archived'
  if (isInvalidated(record)) return 'invalidated'
  if (isResident(record, settings)) return 'resident'
  if (record.layer === 'structural' || record.layer === 'knowledge') return 'normal'
  return 'candidate'
}

/**
 * @param {object} record - record.
 * @returns {number} sort rank: resident 3, normal 2, candidate 1, archived 0, invalidated -1.
 */
export function tierRank(record) {
  const tier = tierOf(record)
  if (tier === 'resident') return 3
  if (tier === 'normal') return 2
  if (tier === 'candidate') return 1
  if (tier === 'invalidated') return -1
  return 0
}

/**
 * @param {object} record - record.
 * @param {number} now - current time.
 * @returns {boolean} whether the archive rule would archive this record.
 */
export function shouldAutoArchive(record, now) {
  if (record.review === 'pending' || record.archived || record.pinned || record.anchor) return false
  if (effectiveScore(record) > 1) return false
  if (record.useCount > 0 && record.lastUsedAt !== null && now - record.lastUsedAt <= UNUSED_ARCHIVE_MS) {
    return false
  }
  return true
}

/**
 * @param {object} record - record.
 * @param {number} now - current time.
 * @returns {boolean} whether the record is a delete candidate.
 */
export function isDeleteCandidate(record, now) {
  return !record.archived
    && record.expiresAt !== null
    && record.expiresAt <= now
    && effectiveScore(record) <= DELETE_CANDIDATE_IMPORTANCE
    && !record.pinned
    && !record.anchor
}

/**
 * Whether a record has earned promotion out of the candidate tier.
 * @param {string} layer - the layer the write would otherwise use.
 * @param {{ kind?: string }[]} evidence - evidence entries carried by the record.
 * @param {number} importance - effective importance of the write.
 * @returns {string} the layer to store.
 */
export function promoteCandidateLayer(layer, evidence, importance) {
  if (layer !== 'contextual') return layer
  const items = Array.isArray(evidence) ? evidence : []
  const solid = items.some((item) => item?.kind === 'user_statement' || item?.kind === 'tool_observation')
  if (!solid && items.length < 2) return layer
  return importance >= RESIDENT_IMPORTANCE ? 'structural' : 'knowledge'
}

/**
 * Automated extraction may never create a resident record. Even when the
 * extractor asks for top importance and cites a user statement, the write is
 * capped at `knowledge`: only a deliberate manual write can promote a record
 * into the resident (structural/self) tiers.
 *
 * @param {string} layer - the layer the write would otherwise use.
 * @param {string} [origin] - record origin; only `'extracted'` is capped.
 * @returns {string} the layer to store.
 */
export function capAutomatedLayer(layer, origin) {
  if (origin !== 'extracted') return layer
  return layer === 'self' || layer === 'structural' ? 'knowledge' : layer
}

/**
 * @param {object} record - record.
 * @returns {boolean} whether the record is a candidate (not yet promoted).
 */
export function isCandidate(record) {
  return record.layer === 'contextual'
    && record.review !== 'pending'
    && !record.archived
    && !record.pinned
    && !record.anchor
}

/**
 * @param {object} record - record carrying an evidence array.
 * @returns {string} highest-ranked kind, or '' when the record has none.
 */
export function evidenceKindOf(record) {
  const evidence = Array.isArray(record?.evidence) ? record.evidence : []
  let best = ''
  let bestRank = 0
  for (const item of evidence) {
    const kind = normalizeEvidenceKind(item?.kind)
    const rank = EVIDENCE_KIND_RANK[kind] ?? 0
    if (rank > bestRank) {
      bestRank = rank
      best = kind
    }
  }
  return best
}

/**
 * The label a card carries about **where its content came from**, or `''`.
 *
 * Two different claims, one badge — never both, always the strongest true one:
 *
 * - `[外部]` — nothing first-hand stands behind it. The record rests on an
 *   outside document or service and neither the user said it nor a tool of ours
 *   showed it. This is the one place where a fetched README, a pasted error
 *   page or someone else's code can pass for "something she said": once
 *   extracted, the injection renders it exactly like her own words.
 * - `[推断]` — nothing but the assistant's own conclusion.
 *
 * A user statement **or a tool observation** cancels `[外部]`: the record has
 * been corroborated — by her mouth or by our own machine — so it is no longer
 * outside material, and the badge would be a lie. This is the same "solid
 * evidence" bar `promoteCandidateLayer` uses, kept deliberately identical so
 * the label and the promotion rule cannot disagree.
 *
 * Records with no evidence at all (legacy rows) stay unmarked rather than
 * guessed at — the same reasoning as `DEFAULT_EVIDENCE_KIND`.
 * @param {object} record - record carrying an evidence array.
 * @returns {string} badge including its trailing space, or `''`.
 */
export function evidenceBadge(record) {
  const items = Array.isArray(record?.evidence) ? record.evidence : []
  const kinds = new Set(items.map((item) => normalizeEvidenceKind(item?.kind)).filter(Boolean))
  const firstHand = kinds.has('user_statement') || kinds.has('tool_observation')
  if (!firstHand && kinds.has('external_source')) return '[外部] '
  if (evidenceKindOf(record) === 'model_inference') return '[推断] '
  return ''
}

/**
 * @param {Map<string, object>} store - record map.
 * @returns {Record<string, number>} counts per kind plus `none`.
 */
export function evidenceKindCounts(store) {
  const counts = { user_statement: 0, tool_observation: 0, external_source: 0, model_inference: 0, none: 0 }
  for (const record of store.values()) {
    if (record.archived || record.review === 'pending') continue
    const kind = evidenceKindOf(record)
    if (kind in counts) counts[kind] += 1
    else counts.none += 1
  }
  return counts
}

/**
 * Merge new evidence into an existing list, deduplicating quotes.
 * @param {{ sessionId: string, quote: string, at: number, kind?: string }[]} current
 * @param {{ sessionId: string, quote: string, at: number, kind?: string }[]} fresh
 * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]}
 */
export function mergeEvidence(current, fresh) {
  const merged = []
  const seen = new Set()
  for (const item of [...(current ?? []), ...(fresh ?? [])]) {
    if (!item || typeof item !== 'object') continue
    const quote = typeof item.quote === 'string' ? item.quote : ''
    if (quote.length === 0 || seen.has(quote)) continue
    seen.add(quote)
    merged.push({
      sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
      quote,
      at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
      kind: normalizeEvidenceKind(item.kind),
    })
    if (merged.length > MAX_EVIDENCE) merged.shift()
  }
  return merged
}

/**
 * @param {object} record - stored record.
 * @param {object} [settings] - optional plugin settings (for `residentCategories`).
 * @returns {object} model-facing view without provenance.
 */
export function toView(record, settings = {}) {
  const invalidation = invalidationOf(record)
  return {
    id: record.id,
    title: record.title,
    content: plainContentOf(record),
    summary: summaryOf(record),
    tags: record.tags,
    pinned: record.pinned,
    importance: record.importance,
    tier: tierOf(record, settings),
    layer: record.layer,
    review: record.review,
    anchor: record.anchor,
    archived: record.archived,
    archiveReason: record.archiveReason,
    expiresAt: record.expiresAt ?? 0,
    invalidatedAt: invalidation?.at ?? '',
    invalidatedReason: invalidation?.reason ?? '',
    relatedTo: relatedOf(record),
    truncatedFrom: record.truncatedFrom ?? 0,
    evidence: (Array.isArray(record.evidence) ? record.evidence : []).map((item) => ({
      kind: normalizeEvidenceKind(item?.kind),
      quote: typeof item?.quote === 'string' ? item.quote : '',
      sessionId: typeof item?.sessionId === 'string' ? item.sessionId : '',
      at: typeof item?.at === 'number' ? item.at : 0,
    })),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * A record as a multi-result tool output: same shape as {@link toView}, but with
 * the card body instead of the full content.
 *
 * Why this exists: a tool result is re-sent on every later step of the turn, so
 * a 50-record `search` that returns full text keeps tens of thousands of
 * characters in the conversation for the rest of that turn. `action: "get"`
 * returns the full record, and the caller can always ask for it by id.
 *
 * The shape stays schema-compatible with {@link toView} (no extra fields), so
 * `OUTPUT_SCHEMA` needs no change; the renderer decides whether to print the
 * "use get for the full text" hint from the action it is rendering.
 *
 * The second parameter is an **options object, not a number**, on purpose:
 * `list.map(toPreview)` passes `(record, index, array)`, and a positional
 * `chars` argument would silently receive the array index — record 0 renders as
 * "…" and record 2 as "2…". Reading `options.chars` makes the function safe to
 * hand straight to `map`.
 * @param {object} record - stored record.
 * @param {{ chars?: number, settings?: object }} [options] - character cap; defaults to the prompt card size.
 * @returns {object} preview view.
 */
export function toPreview(record, options = {}) {
  const chars = Number.isFinite(options?.chars) ? options.chars : PROMPT_CONTENT_CHARS
  return { ...toView(record, options?.settings), content: cardBody(record, chars) }
}

/**
 * @param {Map<string, object>} store - record map.
 * @param {object} [settings] - optional plugin settings.
 * @returns {object} counters.
 */
export function countsOf(store, settings = {}) {
  const now = Date.now()
  let resident = 0
  let normal = 0
  let candidates = 0
  let archived = 0
  let pending = 0
  let invalidated = 0
  let deleteCandidates = 0
  for (const record of store.values()) {
    if (record.review === 'pending') {
      pending += 1
      continue
    }
    if (record.archived) {
      archived += 1
      continue
    }
    const tier = tierOf(record, settings)
    if (tier === 'invalidated') {
      invalidated += 1
      continue
    }
    if (tier === 'resident') resident += 1
    else if (tier === 'normal') normal += 1
    else candidates += 1
    if (isDeleteCandidate(record, now)) deleteCandidates += 1
  }
  return {
    total: store.size,
    active: resident + normal + candidates,
    resident,
    normal,
    candidates,
    archived,
    pending,
    invalidated,
    deleteCandidates,
  }
}

/**
 * Compare records for prompt ordering.
 * @param {object} left - record.
 * @param {object} right - record.
 * @returns {number} sort comparator value.
 */
export function compareRecordsForPrompt(left, right) {
  const leftHard = left.anchor || left.pinned ? 1 : 0
  const rightHard = right.anchor || right.pinned ? 1 : 0
  if (leftHard !== rightHard) return rightHard - leftHard
  if (left.importance !== right.importance) return right.importance - left.importance
  return right.updatedAt - left.updatedAt
}

/**
 * The body of one card, shared by the prompt digest and the tool preview so the
 * two can never drift apart.
 *
 * A `summary` is used whole — it is already the short form the author wrote for
 * injection. Otherwise the plain body is clipped at a natural boundary.
 * @param {object} record - record.
 * @param {number} chars - character cap applied to a body without a summary.
 * @returns {string} card body.
 */
export function cardBody(record, chars) {
  const summary = summaryOf(record)
  const plain = summary || plainContentOf(record).replace(/\s+/g, ' ').trim()
  return summary ? plain : clipAtBoundary(plain, chars)
}

/**
 * How many tags a card may show in the prompt.
 *
 * Tags are a retrieval hint, not a second title: the card already carries the
 * title, the layer flags and the record id. Eight tags on one card (the sample
 * store had `偏好, 语言, 用户偏好, 用户偏好/语言`) spent 28% of the whole injected
 * card text on words the title already said. Stored tags are untouched — this
 * only caps what the model reads unprompted, and `search`/`browse`/`get` still
 * return the full list.
 */
export const PROMPT_TAGS = 3

/**
 * Fold a string for "is this tag already visible?" comparison: case, spaces and
 * the separators people use inside a tag (`用户偏好/语言`, `项目事实-部署`).
 * @param {unknown} value - text.
 * @returns {string} comparison key.
 */
function tagKey(value) {
  return String(value ?? '').toLowerCase().replace(/[\s/_\-·、,，]/g, '')
}

/**
 * The tags worth showing on a prompt card: at most {@link PROMPT_TAGS}, skipping
 * any tag whose text already appears in the title or summary, and skipping a
 * parent tag when a more specific child is also present (`用户偏好` next to
 * `用户偏好/语言` only repeats the category).
 * @param {object} record - record.
 * @returns {string[]} tags to render.
 */
export function promptTags(record) {
  const tags = Array.isArray(record.tags) ? record.tags : []
  if (tags.length === 0) return []
  const texts = tags.map((tag) => String(tag ?? '').trim()).filter((text) => text.length > 0)
  const haystack = tagKey(`${record.title ?? ''} ${summaryOf(record) ?? ''}`)
  const shown = []
  for (const text of texts) {
    if (shown.length >= PROMPT_TAGS) break
    // Same category, more detail: the child already carries the parent's words.
    if (texts.some((other) => other !== text && other.startsWith(`${text}/`))) continue
    const key = tagKey(text)
    if (key.length > 0 && haystack.includes(key)) continue
    shown.push(text)
  }
  return shown
}

/**
 * @param {object} record - record.
 * @param {number} chars - content character cap.
 * @returns {string} one prompt line.
 */
export function formatPromptLine(record, chars) {
  const shownTags = promptTags(record)
  const tags = shownTags.length > 0 ? ` [tags: ${shownTags.join(', ')}]` : ''
  const body = cardBody(record, chars)
  const flags = [
    record.pinned ? 'pinned' : '',
    record.anchor ? 'anchor' : '',
    record.layer ?? '',
  ].filter(Boolean).join(', ')
  // Where the content came from: an unconfirmed outside source, or nothing but
  // our own inference. Both are rendered inline so the model never meets
  // laundered third-party text dressed up as something the user said.
  const badge = evidenceBadge(record)
  return `- [${record.id}]${flags ? ` (${flags})` : ''} ${badge}${record.title}${tags}: ${body}`
}

/** Smallest card worth injecting; below this the framing alone is the message. */
export const MIN_CARD_CHARS = 60

/**
 * Clip text to `chars` **at a natural boundary**, never mid-sentence when a
 * punctuation mark is available in the last 40% of the window.
 * @param {string} text - full body.
 * @param {number} chars - hard character cap for the body.
 * @returns {string} clipped text, ending in an ellipsis when something was cut.
 */
export function clipAtBoundary(text, chars) {
  const limit = Math.max(1, Math.trunc(chars))
  if (text.length <= limit) return text
  const room = limit - 1
  const head = text.slice(0, room)
  const boundary = Math.max(
    head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf('，'),
    head.lastIndexOf('！'), head.lastIndexOf('？'),
    head.lastIndexOf(';'), head.lastIndexOf('.'), head.lastIndexOf(','),
    head.lastIndexOf(' '),
  )
  const cut = boundary >= Math.floor(room * 0.6) ? head.slice(0, boundary + 1) : head
  return `${cut}…`
}

/**
 * Pack records into a fixed character budget.
 *
 * Behaviour that matters:
 * - A card that does not fit is **shortened once**, never silently dropped in
 *   favour of a later one; if it cannot be shortened meaningfully the loop
 *   stops (everything after it is smaller-or-equal value).
 * - Nothing is ever force-inserted when the budget is exhausted; `dropped`
 *   reports how many were left out so the caller can say so.
 * @param {object[]} records - candidates, already ordered.
 * @param {{ budget: number, maxLines: number, contentChars: number }} limits - budget and caps.
 * @returns {{ lines: string[], ids: string[], used: number, dropped: number }} packed lines.
 */
function packCards(records, limits) {
  const lines = []
  const ids = []
  let used = 0
  let dropped = 0
  const limit = Math.min(records.length, Math.max(0, limits.maxLines))
  for (let index = 0; index < limit; index += 1) {
    const record = records[index]
    let line = formatPromptLine(record, limits.contentChars)
    if (used + line.length + 1 > limits.budget) {
      const framing = formatPromptLine(record, 0).length
      const room = limits.budget - used - 1 - framing
      if (room < MIN_CARD_CHARS) {
        // This card cannot be shortened meaningfully, but a later card with a
        // smaller framing still might: skip it instead of stopping the loop.
        dropped += 1
        continue
      }
      line = formatPromptLine(record, Math.min(limits.contentChars, room))
      if (used + line.length + 1 > limits.budget) {
        dropped += 1
        continue
      }
    }
    lines.push(line)
    ids.push(record.id)
    used += line.length + 1
  }
  if (records.length > limit) dropped += records.length - limit
  return { lines, ids, used, dropped }
}

/**
 * Fields that cannot change the injected digest and must therefore not
 * invalidate its cache.
 *
 * `useCount` / `lastUsedAt` are bumped by `touchRecords()` after **every**
 * search and get. Counting them would make "search once → rebuild next turn",
 * which is exactly the cost this cache exists to remove. They never appear in
 * the digest: `formatPromptLine` and `compareRecordsForPrompt` do not read them.
 *
 * `injectCount` / `lastInjectedAt` are bumped on **every request** (they record
 * that a card actually reached the prompt). Including them would rebuild the
 * block on every single request — the cache would exist and never hit — so they
 * are excluded for the same reason, and `formatPromptLine` does not read them
 * either.
 */
const DIGEST_KEY_EXCLUDE = new Set(['useCount', 'lastUsedAt', 'injectCount', 'lastInjectedAt'])

/**
 * A stable key over everything that can change one record's digest.
 *
 * Exclusion, not a whitelist, on purpose: `formatPromptLine` also reads
 * `evidence` (the `[推断]` marker), which a hand-written field list missed. Any
 * field added later is included by default, and being too inclusive can only
 * cost one extra rebuild — never a stale block.
 * @param {object|undefined} record - record.
 * @returns {string} digest key (empty string for a missing record).
 */
export function digestKeyOf(record) {
  if (!record) return ''
  const keys = Object.keys(record).filter((key) => !DIGEST_KEY_EXCLUDE.has(key)).sort()
  return JSON.stringify(keys.map((key) => [key, record[key]]))
}

/**
 * The part of the digest that only changes when the store changes: the identity
 * block, the resident block, and the counts the header needs.
 *
 * Split out from {@link composeDigest} so the caller can cache it against
 * `store.digestVersion` and skip the full filter/sort/pack on every request.
 * @param {Map<string, object>} store - record map.
 * @param {object} [settings] - prompt budget settings.
 * @returns {object} cached pieces; `empty` when there is nothing to inject.
 */
export function residentDigest(store, settings = {}) {
  if (store.size === 0) return { empty: true }
  const maxRecords = positiveInt(settings.maxPromptRecords, PROMPT_RECORDS)
  const budget = positiveInt(settings.promptBudgetChars, PROMPT_BUDGET_CHARS)
  const identityBudget = positiveInt(settings.identityBudgetChars, IDENTITY_BUDGET_CHARS)
  const identityLimit = positiveInt(settings.identityRecords, IDENTITY_RECORDS)
  const identityContentChars = positiveInt(settings.identityContentChars, IDENTITY_CONTENT_CHARS)
  const values = [...store.values()]
  const active = values.filter((record) => !record.archived
    && record.review !== 'pending'
    && !isInvalidated(record))
  const archived = values.filter((record) => record.archived && record.review !== 'pending').length
  if (active.length === 0) return { empty: true }

  const ordered = [...active].sort(compareRecordsForPrompt)
  const identityCandidates = settings.identityBlock === false
    ? []
    : ordered.filter((record) => record.layer === 'self').slice(0, identityLimit)
  // Self records stay in their own block even when a card had to be dropped:
  // otherwise a dropped anchor would silently reappear in the memory block.
  const identityTaken = new Set(identityCandidates.map((record) => record.id))
  const identityPack = packCards(identityCandidates, {
    budget: identityBudget,
    maxLines: identityLimit,
    contentChars: identityContentChars,
  })

  const resident = ordered.filter((record) => !identityTaken.has(record.id) && isResident(record, settings))
  const residentPack = packCards(resident, {
    budget,
    maxLines: maxRecords,
    contentChars: PROMPT_CONTENT_CHARS,
  })

  return {
    empty: false,
    identityLines: identityPack.lines,
    identityIds: identityPack.ids,
    identityUsed: identityPack.used,
    identityTaken,
    residentLines: residentPack.lines,
    residentIds: residentPack.ids,
    residentUsed: residentPack.used,
    residentDropped: residentPack.dropped,
    residentCount: ordered.filter(isResident).length,
    identityCandidates: identityCandidates.length,
    residentCandidates: resident.length,
    activeCount: active.length,
    archivedCount: archived,
  }
}

/**
 * What the model is told when a card did not make the block this turn.
 *
 * The prompt shows a subset, and a card it cannot see is indistinguishable from
 * a card that was deleted — unless the digest says which one happened. It is not
 * a diagnostic line to be read by a human; it is the difference between "you
 * never told me" and "you told me and I dropped it".
 */
export const OMITTED_NOTE = '(cards left out of this block are not deleted; they stay searchable with the `memory` tool)'

/**
 * Finish the digest: pack the dynamic cards, join the blocks, write the header.
 * @param {object} resident - output of {@link residentDigest}.
 * @param {Map<string, object>} store - record map (dynamic ids are resolved here).
 * @param {object} [settings] - prompt budget settings.
 * @param {{dynamicIds?: string[], dynamicBudget?: number}} [context] - context-aware injection.
 * @returns {string} prompt context, or an empty string when nothing is stored.
 */
export function composeDigest(resident, store, settings = {}, context = {}) {
  // A degraded subsystem is announced once per request, inside the sentinels so
  // `stripInjectedDigest` removes it from the next turn's seed. The text must be
  // stable while the fault lasts (subsystem names only, no timestamps or counts)
  // or every request would look like a change to the provider cache.
  const faultLine = typeof context.faultLine === 'string' && context.faultLine.length > 0
    ? `⚠ 记忆子系统降级：${context.faultLine}（详见 \`memory_admin\` \`debug\`）`
    : ''
  if (!resident || resident.empty) {
    if (faultLine.length === 0) return ''
    return `${DIGEST_SENTINEL_BEGIN}\n## Recalled memories (unavailable)\n${faultLine}\n${DIGEST_SENTINEL_END}`
  }
  const budget = positiveInt(settings.promptBudgetChars, PROMPT_BUDGET_CHARS)
  const dynamicBudget = positiveInt(context.dynamicBudget, 1500)

  const dynamicRecords = []
  if (context.dynamicIds && context.dynamicIds.length > 0) {
    for (const id of context.dynamicIds) {
      if (dynamicRecords.length >= 5) break
      if (resident.identityTaken.has(id)) continue
      const record = store.get(id)
      if (!record || record.archived || record.review === 'pending') continue
      if (isInvalidated(record)) continue
      dynamicRecords.push(record)
    }
    // Non-contextual (confirmed) records first, candidates last.
    dynamicRecords.sort((left, right) => Number(left.layer === 'contextual') - Number(right.layer === 'contextual'))
  }
  const dynamicPack = packCards(dynamicRecords, {
    budget: dynamicBudget,
    maxLines: 5,
    contentChars: PROMPT_CONTENT_CHARS,
  })

  const blocks = []
  if (resident.identityLines.length > 0) {
    blocks.push('## Identity anchors', ...resident.identityLines, '')
  }
  if (resident.residentLines.length > 0) blocks.push(...resident.residentLines)
  if (dynamicPack.lines.length > 0) {
    blocks.push('', '## Context-relevant memories', ...dynamicPack.lines)
  }
  const body = blocks.join('\n').trim()
  const dropped = resident.residentDropped
  if (body.length === 0) {
    const hint = resident.residentCandidates > 0
      ? `none of ${resident.residentCandidates} resident memories fit this turn's ${budget}-character budget; they are still stored and searchable with the \`memory\` tool.`
      : `${resident.activeCount} active memories are stored; none is resident. Use the \`memory\` tool to search.`
    const lead = faultLine.length > 0 ? `${faultLine}\n` : ''
    return `${DIGEST_SENTINEL_BEGIN}\n## Recalled memories (none shown of ${resident.activeCount} active, dropped ${dropped})\n${lead}${hint}\n${DIGEST_SENTINEL_END}`
  }
  // "showing N" must count every card the model can read, identity block
  // included: an under-count here would make the header lie in the same
  // direction the old budget numbers did.
  const totalShown = resident.residentLines.length + resident.identityLines.length + dynamicPack.lines.length
  const eligible = (resident.identityCandidates ?? 0) + resident.residentCandidates + dynamicRecords.length
  const truncated = dropped > 0 || dynamicPack.dropped > 0 || totalShown < eligible
  const lead = faultLine.length > 0 ? `${faultLine}\n` : ''
  // Report what actually reached the prompt. Deliberately after packing: a card
  // dropped for budget was not shown, and counting it would make the counter
  // mean "was considered" — the thing it exists to distinguish from "was shown".
  if (typeof context.onShown === 'function') {
    try {
      context.onShown([
        ...(resident.identityIds ?? []),
        ...(resident.residentIds ?? []),
        ...dynamicPack.ids,
      ])
    } catch { /* counting must never break the prompt */ }
  }
  // The header says only what the model can act on: how much of the store it is
  // seeing ("this is a subset, search if you need more"), and how many resident
  // cards lost the cut. Budget and identity proportions were bookkeeping — they
  // moved to `memory_admin` `debug`, where a human is the reader.
  const omittedNote = truncated ? `\n${OMITTED_NOTE}` : ''
  return `${DIGEST_SENTINEL_BEGIN}\n## Recalled memories (showing ${totalShown} of ${resident.activeCount} active${dropped > 0 ? `, dropped ${dropped}` : ''})\n${lead}${body}${omittedNote}\n${DIGEST_SENTINEL_END}`
}

/**
 * Where a record lands in the injected block right now.
 *
 * This is the receipt's answer to the only question a write can honestly be
 * asked: *did this reach the prompt?* Before it existed, a resident record saved
 * past the 12-card cap was reported as a clean success and then never appeared —
 * "saved" and "never shown" were the same receipt. The check runs the real
 * packer ({@link residentDigest}), so the answer cannot drift from what the next
 * request actually injects.
 * @param {Map<string, object>} store - record map.
 * @param {object} record - the record the receipt is about.
 * @param {object} [settings] - prompt budget settings.
 * @returns {{injected: boolean, block: string, shown: number, cap: number, residentCount: number, reason: string}} status.
 */
export function injectionStatusOf(store, record, settings = {}) {
  const caps = {
    memory: positiveInt(settings.maxPromptRecords, PROMPT_RECORDS),
    identity: positiveInt(settings.identityRecords, IDENTITY_RECORDS),
  }
  const base = { injected: false, block: '', shown: 0, cap: 0, residentCount: 0 }
  if (!record) return { ...base, reason: 'missing' }
  if (record.archived) return { ...base, reason: 'archived' }
  if (record.review === 'pending') return { ...base, reason: 'pending-review' }
  if (isInvalidated(record)) return { ...base, reason: 'invalidated' }
  const digest = residentDigest(store, settings)
  if (!digest || digest.empty) return { ...base, reason: 'nothing-stored' }
  const residentCount = digest.residentCount ?? 0
  const identityIds = digest.identityIds ?? []
  const residentIds = digest.residentIds ?? []
  if (identityIds.includes(record.id)) {
    return { injected: true, block: 'identity', shown: identityIds.length, cap: caps.identity, residentCount, reason: 'resident' }
  }
  if (residentIds.includes(record.id)) {
    return { injected: true, block: 'memory', shown: residentIds.length, cap: caps.memory, residentCount, reason: 'resident' }
  }
  if (record.layer === 'self' && settings.identityBlock !== false) {
    return { injected: false, block: 'identity', shown: identityIds.length, cap: caps.identity, residentCount, reason: 'over-cap' }
  }
  if (isResident(record, settings)) {
    return { injected: false, block: 'memory', shown: residentIds.length, cap: caps.memory, residentCount, reason: 'over-cap' }
  }
  // Knowledge and contextual records are search-only by design; a receipt need
  // not apologise for that, so no notice is produced.
  return { injected: false, block: '', shown: 0, cap: 0, residentCount, reason: 'search-only' }
}

/**
 * The sentence a write receipt appends when the record did not make the block.
 * @param {object} status - output of {@link injectionStatusOf}.
 * @returns {string} notice text, or '' when there is nothing to say.
 */
export function capacityNotice(status) {
  if (!status || status.injected || status.reason !== 'over-cap') return ''
  const block = status.block === 'identity' ? 'identity block' : 'resident block'
  return ` Not injected: the ${block} already holds ${status.shown} of at most ${status.cap} cards, and this one is below the cut. It stays stored and searchable — free a slot in that block to have it shown.`
}

/**
 * Build the compact memory digest injected into every model request.
 *
 * Kept as a one-call wrapper so tests and debug views can keep using it; the
 * plugin itself caches {@link residentDigest} and calls {@link composeDigest}.
 * @param {Map<string, object>} store - record map.
 * @param {object} [settings] - prompt budget settings.
 * @param {{dynamicIds?: string[], dynamicBudget?: number}} [context] - context-aware injection.
 * @returns {string} prompt context, or an empty string when nothing is stored.
 */
export function promptDigest(store, settings = {}, context = {}) {
  return composeDigest(residentDigest(store, settings), store, settings, context)
}
