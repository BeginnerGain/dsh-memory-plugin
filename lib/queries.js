/**
 * Full-scan queries: list, keyword search, category browsing and counts.
 *
 * This is the path used when the inverted index is unavailable (a cold start, a
 * degraded index) and for browsing, where there is no query to index. Keeping it
 * separate from `lib/graph.js` matters: one answers "which records match", the
 * other answers "how are they connected".
 * @module lib/queries
 */

import { INDEX_CATEGORIES } from './constants.js'
import { tierRank } from './tier.js'
import { tokenize } from './tokenize.js'

/**
 * @param {Map<string, object>} store - record map.
 * @param {number} limit - result limit.
 * @param {'active'|'archived'|'all'} status - which records to list.
 * @returns {object[]} records ordered by tier, protection, importance, and recency.
 */
export function listMemories(store, limit, status = 'active') {
  const values = [...store.values()].filter((record) => {
    if (record.review === 'pending') return false
    if (status === 'archived') return record.archived
    if (status === 'all') return true
    return !record.archived
  })
  values.sort((left, right) => {
    if (left.archived !== right.archived) return left.archived ? 1 : -1
    if (left.archived && right.archived) {
      return (right.archivedAt ?? right.updatedAt) - (left.archivedAt ?? left.updatedAt)
    }
    const rank = tierRank(right) - tierRank(left)
    if (rank !== 0) return rank
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
    if (left.anchor !== right.anchor) return left.anchor ? -1 : 1
    if (left.importance !== right.importance) return right.importance - left.importance
    return right.updatedAt - left.updatedAt
  })
  return values.slice(0, limit)
}

/**
 * Whether a record's tags belong to a canonical category (bare tag or `cat/...` sub-tag).
 * @param {object} record - record with tags.
 * @param {string} category - canonical category name.
 * @returns {boolean}
 */
export function matchesCategoryTag(record, category) {
  if (!category) return true
  const prefix = `${category}/`
  const tags = Array.isArray(record.tags) ? record.tags : []
  return tags.some((tag) => tag === category || String(tag).startsWith(prefix))
}

/**
 * Rank records by keyword overlap (full-scan fallback).
 * @param {Map<string, object>} store - record map.
 * @param {string} query - search query.
 * @param {number} limit - result limit.
 * @param {boolean} includeArchived - whether archived records participate.
 * @param {string} [category] - optional canonical category filter.
 * @returns {object[]} best matches.
 */
export function searchMemories(store, query, limit, includeArchived = true, category = '') {
  const terms = tokenize(query)
  if (terms.length === 0) {
    const base = category ? recordsByCategory(store, category, includeArchived ? 'all' : 'active') : listMemories(store, limit, includeArchived ? 'all' : 'active')
    return base.slice(0, limit)
  }
  const scored = []
  for (const record of store.values()) {
    if (record.review === 'pending') continue
    if (record.archived && !includeArchived) continue
    if (category && !matchesCategoryTag(record, category)) continue
    const title = String(record.title ?? '').toLowerCase()
    const content = String(record.content ?? '').toLowerCase()
    // A hand-edited or half-written record can carry a non-array `tags`. The
    // full-scan path is the one that runs when the index is unavailable, which is
    // exactly when damage is likely, so it must not assume the field's shape.
    const tags = (Array.isArray(record.tags) ? record.tags : []).map((tag) => String(tag).toLowerCase())
    let score = 0
    for (const term of terms) {
      if (title.includes(term)) score += 6
      if (tags.some((tag) => tag.includes(term))) score += 3
      if (content.includes(term)) score += 1
    }
    if (score === 0) continue
    if (record.pinned) score += 0.5
    if (record.anchor) score += 0.25
    scored.push({ record, score })
  }
  return scored
    .sort((left, right) => {
      if (left.record.archived !== right.record.archived) return left.record.archived ? 1 : -1
      return right.score - left.score || right.record.updatedAt - left.record.updatedAt
    })
    .slice(0, limit)
    .map((entry) => entry.record)
}

/**
 * Records carrying one canonical category tag (bare or `cat/...`), sorted for browsing.
 * @param {Map<string, object>} store - record map.
 * @param {string} category - canonical category tag.
 * @param {string} status - "active" | "archived" | "all".
 * @returns {object[]} matching records.
 */
export function recordsByCategory(store, category, status = 'active') {
  const out = []
  for (const record of store.values()) {
    if (status === 'active' && (record.archived || record.review === 'pending')) continue
    if (status === 'archived' && !record.archived) continue
    if (!matchesCategoryTag(record, category)) continue
    out.push(record)
  }
  out.sort((left, right) => {
    const leftRes = left.pinned || left.anchor || left.layer === 'self' ? 1 : 0
    const rightRes = right.pinned || right.anchor || right.layer === 'self' ? 1 : 0
    if (leftRes !== rightRes) return rightRes - leftRes
    if (left.importance !== right.importance) return right.importance - left.importance
    return right.updatedAt - left.updatedAt
  })
  return out
}

/**
 * Per-category record counts plus a breakdown of its second-level tags.
 * @param {Map<string, object>} store - record map.
 * @param {string[]} [categories] - configured category list.
 * @returns {Record<string, { active: number, archived: number, sub: Record<string, { active: number, archived: number }> }>}
 */
export function categoryCounts(store, categories = INDEX_CATEGORIES) {
  // Second-level tag names come from user records; null-prototype buckets keep
  // keys like `__proto__` from polluting Object.prototype.
  const counts = Object.create(null)
  for (const category of categories) counts[category] = { active: 0, archived: 0, sub: Object.create(null) }
  for (const record of store.values()) {
    if (record.review === 'pending') continue
    const archived = record.archived
    const countedL1 = new Set()
    for (const tag of record.tags ?? []) {
      const l1 = categories.find((category) => tag === category || tag.startsWith(`${category}/`))
      if (!l1) continue
      if (!countedL1.has(l1)) {
        countedL1.add(l1)
        if (archived) counts[l1].archived += 1
        else counts[l1].active += 1
      }
      if (tag === l1) continue
      const path = tag.slice(l1.length + 1).split('/').filter((segment) => segment.length > 0)
      if (path.length === 0) continue
      const head = path[0]
      if (!counts[l1].sub[head]) counts[l1].sub[head] = { active: 0, archived: 0, sub: Object.create(null) }
      // Deeper tags ("L1/二级/三级") nest under their 二级 instead of becoming a sibling bucket
      // named "二级/三级" — otherwise browse shows both and counts the record twice.
      const node = path.length === 1
        ? counts[l1].sub[head]
        : (counts[l1].sub[head].sub[path.slice(1).join('/')] ??= { active: 0, archived: 0 })
      if (archived) node.archived += 1
      else node.active += 1
    }
  }
  return counts
}
