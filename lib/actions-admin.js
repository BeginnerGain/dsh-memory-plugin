/**
 * Router for the twenty `memory_admin` actions.
 *
 * The actions themselves live in five modules grouped by what a mistake costs:
 *
 * - `lib/admin-review.js`      — overlaps, merge, review, approve, reject
 * - `lib/admin-governance.js`  — forget, block, unblock, forgotten, sweep, rescore
 * - `lib/admin-versions.js`    — history, rollback, snapshot
 * - `lib/admin-bulk.js`        — bulk
 * - `lib/admin-diagnostics.js` — graph, stats, debug, audit, export
 *
 * The routing table is `ADMIN_ACTIONS` in `lib/tool-schema.js` — the same list the
 * model-facing schema advertises — so the dispatch cannot drift from the
 * documented surface.
 * @module lib/actions-admin
 */

import { runReviewAdmin } from './admin-review.js'
import { runGovernanceAdmin } from './admin-governance.js'
import { runVersionsAdmin } from './admin-versions.js'
import { runBulkAdmin } from './admin-bulk.js'
import { runDiagnosticsAdmin } from './admin-diagnostics.js'

const REVIEW_ACTIONS = new Set(['overlaps', 'merge', 'review', 'approve', 'reject'])
const GOVERNANCE_ACTIONS = new Set(['forget', 'block', 'unblock', 'forgotten', 'sweep', 'rescore'])
const VERSIONS_ACTIONS = new Set(['history', 'rollback', 'snapshot'])
const BULK_ACTIONS = new Set(['bulk'])
const DIAGNOSTICS_ACTIONS = new Set(['graph', 'stats', 'debug', 'audit', 'export'])

/**
 * Run one `memory_admin` action.
 * @param {string} action - one of `ADMIN_ACTIONS`.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output matching `OUTPUT_SCHEMA`.
 */
export async function runAdminAction(action, ctx) {
  if (REVIEW_ACTIONS.has(action)) return runReviewAdmin(action, ctx)
  if (GOVERNANCE_ACTIONS.has(action)) return runGovernanceAdmin(action, ctx)
  if (VERSIONS_ACTIONS.has(action)) return runVersionsAdmin(action, ctx)
  if (BULK_ACTIONS.has(action)) return runBulkAdmin(action, ctx)
  if (DIAGNOSTICS_ACTIONS.has(action)) return runDiagnosticsAdmin(action, ctx)
  throw new Error(`memory: ${JSON.stringify(action)} is not an admin action`)
}
