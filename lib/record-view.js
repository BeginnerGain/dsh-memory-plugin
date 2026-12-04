/**
 * The model-facing view of a record: full ({@link toView}) or card-sized
 * ({@link toPreview}).
 *
 * Why a preview exists: a tool result is re-sent on every later step of the
 * turn, so a 50-record `search` that returns full text keeps tens of thousands of
 * characters in the conversation for the rest of that turn. `get` returns the
 * full record, and the caller can always ask for it by id.
 * @module lib/record-view
 */

import { PROMPT_CONTENT_CHARS } from './constants.js'
import { normalizeEvidenceKind } from './fields.js'
import { invalidationOf, summaryOf, relatedOf, plainContentOf } from './markers.js'
import { tierOf } from './tier.js'
import { cardBody } from './digest.js'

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
