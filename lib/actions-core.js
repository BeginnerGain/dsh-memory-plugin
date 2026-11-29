/**
 * The ten daily actions of the `memory` tool: store, find, read, edit, put
 * away, bring back, retire, and look at relations.
 *
 * Split out of the old 900-line dispatcher so the daily half can be read — and
 * tested — without the maintenance half in the same file. The routing table is
 * `CORE_ACTIONS` in `lib/tool-schema.js`; it is what the model-facing tool schema
 * advertises, so the split cannot drift from the documented surface.
 * @module lib/actions-core
 */

import {
  MAX_CONTENT,
  MemoryGateError,
} from './constants.js'
import {
  clampLimit,
  requireId,
  normalizeStatus,
  normalizeReason,
  requireRecord,
} from './normalize.js'
import {
  isInvalidated, invalidationOf, relatedOf,
} from './markers.js'
import {
  tierOf,
  toView,
  countsOf,
  injectionStatusOf,
  capacityNotice,
} from './tiers.js'
import {
  listMemories,
  searchMemories,
  recordsByCategory,
  categoryCounts,
} from './graph.js'

/**
 * One grouped slice of the `memory` tool. The dispatcher guarantees `action`
 * belongs to this group; everything these cases need is on `ctx`.
 * @param {string} action - one of this group's actions.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output matching `OUTPUT_SCHEMA`.
 */
export async function runCoreAction(action, ctx) {
  const {
    args, exec, store, records, forgottenTopics, archiveLog,
    memIndex, settings, extractionStats, ops, faults, logRing, recordView, snapshotFor,
  } = ctx

  switch (action) {
    case 'save': {
      try {
        const record = await ops.saveMemory(args, exec)
        return {
          action,
          count: 1,
          message: `Saved memory [${record.id}] "${record.title}" (importance ${record.importance}, ${tierOf(record)})${record.gate?.status ? `, gate ${record.gate.status}` : ''}.${record.truncatedFrom > 0 ? ` Content was cut from ${record.truncatedFrom} characters to fit the ${MAX_CONTENT}-character limit (see truncatedFrom).` : ''}${capacityNotice(injectionStatusOf(records, record, settings))}`,
          memories: [toView(record, settings)],
        }
      } catch (error) {
        if (error instanceof MemoryGateError) {
          if (error.pendingRecord) {
            return {
              action,
              count: 1,
              message: `Save pending_review: ${error.message}. Queued as [${error.pendingRecord.id}]; use "approve" or "reject" with review.`,
              memories: [toView(error.pendingRecord, settings)],
            }
          }
          return {
            action,
            count: 0,
            message: `Save ${error.status}: ${error.message}`,
          }
        }
        throw error
      }
    }

    case 'search': {
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      const limit = clampLimit(args?.limit)
      const includeArchived = args?.includeArchived !== false
      const categoryFilter = typeof args?.category === 'string' ? args.category.trim() : ''
      let found
      if (query.length > 0) {
        let indexIds = null
        try {
          indexIds = memIndex.search(query, { limit, includeArchived, category: categoryFilter || undefined, store: records })
        } catch {
          indexIds = null
        }
        if (indexIds && indexIds.length > 0) {
          found = indexIds.map((id) => records.get(id)).filter(Boolean)
        } else {
          // Fallback: full-scan search, preserving any category filter
          found = searchMemories(records, query, limit, includeArchived, categoryFilter)
        }
      } else if (categoryFilter) {
        found = recordsByCategory(records, categoryFilter, includeArchived ? 'all' : 'active').slice(0, limit)
      } else {
        found = listMemories(records, limit, includeArchived ? 'all' : 'active')
      }

      if (found.length > 0 && query.length > 0) {
        const seenIds = new Set(found.map((r) => r.id))
        const expanded = []
        for (const record of found) {
          const related = relatedOf(record)
          for (const relId of related) {
            if (seenIds.has(relId) || expanded.length >= 5) continue
            const relRecord = records.get(relId)
            if (!relRecord || relRecord.review === 'pending') continue
            if (isInvalidated(relRecord)) continue
            if (!includeArchived && relRecord.archived) continue
            seenIds.add(relId)
            expanded.push(relRecord)
          }
          if (expanded.length >= 5) break
        }
        if (expanded.length > 0) {
          found = [...found, ...expanded]
        }
      }

      await ops.touchRecords(found)
      const counts = countsOf(records, settings)
      return {
        action,
        count: found.length,
        message: query.length > 0
          ? `Found ${found.length} memor${found.length === 1 ? 'y' : 'ies'} for "${query}" (${counts.resident} resident, ${counts.archived} archived).`
          : `${counts.active} active memor${counts.active === 1 ? 'y' : 'ies'}; showing ${found.length}.`,
        memories: found.map(recordView),
      }
    }

    case 'list': {
      const status = normalizeStatus(args?.status)
      const found = listMemories(records, clampLimit(args?.limit), status)
      const counts = countsOf(records, settings)
      return {
        action,
        count: found.length,
        message: `${counts.total} stored: ${counts.resident} resident, ${counts.normal} normal, ${counts.candidates} candidate(s)${counts.invalidated > 0 ? `, ${counts.invalidated} invalidated` : ''}, ${counts.archived} archived${counts.pending > 0 ? `, ${counts.pending} pending review` : ''}${counts.deleteCandidates > 0 ? `, ${counts.deleteCandidates} delete candidate(s)` : ''}. Showing ${found.length} (${status}).`,
        memories: found.map(recordView),
      }
    }

    case 'browse': {
      const category = typeof args?.category === 'string' ? args.category.trim() : ''
      if (!category) {
        const categories = settings.categories
        const counts = categoryCounts(records, categories)
        const entries = categories
          .map((cat) => ({ category: cat, active: counts[cat].active, archived: counts[cat].archived }))
          .sort((left, right) => (right.active + right.archived) - (left.active + left.archived))
        const uncategorized = [...records.values()].filter((record) => !record.archived
          && record.review !== 'pending'
          && !(record.tags ?? []).some((tag) => categories.some((cat) => tag === cat || tag.startsWith(`${cat}/`)))).length
        const fmtSub = (name, v) => {
          const children = Object.entries(v.sub ?? {})
            .filter(([, child]) => child.active + child.archived > 0)
            .sort((a, b) => (b[1].active + b[1].archived) - (a[1].active + a[1].archived))
          const head = `${name} ${v.active}${v.archived > 0 ? `/${v.archived}` : ''}`
          if (children.length === 0) return head
          return `${head} (${children.map(([childName, child]) => `${childName} ${child.active}${child.archived > 0 ? `/${child.archived}` : ''}`).join(', ')})`
        }
        const subNote = (cat) => {
          const subs = Object.entries(counts[cat].sub ?? {})
            .filter(([, v]) => v.active + v.archived > 0)
            .sort((a, b) => (b[1].active + b[1].archived) - (a[1].active + a[1].archived))
            .slice(0, 8)
          if (subs.length === 0) return ''
          return ` [${subs.map(([name, v]) => fmtSub(name, v)).join(', ')}]`
        }
        const summary = entries
          .map((e) => `${e.category}: ${e.active} active${e.archived > 0 ? `, ${e.archived} archived` : ''}${subNote(e.category)}`)
          .join('; ')
        const withSub = entries.filter((e) => Object.keys(counts[e.category].sub ?? {}).length > 0).length
        return {
          action,
          count: entries.length,
          message: `Categories: ${summary}. ${withSub}/${entries.length} category(ies) have second-level tags.${uncategorized > 0 ? ` ${uncategorized} active record(s) carry no canonical category tag` : ''} Pass "category" to list its records.`,
          categories: entries,
        }
      }
      if (!settings.categories.includes(category)) {
        throw new Error(`memory: unknown category "${category}"; valid categories: ${settings.categories.join(', ')}`)
      }
      const status = normalizeStatus(args?.status)
      const all = recordsByCategory(records, category, status)
      const found = all.slice(0, clampLimit(args?.limit))
      const subs = Object.entries(categoryCounts(records, settings.categories)[category]?.sub ?? {})
        .filter(([, v]) => v.active + v.archived > 0)
        .sort((a, b) => (b[1].active + b[1].archived) - (a[1].active + a[1].archived))
      const subLine = subs.length > 0
        ? ` Sub-tags: ${subs.map(([name, v]) => {
            const children = Object.entries(v.sub ?? {})
              .filter(([, child]) => child.active + child.archived > 0)
            if (children.length === 0) return `${name}(${v.active + v.archived})`
            const inner = children.map(([childName, child]) => `${childName}${child.active + child.archived}`).join(' / ')
            return `${name}(${v.active + v.archived}: ${inner})`
          }).join(', ')}.`
        : ' No sub-tags on this category yet.'
      return {
        action,
        count: found.length,
        message: `Category "${category}" (${status}): ${all.length} record(s), showing ${found.length}.${subLine}${all.length > found.length ? ' Raise "limit" to see more.' : ''}`.trim(),
        memories: found.map(recordView),
      }
    }

    case 'get': {
      const record = requireRecord(records, args?.id)
      await ops.touchRecords([record])
      return {
        action,
        count: 1,
        message: `Memory [${record.id}] "${record.title}" (importance ${record.importance}, ${tierOf(record)}).`,
        memories: [toView(record, settings)],
      }
    }

    case 'update': {
      try {
        const record = await ops.updateMemory(records, args, exec)
        return {
          action,
          count: 1,
          message: `Updated memory [${record.id}] "${record.title}" (importance ${record.importance}, ${tierOf(record)}).${record.truncatedFrom > 0 ? ` Content was cut from ${record.truncatedFrom} characters to fit the ${MAX_CONTENT}-character limit (see truncatedFrom).` : ''}${capacityNotice(injectionStatusOf(records, record, settings))}`,
          memories: [toView(record, settings)],
        }
      } catch (error) {
        if (error instanceof MemoryGateError) {
          return {
            action,
            count: 0,
            message: `Update ${error.status}: ${error.message}`,
          }
        }
        throw error
      }
    }

    case 'archive': {
      const record = await ops.setArchived(requireId(args?.id), true, normalizeReason(args?.reason) ?? 'manual archive')
      return {
        action,
        count: 1,
        message: `Archived memory [${record.id}] "${record.title}"; it stays searchable and can be restored.`,
        memories: [toView(record, settings)],
      }
    }

    case 'restore': {
      const id = requireId(args?.id)
      const current = requireRecord(records, id)
      const hadInvalidation = isInvalidated(current)
      let record = await ops.setArchived(id, false, '')
      if (hadInvalidation) record = await ops.clearInvalidation(record.id)
      return {
        action,
        count: 1,
        message: `Restored memory [${record.id}] "${record.title}" (${tierOf(record)})${hadInvalidation ? '; cleared the invalidation mark' : ''}.`,
        memories: [toView(record, settings)],
      }
    }

    case 'invalidate': {
      if (args?.confirm !== true) throw new Error('memory: invalidate is destructive; pass "confirm": true')
      const id = requireId(args?.id)
      const current = requireRecord(records, id)
      if (isInvalidated(current)) {
        const existing = invalidationOf(current)
        return {
          action,
          count: 0,
          message: `Memory [${id}] is already invalid since ${existing?.at ?? 'unknown'}${existing?.reason ? ` (${existing.reason})` : ''}.`,
          memories: [toView(current, settings)],
        }
      }
      const record = await ops.invalidateRecord(id, normalizeReason(args?.reason) ?? 'user correction')
      return {
        action,
        count: 1,
        message: `Invalidated memory [${record.id}] "${record.title}": it stays searchable but is never injected again. Use "restore" to clear the mark.`,
        memories: [toView(record, settings)],
      }
    }

    case 'links': {
      const id = requireId(args?.id)
      const record = requireRecord(records, id)
      const relatedIds = relatedOf(record)
      const links = relatedIds.map((relId) => {
        const rel = records.get(relId)
        return {
          id: relId,
          title: rel ? rel.title : '(not found)',
          exists: !!rel,
        }
      })
      return {
        action,
        count: links.length,
        message: links.length > 0
          ? `Memory [${record.id}] "${record.title}" has ${links.length} link(s): ${links.map((l) => `[${l.id}] ${l.title}${l.exists ? '' : ' (missing)'}`).join('; ')}.`
          : `Memory [${record.id}] "${record.title}" has no links.`,
        memories: [toView(record, settings)],
        links,
      }
    }

    default:
      throw new Error(`memory: ${JSON.stringify(action)} is not a core action`)
  }
}
