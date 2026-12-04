/**
 * One auxiliary model call, streaming, with a hard deadline and a no-thinking
 * preference.
 *
 * Extraction and rescoring are structured tasks (return JSON) and do not benefit
 * from extended thinking — which shares the same `maxTokens` budget and easily
 * blows the deadline. Passing `reasoningEffort: 'off'` makes the adapter send
 * `enable_thinking: false`, so the conversation model keeps its configured
 * thinking level while this auxiliary call stays cheap and fast. A model whose
 * catalog does not offer that level rejects the call before any I/O; the same call
 * is then retried with the model's configured effort.
 *
 * The deadline distinguishes "our timeout fired" from "something else aborted us":
 * both surface as `kind === 'aborted'`, and only the flag separates a timeout that
 * a longer budget would fix from a cancellation we caused ourselves.
 * @module lib/model-call
 */

import { EXTRACT_TIMEOUT_MS } from './constants.js'
import { messageOf } from './fields.js'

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
