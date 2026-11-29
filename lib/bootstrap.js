/**
 * Startup: open the store, make the search index agree with it, recover parked
 * extractions, and record what ran.
 *
 * Nothing here may take the host down. A store that never opened, an index that
 * cannot be rebuilt and a replay that threw are all reported as fault lines the
 * digest can show, while the rest of the plugin keeps working.
 * @module lib/bootstrap
 */

import { computeIndexHash } from './search.js'
import { loadExtractionStats, replayPending } from './extract.js'
import { errorText } from './faults.js'
import { messageOf } from './normalize.js'

/**
 * @param {object} deps - `{ ctx, store, records, memIndex, faults, debugLog, extractionStats, settings, state, ops }`.
 * @returns {Promise<void>} resolves when startup work is done (never rejects).
 */
export function bootstrapStore({ ctx, store, records, memIndex, faults, debugLog, extractionStats, settings, state, ops }) {
  // A healthy in-memory index that never reached disk is not healthy: the next
  // start has to rebuild it. Track the write failure so the self-check below
  // cannot clear it just because the in-memory structures look complete.
  let indexSaveFailed = false
  return store.ready
    .then(async () => {
      // `openStore` resolves even after every attempt failed, so a store that
      // never opened reaches `ready` without rejecting. Say so here: otherwise
      // the prompt block looks like "nothing is remembered" and every tool call
      // fails with a cause the digest never mentions.
      if (!store.unit) {
        faults.set('store', `记忆存储初始化失败：${store.error || 'the store did not open'}`)
        return
      }
      await memIndex.load()
      const expectedIndexCount = [...records.values()].filter((r) => r.review !== 'pending').length
      const indexCount = memIndex.diagnostics().indexedRecords
      const storeHashCurrent = memIndex.ready && memIndex.storeHash === computeIndexHash(records)
      const drift = Math.abs(expectedIndexCount - indexCount) / Math.max(expectedIndexCount, 1)
      if (!memIndex.ready || !storeHashCurrent || drift > 0.1) {
        if (!memIndex.ready) {
          console.warn(`[memory] index unusable (${memIndex.degradedReason || 'not ready'}), rebuilding`)
        } else if (!storeHashCurrent) {
          console.warn('[memory] index hash mismatch (records changed on disk), rebuilding')
        } else {
          console.warn(`[memory] index drift detected (${indexCount} indexed vs ${expectedIndexCount} expected), rebuilding`)
        }
        memIndex.buildFull(records)
        // The rebuilt index is a derived cache. In read-only mode the rebuild
        // still happens in memory, but nothing is written back to disk.
        if (!settings.readOnly) {
          await memIndex.saveNow(records).catch((e) => {
            indexSaveFailed = true
            faults.set('index', `索引写盘失败：${errorText(e)}`)
            console.warn('[memory] index save failed:', messageOf(e))
          })
        }
      }

      await loadExtractionStats(extractionStats)

      try {
        const diag = memIndex.diagnostics(records)
        const selfCheck = [
          `self-check: index ${diag.ready ? 'ok' : `DEGRADED (${diag.degradedReason || 'unknown'})`}`,
          `${diag.indexedRecords}/${diag.activeRecords} indexed/active`,
          `${diag.tagCount} tags, ${diag.keywordCount} keywords`,
          `hash ${diag.hashMatches ? 'verified' : 'STALE'}`,
          `${diag.saveCount} index writes`,
          `extraction attempts=${extractionStats.attempts} saved=${extractionStats.saved}`,
          `replay queue=${extractionStats.pending.length}`,
        ]
        if (diag.missingCount > 0) {
          selfCheck.push(`MISSING ${diag.missingCount} ids: ${diag.missingFromIndex.join(', ')}`)
        }
        debugLog(selfCheck.join(' | '))
        if (!diag.ready || !diag.hashMatches || diag.missingCount > 0) {
          faults.set('index', `索引不完整：ready=${diag.ready} hash=${diag.hashMatches} missing=${diag.missingCount}`)
          debugLog(`self-check found problems: ready=${diag.ready} hash=${diag.hashMatches} missing=${diag.missingCount}; search falls back to full scan until the next rebuild`)
        } else if (!indexSaveFailed) {
          faults.clear('index')
        }
      } catch (error) {
        faults.set('index', `索引自检失败：${errorText(error)}`)
        debugLog(`self-check threw: ${messageOf(error)}`)
      }

      if (extractionStats.pending.length > 0 && !settings.readOnly) {
        void replayPending(ctx, store, settings, state, ops.saveMemory)
          .then((outcome) => {
            debugLog(`replay: recovered ${outcome.replayed}, failed ${outcome.failed}, parked ${outcome.dead}`)
            if (outcome.failed > 0) faults.set('replay', `重放提取失败 ${outcome.failed} 个会话`)
            else faults.clear('replay')
          })
          .catch((error) => {
            faults.set('replay', `重放中止：${errorText(error)}`)
            debugLog(`replay threw: ${errorText(error)}`)
          })
      }
    })
    // The baseline is a write-log entry; read-only mode must not create one.
    .then(() => (settings.readOnly ? undefined : store.ensureBaseline()))
    .then(() => {
      // A store that never opened still resolves `ready` (the retry loop simply
      // ended), so a blanket clear here would erase the one fault that explains
      // why every call fails. Clear only when a unit actually opened.
      if (store.unit) faults.clear('store')
    })
    .catch((error) => {
      // A store that never opened must not take the host down with it: the tool
      // reports the failure and everything else keeps running.
      faults.set('store', `记忆存储初始化失败：${errorText(error)}`)
      console.warn('[memory] startup initialization failed:', messageOf(error))
    })
}

