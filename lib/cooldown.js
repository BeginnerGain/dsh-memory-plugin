/**
 * Cool-down for dynamically recalled cards.
 *
 * Why this exists: the turn loop (`lib/turn-loop.js`) recomputes dynamic recall
 * from scratch on every user message. When a topic stays put, the same card was
 * therefore admitted turn after turn — the same few hundred characters, every
 * single turn. That costs budget a fresh card could have used, and it quietly
 * turns "this card is evidence for *this* turn" into background noise.
 *
 * Why a cool-down rather than "never twice in a session": the most relevant
 * card is often relevant for a whole conversation. A hard per-session exclusion
 * would make the top of the ranking permanently unreachable — the same failure
 * `search` avoids by keeping already-seen records in its own top results.
 *
 * Scope: injection only. The `memory` tool's `search` never consults this, so
 * asking for something explicitly always returns it.
 *
 * Not persisted: the state is per session and lives in memory, like the cards
 * it describes. A restart forgets it, which is the safe direction — the worst
 * case is one repeated card, not a card that can no longer be recalled.
 */

/** Turns a card must wait before it may be injected again. */
export const DYNAMIC_COOLDOWN_TURNS = 3

/**
 * @param {Map<string, number>} lastGivenAt - record id → turn it was last injected.
 * @param {number} turn - current turn number, 1-based.
 * @param {number} cooldown - turns to wait; `<= 0` disables the gate.
 * @returns {(id: string) => boolean} whether this card may be injected now.
 */
export function makeCooldownGate(lastGivenAt, turn, cooldown) {
  const wait = Number.isFinite(cooldown) ? Math.trunc(cooldown) : 0
  if (wait <= 0 || !(lastGivenAt instanceof Map)) return () => true
  return (id) => {
    const last = lastGivenAt.get(id)
    if (last === undefined) return true
    // Same turn is always allowed: asking twice within one turn for the same
    // card is not a repeat injection, and a batched pair of user messages must
    // not clear the cards the first one just chose.
    if (last >= turn) return true
    return turn - last >= wait
  }
}

/**
 * Record that these cards were injected on `turn`.
 *
 * Marking happens when a card is admitted, not when the digest finally packs
 * it: a card dropped for budget one turn will therefore also wait. That is the
 * conservative direction (a missed mention, not a flooded prompt).
 * @param {Map<string, number>} lastGivenAt - id → turn map, mutated.
 * @param {string[]} ids - ids that were admitted.
 * @param {number} turn - current turn number.
 * @returns {void}
 */
export function markGiven(lastGivenAt, ids, turn) {
  if (!(lastGivenAt instanceof Map) || !Array.isArray(ids)) return
  for (const id of ids) if (typeof id === 'string' && id) lastGivenAt.set(id, turn)
}
