/**
 * Record lifecycle: archive, restore, invalidate, reinstate, and the sweep.
 *
 * These are the small state transitions that decide whether a record may still be
 * used, kept in one file because they share a shape: read the record, snapshot it,
 * write the new state, and record *why* in the archive log. `effectiveScore` is
 * used here rather than raw importance so a pinned or anchored record can never be
 * swept by accident.
 * @module lib/ops-lifecycle
 */

import { effectiveScore, shouldAutoArchive } from './tier.js'
import { invalidationOf, plainContentOf, isInvalidated } from './markers.js'
import { hashContent } from './hashing.js'
import { requireRecord } from './lookup.js'

/**
 * @param {object} deps - `{ store, records, syncIndex, snapshotBefore }`.
 * @returns {object} setArchived/invalidateRecord/clearInvalidation/sweepArchive.
 */
export function createLifecycleOps({ store, records, syncIndex, snapshotBefore }) {
  /**
   * Archive or restore one record.
   * @param {string} id - record id.
   * @param {boolean} archived - target state.
   * @param {string} reason - why.
   * @returns {Promise<object>} the record.
   */
  async function setArchived(id, archived, reason) {
    const current = requireRecord(records, id)
    if (current.archived === archived) return current
    snapshotBefore(current, 'archive')
    const now = Date.now()
    const next = {
      ...current,
      archived,
      archivedAt: archived ? now : null,
      archiveReason: archived ? reason : '',
    }
    const saved = await store.persist(next)
    await store.appendArchiveLog({
      at: now,
      memoryId: saved.id,
      action: archived ? 'archive' : 'restore',
      reason: archived ? reason : 'manual restore',
      importance: effectiveScore(saved),
      title: saved.title,
    })
    await store.appendWriteLog({
      at: now,
      action: archived ? 'archive' : 'restore',
      memoryId: saved.id,
      contentHash: saved.contentHash,
      gateStatus: 'committed',
      checks: [],
    })
    syncIndex(saved.id, saved)
    return saved
  }

  /**
   * Mark a record as corrected: it stays searchable but is never injected again.
   * @param {string} id - record id.
   * @param {string} reason - what was wrong.
   * @returns {Promise<object>} the record.
   */
  async function invalidateRecord(id, reason) {
    const current = requireRecord(records, id)
    const existing = invalidationOf(current)
    if (existing) return current
    snapshotBefore(current, 'invalidate')
    const now = Date.now()
    const at = new Date(now).toISOString()
    const content = plainContentOf(current)
    const saved = await store.persist({
      ...current,
      content,
      invalidatedAt: at,
      invalidatedReason: String(reason ?? '').trim().slice(0, 200),
      contentHash: hashContent(content),
      updatedAt: now,
    })
    await store.appendArchiveLog({
      at: now,
      memoryId: saved.id,
      action: 'invalidate',
      reason,
      importance: effectiveScore(saved),
      title: saved.title,
    })
    await store.appendWriteLog({
      at: now,
      action: 'invalidate',
      memoryId: saved.id,
      contentHash: saved.contentHash,
      gateStatus: 'invalidated',
      checks: ['invalidated'],
    })
    syncIndex(saved.id, saved)
    return saved
  }

  /**
   * Clear the invalidation mark, making the record usable again.
   * @param {string} id - record id.
   * @returns {Promise<object>} the record.
   */
  async function clearInvalidation(id) {
    const current = requireRecord(records, id)
    if (!isInvalidated(current)) return current
    snapshotBefore(current, 'reinstate')
    const now = Date.now()
    const content = plainContentOf(current)
    const saved = await store.persist({
      ...current,
      content,
      invalidatedAt: '',
      invalidatedReason: '',
      contentHash: hashContent(content),
      updatedAt: now,
    })
    await store.appendWriteLog({
      at: now,
      action: 'reinstate',
      memoryId: saved.id,
      contentHash: saved.contentHash,
      gateStatus: 'committed',
      checks: ['reinstate'],
    })
    syncIndex(saved.id, saved)
    return saved
  }

  /**
   * Archive every record the archive rule selects.
   * @param {string} reasonPrefix - recorded reason prefix.
   * @returns {Promise<object[]>} the archived records.
   */
  async function sweepArchive(reasonPrefix) {
    const now = Date.now()
    const archived = []
    for (const record of [...records.values()]) {
      if (!shouldAutoArchive(record, now)) continue
      archived.push(await setArchived(
        record.id,
        true,
        `${reasonPrefix}: importance ${effectiveScore(record)} <= 1 and unused for 90 days`,
      ))
    }
    return archived
  }

  return { setArchived, invalidateRecord, clearInvalidation, sweepArchive }
}
