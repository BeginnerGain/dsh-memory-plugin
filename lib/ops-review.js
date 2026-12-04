/**
 * The review queue: a write that conflicted with an existing record (same title,
 * very different content) is stored as `pending_review` and waits here.
 *
 * Approving a conflict is a multi-record change — the pending copy is removed and
 * the existing record absorbs it — so it runs inside the same recovery fence as a
 * merge: no confirmed snapshot, no approve. Rejecting only deletes one record and
 * needs no fence, but it is still logged like any other write.
 * @module lib/ops-review
 */

import { SCHEMA_VERSION } from './constants.js'
import { deriveLayer } from './fields.js'
import { plainContentOf, summaryOf, relatedOf } from './markers.js'
import { mergeEvidence } from './evidence.js'
import { unionTags } from './gates.js'
import { requireRecord } from './lookup.js'

/**
 * @param {object} deps - `{ store, records, memIndex, syncIndex }`.
 * @returns {{ approveRecord: Function, rejectRecord: Function }} review actions.
 */
export function createReviewOps({ store, records, memIndex, syncIndex }) {
  /**
   * Approve a pending record, folding it into the record it conflicted with.
   * @param {string} id - pending record id.
   * @param {{ snapshotName?: string }} [options] - confirmed pre-operation snapshot.
   * @returns {Promise<object>} the surviving record.
   */
  async function approveRecord(id, options = {}) {
    const current = requireRecord(records, id)
    if (current.review !== 'pending') throw new Error(`memory: [${id}] is not pending review`)
    const now = Date.now()
    const target = current.conflictWith ? records.get(current.conflictWith) : undefined
    if (target) {
      if (!options.snapshotName) throw new Error('memory: approve requires a confirmed pre-operation snapshot')
      return store.withMultiRecordRecovery('approve', options.snapshotName, async () => {
        await store.remove(id)
        await store.appendHistory(target.id, {
          at: now,
          title: target.title,
          content: plainContentOf(target),
          summary: summaryOf(target),
          relatedTo: relatedOf(target),
          tags: Array.isArray(target.tags) ? [...target.tags] : [],
          importance: target.importance,
          reason: 'approve',
        })
        const nextPinned = target.pinned || current.pinned
        const nextAnchor = target.anchor || current.anchor
        const nextImportance = Math.max(target.importance, current.importance)
        const next = {
          ...target,
          title: current.title,
          content: plainContentOf(current),
          summary: summaryOf(current) || summaryOf(target),
          relatedTo: [...new Set([...relatedOf(target), ...relatedOf(current)])].filter((relId) => relId !== target.id && relId !== id),
          invalidatedAt: '',
          invalidatedReason: '',
          tags: unionTags([target, current]),
          pinned: nextPinned,
          anchor: nextAnchor,
          importance: nextImportance,
          layer: deriveLayer({ pinned: nextPinned, anchor: nextAnchor, importance: nextImportance }),
          evidence: mergeEvidence(target.evidence, current.evidence),
          contentHash: current.contentHash,
          schemaVersion: SCHEMA_VERSION,
          gate: {
            version: 1,
            status: 'committed',
            checks: current.gate?.checks ?? [],
            committedAt: now,
          },
          review: 'none',
          conflictWith: '',
          updatedAt: now,
        }
        const saved = await store.persist(next)
        await store.appendWriteLog({
          at: now,
          action: 'approve',
          memoryId: saved.id,
          contentHash: saved.contentHash,
          gateStatus: 'committed',
          checks: saved.gate.checks,
        })
        memIndex.removeRecord(id)
        syncIndex(saved.id, saved)
        return saved
      })
    }
    const next = {
      ...current,
      review: 'approved',
      gate: {
        ...(current.gate ?? {}),
        version: 1,
        status: 'committed',
        checks: current.gate?.checks ?? [],
        committedAt: now,
      },
      updatedAt: now,
    }
    const saved = await store.persist(next)
    await store.appendWriteLog({
      at: now,
      action: 'approve',
      memoryId: saved.id,
      contentHash: saved.contentHash,
      gateStatus: 'committed',
      checks: saved.gate.checks,
    })
    syncIndex(saved.id, saved)
    return saved
  }

  /**
   * Reject a pending record: it never becomes a memory.
   * @param {string} id - pending record id.
   * @returns {Promise<void>}
   */
  async function rejectRecord(id) {
    const current = requireRecord(records, id)
    if (current.review !== 'pending') throw new Error(`memory: [${id}] is not pending review`)
    await store.remove(id)
    await store.appendWriteLog({
      at: Date.now(),
      action: 'reject',
      memoryId: id,
      contentHash: current.contentHash,
      gateStatus: 'rejected',
      checks: current.gate?.checks ?? [],
    })
    syncIndex(id, null, { remove: true })
  }

  return { approveRecord, rejectRecord }
}
