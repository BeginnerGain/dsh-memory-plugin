/**
 * Review-queue and merge actions: finding duplicate pairs, merging them, and
 * resolving a write that conflicted with an existing record.
 *
 * These are the actions a mistake is most expensive in, so each one states its
 * guard: `merge` and `approve` need a confirmed snapshot, `overlaps` and `review`
 * only read.
 * @module lib/admin-review
 */

import { OVERLAP_REVIEW_SIMILARITY } from './constants.js'
import { normalizeContent, normalizeTitle, normalizeReason, requireId } from './fields.js'
import { tierOf } from './tier.js'
import { toView } from './record-view.js'
import { findOverlaps } from './gates.js'

/**
 * @param {string} action - overlaps | merge | review | approve | reject.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output.
 */
export async function runReviewAdmin(action, ctx) {
  const { args, records, settings, ops, recordView, snapshotFor } = ctx

  switch (action) {
    case 'overlaps': {
      const pairs = findOverlaps(records, OVERLAP_REVIEW_SIMILARITY, 8)
      return {
        action,
        count: pairs.length,
        message: pairs.length > 0
          ? `Overlapping pairs: ${pairs.map((pair) => `[${pair.left.id}] ${pair.left.title} ≈ [${pair.right.id}] ${pair.right.title} (${pair.score.toFixed(2)})`).join('; ')}. Use "merge" with their ids to combine them.`
          : 'No overlapping records above the review threshold.',
      }
    }

    case 'merge': {
      if (args?.confirm !== true) throw new Error('memory: merge is destructive; pass "confirm": true')
      const ids = Array.isArray(args?.ids)
        ? args.ids.filter((value) => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim())
        : []
      if (ids.length < 2) throw new Error('memory: "ids" must contain at least two record ids to merge')
      const snapshot = await snapshotFor(`merge ${[...new Set(ids)].join(',')}`, { required: true, requireRecords: true })
      const merged = await ops.mergeRecords(ids, {
        keep: typeof args?.keep === 'string' ? args.keep.trim() : undefined,
        title: normalizeTitle(args?.title),
        content: typeof args?.content === 'string' ? normalizeContent(args.content) : undefined,
        reason: normalizeReason(args?.reason) ?? 'manual merge',
        snapshotName: snapshot.name,
      })
      return {
        action,
        count: 1,
        message: `Merged ${ids.length} records into [${merged.id}] "${merged.title}" (importance ${merged.importance}, ${tierOf(merged)}). Snapshot: ${snapshot.path}.`,
        memories: [toView(merged, settings)],
      }
    }

    case 'review': {
      const pending = [...records.values()]
        .filter((record) => record.review === 'pending')
        .sort((left, right) => right.updatedAt - left.updatedAt)
      return {
        action,
        count: pending.length,
        message: pending.length > 0
          ? `${pending.length} pending review: ${pending.map((record) => `[${record.id}] ${record.title}`).join('; ')}. Use "approve" or "reject" with an id.`
          : 'No pending reviews.',
        memories: pending.map(recordView),
      }
    }

    case 'approve': {
      const id = requireId(args?.id)
      const pending = records.get(id)
      if (!pending || pending.review !== 'pending') throw new Error(`memory: [${id}] is not pending review`)
      const snapshot = pending.conflictWith
        ? await snapshotFor(`approve ${id}`, { required: true, requireRecords: true })
        : null
      const record = await ops.approveRecord(id, { snapshotName: snapshot?.name })
      return {
        action,
        count: 1,
        message: `Approved memory [${record.id}] "${record.title}" (${record.layer}).${snapshot ? ` Snapshot: ${snapshot.path}.` : ''}`,
        memories: [toView(record, settings)],
      }
    }

    case 'reject': {
      const id = requireId(args?.id)
      await ops.rejectRecord(id)
      return {
        action,
        count: 1,
        message: `Rejected pending memory [${id}].`,
      }
    }

    default:
      throw new Error(`memory: ${JSON.stringify(action)} is not a review action`)
  }
}
