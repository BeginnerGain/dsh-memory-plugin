/**
 * Automatic extraction — schedule and run post-turn memory extraction.
 * Includes durable extraction statistics that survive restarts.
 * @module lib/extract
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  EXTRACT_DELAY_MS, EXTRACT_TIMEOUT_MS, EXTRACT_MIN_CHARS, EXTRACT_MAX_RECORDS, MAX_CONTENT,
  EXTRACT_EVIDENCE_KINDS,
} from './constants.js'
import {
  messageOf, buildTranscript, buildExtractionPrompt, parseCandidates,
  selectExtractionModel, normalizeContent, normalizeTitle, normalizeTags, deriveTitle,
  stripAllMarkers,
} from './utils.js'
import { readSessionEvents, messagesFromEvents } from './session-transcript.js'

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
 * conversation back from DSH's own persisted transcript. Every failure path
 * is soft: a session that cannot be read or re-extracted is recorded and
 * skipped, never surfaced as a plugin error.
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

/**
 * Save one extracted candidate, deduplicating by content.
 * @param {object} session - source session.
 * @param {Record<string, unknown>} candidate - parsed model output.
 * @param {object} store - store interface.
 * @param {Function} saveMemoryFn - the saveMemory function.
 * @returns {Promise<boolean>} whether a record was written.
 */
export async function saveExtracted(session, candidate, store, saveMemoryFn) {
  if (typeof candidate?.content !== 'string') return false
  // Extraction is a summary, so an over-long candidate is truncated rather than
  // dropped — but the original length is recorded so a cut is never invisible.
  const rawLength = candidate.content.trim().length
  const content = normalizeContent(candidate.content)
  if (content.length < 8) return false
  const normalized = content.replace(/\s+/g, ' ').trim()
  for (const record of store.records.values()) {
    if (stripAllMarkers(record.content).replace(/\s+/g, ' ').trim() === normalized) return false
  }
  const title = normalizeTitle(candidate.title) ?? deriveTitle(content)
  const tags = normalizeTags(candidate.tags) ?? []
  // Extraction is a summary of the conversation, so anything the model did not
  // clearly attribute stays an inference. `external_source` is the one extra
  // label the extractor may set: material the user pasted or quoted (a document,
  // a repo README, a web page, someone else's words) sits inside her message but
  // is not something she asserted, and without this label it reaches the prompt
  // dressed as her own statement.
  //
  // `tool_observation` is deliberately NOT accepted here. It counts as *solid*
  // evidence in `promoteCandidateLayer`, so letting the extractor emit it would
  // change which records leave the candidate tier — a promotion decision, not a
  // provenance label, and not one to make by accident behind a prompt edit.
  const evidenceKind = EXTRACT_EVIDENCE_KINDS.includes(candidate.evidence_kind)
    ? candidate.evidence_kind
    : 'model_inference'
  // The model is asked for a verbatim quote; operations.js verifies it against
  // the session and silently falls back to picking a message when it cannot be
  // found, so a bad quote never blocks the save.
  const evidenceQuote = typeof candidate.evidence_quote === 'string' ? candidate.evidence_quote : ''
  // A freshly extracted record is a candidate: searchable, ranked below
  // confirmed knowledge, never resident until evidence promotes it. Records
  // the model marks as anchored or top-importance bypass that gate.
  // Coerce model-supplied importance/expiresAt tolerantly so a minor format
  // slip (e.g. "4" or an unparsable date string) does not drop the whole record.
  let importance
  if (typeof candidate.importance === 'number' && Number.isFinite(candidate.importance)) {
    importance = candidate.importance
  } else if (typeof candidate.importance === 'string' && candidate.importance.trim() !== '') {
    const parsed = Number(candidate.importance)
    if (Number.isFinite(parsed)) importance = parsed
  }
  let expiresAt
  if (candidate.expiresAt === null || candidate.expiresAt === '') {
    expiresAt = null
  } else if (typeof candidate.expiresAt === 'number' && Number.isFinite(candidate.expiresAt)) {
    expiresAt = candidate.expiresAt
  } else if (typeof candidate.expiresAt === 'string') {
    const time = Date.parse(candidate.expiresAt)
    if (!Number.isNaN(time)) expiresAt = time
  }

  // Automated extraction may never grant an anchor or choose the layer itself.
  // The record lands in the candidate tier and can only reach the prompt every
  // turn after a deliberate manual write (with confirmation) promotes it.
  await saveMemoryFn({
    title,
    content,
    ...(rawLength > MAX_CONTENT ? { truncatedFrom: rawLength } : {}),
    tags,
    ...(importance !== undefined ? { importance } : {}),
    anchor: false,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    origin: 'extracted',
    evidenceKind,
    ...(evidenceQuote ? { evidenceQuote } : {}),
    layer: 'contextual',
  }, { agent: { id: session.id, session } })
  return true
}

/**
 * Whether a failure means "this model cannot take reasoningEffort: off".
 * @param {unknown} error - thrown value.
 * @returns {boolean} true when the override should be dropped and retried.
 */
function isUnsupportedEffort(error) {
  return /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/i.test(messageOf(error))
}

/**
 * One model call, optionally with thinking explicitly disabled.
 *
 * Extraction is a structured task (return a JSON array) and does not benefit
 * from extended thinking — while thinking shares the same `maxTokens` budget
 * and easily blows the deadline. Passing `reasoningEffort: 'off'` makes
 * pi-ai send `enable_thinking: false`, so the conversation model keeps its
 * configured thinking level while this auxiliary call stays cheap and fast.
 *
 * @param {object} llm - llm service.
 * @param {{ provider: string, model: string }} selection - route.
 * @param {string} prompt - user prompt.
 * @param {number} maxTokens - output cap.
 * @param {number} timeoutMs - abort deadline.
 * @param {object} [state] - shared state for tracking controllers.
 * @param {boolean} thinkingOff - request `reasoningEffort: 'off'`.
 * @returns {Promise<string>} concatenated text deltas.
 */
async function runModelCall(llm, selection, prompt, maxTokens, timeoutMs, state, thinkingOff) {
  const controller = new AbortController()
  if (state) state.extractControllers.add(controller)
  const startedAt = Date.now()
  // Distinguish "our deadline fired" from "something else aborted us": both
  // surface as reason.kind === 'aborted', and only this flag separates a
  // timeout that a longer budget would fix from a cancellation we caused.
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  let output = ''
  try {
    const request = {
      provider: selection.provider,
      model: selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      signal: controller.signal,
    }
    if (thinkingOff) request.reasoningEffort = 'off'
    const stream = llm.stream(request)
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta') {
        output += chunk.text
      } else if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
        const failure = chunk.reason.failure ?? {}
        const detail = [failure.message, failure.code, failure.status].filter(Boolean).join(' / ')
        const why = timedOut
          ? `timed out after ${timeoutMs}ms`
          : chunk.reason.kind === 'aborted' ? 'aborted externally' : 'model error'
        throw new Error(`auxiliary model finished with ${chunk.reason.kind} (${why})${detail ? `: ${detail}` : ''}`)
      }
    }
    return output
  } finally {
    clearTimeout(timeout)
    if (state) state.extractControllers.delete(controller)
    const duration = Date.now() - startedAt
    const timing = state?.extractionStats?.timing
    if (timing) {
      timing.lastMs = duration
      timing.maxMs = Math.max(timing.maxMs ?? 0, duration)
      timing.totalMs = (timing.totalMs ?? 0) + duration
      timing.calls = (timing.calls ?? 0) + 1
    }
  }
}

/**
 * Run one auxiliary model call, preferring a no-thinking request.
 *
 * Tries `reasoningEffort: 'off'` first; if the model's catalog does not offer
 * that level the adapter rejects the call before any I/O, and the same call
 * is retried with the model's configured default effort. That way a model
 * with a constrained level list still works, just without the speedup.
 *
 * @param {object} llm - llm service.
 * @param {{ provider: string, model: string }} selection - route.
 * @param {string} prompt - user prompt.
 * @param {number} maxTokens - output cap.
 * @param {number} [timeoutMs] - abort deadline.
 * @param {object} [state] - shared state for tracking controllers.
 * @returns {Promise<string>} concatenated text deltas.
 */
export async function callModel(llm, selection, prompt, maxTokens, timeoutMs = EXTRACT_TIMEOUT_MS, state) {
  try {
    return await runModelCall(llm, selection, prompt, maxTokens, timeoutMs, state, true)
  } catch (error) {
    if (!isUnsupportedEffort(error)) throw error
    if (state?.extractionStats) {
      state.extractionStats.thinkingFallbacks = (state.extractionStats.thinkingFallbacks ?? 0) + 1
    }
    return runModelCall(llm, selection, prompt, maxTokens, timeoutMs, state, false)
  }
}
