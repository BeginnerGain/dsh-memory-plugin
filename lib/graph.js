/**
 * The relation graph over `relatedTo` links: build, overview, BFS around a node.
 *
 * Also the compatibility barrel for the query/tokenizer modules that used to live
 * in this file, so `from './graph.js'` keeps working.
 * @module lib/graph
 */

import { relatedOf } from './markers.js'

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

export * from './tokenize.js'
export * from './queries.js'
