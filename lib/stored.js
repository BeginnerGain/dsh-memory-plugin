/**
 * Stored-shape normalization: what comes off disk, made safe to use.
 *
 * The store is schema-tolerant by design — an older record, a partially written
 * one, or a hand-edited JSON file must load as "the best available reading"
 * rather than fail the whole table. Each normalizer returns `undefined` only when
 * the entry is unusable, never when a single optional field is odd.
 * @module lib/stored
 */

import {
  MAX_TITLE, MAX_MERGE_RECORDS, SCHEMA_VERSION, MAX_IMPORTANCE, DEFAULT_IMPORTANCE,
} from './constants.js'
import {
  sanitizeSummary, normalizeRelatedIds,
  parseSummaryFromContent, parseInvalidatedFromContent, parseRelatedFromContent,
  stripAllMarkers,
} from './markers.js'
import {
  normalizeContent, normalizeTitle, normalizeTags, deriveTitle, deriveLayer,
  normalizeImportance, normalizeOrigin, normalizeReview, normalizeLayer,
  normalizeEvidence, normalizeGate,
} from './fields.js'
import { hashContent, forgottenTitleKey } from './hashing.js'

/**
 * Validate one record loaded from the backend.
 * @param {string} key - stored key.
 * @param {unknown} raw - stored value.
 * @returns {object | undefined} normalized record, or undefined when invalid.
 */
export function normalizeStored(key, raw) {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const value = /** @type {Record<string, unknown>} */ (raw)
    if (typeof value.title !== 'string' || typeof value.content !== 'string') return undefined
    const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
      ? value.createdAt
      : Date.now()
    const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : createdAt
    const pinned = value.pinned === true
    const anchor = value.anchor === true
    const archived = value.archived === true
    const rawContent = normalizeContent(value.content)
    // Lazy migration: legacy records stored summary / invalidated / relatedTo as
    // HTML comments at the top of `content`. Lift them to top-level fields in
    // memory and keep `content` as pure body text; the next write persists the
    // clean shape without requiring a risky bulk rewrite of untouched files.
    const legacySummary = parseSummaryFromContent(rawContent)
    const legacyInvalidated = parseInvalidatedFromContent(rawContent)
    const legacyRelated = parseRelatedFromContent(rawContent)
    const strippedContent = stripAllMarkers(rawContent)
    const content = strippedContent.length > 0 ? strippedContent : rawContent
    const summary = typeof value.summary === 'string'
      ? sanitizeSummary(value.summary)
      : legacySummary
    const relatedTo = Array.isArray(value.relatedTo)
      ? normalizeRelatedIds(value.relatedTo)
      : legacyRelated
    const invalidatedAt = typeof value.invalidatedAt === 'string'
      ? value.invalidatedAt.trim()
      : (legacyInvalidated?.at ?? '')
    const invalidatedReason = typeof value.invalidatedReason === 'string'
      ? value.invalidatedReason.trim().slice(0, 200)
      : (legacyInvalidated?.reason ?? '')
    const importance = normalizeImportance(value.importance, pinned ? MAX_IMPORTANCE : DEFAULT_IMPORTANCE)
    const contentHash = typeof value.contentHash === 'string' && /^[a-f0-9]{64}$/.test(value.contentHash)
      ? value.contentHash
      : hashContent(content)
    return {
      id: key,
      title: normalizeTitle(value.title) ?? deriveTitle(content),
      content,
      summary,
      relatedTo,
      invalidatedAt,
      invalidatedReason,
      // A corrupt optional field must not discard the record: a non-array
      // `tags` loads as "no tags" instead of failing the whole normalization.
      tags: normalizeTags(Array.isArray(value.tags) ? value.tags : undefined) ?? [],
      pinned,
      importance,
      origin: normalizeOrigin(value.origin) ?? 'agent',
      useCount: typeof value.useCount === 'number' && Number.isFinite(value.useCount) && value.useCount > 0
        ? Math.trunc(value.useCount)
        : 0,
      lastUsedAt: typeof value.lastUsedAt === 'number' && Number.isFinite(value.lastUsedAt)
        ? value.lastUsedAt
        : null,
      // Read-only diagnostics: how often this card actually reached the prompt.
      // Never read by ranking, residency, or archiving — see `injectCount` in
      // the README. Kept separate from `useCount` on purpose, because "was
      // searched for" and "was shown every turn" are different questions and
      // collapsing them would poison the archive rule.
      injectCount: typeof value.injectCount === 'number' && Number.isFinite(value.injectCount) && value.injectCount > 0
        ? Math.trunc(value.injectCount)
        : 0,
      lastInjectedAt: typeof value.lastInjectedAt === 'number' && Number.isFinite(value.lastInjectedAt)
        ? value.lastInjectedAt
        : null,
      anchor,
      archived,
      archivedAt: archived && typeof value.archivedAt === 'number' && Number.isFinite(value.archivedAt)
        ? value.archivedAt
        : null,
      archiveReason: archived && typeof value.archiveReason === 'string'
        ? value.archiveReason.slice(0, 240)
        : '',
      expiresAt: typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt)
        ? value.expiresAt
        : null,
      scoredAt: typeof value.scoredAt === 'number' && Number.isFinite(value.scoredAt)
        ? value.scoredAt
        : 0,
      schemaVersion: value.schemaVersion === SCHEMA_VERSION ? SCHEMA_VERSION : 1,
      layer: normalizeLayer(value.layer) ?? deriveLayer({ pinned, anchor, importance }),
      evidence: normalizeEvidence(value.evidence),
      truncatedFrom: typeof value.truncatedFrom === 'number'
        && Number.isFinite(value.truncatedFrom)
        && value.truncatedFrom > 0
        ? Math.trunc(value.truncatedFrom)
        : 0,
      contentHash,
      gate: normalizeGate(value.gate, updatedAt),
      review: normalizeReview(value.review),
      conflictWith: typeof value.conflictWith === 'string' ? value.conflictWith : '',
      createdAt,
      updatedAt,
      ...(value.source && typeof value.source === 'object'
        ? { source: /** @type {{ sessionId?: string, cwd?: string }} */ (value.source) }
        : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Validate one archive-log entry loaded from the backend.
 * @param {string} key - stored key.
 * @param {unknown} raw - stored value.
 * @returns {object | undefined} normalized entry.
 */
export function normalizeLogEntry(key, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = /** @type {Record<string, unknown>} */ (raw)
  const at = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0
  if (at === 0) return undefined
  return {
    at,
    memoryId: typeof value.memoryId === 'string' ? value.memoryId : key,
    action: ['restore', 'merge', 'invalidate', 'reinstate'].includes(value.action) ? value.action : 'archive',
    reason: typeof value.reason === 'string' ? value.reason.slice(0, 240) : '',
    importance: normalizeImportance(value.importance, 0),
    title: typeof value.title === 'string' ? value.title.slice(0, MAX_TITLE) : '',
    sources: Array.isArray(value.sources)
      ? value.sources.slice(0, MAX_MERGE_RECORDS).map((source) => ({
        id: String(source?.id ?? ''),
        title: String(source?.title ?? '').slice(0, MAX_TITLE),
        content: String(source?.content ?? '').slice(0, 500),
      })).filter((source) => source.id.length > 0)
      : [],
  }
}

/**
 * @param {string} key - stored key.
 * @param {unknown} raw - stored write-log value.
 * @returns {object | undefined} normalized entry.
 */
export function normalizeWriteLogEntry(key, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = /** @type {Record<string, unknown>} */ (raw)
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return undefined
  if (typeof value.hash !== 'string' || value.hash.length === 0) return undefined
  return {
    key,
    at: value.at,
    action: typeof value.action === 'string' ? value.action : 'write',
    memoryId: typeof value.memoryId === 'string' ? value.memoryId : '',
    contentHash: typeof value.contentHash === 'string' ? value.contentHash : '',
    gateStatus: typeof value.gateStatus === 'string' ? value.gateStatus : '',
    checks: Array.isArray(value.checks) ? value.checks.map(String) : [],
    prevHash: typeof value.prevHash === 'string' ? value.prevHash : '',
    hash: value.hash,
  }
}

/**
 * @param {string} key - stored key.
 * @param {unknown} raw - stored forgotten entry.
 * @returns {object | undefined} normalized entry.
 */
export function normalizeForgottenEntry(key, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = /** @type {Record<string, unknown>} */ (raw)
  const title = normalizeTitle(value.title)
  if (!title) return undefined
  return {
    key,
    title,
    titleKey: typeof value.titleKey === 'string' ? value.titleKey : forgottenTitleKey(title),
    contentHash: typeof value.contentHash === 'string' ? value.contentHash : '',
    contentPreview: typeof value.contentPreview === 'string' ? value.contentPreview.slice(0, 400) : '',
    reason: typeof value.reason === 'string' ? value.reason.slice(0, 240) : 'forgotten',
    at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : 0,
  }
}
