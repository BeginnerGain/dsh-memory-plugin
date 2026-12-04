/**
 * Where a write's evidence comes from, and where it came from in the harness.
 *
 * Two separate questions, both best-effort:
 * - `sourceOf` records *which session and directory* the write happened in.
 * - `pickEvidence` records *what the user actually typed* to justify it.
 *
 * The evidence picker is deliberate about noise. DSH folds its own context
 * (system-reminder, injected memory digest, turn timestamps) into the same user
 * message, so the raw last user message is usually harness scaffolding rather than
 * her words — quoting it would put "Time sampled while preparing turn 1" into the
 * store as if she said it. And a model-supplied quote is only trusted after it is
 * proven to occur verbatim in the session: models paraphrase by nature, and a
 * paraphrase is not evidence.
 * @module lib/ops-evidence
 */

import { MIN_EVIDENCE_QUOTE_CHARS, EVIDENCE_CHARS } from './constants.js'
import { textOfContent, quoteOccursInUserMessages } from './lookup.js'
import { stripInjectedDigest } from './admission.js'

/**
 * @param {object} deps - `{ ctx }`.
 * @returns {object} sourceOf/evidenceOf/evidenceFromQuote/pickEvidence.
 */
export function createEvidenceTools({ ctx }) {
  /**
   * Provenance of a write: the session and the working directory it ran in.
   * @param {object} exec - tool execution context.
   * @returns {{ sessionId?: string, cwd?: string }} source.
   */
  function sourceOf(exec) {
    /** @type {{ sessionId?: string, cwd?: string }} */
    const source = {}
    try {
      if (exec?.agent?.id) source.sessionId = String(exec.agent.id)
      const workingDirectory = ctx.get('workingDirectory')
      const cwd = workingDirectory?.get?.(exec?.agent?.session)
      if (typeof cwd === 'string' && cwd.length > 0) source.cwd = cwd
    } catch {
      /* provenance is optional */
    }
    return source
  }

  /**
   * Best-effort evidence for a write: the last thing the user actually typed.
   *
   * Skips pure acknowledgements ("好", "补上") so a record does not end up quoting
   * harness conversation, and strips the injected digest first (same logic as the
   * admission seed) so the quote is her sentence, not our block.
   * @param {object} exec - tool execution context.
   * @param {string} [forcedKind] - evidence kind to force.
   * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]} evidence.
   */
  function evidenceOf(exec, forcedKind) {
    const sessionId = String(exec?.agent?.id ?? '')
    let quote = ''
    try {
      const messages = exec?.agent?.session?.deriveMessages?.() ?? []
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message?.role !== 'user') continue
        const stripped = stripInjectedDigest(textOfContent(message.content))
        // Card-id leftovers from an injected digest block are not her words either.
        const meaningful = stripped.replace(/\[m-[0-9a-z]{6,}\]/gi, ' ').replace(/[\s\p{P}\p{S}]/gu, '')
        if (meaningful.length < MIN_EVIDENCE_QUOTE_CHARS) continue
        quote = stripped.slice(0, EVIDENCE_CHARS)
        break
      }
    } catch {
      /* evidence is best-effort */
    }
    if (quote.length === 0) return []
    const kind = forcedKind ?? 'user_statement'
    return [{ sessionId, quote, at: Date.now(), kind }]
  }

  /**
   * Evidence supplied by the extraction model, trusted only after the quote is
   * proven to occur verbatim in the session. Models paraphrase by nature; a
   * paraphrase is not evidence, so callers fall back to evidenceOf().
   * @param {object} exec - tool execution context.
   * @param {unknown} rawQuote - model-supplied verbatim quote.
   * @param {string} [forcedKind] - evidence kind to force.
   * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]} evidence, empty when unverifiable.
   */
  function evidenceFromQuote(exec, rawQuote, forcedKind) {
    const raw = typeof rawQuote === 'string' ? rawQuote : ''
    // A model can "quote" the injected reminder just as easily as the user's own
    // words, and that text lives in the same message — strip it first so only a
    // real sentence of hers can qualify as evidence.
    const quote = stripInjectedDigest(raw).slice(0, EVIDENCE_CHARS)
    const meaningful = quote.replace(/\[m-[0-9a-z]{6,}\]/gi, ' ').replace(/[\s\p{P}\p{S}]/gu, '')
    if (meaningful.length < MIN_EVIDENCE_QUOTE_CHARS) return []
    const sessionId = String(exec?.agent?.id ?? '')
    let messages = []
    try {
      messages = exec?.agent?.session?.deriveMessages?.() ?? []
    } catch {
      return []
    }
    if (!quoteOccursInUserMessages(quote, messages)) return []
    return [{ sessionId, quote, at: Date.now(), kind: forcedKind ?? 'user_statement' }]
  }

  /** Prefer the model's verified quote; fall back to picking a message ourselves. */
  function pickEvidence(exec, forcedKind, rawQuote) {
    const fromQuote = evidenceFromQuote(exec, rawQuote, forcedKind)
    return fromQuote.length > 0 ? fromQuote : evidenceOf(exec, forcedKind)
  }

  return { sourceOf, evidenceOf, evidenceFromQuote, pickEvidence }
}
