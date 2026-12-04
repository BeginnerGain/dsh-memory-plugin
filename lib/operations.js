/**
 * Record operations composition root: wires the write path, the review queue, the
 * lifecycle transitions, merging, linking, usage counting, and rescoring into the
 * one `ops` object the action modules call.
 *
 * The split follows the question each caller asks:
 *
 * - `lib/ops-write.js`     — save / update (gates, evidence, links, auto-merge)
 * - `lib/ops-review.js`    — approve / reject a pending conflict
 * - `lib/ops-lifecycle.js` — archive / invalidate / reinstate / sweep
 * - `lib/ops-merge.js`     — merge, and the post-save de-duplication
 * - `lib/ops-links.js`     — bidirectional `relatedTo` maintenance
 * - `lib/ops-usage.js`     — `useCount` / `lastUsedAt`
 * - `lib/ops-rescore.js`   — model re-judgement of importance
 * - `lib/ops-evidence.js`  — where a write's evidence comes from
 * - `lib/ops-history.js`   — the per-record version snapshot before a write
 * - `lib/ops-index.js`     — keeping the inverted index honest
 *
 * Everything shares one store instance; the wiring order is the dependency order
 * (index → history → evidence → links → merge → write), and nothing here keeps
 * state of its own.
 * @module lib/operations
 */

import { createSnapshot } from './snapshot.js'
import { createIndexSync } from './ops-index.js'
import { createRecordHistory } from './ops-history.js'
import { createEvidenceTools } from './ops-evidence.js'
import { createLinkMaintenance } from './ops-links.js'
import { createMergeOps } from './ops-merge.js'
import { createWriteOps } from './ops-write.js'
import { createReviewOps } from './ops-review.js'
import { createLifecycleOps } from './ops-lifecycle.js'
import { createUsageOps } from './ops-usage.js'
import { createRescoreOps } from './ops-rescore.js'

/**
 * Create the operations bound to a plugin instance's store, index, and settings.
 * @param {{ ctx: object, store: object, memIndex: object, settings: object, state: object }} deps
 * @returns {object} operation methods.
 */
export function createOperations({ ctx, store, memIndex, settings, state, createSnapshot: snapshotWriter = createSnapshot }) {
  const { records, forgottenTopics } = store

  const { syncIndex } = createIndexSync({ records, memIndex })
  const { snapshotBefore } = createRecordHistory({ store })
  const evidence = createEvidenceTools({ ctx })
  const links = createLinkMaintenance({ store, records, syncIndex })
  const merge = createMergeOps({
    store, records, memIndex, settings, forgottenTopics, syncIndex, snapshotBefore, snapshotWriter,
  })
  const write = createWriteOps({
    store, records, forgottenTopics, settings, syncIndex, snapshotBefore, evidence, links, merge,
  })
  const review = createReviewOps({ store, records, memIndex, syncIndex })
  const lifecycle = createLifecycleOps({ store, records, syncIndex, snapshotBefore })
  const usage = createUsageOps({ store, settings, syncIndex })
  const rescore = createRescoreOps({ ctx, store, records, settings, state, syncIndex })

  return {
    syncIndex,
    saveMemory: write.saveMemory,
    updateMemory: write.updateMemory,
    approveRecord: review.approveRecord,
    rejectRecord: review.rejectRecord,
    setArchived: lifecycle.setArchived,
    invalidateRecord: lifecycle.invalidateRecord,
    clearInvalidation: lifecycle.clearInvalidation,
    sweepArchive: lifecycle.sweepArchive,
    mergeRecords: merge.mergeRecords,
    autoMergeAfterSave: merge.autoMergeAfterSave,
    touchRecords: usage.touchRecords,
    rescoreRecords: rescore.rescoreRecords,
  }
}
