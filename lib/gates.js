/**
 * Deterministic write gates, forgotten-topic checks, text overlap, and merge helpers.
 * @module lib/gates
 */

import {
  MAX_CONTENT, MAX_TAGS, FORGOTTEN_SIMILARITY, CONFLICT_SIMILARITY,
  SENSITIVE_PATTERNS, MemoryGateError,
} from './constants.js'
import { normalizeTitle, hashContent, forgottenTitleKey } from './normalize.js'
import { isInvalidated, stripAllMarkers } from './markers.js'

/**
 * @param {string} text - input text.
 * @returns {string} letters and digits only, lowercased.
 */
export function normalizeOverlapText(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * Tokenize one record's plain body: latin words plus CJK character bigrams.
 * @param {object} record - record with content field.
 * @returns {Set<string>} tokens.
 */
export function overlapTokens(record) {
  const text = stripAllMarkers(String(record.content ?? '')).toLowerCase()
  const tokens = new Set()
  for (const word of text.split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 2) continue
    tokens.add(word)
    if (/^[\p{Script=Han}]+$/u.test(word)) {
      for (let index = 0; index < word.length - 1; index += 1) {
        tokens.add(word.slice(index, index + 2))
      }
    }
  }
  return tokens
}

/**
 * Estimate text overlap between two records (ignoring header comment markers).
 * @param {object} left - record with content field.
 * @param {object} right - record with content field.
 * @returns {number} score from 0 to 1.
 */
export function overlapScore(left, right) {
  const leftBody = stripAllMarkers(String(left.content ?? ''))
  const rightBody = stripAllMarkers(String(right.content ?? ''))
  const leftText = normalizeOverlapText(leftBody)
  const rightText = normalizeOverlapText(rightBody)
  if (leftText.length === 0 || rightText.length === 0) return 0
  const shorter = leftText.length <= rightText.length ? leftText : rightText
  const longer = leftText.length <= rightText.length ? rightText : leftText
  if (shorter.length >= 40 && longer.includes(shorter)) return 1
  const leftTokens = overlapTokens({ content: leftBody })
  const rightTokens = overlapTokens({ content: rightBody })
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0
  let intersection = 0
  for (const token of leftTokens) if (rightTokens.has(token)) intersection += 1
  const union = leftTokens.size + rightTokens.size - intersection
  const jaccard = intersection / union
  const ratio = Math.min(leftText.length, rightText.length) / Math.max(leftText.length, rightText.length)
  return jaccard * (0.7 + 0.3 * ratio)
}

/**
 * Check whether a candidate title or content is on the forgotten list.
 * @param {string} title - candidate title.
 * @param {string} content - candidate content.
 * @param {Map<string, object>} forgottenTopics - forgotten topics map.
 * @returns {void}
 * @throws {MemoryGateError} when blocked.
 */
export function checkForgotten(title, content, forgottenTopics) {
  const normalized = normalizeTitle(title)
  if (normalized) {
    const key = `f-${forgottenTitleKey(normalized)}`
    const blocked = forgottenTopics.get(key)
    if (blocked) {
      throw new MemoryGateError(
        'rejected',
        `topic is on the forgotten list: "${blocked.title}". Use unblock to allow it again.`,
        ['forgotten'],
      )
    }
  }
  const plainBody = stripAllMarkers(content)
  const contentHash = hashContent(content)
  const plainHash = hashContent(plainBody)
  const candidateTokens = overlapTokens({ title, content: plainBody })
  for (const entry of forgottenTopics.values()) {
    if (entry.contentHash && (entry.contentHash === contentHash || entry.contentHash === plainHash)) {
      throw new MemoryGateError(
        'rejected',
        `content matches a forgotten topic: "${entry.title}". Use unblock to allow it again.`,
        ['forgotten'],
      )
    }
    if (entry.contentPreview && candidateTokens.size >= 6) {
      const blockedTokens = overlapTokens({ title: '', content: entry.contentPreview })
      if (blockedTokens.size >= 6) {
        let shared = 0
        for (const token of candidateTokens) if (blockedTokens.has(token)) shared += 1
        const union = candidateTokens.size + blockedTokens.size - shared
        const similarity = union === 0 ? 0 : shared / union
        if (similarity >= FORGOTTEN_SIMILARITY) {
          throw new MemoryGateError(
            'rejected',
            `content closely resembles a forgotten topic: "${entry.title}" (${Math.round(similarity * 100)}% overlap). Use unblock to allow it again.`,
            ['forgotten'],
          )
        }
      }
    }
  }
}

/**
 * Run the deterministic write gates. Throws when a write must not commit.
 * @param {{ content: string, title?: string, existing?: object, confirm?: boolean, allowSensitive?: boolean }} input - candidate.
 * @returns {string[]} gate checks that passed.
 */
export function checkWrite(input) {
  const checks = []
  const body = stripAllMarkers(input.content)
  if (body.length < 8) {
    throw new MemoryGateError('rejected', 'content is too short (minimum 8 characters)', ['not-empty'])
  }
  checks.push('not-empty')
  if (body.length > MAX_CONTENT) {
    throw new MemoryGateError(
      'rejected',
      `content is ${body.length} characters, over the ${MAX_CONTENT} limit; split it into two records or shorten it`,
      ['not-too-long'],
    )
  }
  checks.push('not-too-long')
  if (input.allowSensitive !== true) {
    for (const pattern of SENSITIVE_PATTERNS) {
      if (pattern.test(input.content)) {
        throw new MemoryGateError('rejected', 'content looks like a secret; only the profile-level "allowSensitive" setting can permit this', ['not-sensitive'])
      }
    }
  }
  checks.push('not-sensitive')
  if (input.existing) {
    const existingBody = stripAllMarkers(input.existing.content)
    const similarity = overlapScore(
      { title: input.title ?? '', content: body },
      { title: input.existing.title, content: existingBody },
    )
    if (input.confirm !== true
      && similarity < CONFLICT_SIMILARITY
      && existingBody.length > 30
      && body.length > 30) {
      throw new MemoryGateError(
        'pending_review',
        `same title but very different content (overlap ${similarity.toFixed(2)}); resend with confirm: true`,
        ['conflict'],
      )
    }
    checks.push('no-conflict')
  }
  return checks
}

/**
 * Fold multiple contents into one, stripping header markers and appending new details.
 *
 * The result is **not** capped here: the caller knows whether it can honour the
 * limit (and whether it must record that something was cut). Silently slicing
 * here was how merged records lost their tail without anyone noticing.
 * @param {string} primary - primary content.
 * @param {string[]} others - other contents.
 * @returns {string} merged body text, possibly longer than `MAX_CONTENT`.
 */
export function mergeContents(primary, others) {
  let content = stripAllMarkers(primary)
  for (const rawOther of others) {
    if (typeof rawOther !== 'string') continue
    const other = stripAllMarkers(rawOther)
    if (other.length === 0) continue
    const current = normalizeOverlapText(content)
    const addition = normalizeOverlapText(other)
    if (addition.length === 0 || current.includes(addition)) continue
    if (addition.includes(current)) {
      content = other
      continue
    }
    content = `${content.replace(/[。；;.!！?？\s]+$/, '')}；${other}`
  }
  return content
}

/**
 * @param {object[]} list - records.
 * @returns {string[]} deduplicated union of tags.
 */
export function unionTags(list) {
  const tags = []
  const seen = new Set()
  for (const record of list) {
    for (const tag of record.tags) {
      const key = tag.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      tags.push(tag)
      if (tags.length >= MAX_TAGS) return tags
    }
  }
  return tags
}

/**
 * Choose the surviving record: protected first, then importance, then oldest.
 * @param {object[]} candidates - records being merged.
 * @returns {object} primary record.
 */
export function choosePrimary(candidates) {
  return [...candidates].sort((left, right) => {
    const leftHard = left.anchor || left.pinned ? 1 : 0
    const rightHard = right.anchor || right.pinned ? 1 : 0
    if (leftHard !== rightHard) return rightHard - leftHard
    if (left.importance !== right.importance) return right.importance - left.importance
    return left.createdAt - right.createdAt
  })[0]
}

/**
 * Find overlapping active (non-pending, non-invalidated) pairs above a threshold.
 * @param {Map<string, object>} store - record map.
 * @param {number} threshold - minimum score.
 * @param {number} limit - maximum pairs.
 * @returns {{ left: object, right: object, score: number }[]} sorted pairs.
 */
export function findOverlaps(store, threshold, limit) {
  const active = [...store.values()].filter((record) =>
    !record.archived && record.review !== 'pending' && !isInvalidated(record))
  const pairs = []
  for (let left = 0; left < active.length; left += 1) {
    for (let right = left + 1; right < active.length; right += 1) {
      const score = overlapScore(active[left], active[right])
      if (score >= threshold) pairs.push({ left: active[left], right: active[right], score })
    }
  }
  return pairs.sort((first, second) => second.score - first.score).slice(0, limit)
}

/**
 * Redact secret-looking substrings before user text reaches a log line (or the
 * `debug` tool output that replays it). The write gate protects stored records;
 * this is the equivalent for diagnostic text, which bypasses that gate.
 * @param {unknown} text - raw text.
 * @returns {string} text with matched secrets replaced.
 */
export function redactSecrets(text) {
  let out = String(text ?? '')
  for (const pattern of SENSITIVE_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    out = out.replace(new RegExp(pattern.source, flags), '[redacted]')
  }
  return out
}
