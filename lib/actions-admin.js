/**
 * The twenty maintenance actions of `memory_admin`: merge duplicates, review
 * pending writes, forget and blocklist, sweep, rescore, history and rollback,
 * the relation graph, bulk edits, snapshots, health, audit and export.
 *
 * This half is where a mistake is expensive, so it is deliberately the half that
 * reads as a list of guarded operations rather than as one switch among thirty.
 * @module lib/actions-admin
 */

import {
  OVERLAP_REVIEW_SIMILARITY,
  BULK_MAX,
  GRAPH_MAX_DEPTH,
  EXTRACT_TIMEOUT_MS,
  PROMPT_RECORDS,
  PROMPT_BUDGET_CHARS,
  IDENTITY_RECORDS,
  IDENTITY_BUDGET_CHARS,
} from './constants.js'
import {
  positiveInt,
  messageOf,
  normalizeContent,
  normalizeTitle,
  normalizeTags,
  clampLimit,
  requireId,
  normalizeReason,
  hashContent,
  requireRecord,
  latestLogEntry,
  forgottenTitleKey,
} from './normalize.js'
import {
  tierOf,
  isResident,
  isResidentCategoryTag,
  shouldAutoArchive,
  toView,
  countsOf,
  evidenceKindCounts,
  residentDigest,
} from './tiers.js'
import { findOverlaps } from './gates.js'
import {
  graphOverview,
  graphAround,
  recordsByCategory,
} from './graph.js'
import { MAX_REPLAY_ATTEMPTS } from './extract.js'
import { join } from 'node:path'
import { createSnapshot, listSnapshots, restoreSnapshot } from './snapshot.js'

/**
 * One grouped slice of the `memory` tool. The dispatcher guarantees `action`
 * belongs to this group; everything these cases need is on `ctx`.
 * @param {string} action - one of this group's actions.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output matching `OUTPUT_SCHEMA`.
 */
export async function runAdminAction(action, ctx) {
  const {
    args, exec, store, records, forgottenTopics, archiveLog,
    memIndex, settings, extractionStats, ops, faults, logRing, recordView, snapshotFor,
  } = ctx

  switch (action) {
    case 'overlaps': {
      const pairs = findOverlaps(records, OVERLAP_REVIEW_SIMILARITY, 8)
      return {
        action,
        count: pairs.length,
        message: pairs.length > 0
          ? `Overlapping pairs: ${pairs.map((pair) => `[${pair.left.id}] ${pair.left.title} ≈ [${pair.right.id}] ${pair.right.title} (${pair.score.toFixed(2)})`).join('; ')}. Use "merge" with their ids to combine them.`
          : 'No overlapping records above the review threshold.',
      }
    }

    case 'merge': {
      if (args?.confirm !== true) throw new Error('memory: merge is destructive; pass "confirm": true')
      const ids = Array.isArray(args?.ids)
        ? args.ids.filter((value) => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim())
        : []
      if (ids.length < 2) throw new Error('memory: "ids" must contain at least two record ids to merge')
      const snapshot = await snapshotFor(`merge ${[...new Set(ids)].join(',')}`, { required: true, requireRecords: true })
      const merged = await ops.mergeRecords(ids, {
        keep: typeof args?.keep === 'string' ? args.keep.trim() : undefined,
        title: normalizeTitle(args?.title),
        content: typeof args?.content === 'string' ? normalizeContent(args.content) : undefined,
        reason: normalizeReason(args?.reason) ?? 'manual merge',
        snapshotName: snapshot.name,
      })
      return {
        action,
        count: 1,
        message: `Merged ${ids.length} records into [${merged.id}] "${merged.title}" (importance ${merged.importance}, ${tierOf(merged)}). Snapshot: ${snapshot.path}.`,
        memories: [toView(merged, settings)],
      }
    }

    case 'review': {
      const pending = [...records.values()]
        .filter((record) => record.review === 'pending')
        .sort((left, right) => right.updatedAt - left.updatedAt)
      return {
        action,
        count: pending.length,
        message: pending.length > 0
          ? `${pending.length} pending review: ${pending.map((record) => `[${record.id}] ${record.title}`).join('; ')}. Use "approve" or "reject" with an id.`
          : 'No pending reviews.',
        memories: pending.map(recordView),
      }
    }

    case 'approve': {
      const id = requireId(args?.id)
      const pending = records.get(id)
      if (!pending || pending.review !== 'pending') throw new Error(`memory: [${id}] is not pending review`)
      const snapshot = pending.conflictWith
        ? await snapshotFor(`approve ${id}`, { required: true, requireRecords: true })
        : null
      const record = await ops.approveRecord(id, { snapshotName: snapshot?.name })
      return {
        action,
        count: 1,
        message: `Approved memory [${record.id}] "${record.title}" (${record.layer}).${snapshot ? ` Snapshot: ${snapshot.path}.` : ''}`,
        memories: [toView(record, settings)],
      }
    }

    case 'reject': {
      const id = requireId(args?.id)
      await ops.rejectRecord(id)
      return {
        action,
        count: 1,
        message: `Rejected pending memory [${id}].`,
      }
    }

    case 'forget': {
      if (args?.confirm !== true) throw new Error('memory: forget is permanent; pass "confirm": true')
      const id = requireId(args?.id)
      const record = records.get(id)
      const snapName = await snapshotFor('forget')
      const removed = await store.remove(id)
      let blocked = false
      if (removed && args?.block !== false && record) {
        await store.blockTopic(record.title, normalizeReason(args?.reason) ?? 'forgotten', record.contentHash, record.content)
        blocked = true
      }
      if (removed) {
        ops.syncIndex(id, null, { remove: true })
      }
      const base = process.env.DSH_HOME || join(homedir(), '.dsh')
      const storagePath = join(base, 'storages', 'memory')
      const historyPath = join(storagePath, 'history', id)
      const forgottenPath = join(storagePath, 'forgotten', `f-${record ? forgottenTitleKey(record.title) : '<topic-key>'}.json`)
      const snapshotPath = snapName ? join(storagePath, 'snapshots', snapName) : ''
      return {
        action,
        count: removed ? 1 : 0,
        message: removed
          ? `Forgot memory [${id}] from ${join(storagePath, 'memories', `${id}.json`)}${blocked ? ` and blocked the topic at ${forgottenPath}` : ''}. Related history remains at ${historyPath};${snapshotPath ? ` the pre-forget snapshot remains at ${snapshotPath}.` : ' no pre-forget snapshot was confirmed.'}`
          : `No memory with id [${id}].`,
      }
    }

    case 'block': {
      const seedContent = typeof args?.content === 'string' ? args.content : ''
      const seedHash = seedContent ? hashContent(seedContent) : undefined
      const entry = await store.blockTopic(args?.title, normalizeReason(args?.reason) ?? 'manual block', seedHash, seedContent || undefined)
      return {
        action,
        count: 1,
        message: `Blocked topic "${entry.title}"; future saves with this title${seedContent ? ', exact content, or closely matching content' : ' or exact content'} are rejected.`,
      }
    }

    case 'unblock': {
      const removed = await store.unblockTopic(args?.title)
      return {
        action,
        count: removed ? 1 : 0,
        message: removed ? `Unblocked topic "${args?.title}".` : `No blocked topic "${args?.title}".`,
      }
    }

    case 'forgotten': {
      const entries = [...forgottenTopics.values()]
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, 50)
      return {
        action,
        count: entries.length,
        message: entries.length > 0
          ? `Forgotten topics (${entries.length}): ${entries.map((entry) => `"${entry.title}"`).join(', ')}. Use "unblock" with a title to allow it again.`
          : 'The forgotten list is empty.',
      }
    }

    case 'sweep': {
      if (args?.dryRun === true) {
        const now = Date.now()
        const candidates = [...records.values()].filter((record) => shouldAutoArchive(record, now))
        return {
          action,
          count: candidates.length,
          message: candidates.length > 0
            ? `Dry run: would archive ${candidates.map((record) => `[${record.id}] ${record.title}`).join('; ')}.`
            : 'Dry run: no records meet the archive rule (importance <= 1, unused for 90 days, not pinned or anchored).',
        }
      }
      // Predict the same set sweepArchive will touch, so a sweep that can do nothing
      // does not churn the snapshot ring (which would evict a meaningful snapshot).
      const sweepNow = Date.now()
      const willArchive = [...records.values()].some((record) => shouldAutoArchive(record, sweepNow))
      const snapName = willArchive ? await snapshotFor('sweep') : ''
      const archived = await ops.sweepArchive('manual')
      return {
        action,
        count: archived.length,
        message: archived.length > 0
          ? `Archived ${archived.length} low-importance record(s): ${archived.map((record) => `[${record.id}] ${record.title}`).join('; ')}.${snapName ? ` Snapshot: ${snapName}.` : ''}`
          : 'No records met the archive rule (importance <= 1, unused for 90 days, not pinned or anchored).',
      }
    }

    case 'rescore': {
      const result = await ops.rescoreRecords(exec, args)
      return {
        action,
        count: result.updated,
        message: result.message,
      }
    }

    case 'history': {
      const id = requireId(args?.id)
      if (!records.has(id)) throw new Error(`memory: no record with id [${id}]`)
      const limit = clampLimit(args?.limit) || 10
      const versions = await store.getHistory(id, limit)
      const items = versions.map((v) => ({
        at: v.at,
        title: v.title,
        contentPreview: typeof v.content === 'string' ? v.content.slice(0, 100) : '',
        tags: Array.isArray(v.tags) ? v.tags : [],
        importance: v.importance,
        reason: v.reason,
      }))
      return {
        action,
        count: items.length,
        message: items.length > 0
          ? `History for [${id}]: ${items.length} version(s). Use "rollback" with an "at" timestamp to restore.`
          : `No history found for [${id}].`,
        memories: [],
        history: items,
      }
    }

    case 'rollback': {
      if (args?.confirm !== true) throw new Error('memory: rollback is destructive; pass "confirm": true')
      const id = requireId(args?.id)
      const targetAt = typeof args?.at === 'number' ? args.at : undefined
      if (targetAt === undefined) throw new Error('memory: rollback requires an "at" timestamp')
      requireRecord(records, id)
      const versions = await store.getHistory(id, 50)
      const version = versions.find((v) => v.at === targetAt)
      if (!version) throw new Error(`memory: no history entry at timestamp ${targetAt} for [${id}]`)
      if (typeof version.contentHash === 'string' && version.contentHash.length > 0) {
        const actual = hashContent(typeof version.content === 'string' ? version.content : '')
        if (actual !== version.contentHash) {
          throw new Error(`memory: history entry at ${targetAt} is corrupted (content hash mismatch); refusing to roll back`)
        }
      }
      const rolledBack = await ops.updateMemory(records, {
        id,
        title: version.title,
        content: version.content,
        ...(typeof version.summary === 'string' ? { summary: version.summary } : {}),
        ...(Array.isArray(version.relatedTo) ? { relatedTo: version.relatedTo } : {}),
        tags: version.tags,
        importance: version.importance,
        confirm: true,
      }, exec)
      return {
        action,
        count: 1,
        message: `Rolled back [${id}] to version at ${new Date(targetAt).toISOString()} ("${version.title}", reason: ${version.reason}).`,
        memories: [toView(rolledBack, settings)],
      }
    }

    case 'graph': {
      if (args?.id !== undefined) {
        const startId = requireId(args?.id)
        const start = requireRecord(records, startId)
        const rawDepth = positiveInt(args?.depth) ?? 2
        const depth = Math.min(Math.max(rawDepth, 1), GRAPH_MAX_DEPTH)
        const around = graphAround(records, startId, depth)
        const nodes = around.nodeIds.map((id) => {
          const r = records.get(id)
          return {
            id,
            title: r.title,
            tier: tierOf(r),
            importance: r.importance,
            archived: !!r.archived,
          }
        })
        const nodeTitles = nodes
          .filter((n) => n.id !== startId)
          .slice(0, 12)
          .map((n) => `[${n.id}] ${n.title}`)
        return {
          action,
          count: nodes.length,
          message: nodes.length > 1
            ? `Graph around [${startId}] "${start.title}" (depth ${around.reachedDepth}/${depth}): ${nodes.length} node(s), ${around.edges.length} edge(s). Connected: ${nodeTitles.join('; ')}.`
            : `Graph around [${startId}] "${start.title}": no other records link to it.`,
          graph: { nodes, edges: around.edges, depth: around.reachedDepth },
        }
      }
      const overview = graphOverview(records, { includeArchived: true })
      return {
        action,
        count: overview.linkedRecords,
        message: `Relation graph: ${overview.totalRecords} record(s), ${overview.edgeCount} edge(s). ${overview.linkedRecords} linked in ${overview.multiComponents} component(s) (largest ${overview.largestComponent}); ${overview.orphanRecords} orphan(s) with no links.`,
        graph: overview,
      }
    }

    case 'bulk': {
      const operation = typeof args?.operation === 'string' ? args.operation : ''
      const BULK_OPERATIONS = ['archive', 'restore', 'pin', 'unpin', 'retag']
      if (!BULK_OPERATIONS.includes(operation)) {
        throw new Error(`memory: bulk "operation" must be one of ${BULK_OPERATIONS.join('/')}`)
      }
      const explicitIds = Array.isArray(args?.ids)
        ? [...new Set(args.ids.filter((value) => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim()))]
        : []
      const category = typeof args?.category === 'string' ? args.category.trim() : ''
      if (explicitIds.length === 0 && !category) {
        throw new Error('memory: bulk needs "ids" (array) or "category"')
      }
      if (explicitIds.length > 0 && category) {
        throw new Error('memory: pass either "ids" or "category", not both')
      }
      let targets
      if (explicitIds.length > 0) {
        targets = explicitIds.map((id) => requireRecord(records, id))
      } else {
        if (!settings.categories.includes(category)) {
          throw new Error(`memory: unknown category "${category}"; valid categories: ${settings.categories.join(', ')}`)
        }
        const targetStatus = operation === 'restore' ? 'archived' : 'active'
        targets = recordsByCategory(records, category, targetStatus)
      }
      if (targets.length === 0) {
        return {
          action,
          count: 0,
          message: `bulk ${operation}: no matching records.`,
          bulk: { operation, dryRun: false, affected: [], skipped: [], errors: [] },
        }
      }
      if (targets.length > BULK_MAX) {
        throw new Error(`memory: bulk is capped at ${BULK_MAX} records per call; ${targets.length} matched. Narrow the category or split the ids.`)
      }
      const addTags = Array.isArray(args?.tags) ? normalizeTags(args.tags) ?? [] : []
      const removeTags = Array.isArray(args?.removeTags)
        ? args.removeTags.filter((tag) => typeof tag === 'string' && tag.trim().length > 0).map((tag) => tag.trim())
        : []
      if (operation === 'retag' && addTags.length === 0 && removeTags.length === 0) {
        throw new Error('memory: bulk retag needs "tags" (to add) and/or "removeTags" (to remove)')
      }
      const dryRun = args?.dryRun === true
      const reason = normalizeReason(args?.reason) ?? `bulk ${operation}`
      const protectedIds = operation === 'archive'
        ? targets.filter((record) => isResident(record, settings)).map((record) => record.id)
        : []
      const retagGuard = (record) => {
        if (operation !== 'retag') return ''
        if (!isResident(record, settings) || record.layer === 'self') return ''
        const residencyTags = (record.tags ?? []).filter((tag) => isResidentCategoryTag(tag, settings.residentCategories))
        if (residencyTags.length === 0) return ''
        const wouldRemove = removeTags.some((tag) => residencyTags.includes(tag))
        return wouldRemove ? `retag would strip residency tag (${residencyTags.join('/')})` : ''
      }
      const pendingIds = targets
        .filter((record) => record.review === 'pending')
        .map((record) => ({ id: record.id, reason: 'pending review; use approve or reject' }))
      const actionable = targets.filter((record) => {
        if (record.review === 'pending') return false
        if (operation === 'archive' && isResident(record, settings)) return false
        return !retagGuard(record)
      })
      const guardedIds = targets
        .filter((record) => record.review !== 'pending' && retagGuard(record))
        .map((record) => ({ id: record.id, reason: retagGuard(record) }))
      const dryRunList = actionable.map((record) => `[${record.id}] ${record.title}`).join('; ')
      const allSkipped = [
        ...protectedIds.map((id) => ({ id, reason: 'resident, protected from bulk archive' })),
        ...pendingIds,
        ...guardedIds,
      ]
      if (dryRun) {
        return {
          action,
          count: actionable.length,
          message: `dryRun bulk ${operation}: would affect ${actionable.length} record(s)${allSkipped.length > 0 ? `, skip ${allSkipped.length} protected record(s)` : ''}: ${dryRunList}`,
          bulk: { operation, dryRun: true, affected: actionable.map((r) => r.id), skipped: allSkipped, errors: [] },
        }
      }
      if (args?.confirm !== true) {
        return {
          action,
          count: 0,
          message: `bulk ${operation} would affect ${actionable.length} record(s)${allSkipped.length > 0 ? ` and skip ${allSkipped.length} protected record(s)` : ''}: ${dryRunList}. Resend with "confirm": true to apply, or "dryRun": true to preview.`,
        }
      }
      const snapName = await snapshotFor(`bulk ${operation}`)
      const affected = []
      const skipped = allSkipped
      const errors = []
      for (const record of actionable) {
        try {
          if (operation === 'archive') {
            await ops.setArchived(record.id, true, reason)
          } else if (operation === 'restore') {
            await ops.setArchived(record.id, false, '')
          } else if (operation === 'pin' || operation === 'unpin') {
            await ops.updateMemory(records, { id: record.id, pinned: operation === 'pin' }, exec)
          } else if (operation === 'retag') {
            const nextTags = new Set(record.tags ?? [])
            for (const tag of removeTags) nextTags.delete(tag)
            for (const tag of addTags) nextTags.add(tag)
            await ops.updateMemory(records, { id: record.id, tags: [...nextTags] }, exec)
          }
          affected.push(record.id)
        } catch (error) {
          errors.push({ id: record.id, error: messageOf(error) })
        }
      }
      const parts = [
        `applied to ${affected.length} record(s)`,
        skipped.length > 0 ? `skipped ${skipped.length}` : '',
        errors.length > 0 ? `${errors.length} error(s): ${errors.map((e) => `[${e.id}] ${e.error}`).join('; ')}` : '',
      ].filter(Boolean)
      const affectedRecords = affected
        .map((id) => records.get(id))
        .filter(Boolean)
        .slice(0, 20)
      return {
        action,
        count: affected.length,
        message: `bulk ${operation} (${reason}): ${parts.join(', ')}.${snapName ? ` Snapshot taken first: ${snapName}.` : ''}`,
        memories: affectedRecords.map(recordView),
        bulk: { operation, dryRun: false, affected, skipped, errors },
      }
    }

    case 'snapshot': {
      if (settings.readOnly && (args?.create === true || typeof args?.target === 'string')) {
        throw new Error(`memory: read-only mode; "${action}" cannot create or restore`)
      }
      // Restore first: it is the only branch that touches the filesystem outside
      // the store, so it must be explicit and confirmed.
      if (typeof args?.id === 'string' && args.id.trim().length > 0 && typeof args?.target === 'string') {
        if (args?.confirm !== true) throw new Error('memory: restore is destructive; pass "confirm": true')
        const restored = await restoreSnapshot(args.id.trim(), args.target)
        const failed = Array.isArray(restored.failed) ? restored.failed : []
        if (restored.restored === 0 && failed.length > 0) {
          throw new Error(`memory: snapshot restore copied nothing: ${failed.map((item) => `${item.table} (${item.error})`).join('; ')}`)
        }
        const failureNote = failed.length > 0
          ? ` ${failed.length} table(s) failed to copy: ${failed.map((item) => `${item.table} (${item.error})`).join('; ')}.`
          : ''
        return {
          action,
          count: restored.restored,
          message: `Restored snapshot ${args.id.trim()} into ${restored.target} (${restored.restored} record file(s)).${failureNote} The live store was not touched.`,
        }
      }
      if (args?.create === true) {
        const snap = await createSnapshot(normalizeReason(args?.reason) ?? 'manual snapshot')
        return {
          action,
          count: 1,
          message: `Snapshot ${snap.name} created (${snap.files} file(s): ${Object.entries(snap.tables).map(([table, count]) => `${table} ${count}`).join(', ')}).`,
        }
      }
      const snaps = await listSnapshots()
      return {
        action,
        count: snaps.length,
        message: snaps.length === 0
          ? 'No snapshots yet. One is taken automatically before sweep / bulk / forget / merge.'
          : `${snaps.length} snapshot(s) (newest first): ${snaps.map((snap) => `${snap.name} · ${snap.at} · ${snap.files} file(s) · ${snap.reason || 'no reason'}`).join(' | ')}. Restore with {action:"snapshot", id:"<name>", target:"<absolute new dir>", confirm:true}.`,
      }
    }

    case 'stats': {
      const counts = countsOf(records, settings)
      const lastRun = extractionStats.lastRunAt > 0
        ? new Date(extractionStats.lastRunAt).toISOString()
        : 'never'
      const error = extractionStats.lastError ? `; last extraction error: ${extractionStats.lastError}` : ''
      const lastArchive = latestLogEntry(archiveLog)
      const archiveNote = lastArchive
        ? `; last ${lastArchive.action} ${new Date(lastArchive.at).toISOString()} [${lastArchive.memoryId}] ${lastArchive.reason}`
        : ''
      let health = ''
      try {
        const diag = memIndex.diagnostics(records)
        health = diag.ready
          ? `; index ok (${diag.indexedRecords} indexed, ${diag.keywordCount} keywords${diag.hashMatches ? ', hash verified' : ', hash stale'})`
          : `; index DEGRADED (${diag.degradedReason || 'unknown'}), search falls back to full scan`
      } catch { health = '; index diagnostics unavailable' }
      const evidenceCounts = evidenceKindCounts(records)
      const attributed = evidenceCounts.user_statement + evidenceCounts.tool_observation
        + evidenceCounts.external_source + evidenceCounts.model_inference
      const inferredShare = attributed > 0
        ? Math.round((evidenceCounts.model_inference / attributed) * 100)
        : 0
      const evidenceNote = `Evidence: ${evidenceCounts.user_statement} statement, ${evidenceCounts.tool_observation} tool, ${evidenceCounts.external_source} external, ${evidenceCounts.model_inference} inferred (${inferredShare}% of ${attributed} attributed), ${evidenceCounts.none} unattributed`
      const truncatedCount = [...records.values()].filter((record) => (record.truncatedFrom ?? 0) > 0).length
      const truncatedNote = truncatedCount > 0 ? ` Truncated: ${truncatedCount} record(s) lost content beyond the 4000-character limit.` : ''
      // Named `faultsNote`, not `health`: `health` above already holds the index
      // clause, and reusing the name silently swallowed one of the two.
      const faultKeys = faults?.keys?.() ?? []
      const faultsNote = faultKeys.length > 0
        ? ` ⚠ ${faultKeys.length} 个子系统降级：${faultKeys.join(', ')}（详见 "debug"）。`
        : ''
      return {
        action,
        count: counts.total,
        message: `${counts.total} stored: ${counts.resident} resident, ${counts.normal} normal, ${counts.candidates} candidate(s)${counts.invalidated > 0 ? `, ${counts.invalidated} invalidated` : ''}, ${counts.archived} archived, ${counts.pending} pending review, ${counts.deleteCandidates} delete candidate(s). Forgotten topics: ${forgottenTopics.size}. Archive log: ${archiveLog.size} entr${archiveLog.size === 1 ? 'y' : 'ies'}${archiveNote}. ${evidenceNote}.${truncatedNote} Automatic extraction: ${extractionStats.attempts} attempt(s), ${extractionStats.saved} saved, last run ${lastRun}${error}${health}.${faultsNote}`,
      }
    }

    case 'debug': {
      const counts = countsOf(records, settings)
      let diag
      try {
        diag = memIndex.diagnostics(records)
      } catch (error) {
        diag = { ready: false, degradedReason: `diagnostics threw: ${messageOf(error)}` }
      }
      const extractInfo = {
        attempts: extractionStats.attempts,
        saved: extractionStats.saved,
        lastCandidates: extractionStats.lastCandidates,
        lastRunAt: extractionStats.lastRunAt || null,
        lastError: extractionStats.lastError || '',
      }
      const pendingCount = extractionStats.pending.length
      const trackedSessions = Object.keys(extractionStats.lastSeqBySession).length
      const replayNote = `Replay queue: ${pendingCount} pending${pendingCount > 0 ? ` (${extractionStats.pending.slice(0, 3).map((item) => `${item.sessionId.slice(0, 8)}…×${item.attempts}/${MAX_REPLAY_ATTEMPTS}`).join(', ')})` : ''}; ${trackedSessions} session(s) tracked.`
      const failureKinds = Object.entries(extractionStats.failures ?? {})
        .filter(([, count]) => count > 0)
        .sort((left, right) => right[1] - left[1])
      const failureNote = failureKinds.length > 0
        ? `Failures by cause: ${failureKinds.map(([kind, count]) => `${kind}=${count}`).join(', ')}.`
        : 'Failures by cause: none recorded yet.'
      const timing = extractionStats.timing ?? {}
      const timingNote = timing.calls > 0
        ? `Call timing: last ${timing.lastMs}ms, max ${timing.maxMs}ms, avg ${Math.round(timing.totalMs / timing.calls)}ms over ${timing.calls} call(s) (timeout ${EXTRACT_TIMEOUT_MS}ms, thinking-off fallbacks ${extractionStats.thinkingFallbacks}).`
        : `Call timing: no calls recorded yet (timeout ${EXTRACT_TIMEOUT_MS}ms).`
      const parseNote = extractionStats.lastRawLength > 0
        ? `Last extraction output: ${extractionStats.lastRawLength} chars -> ${extractionStats.lastCandidates} candidate(s), parse ${extractionStats.lastParseOk === false ? 'FAILED (unparsable)' : 'ok'}.`
        : ''
      const summaryLine = diag.ready
        ? `index ok: ${diag.indexedRecords} indexed / ${diag.activeRecords} active, ${diag.tagCount} tags, ${diag.keywordCount} keywords, ${diag.saveCount} writes, hash ${diag.hashMatches ? 'verified' : 'STALE'}`
        : `index DEGRADED: ${diag.degradedReason || 'not ready'} — search uses full scan`
      const missingNote = diag.missingCount > 0
        ? `; ${diag.missingCount} active record(s) missing from index: ${diag.missingFromIndex.join(', ')}`
        : ''
      // Every key here is a subsystem that is currently broken; it clears itself
      // the next time that work succeeds, so a long-lived line means "still down".
      const faultLines = faults?.list?.() ?? []
      const recoveryNote = store.unknownState
        ? `Storage state UNKNOWN; restart DSH before writing: ${store.unknownState}.`
        : store.recoveryRequired
          ? `Incomplete ${store.recoveryOperation} may be partially applied; writes blocked. Snapshot: ${store.recoverySnapshot}.`
          : ''
      const faultsDetail = `${faultLines.length > 0
        ? `Health: ${faultLines.map((line) => `⚠ ${line}`).join(' | ')}`
        : 'Health: all subsystems ok.'}${recoveryNote ? ` ${recoveryNote}` : ''}`
      // Only when something is broken: the in-memory tail is the quickest way to
      // see what the last injections looked like without opening the log file.
      const recentTail = faultLines.length > 0 && Array.isArray(logRing) && logRing.length > 0
        ? ` Recent (memory only): ${logRing.slice(-3).map((line) => line.slice(0, 140)).join(' | ')}`
        : ''
      // The number this field exists to make visible: a resident card is shown
      // every turn and never passes through `search`, so before injection
      // counting it read as "never used" no matter how often it appeared.
      const activeRecords = [...records.values()].filter((record) => !record.archived && record.review !== 'pending')
      const shownOnce = activeRecords.filter((record) => (record.injectCount ?? 0) > 0).length
      const residentUnshown = activeRecords.filter((record) => isResident(record, settings) && (record.injectCount ?? 0) === 0).length
      // The numbers the model no longer reads in its digest header (budget and
      // identity proportions) still have a reader: whoever asks `debug`.
      let blockNote = ''
      try {
        const blocks = residentDigest(records, settings)
        if (blocks && !blocks.empty) {
          blockNote = ` Blocks: ${blocks.residentIds.length}/${positiveInt(settings.maxPromptRecords, PROMPT_RECORDS)} cards, ${blocks.residentUsed}/${positiveInt(settings.promptBudgetChars, PROMPT_BUDGET_CHARS)} chars; identity ${blocks.identityIds.length}/${positiveInt(settings.identityRecords, IDENTITY_RECORDS)} cards (${blocks.identityUsed}/${positiveInt(settings.identityBudgetChars, IDENTITY_BUDGET_CHARS)} chars); resident dropped ${blocks.residentDropped}.`
        }
      } catch (error) {
        blockNote = ` Blocks: unavailable (${messageOf(error)}).`
      }
      const injectionNote = `Injection: ${shownOnce}/${activeRecords.length} active record(s) shown at least once${residentUnshown > 0 ? `, ${residentUnshown} resident never shown` : ''}.${blockNote}`
      return {
        action,
        count: counts.total,
        message: `${summaryLine}${missingNote}. Records: ${counts.total} stored (${counts.resident} resident, ${counts.normal} normal, ${counts.candidates} candidate${counts.invalidated > 0 ? `, ${counts.invalidated} invalidated` : ''}, ${counts.archived} archived). ${injectionNote} Extraction: ${extractInfo.attempts} attempt(s), ${extractInfo.saved} saved${extractInfo.lastError ? `, last error: ${extractInfo.lastError}` : ''}. ${replayNote} ${failureNote} ${timingNote}${parseNote ? ` ${parseNote}` : ''} ${faultsDetail}${recentTail}`,
        debug: diag,
      }
    }

    case 'audit': {
      const result = await store.auditChain()
      return {
        action,
        count: result.count,
        message: result.valid
          ? `Write log valid: ${result.count} entr${result.count === 1 ? 'y' : 'ies'}, head ${result.head.slice(0, 12)}…`
          : `Write log INVALID: ${result.problems.join('; ')}`,
      }
    }

    case 'export': {
      const result = await store.exportMarkdown()
      return {
        action,
        count: result.count,
        message: `Exported ${result.count} memories to ${result.path}; pruned ${result.pruned} stale file(s)`,
      }
    }

    default:
      throw new Error(`memory: ${JSON.stringify(action)} is not an admin action`)
  }
}
