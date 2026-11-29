/**
 * Record metadata accessors and legacy HTML-comment marker parsers.
 *
 * Historically, `summary`, `invalidated`, and `relatedTo` were stored as HTML
 * comments at the top of `record.content`. They are now first-class top-level
 * fields on the stored record; the parsers below remain so legacy on-disk
 * records and pre-migration history snapshots load seamlessly without a bulk
 * rewrite.
 *
 * @module lib/markers
 */

import { MAX_CONTENT } from './constants.js'

const SUMMARY_RE = /^<!--\s*summary:\s*(.+?)\s*-->\s*\n?/
const RELATED_RE = /<!--\s*related:\s*(.*?)\s*-->\s*\n?/g
const INVALIDATED_RE = /^<!--\s*invalidated:\s*([\s\S]*?)\s*-->\s*$/m
const INVALIDATED_SCAN_CHARS = 800

/**
 * Normalize a list of related record IDs (deduplicated, trimmed, non-empty).
 * @param {unknown} value - raw relatedTo value.
 * @returns {string[]} clean ID list.
 */
export function normalizeRelatedIds(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Sanitize a summary string into a clean single-line string (max 200 chars).
 * @param {unknown} value - raw summary text.
 * @returns {string} safe single-line summary.
 */
export function sanitizeSummary(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/<!--/g, '').replace(/-->/g, '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/**
 * Parse the leading summary marker, if present.
 * @param {string} content - record content.
 * @returns {string} summary text, or '' when absent.
 */
export function parseSummaryFromContent(content) {
  if (typeof content !== 'string') return ''
  const match = content.match(SUMMARY_RE)
  return match ? sanitizeSummary(match[1]) : ''
}

/**
 * Remove the leading summary marker from content.
 * @param {string} content - record content.
 * @returns {string} content without the summary marker.
 */
export function stripSummaryFromContent(content) {
  if (typeof content !== 'string') return content
  return content.replace(SUMMARY_RE, '')
}

// ---------------------------------------------------------------------------
// Invalidated marker
// ---------------------------------------------------------------------------

function findInvalidated(content) {
  if (typeof content !== 'string') return null
  const head = content.slice(0, INVALIDATED_SCAN_CHARS)
  const lead = /^(?:\s*<!--[\s\S]*?-->\s*\n?)*/.exec(head)
  if (!lead || lead[0].length === 0) return null
  return INVALIDATED_RE.exec(lead[0])
}

/**
 * Read the invalidation marker of a record.
 * @param {string} content - record content.
 * @returns {{ at: string, reason: string } | null} invalidation info, or null when valid.
 */
export function parseInvalidatedFromContent(content) {
  const match = findInvalidated(content)
  if (!match) return null
  const body = (match[1] ?? '').trim()
  const split = body.indexOf('|')
  if (split === -1) return { at: body.trim(), reason: '' }
  return { at: body.slice(0, split).trim(), reason: body.slice(split + 1).trim().slice(0, 200) }
}

/**
 * Remove the invalidation marker from content.
 * @param {string} content - record content.
 * @returns {string} content without the marker.
 */
export function stripInvalidatedFromContent(content) {
  if (typeof content !== 'string') return content
  const match = findInvalidated(content)
  if (!match) return content
  const start = match.index
  const end = start + match[0].length
  return content.slice(0, start) + content.slice(end)
}

/**
 * Embed (or replace) the invalidation marker right after the summary marker.
 * @param {string} content - record content.
 * @param {string} at - ISO timestamp of the invalidation.
 * @param {string} reason - why the record is no longer valid.
 * @returns {string} content carrying the marker.
 */
export function embedInvalidatedIntoContent(content, at, reason) {
  const cleaned = stripInvalidatedFromContent(content)
  const marker = `<!-- invalidated: ${at}${reason ? ` | ${reason}` : ''} -->\n`
  const summaryMatch = cleaned.match(SUMMARY_RE)
  if (summaryMatch) {
    return `${summaryMatch[0]}${marker}${cleaned.slice(summaryMatch[0].length)}`
  }
  return `${marker}${cleaned}`
}

/**
 * Read the summary of a record (prefers top-level `record.summary`, falls back
 * to legacy leading HTML comment).
 * @param {object} record - record.
 * @returns {string} summary text, or ''.
 */
export function summaryOf(record) {
  if (typeof record?.summary === 'string' && record.summary.length > 0) {
    return sanitizeSummary(record.summary)
  }
  return parseSummaryFromContent(record?.content)
}

/**
 * Read the invalidation state of a record (prefers top-level `invalidatedAt`,
 * falls back to legacy HTML comment).
 * @param {object} record - record.
 * @returns {{ at: string, reason: string } | null} invalidation info, or null when valid.
 */
export function invalidationOf(record) {
  if (typeof record?.invalidatedAt === 'string' && record.invalidatedAt.trim().length > 0) {
    return {
      at: record.invalidatedAt.trim(),
      reason: typeof record.invalidatedReason === 'string' ? record.invalidatedReason.trim().slice(0, 200) : '',
    }
  }
  return parseInvalidatedFromContent(record?.content)
}

/**
 * Read the related record IDs (prefers top-level `record.relatedTo`, falls back
 * to legacy HTML comment).
 * @param {object} record - record.
 * @returns {string[]} related record IDs.
 */
export function relatedOf(record) {
  if (Array.isArray(record?.relatedTo)) return normalizeRelatedIds(record.relatedTo)
  return parseRelatedFromContent(record?.content)
}

/**
 * Read plain body text of a record, stripping any legacy leading markers.
 * @param {object} record - record.
 * @returns {string} plain body text.
 */
export function plainContentOf(record) {
  const raw = typeof record?.content === 'string' ? record.content : ''
  return raw.includes('<!--') ? stripAllMarkers(raw) : raw.trim()
}

/**
 * Whether a record is marked invalid (the user corrected it) and must not be
 * used as positive evidence any more.
 * @param {object} record - record.
 * @returns {boolean} true when the record is invalidated.
 */
export function isInvalidated(record) {
  return invalidationOf(record) !== null
}

// ---------------------------------------------------------------------------
// Related marker
// ---------------------------------------------------------------------------

/**
 * Extract related IDs from the `<!-- related: ... -->` marker in content.
 * @param {string} content - record content.
 * @returns {string[]} array of related record IDs (may be empty).
 */
export function parseRelatedFromContent(content) {
  if (typeof content !== 'string') return []
  const ids = []
  for (const match of content.matchAll(RELATED_RE)) {
    for (const id of (match[1] || '').split(',')) {
      const trimmed = id.trim()
      if (trimmed.length > 0 && !ids.includes(trimmed)) ids.push(trimmed)
    }
  }
  return ids
}

/**
 * Remove the `<!-- related: ... -->` marker from content.
 * @param {string} content - record content.
 * @returns {string} content without the related marker.
 */
export function stripRelatedFromContent(content) {
  if (typeof content !== 'string') return content
  return content.replace(RELATED_RE, '')
}

/**
 * Embed related IDs into the content header, after summary/invalidated markers.
 * @param {string} content - record content.
 * @param {string[]} relatedIds - IDs to embed.
 * @returns {string} content with the related marker embedded.
 */
export function embedRelatedIntoContent(content, relatedIds) {
  const cleaned = stripRelatedFromContent(content)
  const ids = [...new Set(relatedIds)].filter((id) => typeof id === 'string' && id.trim().length > 0)
  if (ids.length === 0) return cleaned
  const marker = `<!-- related: ${ids.join(',')} -->\n`
  const summaryMatch = cleaned.match(SUMMARY_RE)
  if (summaryMatch) {
    const afterSummary = cleaned.slice(summaryMatch[0].length)
    const invMatch = findInvalidated(afterSummary)
    if (invMatch && invMatch.index === 0) {
      return `${summaryMatch[0]}${invMatch[0]}${marker}${afterSummary.slice(invMatch[0].length)}`
    }
    return `${summaryMatch[0]}${marker}${afterSummary}`
  }
  const invMatch = findInvalidated(cleaned)
  if (invMatch && invMatch.index === 0) {
    return `${invMatch[0]}${marker}${cleaned.slice(invMatch[0].length)}`
  }
  return `${marker}${cleaned}`
}

/**
 * Strip all leading header markers (`summary`, `invalidated`, `related`) to
 * recover the plain body text (useful for similarity checks and truncation).
 * @param {string} content - record content.
 * @returns {string} plain body text.
 */
export function stripAllMarkers(content) {
  if (typeof content !== 'string') return ''
  return stripRelatedFromContent(stripInvalidatedFromContent(stripSummaryFromContent(content))).trim()
}

/**
 * Compose header markers + body while guaranteeing the total length stays within
 * `MAX_CONTENT`, so a subsequent load never truncates the body unexpectedly.
 * @param {string} body - plain body text.
 * @param {{ summary?: string, invalidated?: { at: string, reason: string } | null, related?: string[] }} [markers]
 * @returns {string} bounded content with canonical marker order.
 */
export function composeMarkedContent(body, markers = {}) {
  const parts = []
  const summary = sanitizeSummary(markers.summary ?? '')
  if (summary) parts.push(`<!-- summary: ${summary} -->`)
  if (markers.invalidated) {
    const { at, reason } = markers.invalidated
    parts.push(`<!-- invalidated: ${at}${reason ? ` | ${reason}` : ''} -->`)
  }
  const related = [...new Set(markers.related ?? [])].filter((id) => typeof id === 'string' && id.trim().length > 0)
  if (related.length > 0) parts.push(`<!-- related: ${related.join(',')} -->`)

  const prefix = parts.length > 0 ? `${parts.join('\n')}\n` : ''
  const available = Math.max(1, MAX_CONTENT - prefix.length)
  return `${prefix}${String(body ?? '').trim().slice(0, available)}`
}
