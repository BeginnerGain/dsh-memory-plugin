/**
 * Automatic extraction: the post-turn pipeline that turns a finished turn into
 * long-term memories.
 *
 * The pipeline is one debounced timer per session (`scheduleExtraction`), one
 * model call (`extractTurn`), and one record per candidate (`extract-save.js`).
 * Three things matter here:
 *
 * - **Never take the host down.** The call happens after the turn ended; every
 *   failure is recorded as a fault line and a replay entry, then swallowed.
 * - **Never block the turn.** The timer fires `EXTRACT_DELAY_MS` later, off the
 *   event dispatch, and the model call is abortable on teardown.
 * - **Never promote.** An extracted record is a candidate; only a manual write
 *   can move it into the resident tiers.
 *
 * Statistics, the persisted counters, and the replay queue live in
 * `lib/extract-stats.js`; the model call itself in `lib/model-call.js`.
 * @module lib/extract
 */

import {
  EXTRACT_DELAY_MS, EXTRACT_MIN_CHARS, EXTRACT_MAX_RECORDS,
} from './constants.js'
import { messageOf } from './fields.js'
import { buildTranscript, buildExtractionPrompt, parseCandidates, selectExtractionModel } from './prompts.js'
import { callModel } from './model-call.js'
import { saveExtracted } from './extract-save.js'
import {
  recordExtractionFailure, clearPendingReplay, recordSessionProgress, addPendingReplay, persistExtractionStats,
} from './extract-stats.js'

/**
 * Debounce one extraction per session and start it off the event dispatch.
 * @param {object} session - ended session.
 * @param {object} store - store interface (from createStore).
 * @param {object} settings - plugin settings.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} state - shared mutable state { extractTimers, extractControllers, extracting, extractionStats, disposed }.
 * @param {Function} saveMemoryFn - the saveMemory function from index.js.
 * @param {number} [maxSeq=0] - highest event sequence of the ended turn, recorded on success.
 */
export function scheduleExtraction(session, store, settings, ctx, state, saveMemoryFn, maxSeq = 0) {
  if (settings?.readOnly) return
  const key = String(session.id)
  if (state.extracting.has(key)) return
  state.extracting.add(key)
  const timer = setTimeout(() => {
    state.extractTimers.delete(timer)
    void extractTurn(session, store, settings, ctx, state, saveMemoryFn)
      .then((didRun) => {
        if (!didRun) return undefined
        // Success: the session owes nothing, and the watermark moves forward.
        state.faults?.clear('extract')
        clearPendingReplay(state.extractionStats, key)
        recordSessionProgress(state.extractionStats, key, maxSeq)
        return persistExtractionStats(state.extractionStats)
      })
      .catch((error) => {
        const kind = recordExtractionFailure(state.extractionStats, error)
        state.extractionStats.lastError = `[${kind}] ${messageOf(error)}`.slice(0, 300)
        state.extractionStats.lastRunAt = Date.now()
        // The stats file keeps the detail; the fault list is what the digest
        // header and `memory stats` read, so a permanently broken extractor is
        // visible without opening a log.
        state.faults?.set('extract', `自动提炼失败（${kind}）：${messageOf(error)}`)
        console.warn(`[memory] automatic extraction failed (${kind}):`, messageOf(error))
        // Failure: park the session so a later replay can recover the turn
        // from DSH's own persisted transcript.
        addPendingReplay(state.extractionStats, key, state.extractionStats.lastError)
        return persistExtractionStats(state.extractionStats)
      })
      .finally(() => state.extracting.delete(key))
  }, EXTRACT_DELAY_MS)
  state.extractTimers.add(timer)
}

/**
 * Read the ended turn, ask the model for memory candidates, and save them.
 * @param {object} session - ended session.
 * @param {object} store - store interface.
 * @param {object} settings - plugin settings.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} state - shared mutable state.
 * @param {Function} saveMemoryFn - the saveMemory function.
 * @returns {Promise<boolean>} whether an extraction call was actually attempted.
 */
export async function extractTurn(session, store, settings, ctx, state, saveMemoryFn) {
  if (state.disposed || settings?.readOnly) return false
  const llm = ctx.get('llm')
  if (!llm) return false
  const messages = session.deriveMessages()
  if (!Array.isArray(messages) || messages.length === 0) return false
  const transcript = buildTranscript(messages)
  if (transcript.length < EXTRACT_MIN_CHARS) return false
  const selection = selectExtractionModel(ctx, messages)
  if (!selection) return false

  state.extractionStats.attempts += 1
  const existingRecords = [...store.records.values()]
  const forgottenEntries = [...store.forgottenTopics.values()]
  const output = await callModel(llm, selection, buildExtractionPrompt(transcript, existingRecords, forgottenEntries), 1500, undefined, state)
  if (state.disposed) return true
  const candidates = parseCandidates(output)
  state.extractionStats.lastRunAt = Date.now()
  state.extractionStats.lastCandidates = candidates.length
  // Zero candidates has two very different meanings: the model judged nothing
  // worth saving (an explicit `[]`), or we failed to parse its answer. Record
  // enough to tell them apart after the fact.
  state.extractionStats.lastRawLength = output.length
  state.extractionStats.lastParseOk = candidates.length > 0 || /\[\s*\]/.test(output)
  let saved = 0
  for (const candidate of candidates.slice(0, EXTRACT_MAX_RECORDS)) {
    try {
      if (await saveExtracted(session, candidate, store, saveMemoryFn)) saved += 1
    } catch (error) {
      console.warn('[memory] skipped extracted record:', messageOf(error))
    }
  }
  state.extractionStats.saved += saved
  if (saved > 0) console.info(`[memory] auto-saved ${saved} memor${saved === 1 ? 'y' : 'ies'}`)
  return true
}

// Compatibility barrel: these used to live in this file.
export * from './extract-stats.js'
export * from './extract-save.js'
export * from './model-call.js'
