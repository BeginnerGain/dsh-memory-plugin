/**
 * Typed field parsing and normalization for tool arguments and record fields.
 *
 * Every place that answers "what does a bad value become" is here: a caller hands
 * in raw JSON from the model, and gets back either a bounded value, a default, or
 * a thrown error that names the rule. Kept pure (no store, no I/O) so a test can
 * assert a default without booting anything.
 * @module lib/fields
 */

import {
  MAX_TITLE, MAX_CONTENT, MAX_TAGS, MAX_TAG_CHARS,
  DEFAULT_LIMIT, MAX_LIMIT,
  MAX_IMPORTANCE, RESIDENT_IMPORTANCE, NORMAL_IMPORTANCE,
  MAX_EVIDENCE, EVIDENCE_CHARS,
  EVIDENCE_KINDS, DEFAULT_EVIDENCE_KIND,
  MemoryGateError,
} from './constants.js'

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
