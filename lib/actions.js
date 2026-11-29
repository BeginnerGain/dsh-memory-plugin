/**
 * Tool action dispatcher for the `memory` and `memory_admin` tools.
 *
 * Kept deliberately thin: it owns the read-only guard, the per-result helpers
 * (`recordView`, `snapshotFor`) and the routing, and then hands the action to
 * one of two grouped modules. The split follows the tool surface, not taste —
 * `CORE_ACTIONS` is what the `memory` tool advertises, `ADMIN_ACTIONS` is what
 * `memory_admin` advertises, so a reader can open the file matching the tool
 * they are debugging.
 * @module lib/actions
 */

import { toView, toPreview } from './tiers.js'
import { messageOf } from './normalize.js'
import { createSnapshot } from './snapshot.js'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { CORE_ACTIONS, ADMIN_ACTIONS } from './tool-schema.js'
import { runCoreAction } from './actions-core.js'
import { runAdminAction } from './actions-admin.js'

const READ_ONLY_MUTATIONS = new Set([
  'save', 'update', 'archive', 'restore', 'invalidate', 'merge',
  'approve', 'reject', 'block', 'unblock', 'sweep', 'rescore',
  'forget', 'rollback', 'bulk',
  // export writes (and prunes) the Markdown mirror — a filesystem write.
  'export',
])

/**
 * Build the per-call context the grouped action modules run against.
 * @param {object} args - tool arguments.
 * @param {object} exec - run context.
 * @param {object} deps - `{ store, memIndex, settings, extractionStats, ops, faults, logRing }`.
 * @returns {object} action context.
 */
function createActionContext(args, exec, deps) {
  const { store, memIndex, settings, extractionStats, ops, faults, logRing, createSnapshot: injectedSnapshot } = deps
  const createSnapshotFn = injectedSnapshot ?? createSnapshot
  const { records, forgottenTopics, archiveLog } = store

  /**
   * How a record is rendered in this result.
   *
   * Multi-result actions (search/list/browse/review/bulk) return the card body
   * by default: a tool result is re-sent on every later step of the turn, so
   * fifty full records would keep tens of thousands of characters around. A
   * caller that really wants the text passes `full: true`, and `get` always
   * returns the whole record.
   *
   * An arrow, not `args?.full ? toView : toPreview`: `map` passes the array
   * index as a second argument, which a positional option would swallow.
   */
  const recordView = (record) => (args?.full === true
    ? toView(record, settings)
    : toPreview(record, { settings }))

  /**
   * Take a whole-store snapshot before an action that can touch many records.
   * @param {string} reason - recorded in the snapshot's meta.
   * @param {{required?: boolean, requireRecords?: boolean}} [options] - require a usable recovery point.
   * @returns {Promise<string|object>} snapshot name, or details when required.
   */
  async function snapshotFor(reason, { required = false, requireRecords = false } = {}) {
    if (settings.snapshotBeforeBulk === false) {
      if (required) throw new Error(`memory: ${reason} requires snapshotBeforeBulk; refusing the multi-record operation without a recovery point`)
      return ''
    }
    try {
      const snap = await createSnapshotFn(reason)
      if (required && (!snap || (requireRecords && snap.tables?.memories <= 0))) {
        throw new Error('snapshot did not capture any target memory records')
      }
      const snapshotTables = { ...snap.tables }
      if (snapshotTables.memories === undefined) snapshotTables.memories = 0
      const result = {
        name: snap.name,
        path: join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory', 'snapshots', snap.name),
        files: snap.files ?? 1,
        tables: snapshotTables,
      }
      return required ? result : snap.name
    } catch (error) {
      console.warn('[memory] snapshot failed:', messageOf(error))
      if (required) throw new Error(`memory: ${reason} snapshot failed; operation not started: ${messageOf(error)}`)
      return ''
    }
  }

  return {
    args,
    exec,
    action: typeof args?.action === 'string' ? args.action : '',
    store,
    records,
    forgottenTopics,
    archiveLog,
    memIndex,
    settings,
    extractionStats,
    ops,
    faults,
    logRing,
    recordView,
    snapshotFor,
  }
}

/**
 * Execute one `memory` tool action.
 * @param {object} args - tool arguments.
 * @param {object} exec - run context.
 * @param {object} deps - `{ store, memIndex, settings, extractionStats, ops, faults, logRing }`.
 * @returns {Promise<object>} tool output matching `OUTPUT_SCHEMA`.
 */
export async function executeAction(args, exec, deps) {
  const { store, settings } = deps
  await store.ensureReady()
  const action = typeof args?.action === 'string' ? args.action : ''
  if (settings.readOnly && READ_ONLY_MUTATIONS.has(action)) {
    throw new Error(`memory: read-only mode; "${action}" is disabled`)
  }
  const ctx = createActionContext(args, exec, deps)
  if (CORE_ACTIONS.includes(action)) return runCoreAction(action, ctx)
  if (ADMIN_ACTIONS.includes(action)) return runAdminAction(action, ctx)
  throw new Error(`memory: unknown action ${JSON.stringify(action)}`)
}
