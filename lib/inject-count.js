/**
 * Injection counting — a read-only record of "this card actually reached the
 * prompt".
 *
 * Why it exists: the plugin could not answer "has this memory ever been used?".
 * `useCount` only counts explicit `search`/`get`, and the cards that show up
 * every single turn never go through either — so a resident record that has
 * been in the prompt a hundred times reads as "never used". Every decision that
 * wants "is this still earning its budget" was therefore built on a number that
 * means something else.
 *
 * Why read-only: `useCount` / `lastUsedAt` feed `shouldAutoArchive`; adding
 * injection traffic to them would make every injected record look busy and
 * silently disable auto-archiving. These two fields feed **no** rule — they are
 * data for later, not a decision input. When an anti-churn rule is finally
 * written, its threshold comes from what these numbers show, not from a guess.
 *
 * Why batched: counting happens on every request (8+ cards), while a write
 * costs a file operation. `noteInjection` only touches memory; the caller
 * drains it on a timer and persists once per record per window.
 */

/**
 * Accumulate shown ids into a pending map. Pure.
 * @param {Map<string, {count: number, at: number}>} pending - accumulator, mutated.
 * @param {string[]} ids - ids that reached the prompt.
 * @param {number} at - timestamp of this request.
 * @returns {number} how many ids were accepted.
 */
export function noteInjection(pending, ids, at) {
  if (!(pending instanceof Map) || !Array.isArray(ids)) return 0
  let accepted = 0
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue
    const prev = pending.get(id)
    pending.set(id, {
      count: (prev?.count ?? 0) + 1,
      at: Math.max(prev?.at ?? 0, Number.isFinite(at) ? at : 0),
    })
    accepted += 1
  }
  return accepted
}

/**
 * Take everything accumulated and clear it. Pure.
 * @param {Map<string, {count: number, at: number}>} pending - accumulator, mutated.
 * @returns {Array<[string, {count: number, at: number}]>} the batch.
 */
export function takeInjectionBatch(pending) {
  if (!(pending instanceof Map) || pending.size === 0) return []
  const batch = [...pending.entries()]
  pending.clear()
  return batch
}

/**
 * Fold a batch into the record map, returning counter deltas without publishing
 * a stale whole-record copy. The store applies these deltas inside its write
 * queue against the latest record version.
 *
 * @param {Array<[string, {count: number, at: number}]>} batch - from {@link takeInjectionBatch}.
 * @returns {Array<[string, {count: number, at: number}]>} counter deltas.
 */
export function applyInjectionBatch(batch) {
  return Array.isArray(batch) ? batch.filter(([id, delta]) => typeof id === 'string' && delta && Number.isFinite(delta.count) && delta.count > 0) : []
}
