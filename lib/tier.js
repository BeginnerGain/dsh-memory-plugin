/**
 * Tiering and residency: how important a record is, whether it is recalled every
 * turn, and whether it has earned its place.
 *
 * The rules here decide *what the prompt sees*. They answer "is this resident",
 * "does the archive rule apply", "may this layer be stored" — and nothing about
 * formatting; the digest lives in `lib/digest.js`.
 * @module lib/tier
 */

import {
  MAX_IMPORTANCE, RESIDENT_IMPORTANCE, RESIDENT_GRANDFATHER_MS,
  UNUSED_ARCHIVE_MS, DELETE_CANDIDATE_IMPORTANCE, RESIDENT_CATEGORIES,
  INFERRED_TTL_MS,
} from './constants.js'
import { isInvalidated } from './markers.js'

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
  // A record whose timestamps are unusable is not "unused" — it is unreadable.
  // Archiving it would hide the damage instead of reporting it, so leave it alone.
  if (!Number.isFinite(record.updatedAt ?? record.createdAt)) return false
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
 * Whether automatic recall should skip this record because it is no longer
 * trustworthy *enough to raise unprompted*.
 *
 * Two ways to go stale: an explicit `expiresAt` has passed, or the record is
 * still a `contextual` hypothesis — nobody confirmed it with a user statement or
 * a tool observation — and it is older than {@link INFERRED_TTL_MS}. The second
 * rule exists because a wrong inference is indistinguishable from a finding once
 * stored: it gets recalled, read as a conclusion, and acted on.
 *
 * This only removes a record from dynamic recall. `memory search` still returns
 * it, and nothing is deleted.
 * @param {object} record - record.
 * @param {number} [now] - current time.
 * @returns {boolean} whether dynamic recall should skip the record.
 */
export function isStaleInference(record, now = Date.now()) {
  if (!record) return false
  if (typeof record.expiresAt === 'number' && record.expiresAt > 0 && record.expiresAt <= now) return true
  if (record.layer !== 'contextual') return false
  const evidence = Array.isArray(record.evidence) ? record.evidence : []
  const confirmed = evidence.some((item) => item?.kind === 'user_statement' || item?.kind === 'tool_observation')
  if (confirmed) return false
  const createdAt = Number(record.createdAt) || 0
  return createdAt > 0 && now - createdAt > INFERRED_TTL_MS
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
