/**
 * Normalization, validation, hashing, and basic record helpers.
 * @module lib/normalize
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  MAX_TITLE, MAX_CONTENT, MAX_TAGS, MAX_TAG_CHARS,
  DEFAULT_LIMIT, MAX_LIMIT,
  MAX_IMPORTANCE, DEFAULT_IMPORTANCE, RESIDENT_IMPORTANCE, NORMAL_IMPORTANCE,
  MAX_MERGE_RECORDS, MAX_EVIDENCE, EVIDENCE_CHARS,
  EVIDENCE_KINDS, DEFAULT_EVIDENCE_KIND, SCHEMA_VERSION,
  MemoryGateError,
} from './constants.js'
import {
  sanitizeSummary, normalizeRelatedIds,
  parseSummaryFromContent, parseInvalidatedFromContent, parseRelatedFromContent,
  stripAllMarkers,
} from './markers.js'

/**
 * @param {unknown} value - candidate positive integer.
 * @param {number} fallback - default.
 * @returns {number} positive integer or fallback.
 */
export function positiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback
}

/**
 * Normalize a configured list of category names.
 * @param {unknown} value - raw config array.
 * @param {string[]} fallback - default categories when absent or invalid.
 * @param {{ allowEmpty?: boolean }} [options]
 * @returns {string[]} deduplicated category list.
 */
export function normalizeCategoryList(value, fallback, options = {}) {
  if (!Array.isArray(value)) return [...fallback]
  const out = []
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim().slice(0, MAX_TAG_CHARS)
    const key = trimmed.toLowerCase()
    if (trimmed.length === 0 || seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  if (out.length === 0) return options.allowEmpty ? [] : [...fallback]
  return out
}

/**
 * @param {unknown} error - thrown value.
 * @returns {string} a human-readable message.
 */
export function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * @param {object} entry - write-log entry fields.
 * @returns {string} sha256 hash over the entry and its predecessor.
 */
export function writeHash(entry) {
  return createHash('sha256')
    .update([
      entry.prevHash ?? '',
      entry.at,
      entry.action,
      entry.memoryId,
      entry.contentHash,
      entry.gateStatus,
      Array.isArray(entry.checks) ? entry.checks.join(',') : '',
    ].join('|'))
    .digest('hex')
}

/**
 * @param {Map<string, object>} store - record map.
 * @returns {string} sha256 root over sorted record ids and content hashes.
 */
export function computeStoreHash(store) {
  const lines = [...store.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((record) => `${record.id}:${record.contentHash}`)
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

/**
 * @param {string} content - record content.
 * @returns {string} sha256 hex digest.
 */
export function hashContent(content) {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * @param {(number|null)[]} values - nullable timestamps.
 * @returns {number|null} latest value.
 */
export function latestNumber(values) {
  let latest = null
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (latest === null || value > latest) latest = value
  }
  return latest
}

/**
 * @param {unknown} value - raw content.
 * @param {{ strict?: boolean }} [options] - `strict` rejects over-long content
 *   instead of silently cutting it (manual writes); callers that already
 *   accounted for their own truncation leave it off.
 * @returns {string} trimmed, bounded content.
 * @throws {MemoryGateError} when `strict` is set and the content is too long.
 */
export function normalizeContent(value, options = {}) {
  if (typeof value !== 'string') throw new Error('memory: "content" must be a string')
  const content = value.trim()
  if (content.length === 0) throw new Error('memory: "content" must not be empty')
  if (options.strict === true && content.length > MAX_CONTENT) {
    throw new MemoryGateError(
      'rejected',
      `content is ${content.length} characters, over the ${MAX_CONTENT} limit; split it into two records or shorten it`,
      ['not-too-long'],
    )
  }
  return content.slice(0, MAX_CONTENT)
}

/**
 * @param {unknown} value - raw title.
 * @returns {string | undefined} normalized title.
 */
export function normalizeTitle(value) {
  if (typeof value !== 'string') return undefined
  const title = value.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE)
  return title.length > 0 ? title : undefined
}

/**
 * @param {unknown} value - raw tags.
 * @returns {string[] | undefined} deduplicated tags.
 */
export function normalizeTags(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('memory: "tags" must be an array of strings')
  const tags = []
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const tag = entry.trim().slice(0, MAX_TAG_CHARS)
    const key = tag.toLowerCase()
    if (tag.length === 0 || seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

/**
 * @param {string} content - record content.
 * @returns {string} short title derived from the first line.
 */
export function deriveTitle(content) {
  const firstLine = content.split(/\r?\n/)[0]?.trim() ?? ''
  const title = firstLine.slice(0, MAX_TITLE).trim()
  return title.length > 0 ? title : 'Untitled memory'
}

/**
 * @param {unknown} value - requested limit.
 * @returns {number} clamped limit.
 */
export function clampLimit(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, number))
}

/**
 * @param {unknown} value - raw id.
 * @returns {string} validated id.
 */
export function requireId(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('memory: "id" is required for this action')
  }
  return value.trim()
}

/**
 * @param {unknown} value - tool importance argument.
 * @returns {number | undefined} clamped importance, or undefined when absent.
 */
export function parseImportance(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('memory: "importance" must be a number from 0 to 5')
  }
  return Math.max(0, Math.min(MAX_IMPORTANCE, Math.round(value)))
}

/**
 * @param {unknown} value - ISO date, timestamp, or null.
 * @returns {number | null | undefined} timestamp, null, or undefined when absent.
 */
export function parseExpiresAt(value) {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const time = Date.parse(value)
    if (!Number.isNaN(time)) return time
  }
  throw new Error('memory: "expiresAt" must be an ISO date string or null')
}

/**
 * @param {unknown} value - stored layer.
 * @returns {'contextual'|'knowledge'|'structural'|'self' | undefined} normalized layer.
 */
export function normalizeLayer(value) {
  return value === 'contextual' || value === 'knowledge' || value === 'structural' || value === 'self'
    ? value
    : undefined
}

/**
 * @param {unknown} value - requested layer.
 * @returns {'contextual'|'knowledge'|'structural'|'self' | undefined} normalized layer.
 */
export function parseLayer(value) {
  if (value === undefined) return undefined
  const layer = normalizeLayer(value)
  if (!layer) throw new Error('memory: "layer" must be contextual, knowledge, structural, or self')
  return layer
}

/**
 * @param {{ pinned: boolean, anchor: boolean, importance: number }} record - record fields.
 * @returns {'contextual'|'knowledge'|'structural'|'self'} derived layer.
 */
export function deriveLayer(record) {
  if (record.pinned || record.anchor) return 'self'
  if (record.importance >= RESIDENT_IMPORTANCE) return 'structural'
  if (record.importance >= NORMAL_IMPORTANCE) return 'knowledge'
  return 'contextual'
}

/**
 * @param {ReturnType<typeof parseLayer>} layer - requested layer.
 * @param {{ pinned: boolean, anchor: boolean, importance: number }} fields - effective fields.
 * @returns {'contextual'|'knowledge'|'structural'|'self'} accepted layer.
 */
export function validateLayer(layer, fields) {
  if (!layer) return deriveLayer(fields)
  if (layer === 'self' && !fields.anchor && !fields.pinned) {
    throw new MemoryGateError('rejected', 'layer "self" requires anchor: true or pinned: true', ['layer-self'])
  }
  if (layer === 'structural' && fields.importance < RESIDENT_IMPORTANCE) {
    throw new MemoryGateError('rejected', `layer "structural" requires importance >= ${RESIDENT_IMPORTANCE}`, ['layer-structural'])
  }
  return layer
}

/**
 * @param {unknown} value - stored or supplied origin.
 * @returns {'user'|'extracted'|'agent' | undefined} normalized origin.
 */
export function normalizeOrigin(value) {
  return value === 'user' || value === 'extracted' || value === 'agent' ? value : undefined
}

/**
 * @param {unknown} value - requested list status.
 * @returns {'active'|'archived'|'all'} normalized status.
 */
export function normalizeStatus(value) {
  return value === 'archived' || value === 'all' ? value : 'active'
}

/**
 * @param {unknown} value - raw reason.
 * @returns {string | undefined} trimmed reason.
 */
export function normalizeReason(value) {
  if (typeof value !== 'string') return undefined
  const reason = value.trim().slice(0, 240)
  return reason.length > 0 ? reason : undefined
}

/**
 * @param {unknown} value - stored review state.
 * @returns {'none'|'pending'|'approved'} normalized review state.
 */
export function normalizeReview(value) {
  return value === 'pending' || value === 'approved' ? value : 'none'
}

/**
 * @param {unknown} value - stored importance.
 * @param {number} fallback - default when absent.
 * @returns {number} clamped importance.
 */
export function normalizeImportance(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(MAX_IMPORTANCE, Math.round(value)))
}

/**
 * @param {unknown} value - stored evidence kind.
 * @returns {string} a known kind, or '' when unattributed.
 */
export function normalizeEvidenceKind(value) {
  return typeof value === 'string' && EVIDENCE_KINDS.includes(value)
    ? value
    : DEFAULT_EVIDENCE_KIND
}

/**
 * @param {unknown} value - stored evidence.
 * @param {string} [defaultKind] - kind for entries that predate the field.
 * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]} normalized evidence.
 */
export function normalizeEvidence(value, defaultKind = DEFAULT_EVIDENCE_KIND) {
  if (!Array.isArray(value)) return []
  const fallback = EVIDENCE_KINDS.includes(defaultKind) ? defaultKind : DEFAULT_EVIDENCE_KIND
  const evidence = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const quote = typeof item.quote === 'string' ? item.quote.replace(/\s+/g, ' ').trim().slice(0, EVIDENCE_CHARS) : ''
    if (quote.length === 0) continue
    evidence.push({
      sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
      quote,
      at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
      kind: EVIDENCE_KINDS.includes(item.kind) ? item.kind : fallback,
    })
    if (evidence.length >= MAX_EVIDENCE) break
  }
  return evidence
}

/**
 * @param {unknown} value - stored gate.
 * @param {number} fallbackAt - timestamp for a legacy gate.
 * @returns {{ version: number, status: string, checks: string[], committedAt: number }} normalized gate.
 */
export function normalizeGate(value, fallbackAt) {
  if (!value || typeof value !== 'object') {
    return { version: 1, status: 'legacy', checks: [], committedAt: fallbackAt }
  }
  return {
    version: typeof value.version === 'number' ? value.version : 1,
    status: typeof value.status === 'string' ? value.status : 'committed',
    checks: Array.isArray(value.checks) ? value.checks.map(String).slice(0, 20) : [],
    committedAt: typeof value.committedAt === 'number' ? value.committedAt : fallbackAt,
  }
}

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
 * @param {string} title - topic title.
 * @returns {string} stable short key for the forgotten list.
 */
export function forgottenTitleKey(title) {
  return createHash('sha256')
    .update((normalizeTitle(title) ?? '').toLowerCase())
    .digest('hex')
    .slice(0, 16)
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

/**
 * @param {Map<string, object>} store - record map.
 * @returns {string} unused id.
 */
export function createId(store) {
  for (;;) {
    const id = `m-${randomUUID().replace(/-/g, '').slice(0, 10)}`
    if (!store.has(id)) return id
  }
}

/**
 * @param {Map<string, object>} store - record map.
 * @param {string} title - normalized title.
 * @returns {object | undefined} case-insensitive title match.
 */
export function findRecordByTitle(store, title) {
  const wanted = title.toLowerCase()
  for (const record of store.values()) {
    if (record.review === 'pending') continue
    if (record.title.toLowerCase() === wanted) return record
  }
  return undefined
}

/**
 * @param {Map<string, object>} store - record map.
 * @param {unknown} id - raw id.
 * @returns {object} the record.
 */
export function requireRecord(store, id) {
  const key = requireId(id)
  const record = store.get(key)
  if (!record) throw new Error(`memory: no record with id [${key}]`)
  return record
}

/**
 * @param {Map<string, object>} log - archive log.
 * @returns {object | undefined} newest entry.
 */
export function latestLogEntry(log) {
  let latest
  for (const entry of log.values()) {
    if (!latest || entry.at > latest.at) latest = entry
  }
  return latest
}

/**
 * Join the text blocks of one message.
 * @param {unknown} content - message content.
 * @returns {string} plain text.
 */
export function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Whether a model-supplied quote really appears in the session's user messages.
 *
 * The extraction model is asked for a verbatim quote as evidence. Models
 * paraphrase by nature, so a quote that cannot be found word-for-word is not
 * evidence — the caller then falls back to picking a message itself. Comparing
 * with collapsed whitespace keeps line wrapping from breaking a genuine quote.
 * @param {string} quote - candidate quote.
 * @param {{ role?: string, content?: unknown }[]} messages - session messages.
 * @returns {boolean} true when the quote occurs verbatim in a user message.
 */
export function quoteOccursInUserMessages(quote, messages) {
  const needle = String(quote ?? '').replace(/\s+/g, ' ').trim()
  if (needle.length === 0) return false
  return (Array.isArray(messages) ? messages : []).some((message) => {
    if (message?.role !== 'user') return false
    return textOfContent(message.content).replace(/\s+/g, ' ').includes(needle)
  })
}
