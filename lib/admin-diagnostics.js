/**
 * Diagnostics: the relation graph, store/extraction statistics, the health
 * report, the write-log audit, and the Markdown export.
 *
 * Everything here reads. The point of the two long messages (`stats`, `debug`) is
 * that they are the only place a human sees what the plugin thinks is true — so
 * they report broken subsystems, unknown storage state, and the numbers the digest
 * header deliberately no longer carries (budget, identity proportions, injection
 * counts, block sizes).
 * @module lib/admin-diagnostics
 */

import {
  EXTRACT_TIMEOUT_MS, PROMPT_RECORDS, PROMPT_BUDGET_CHARS,
  IDENTITY_RECORDS, IDENTITY_BUDGET_CHARS, GRAPH_MAX_DEPTH,
} from './constants.js'
import { positiveInt, messageOf } from './fields.js'
import { latestLogEntry } from './lookup.js'
import { MAX_REPLAY_ATTEMPTS } from './extract-stats.js'
import { tierOf, isResident, countsOf } from './tier.js'
import { evidenceKindCounts } from './evidence.js'
import { residentDigest } from './digest.js'
import { graphOverview, graphAround } from './graph.js'

/**
 * @param {string} action - graph | stats | debug | audit | export.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output.
 */
export async function runDiagnosticsAdmin(action, ctx) {
  const {
    args, store, records, forgottenTopics, archiveLog, memIndex,
    settings, extractionStats, faults, logRing,
  } = ctx

  switch (action) {
    case 'graph': {
      if (args?.id !== undefined) {
        const startId = typeof args.id === 'string' ? args.id.trim() : ''
        if (!startId) throw new Error('memory: "id" is required for this action')
        const start = records.get(startId)
        if (!start) throw new Error(`memory: no record with id [${startId}]`)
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
      throw new Error(`memory: ${JSON.stringify(action)} is not a diagnostic action`)
  }
}
