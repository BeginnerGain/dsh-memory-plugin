/**
 * Injection counters, accumulated in memory and written on a timer.
 *
 * The digest callback runs once per request and touches every injected card;
 * persisting there would mean one storage write per card per request. A short
 * window coalesces them, and losing a window on a hard kill costs a few counts —
 * not a fact. These fields feed no rule on purpose: see `lib/inject-count.js`.
 * @module lib/injection-counter
 */

import { noteInjection, takeInjectionBatch, applyInjectionBatch } from './inject-count.js'

/** Default coalescing window. */
export const INJECT_FLUSH_MS = 30000

/**
 * @param {object} deps - `{ records, store, onWriteError?, flushMs? }`.
 * @returns {{ noteShown: (ids: string[]) => void, flush: () => void }} counter.
 */
export function createInjectionCounter({ store, onWriteError, flushMs = INJECT_FLUSH_MS }) {
  const pending = new Map()
  let timer = null
  let blockedError = null

  /** Apply counter deltas to current records inside the store's write queue. */
  async function flush() {
    if (blockedError) return
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const batch = takeInjectionBatch(pending)
    if (batch.length === 0) return
    for (const [id, delta] of applyInjectionBatch(batch)) {
      try {
        await store.mutate(id, (current) => {
          if (current.archived || current.review === 'pending') return undefined
          return {
            ...current,
            injectCount: (current.injectCount ?? 0) + delta.count,
            lastInjectedAt: Math.max(current.lastInjectedAt ?? 0, delta.at ?? 0),
          }
        })
      } catch (error) {
        blockedError = error
        pending.set(id, {
          count: (pending.get(id)?.count ?? 0) + delta.count,
          at: Math.max(pending.get(id)?.at ?? 0, delta.at ?? 0),
        })
        if (typeof onWriteError === 'function') onWriteError(error, { id })
        break
      }
    }
    if (!blockedError && pending.size > 0 && !timer) {
      timer = setTimeout(flush, flushMs)
      if (typeof timer.unref === 'function') timer.unref()
    }
  }

  /** Remember that these cards reached the prompt; schedule one later write. */
  function noteShown(ids) {
    if (noteInjection(pending, ids, Date.now()) === 0) return
    if (timer) return
    timer = setTimeout(flush, flushMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    noteShown,
    flush,
    pendingCount: () => pending.size,
    blocked: () => Boolean(blockedError),
  }
}
