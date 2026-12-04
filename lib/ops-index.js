/**
 * Keeping the inverted index in step with the store.
 *
 * Every write that changes searchable content goes through `syncIndex`, which does
 * three things in order: update the index, write it back (debounced), and then
 * *prove* the record is reachable. The proof matters: an in-memory index that
 * silently lost a record makes `search` lie, and the failure is invisible until
 * someone notices a memory they know exists cannot be found.
 * @module lib/ops-index
 */

import { messageOf } from './fields.js'
import { indexTokenize } from './tokenize.js'

/**
 * @param {object} deps - `{ records, memIndex }`.
 * @returns {{ syncIndex: Function }} the index synchronizer.
 */
export function createIndexSync({ records, memIndex }) {
  /**
   * Keep the inverted index in step with a record write, then prove the record
   * is actually reachable.
   * @param {string} id - record id.
   * @param {object|null} record - new record, or null when removed.
   * @param {{ remove?: boolean }} [options] - treat as a deletion.
   * @returns {{ ok: boolean, verified: boolean, error?: string }} outcome.
   */
  function syncIndex(id, record, options = {}) {
    try {
      if (options.remove) memIndex.removeRecord(id)
      else if (record) memIndex.updateRecord(id, record)
      void memIndex.save(records)
      if (options.remove || !record || record.review === 'pending') return { ok: true, verified: true }
      const hasIndexableTerms = (record.tags?.length ?? 0) > 0
        || indexTokenize(`${record.title ?? ''} ${record.content ?? ''}`).size > 0
      if (!hasIndexableTerms) return { ok: true, verified: true }
      const verified = memIndex.ready && memIndex.contains(id)
      if (!verified) {
        console.warn(`[memory] index lost [${id}] after write; triggering full rebuild`)
        memIndex.buildFull(records)
        const recovered = memIndex.contains(id)
        if (!recovered) {
          memIndex.markDegraded('write verification failed even after rebuild')
        }
        void memIndex.saveNow(records).catch(() => {})
        return { ok: true, verified: recovered }
      }
      return { ok: true, verified }
    } catch (error) {
      const message = messageOf(error)
      console.warn('[memory] index update failed:', message)
      memIndex.markDegraded(`update threw: ${message}`)
      return { ok: false, verified: false, error: message }
    }
  }

  return { syncIndex }
}
