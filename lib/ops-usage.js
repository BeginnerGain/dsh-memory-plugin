/**
 * Recall usage counters (`useCount` / `lastUsedAt`) — the only numbers the archive
 * rule reads, and the reason `search` and `get` are not free.
 *
 * Read-only means read-only: in `readOnly` mode nothing is written, including
 * these counters that would otherwise be touched on every search. They are
 * diagnostics for "was this ever fetched", deliberately separate from
 * `injectCount` ("was this shown every turn"), because folding the two together
 * would make every injected record look busy and silently disable auto-archiving.
 * @module lib/ops-usage
 */

import { messageOf } from './fields.js'

/**
 * @param {object} deps - `{ store, settings, syncIndex }`.
 * @returns {{ touchRecords: Function }} the counter.
 */
export function createUsageOps({ store, settings, syncIndex }) {
  /**
   * Bump the recall counters for the records a search or get returned.
   * @param {object[]} found - records that were shown.
   * @returns {Promise<void>}
   */
  async function touchRecords(found) {
    // Read-only means read-only, including the "harmless" usage counters that
    // would otherwise write on every search and get.
    if (settings.readOnly) return
    const now = Date.now()
    for (const record of found) {
      if (!record || record.archived || record.review === 'pending') continue
      try {
        const updated = await store.mutate(record.id, (current) => {
          if (current.archived || current.review === 'pending') return undefined
          return { ...current, useCount: current.useCount + 1, lastUsedAt: now }
        })
        if (updated) syncIndex(updated.id, updated)
      } catch (error) {
        console.warn('[memory] could not record recall:', messageOf(error))
      }
    }
  }

  return { touchRecords }
}
