/**
 * The "before" side of a write: a per-record version snapshot queued before the
 * record changes, so `history` / `rollback` can undo a bad edit.
 *
 * Fire-and-forget by design (`void store.appendHistory`): a save never waits on
 * the filesystem, and the store's own history chain makes later readers wait for
 * writes already queued.
 * @module lib/ops-history
 */

import { plainContentOf, summaryOf, relatedOf } from './markers.js'

/**
 * @param {object} deps - `{ store }`.
 * @returns {{ snapshotBefore: Function }} the snapshot helper.
 */
export function createRecordHistory({ store }) {
  /**
   * Queue one version snapshot for the record about to be changed.
   * @param {object} record - current record.
   * @param {string} reason - why it was captured (save/update/merge/...).
   * @returns {void}
   */
  function snapshotBefore(record, reason) {
    if (!record || !record.id) return
    void store.appendHistory(record.id, {
      at: Date.now(),
      title: record.title,
      content: plainContentOf(record),
      summary: summaryOf(record),
      relatedTo: relatedOf(record),
      tags: Array.isArray(record.tags) ? [...record.tags] : [],
      importance: record.importance,
      reason,
    })
  }

  return { snapshotBefore }
}
