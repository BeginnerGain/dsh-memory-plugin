/**
 * Search ranking self-test — the index must rank by relevance, not by rank.
 *
 * The bug this pins: `MemoryIndex.search()` collected the inverted-index
 * candidates and sorted them by "identity-ish → importance" alone, ignoring how
 * well each record matched. A resident anchor that shared one common word with
 * the query therefore headed every result list; a query for
 * "project docs location" returned an unrelated identity anchor first while the
 * record whose title matched verbatim sat at position 5.
 *
 * The fix counts matched query terms per record (what the full-scan fallback
 * already did) and only falls back to protection + importance as a tie-break.
 */
import assert from 'node:assert/strict'
import { MemoryIndex } from '../lib/search.js'

const CUTOFF = 1795219200000

function record(overrides = {}) {
  return {
    id: overrides.id,
    title: overrides.title ?? '测试记录',
    content: overrides.content ?? '',
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    anchor: overrides.anchor ?? false,
    layer: overrides.layer ?? 'knowledge',
    importance: overrides.importance ?? 3,
    review: 'none',
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? CUTOFF - 1000,
    updatedAt: overrides.updatedAt ?? CUTOFF - 1000,
  }
}

function storeOf(list) {
  const map = new Map()
  for (const item of list) map.set(item.id, item)
  return map
}

// An identity anchor that shares one common word with the query, and a
// knowledge record that matches the query verbatim.
const anchor = record({
  id: 'm-anchor',
  title: '项目约定',
  content: '我上次提到过那个位置，但这条讲的是约定与边界。',
  tags: ['记忆'],
  layer: 'self',
  importance: 5,
  anchor: true,
})
const target = record({
  id: 'm-target',
  title: '项目文档的位置与目录结构',
  content: '项目的完整文档在工作区里，按能拿来用的顺序组织：结论、参数、模块地图、扩展点。',
  tags: ['项目事实'],
  layer: 'knowledge',
  importance: 3,
})

const store = storeOf([anchor, target])
const index = new MemoryIndex('unused-for-this-test')
index.buildFull(store)

// 1. Relevance beats protection: the verbatim match comes first.
const ranked = index.search('项目文档的位置', { limit: 10, store })
assert.equal(ranked[0], 'm-target', `expected the verbatim match first, got ${ranked.join(',')}`)
assert.ok(ranked.includes('m-anchor'), 'the anchor stays reachable, just not first')

// 2. A single-term query keeps the old tie-break: both match once, protection wins.
const single = index.search('位置', { limit: 10, store })
assert.equal(single[0], 'm-anchor', `expected protection to break the tie, got ${single.join(',')}`)

// 3. A query that matches nothing returns nothing.
assert.deepEqual(index.search('完全不存在的术语xyzzy', { limit: 10, store }), [])

// 4. `limit` still truncates the ranked list.
assert.equal(index.search('项目文档的位置', { limit: 1, store }).length, 1)

// 5. The full-scan fallback and the index agree on the top hit.
const { searchMemories } = await import('../lib/graph.js')
const scanned = searchMemories(store, '项目文档的位置', 10, true, '')
assert.equal(scanned[0].id, 'm-target', 'the fallback path already ranked this right')
assert.equal(ranked[0], scanned[0].id, 'index and fallback must agree on the top hit')

console.log('memory search ranking self-test: OK')
