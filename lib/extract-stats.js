/**
 * Durable extraction statistics and the replay queue.
 *
 * Extraction is the one subsystem whose failures are invisible by nature: the
 * model call happens after the turn ended, so nothing the user sees depends on
 * it. These counters exist so "did it run, did it parse, why did it fail" is
 * answerable later — and the replay queue is the second chance: a failed
 * extraction parks its session here, and startup re-runs it from DSH's own
 * persisted transcript. Every failure path is soft: a session that cannot be read
 * or re-extracted is recorded and skipped, never surfaced as a plugin error.
 *
 * The file is best-effort. Corruption resets counters instead of failing the
 * plugin; losing a few counts loses a diagnostic, not a fact.
 * @module lib/extract-stats
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { EXTRACT_MIN_CHARS, EXTRACT_MAX_RECORDS } from './constants.js'
import { messageOf } from './fields.js'
import { buildTranscript, buildExtractionPrompt, parseCandidates, selectExtractionModel } from './prompts.js'
import { readSessionEvents, messagesFromEvents } from './session-transcript.js'
import { callModel } from './model-call.js'
import { saveExtracted } from './extract-save.js'

/** How many replay attempts one session gets before it is parked as dead. */
export const MAX_REPLAY_ATTEMPTS = 5

/**
 * Bucket an extraction failure by cause. The point is to answer "why did it
 * fail" without guessing: a timeout calls for a bigger budget, an external
 * abort means we cancelled ourselves, a transcript problem means replay is
 * unavailable, and a model error may be transient.
 * @param {unknown} error - thrown value.
 * @returns {string} one of timeout|aborted_external|model_error|transcript|no_route|too_short|other.
 */
export function classifyExtractionError(error) {
  const text = messageOf(error)
  if (text.includes('timed out after')) return 'timeout'
  if (text.includes('aborted externally')) return 'aborted_external'
  if (/transcript/i.test(text)) return 'transcript'
  if (/no model route|no llm service/i.test(text)) return 'no_route'
  if (text.includes('model error') || /finished with error/i.test(text)) return 'model_error'
  if (/too short|no conversation messages/i.test(text)) return 'too_short'
  return 'other'
}

/**
 * Count one failure under its cause.
 * @param {object} stats - extraction counters.
 * @param {unknown} error - thrown value.
 * @returns {string} the bucket the failure landed in.
 */
export function recordExtractionFailure(stats, error) {
  if (!stats.failures) stats.failures = {}
  const kind = classifyExtractionError(error)
  stats.failures[kind] = (stats.failures[kind] ?? 0) + 1
  return kind
}

/**
 * Categorize a failure as worth retrying.
 * @param {string} kind - bucket from {@link classifyExtractionError}.
 * @returns {boolean} whether a later attempt could succeed.
 */
export function isRetryableFailure(kind) {
  return kind !== 'transcript' && kind !== 'too_short'
}

/**
 * Path of the durable extraction-statistics file.
 * @returns {string} absolute path.
 */
export function extractionStatsPath() {
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'storages', 'memory', 'extraction-stats.json')
}

/**
 * Read the persisted extraction statistics; returns zeros when absent or
 * unreadable (corruption resets counters rather than failing the plugin).
 * @param {object} stats - the in-memory counters to merge into.
 * @returns {Promise<void>}
 */
export async function loadExtractionStats(stats) {
  try {
    const raw = await readFile(extractionStatsPath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (Number.isFinite(parsed.attempts)) stats.attempts = parsed.attempts
    if (Number.isFinite(parsed.saved)) stats.saved = parsed.saved
    if (Number.isFinite(parsed.lastCandidates)) stats.lastCandidates = parsed.lastCandidates
    if (Number.isFinite(parsed.lastRunAt) && parsed.lastRunAt > 0) stats.lastRunAt = parsed.lastRunAt
    if (typeof parsed.lastError === 'string') stats.lastError = parsed.lastError.slice(0, 300)
    if (parsed.lastSeqBySession && typeof parsed.lastSeqBySession === 'object') {
      stats.lastSeqBySession = { ...parsed.lastSeqBySession }
    }
    if (Array.isArray(parsed.pending)) {
      stats.pending = parsed.pending
        .filter((item) => item && typeof item.sessionId === 'string' && item.sessionId.length > 0)
        .map((item) => ({
          sessionId: item.sessionId,
          attempts: Number.isFinite(item.attempts) ? item.attempts : 0,
          lastError: typeof item.lastError === 'string' ? item.lastError.slice(0, 300) : '',
          since: Number.isFinite(item.since) ? item.since : 0,
        }))
    }
    if (parsed.failures && typeof parsed.failures === 'object' && !Array.isArray(parsed.failures)) {
      stats.failures = {}
      for (const [kind, count] of Object.entries(parsed.failures)) {
        if (Number.isFinite(count) && count > 0) stats.failures[kind] = count
      }
    }
    if (Number.isFinite(parsed.thinkingFallbacks)) stats.thinkingFallbacks = parsed.thinkingFallbacks
    if (Number.isFinite(parsed.lastRawLength)) stats.lastRawLength = parsed.lastRawLength
    if (typeof parsed.lastParseOk === 'boolean') stats.lastParseOk = parsed.lastParseOk
    if (parsed.timing && typeof parsed.timing === 'object' && !Array.isArray(parsed.timing)) {
      stats.timing = {
        lastMs: Number.isFinite(parsed.timing.lastMs) ? parsed.timing.lastMs : 0,
        maxMs: Number.isFinite(parsed.timing.maxMs) ? parsed.timing.maxMs : 0,
        totalMs: Number.isFinite(parsed.timing.totalMs) ? parsed.timing.totalMs : 0,
        calls: Number.isFinite(parsed.timing.calls) ? parsed.timing.calls : 0,
      }
    }
  } catch {
    /* first run or unreadable file: keep in-memory defaults */
  }
}

/**
 * Persist the extraction statistics (best-effort, never throws).
 * Extraction is infrequent, so an immediate write is cheap.
 * @param {object} stats - the current counters.
 * @returns {Promise<void>}
 */
export async function persistExtractionStats(stats) {
  try {
    const dir = join(extractionStatsPath(), '..')
    await mkdir(dir, { recursive: true })
    await writeFile(extractionStatsPath(), JSON.stringify({
      attempts: stats.attempts,
      saved: stats.saved,
      lastCandidates: stats.lastCandidates,
      lastRunAt: stats.lastRunAt,
      lastError: stats.lastError,
      lastSeqBySession: stats.lastSeqBySession ?? {},
      pending: stats.pending ?? [],
      failures: stats.failures ?? {},
      timing: stats.timing ?? {},
      thinkingFallbacks: stats.thinkingFallbacks ?? 0,
      lastRawLength: stats.lastRawLength ?? 0,
      lastParseOk: stats.lastParseOk ?? null,
      updatedAt: Date.now(),
    }, null, 2), 'utf8')
  } catch (error) {
    console.warn('[memory] extraction stats persist failed:', messageOf(error))
  }
}

/**
 * Remember how far into a session extraction has succeeded. Surfaced by
 * `memory debug`; replay itself is driven by the explicit pending list.
 * @param {object} stats - extraction counters.
 * @param {string} sessionId - session id.
 * @param {number} maxSeq - highest persisted event sequence seen.
 * @returns {void}
 */
export function recordSessionProgress(stats, sessionId, maxSeq) {
  if (!sessionId || !Number.isFinite(maxSeq) || maxSeq <= 0) return
  if (!stats.lastSeqBySession) stats.lastSeqBySession = {}
  stats.lastSeqBySession[sessionId] = Math.max(stats.lastSeqBySession[sessionId] ?? 0, maxSeq)
}

/**
 * Park one session for a later replay after an extraction failure. Repeating
 * failures increment `attempts`; MAX_REPLAY_ATTEMPTS parks the entry as dead
 * so a permanently broken session cannot retry forever.
 * @param {object} stats - extraction counters.
 * @param {string} sessionId - session id.
 * @param {string} error - failure message.
 * @returns {void}
 */
export function addPendingReplay(stats, sessionId, error) {
  if (!sessionId) return
  const text = String(error ?? '').slice(0, 300)
  if (!stats.pending) stats.pending = []
  const existing = stats.pending.find((item) => item.sessionId === sessionId)
  if (existing) {
    existing.attempts += 1
    existing.lastError = text
    return
  }
  stats.pending.push({
    sessionId,
    attempts: 1,
    lastError: text,
    since: Date.now(),
  })
}

/**
 * Clear one session from the replay queue after a successful extraction.
 * @param {object} stats - extraction counters.
 * @param {string} sessionId - session id.
 * @returns {void}
 */
export function clearPendingReplay(stats, sessionId) {
  if (!Array.isArray(stats.pending) || stats.pending.length === 0) return
  stats.pending = stats.pending.filter((item) => item.sessionId !== sessionId)
}

/**
 * Re-run extraction for sessions whose earlier attempt failed, reading the
 * conversation back from DSH's own persisted transcript.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} store - store interface.
 * @param {object} settings - plugin settings.
 * @param {object} state - shared mutable state.
 * @param {Function} saveMemoryFn - the saveMemory function from index.js.
 * @returns {Promise<{ replayed: number, failed: number, dead: number }>} outcome counts.
 */
export async function replayPending(ctx, store, settings, state, saveMemoryFn) {
  const outcome = { replayed: 0, failed: 0, dead: 0 }
  if (settings?.readOnly || state.disposed) return outcome
  const pending = state.extractionStats.pending
  if (!Array.isArray(pending) || pending.length === 0) return outcome
  const llm = ctx.get('llm')
  if (!llm) return outcome
  const survivors = []
  for (const item of pending) {
    if (state.disposed) {
      survivors.push(item)
      continue
    }
    if (item.attempts >= MAX_REPLAY_ATTEMPTS) {
      outcome.dead += 1
      state.extractionStats.lastError = `replay parked: ${item.sessionId} (${item.attempts} attempts) ${item.lastError}`.slice(0, 300)
      continue
    }
    try {
      const read = await readSessionEvents(item.sessionId)
      if (!read.ok) throw new Error(read.reason ?? 'transcript unavailable')
      const messages = messagesFromEvents(read.events)
      if (messages.length === 0) throw new Error('transcript held no conversation messages')
      const transcript = buildTranscript(messages)
      if (transcript.length < EXTRACT_MIN_CHARS) throw new Error('transcript too short to extract')
      const selection = selectExtractionModel(ctx, messages)
      if (!selection) throw new Error('no model route available')
      state.extractionStats.attempts += 1
      const prompt = buildExtractionPrompt(transcript, [...store.records.values()], [...store.forgottenTopics.values()])
      const output = await callModel(llm, selection, prompt, 1500, undefined, state)
      if (state.disposed) {
        survivors.push(item)
        continue
      }
      const candidates = parseCandidates(output)
      state.extractionStats.lastCandidates = candidates.length
      state.extractionStats.lastRawLength = output.length
      state.extractionStats.lastParseOk = candidates.length > 0 || /\[\s*\]/.test(output)
      let saved = 0
      for (const candidate of candidates.slice(0, EXTRACT_MAX_RECORDS)) {
        try {
          if (await saveExtracted({ id: item.sessionId }, candidate, store, saveMemoryFn)) saved += 1
        } catch (error) {
          console.warn('[memory] skipped replayed record:', messageOf(error))
        }
      }
      state.extractionStats.saved += saved
      state.extractionStats.lastRunAt = Date.now()
      recordSessionProgress(state.extractionStats, item.sessionId, read.maxSeq ?? 0)
      outcome.replayed += 1
      if (saved > 0) console.info(`[memory] replay recovered ${saved} memor${saved === 1 ? 'y' : 'ies'} from ${item.sessionId}`)
    } catch (error) {
      const kind = recordExtractionFailure(state.extractionStats, error)
      item.attempts += 1
      item.lastError = `[${kind}] ${messageOf(error)}`.slice(0, 300)
      outcome.failed += 1
      survivors.push(item)
    }
  }
  state.extractionStats.pending = survivors
  await persistExtractionStats(state.extractionStats)
  return outcome
}
