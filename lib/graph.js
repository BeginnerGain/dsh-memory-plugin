/**
 * Tokenization, full-scan search/list, relation graph, and category browsing.
 * @module lib/graph
 */

import { INDEX_CATEGORIES, INDEX_STOP_WORDS } from './constants.js'
import { relatedOf } from './markers.js'
import { tierRank } from './tiers.js'

/**
 * Tokenize text into lowercase word-like terms.
 * @param {string} text - input.
 * @returns {string[]} terms.
 */
export function tokenize(text) {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 1)
}

/**
 * Extract index tokens from text: English words (>=3 chars) lowercased, plus
 * Chinese character bigrams with stop-word filtering.
 * @param {string} text - raw text.
 * @returns {Set<string>} unique tokens.
 */
export function indexTokenize(text) {
  const tokens = new Set()
  const enWords = text.match(/[a-zA-Z][\w-]{2,}/g) || []
  for (const w of enWords) tokens.add(w.toLowerCase())
  const cnSegments = text.match(/[\u4e00-\u9fff]+/g) || []
  for (const seg of cnSegments) {
    for (let i = 0; i < seg.length - 1; i++) {
      const bigram = seg.slice(i, i + 2)
      if (!INDEX_STOP_WORDS.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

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
  return (record.tags ?? []).some((tag) => tag === category || tag.startsWith(prefix))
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
    const title = record.title.toLowerCase()
    const content = record.content.toLowerCase()
    const tags = record.tags.map((tag) => tag.toLowerCase())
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
 * Build the undirected relation graph from relatedTo markers embedded in content.
 * @param {Map<string, object>} store - record map.
 * @returns {{ nodes: Map<string, object>, adjacency: Map<string, Set<string>>, edges: string[][] }} graph.
 */
export function buildRelationGraph(store) {
  const nodes = new Map()
  const adjacency = new Map()
  for (const record of store.values()) {
    nodes.set(record.id, record)
    adjacency.set(record.id, new Set())
  }
  const edgeKeys = new Set()
  for (const record of store.values()) {
    for (const relId of relatedOf(record)) {
      if (relId === record.id || !nodes.has(relId)) continue
      adjacency.get(record.id).add(relId)
      adjacency.get(relId).add(record.id)
      edgeKeys.add([record.id, relId].sort().join('→'))
    }
  }
  const edges = [...edgeKeys].map((key) => key.split('→'))
  return { nodes, adjacency, edges }
}

/**
 * Global overview of the relation graph.
 * @param {Map<string, object>} store - record map.
 * @param {{ includeArchived?: boolean }} [options] - scope.
 * @returns {object} overview stats.
 */
export function graphOverview(store, options = {}) {
  const includeArchived = options.includeArchived !== false
  const { nodes, adjacency, edges } = buildRelationGraph(store)
  const scoped = [...nodes.values()].filter((record) => {
    if (record.review === 'pending') return false
    if (!includeArchived && record.archived) return false
    return true
  })
  const scopedIds = new Set(scoped.map((record) => record.id))
  const seen = new Set()
  const components = []
  for (const id of scopedIds) {
    if (seen.has(id)) continue
    const component = []
    const queue = [id]
    seen.add(id)
    while (queue.length > 0) {
      const current = queue.shift()
      component.push(current)
      for (const next of adjacency.get(current) ?? []) {
        if (scopedIds.has(next) && !seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    components.push(component)
  }
  components.sort((left, right) => right.length - left.length)
  const orphanIds = scoped
    .filter((record) => (adjacency.get(record.id)?.size ?? 0) === 0)
    .map((record) => record.id)
  const multiComponents = components.filter((component) => component.length > 1).length
  return {
    totalRecords: scoped.length,
    linkedRecords: scoped.length - orphanIds.length,
    orphanRecords: orphanIds.length,
    orphanIds: orphanIds.slice(0, 20),
    edgeCount: edges.length,
    componentCount: components.length,
    largestComponent: components[0]?.length ?? 0,
    largestComponentIds: (components[0] ?? []).slice(0, 20),
    multiComponents,
  }
}

/**
 * BFS the relation graph from one record, bounded by depth hops.
 * @param {Map<string, object>} store - record map.
 * @param {string} startId - record id to start from.
 * @param {number} depth - max hops.
 * @returns {{ nodeIds: string[], edges: {from: string, to: string}[], reachedDepth: number }} subgraph.
 */
export function graphAround(store, startId, depth) {
  const { nodes, adjacency } = buildRelationGraph(store)
  const hops = new Map([[startId, 0]])
  const queue = [startId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (hops.get(current) >= depth) continue
    for (const next of adjacency.get(current) ?? []) {
      if (!hops.has(next)) {
        hops.set(next, hops.get(current) + 1)
        queue.push(next)
      }
    }
  }
  const nodeIds = [...hops.keys()].filter((id) => nodes.has(id))
  const seenEdges = new Set()
  const edges = []
  for (const id of nodeIds) {
    for (const next of adjacency.get(id) ?? []) {
      if (!hops.has(next)) continue
      const key = [id, next].sort().join('→')
      if (seenEdges.has(key)) continue
      seenEdges.add(key)
      edges.push({ from: id, to: next })
    }
  }
  return {
    nodeIds,
    edges,
    reachedDepth: Math.max(0, ...hops.values()),
  }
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
