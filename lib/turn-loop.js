/**
 * The turn loop: what happens when a message arrives, when a turn ends, and when
 * the context is compacted.
 *
 * Three pieces of per-session state live here because they only make sense
 * together: the dynamically recalled cards of the last touched session, the
 * cool-down ("this card was already shown, give the slot to the next one"), and
 * the turn counter that drives both. Extraction is not implemented here — the
 * loop reports "this turn completed" to the caller, which owns the model call.
 * @module lib/turn-loop
 */

import { admitDynamic, identifierMatches, primaryUserText, recentUserText } from './admission.js'
import { makeCooldownGate, markGiven } from './cooldown.js'
import { isResident, isStaleInference } from './tiers.js'
import { errorText } from './faults.js'
import { redactSecrets } from './gates.js'

/** Enough room for the sessions a long-lived process actually revisits. */
export const MAX_COOL_SESSIONS = 64

/**
 * @param {object} deps - `{ memIndex, records, settings, faults, debugLog, onCompletedTurn }`.
 * @returns {{ refresh: Function, handle: Function, dynamicIds: Function, releaseCooldown: Function }} loop.
 */
export function createTurnLoop({ memIndex, records, settings, faults, debugLog, onCompletedTurn }) {
  // Per-session dynamic context cache so background/other sessions do not leak across turns
  const dynamicBySession = new Map()
  let lastDynamicSessionId = ''
  /**
   * Cool-down state per session: the turn counter plus the turn each card was
   * last injected. Bounded, because a long-running process sees many sessions
   * and this has no other reason to grow.
   */
  const coolBySession = new Map()

  /**
   * @param {string} sessionId - session id ('' when unknown).
   * @returns {{turn: number, lastGivenAt: Map<string, number>, refreshedTurn: number}} state.
   */
  function coolStateOf(sessionId) {
    const key = sessionId || ''
    const existing = coolBySession.get(key)
    if (existing) return existing
    if (coolBySession.size >= MAX_COOL_SESSIONS) {
      const oldest = coolBySession.keys().next().value
      if (oldest !== undefined) coolBySession.delete(oldest)
    }
    const fresh = { turn: 1, lastGivenAt: new Map(), refreshedTurn: 0 }
    coolBySession.set(key, fresh)
    return fresh
  }

  /**
   * Recompute the extra cards this session may receive.
   *
   * Called when a user message arrives (so the turn that mentions something can
   * actually use it) and again at turn end as a fallback.
   * @param {object} session - session that produced the event.
   * @param {string} [extraText] - text of the message being handled.
   * @returns {void}
   */
  function refresh(session, extraText = '') {
    try {
      if (!memIndex.ready) return
      const recentText = recentUserText(session?.deriveMessages?.() || [], extraText)
      // The window carries vocabulary; this carries the topic. A card must answer
      // something this message says, or a topic from two turns ago is re-admitted
      // every turn just because its words are still inside the window.
      const primary = primaryUserText(session?.deriveMessages?.() || [], extraText)
      const sessionId = String(session?.id ?? '')
      const cool = coolStateOf(sessionId)
      // A message that is pure injected context strips down to nothing. It must not
      // wipe the result of a real message that ran moments earlier.
      if (recentText.length <= 10) return
      const indexed = (memIndex.search(recentText, { limit: 12, includeArchived: false, store: records }) ?? [])
        .map((id) => records.get(id))
        .filter(Boolean)
      // Index search ranks by term overlap, so a record holding the exact code the
      // user named can be pushed out by noisy context words. Add those directly:
      // the index is an optimisation, not the only path to evidence.
      const anchored = identifierMatches(records.values(), primary.length > 0 ? primary : recentText)
      const seen = new Set()
      const now = Date.now()
      const pool = [...anchored, ...indexed].filter((record) => {
        if (!record || seen.has(record.id)) return false
        seen.add(record.id)
        if (isResident(record, settings)) return false
        // A hypothesis nobody confirmed ages out of automatic recall: a wrong
        // inference must not keep coming back just because it was stored.
        return !isStaleInference(record, now)
      })
      // Sharing a keyword is not evidence. Admission keeps the card that can
      // identify what this turn is about and drops near-duplicates; an empty
      // result is a valid answer ("no admissible evidence").
      // A card shown a moment ago is still the best answer for the same topic —
      // but re-showing it every turn spends budget a fresh card could use, and
      // turns "evidence for *this* turn" into background noise. Filtering runs
      // **before** admission so the slot goes to the next-best card rather than
      // going empty. `search` never consults this.
      const gate = makeCooldownGate(cool.lastGivenAt, cool.turn, settings.dynamicCooldownTurns)
      const eligible = pool.filter((record) => gate(record.id))
      const cooled = pool.length - eligible.length
      const admitted = eligible.length === 0
        ? []
        : settings.dynamicAdmission === false
          ? eligible.slice(0, settings.dynamicMaxRecords).map((record) => record.id)
          : admitDynamic(eligible, recentText, { max: settings.dynamicMaxRecords, primary }).map((record) => record.id)
      // Keep the (empty) result for this session instead of leaving an older
      // session's cards as "the latest": the digest reads whichever session was
      // last touched, so a stale pointer injected the wrong cards.
      dynamicBySession.set(sessionId, admitted)
      if (sessionId) lastDynamicSessionId = sessionId
      markGiven(cool.lastGivenAt, admitted, cool.turn)
      // This turn has had its search; the turn-end pass must not repeat it, or
      // the cool-down would immediately hide the cards it just chose.
      cool.refreshedTurn = cool.turn
      faults.clear('dynamic')
      // Whitespace first, then cut: the seed is the user's own text and may hold
      // newlines, which used to split one entry across two log lines and break
      // every line-based count.
      const seed = redactSecrets(recentText).replace(/\s+/g, ' ').trim().slice(0, 40)
      // `pseed` is the message the cards actually had to answer. Without it, a
      // cumulative window looked like a topical seed and hid a real defect.
      const pseed = redactSecrets(primary).replace(/\s+/g, ' ').trim().slice(0, 30)
      debugLog(`admission: session=${sessionId || '?'} pool=${pool.length} cooled=${cooled} admitted=${admitted.length}${admitted.length > 0 ? ` [${admitted.join(',')}]` : ''} seed="${seed}" pseed="${pseed}"`, `admission:${sessionId || '?'}`)
    } catch (error) {
      // Best-effort by design, but silence hid this whole path once; record it so
      // the digest header can say "dynamic is degraded" while the turn carries on.
      faults.set('dynamic', `动态召回失败：${errorText(error)}`)
    }
  }

  /**
   * @param {object} session - session.
   * @param {object} event - session event.
   * @returns {void}
   */
  function handle(session, event) {
    const type = typeof event?.type === 'string' ? event.type : ''
    if (type === 'user/message') {
      // The message is recorded before the request is built, but after the
      // previous turn ended — refresh here or the guidance arrives one turn late.
      refresh(session, recentUserText([event.data]))
      return
    }
    // A compaction folds cards out of the context, so "already shown" stops
    // holding: release the cool-down and let a valuable card come back.
    if (type.startsWith('compaction/')) {
      releaseCooldown(String(session?.id ?? ''), type)
      return
    }
    if (type !== 'turn/end') return
    if (event.data?.reason?.kind !== 'completed') return
    if (session?.header?.origin === 'subagent') return

    const cool = coolStateOf(String(session?.id ?? ''))
    // Only fall back to a second search when this turn never had one (a message
    // that did not arrive as `user/message`). Searching twice per turn doubled
    // the work, and with a cool-down in play the second pass would immediately
    // clear the cards the first one had just chosen.
    if (cool.refreshedTurn !== cool.turn) refresh(session)
    cool.turn += 1

    if (typeof onCompletedTurn === 'function') onCompletedTurn(session, Number(event.seq) || 0)
  }

  /**
   * Release a session's cool-down (after a compaction folded cards away).
   * @param {string} sessionId - session id.
   * @param {string} [reason] - event type, for the log.
   * @returns {void}
   */
  function releaseCooldown(sessionId, reason = 'compaction') {
    const cool = coolBySession.get(sessionId)
    if (!cool || cool.lastGivenAt.size === 0) return
    cool.lastGivenAt.clear()
    cool.refreshedTurn = 0
    debugLog(`cooldown released after ${reason}`, `cooldown:${sessionId || '?'}`)
  }

  /** @returns {string[]} ids admitted for the most recently touched session. */
  function dynamicIds() {
    return lastDynamicSessionId ? (dynamicBySession.get(lastDynamicSessionId) ?? []) : []
  }

  return { refresh, handle, dynamicIds, releaseCooldown }
}
