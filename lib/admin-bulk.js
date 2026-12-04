/**
 * The `bulk` action: apply one operation to many records.
 *
 * This is the action with the widest blast radius, so it is the most defensive:
 *
 * - It touches at most `BULK_MAX` records; a wider set is refused, not truncated.
 * - It never archives a resident record, and a retag may not strip the tag that
 *   makes a record resident — both are reported as skipped with a reason.
 * - Nothing is applied without `confirm: true`; a call that has both ids/category
 *   and no confirmation returns a preview and changes nothing.
 * @module lib/admin-bulk
 */

import { BULK_MAX } from './constants.js'
import { normalizeTags, normalizeReason, messageOf } from './fields.js'
import { requireRecord } from './lookup.js'
import { isResident, isResidentCategoryTag } from './tier.js'
import { recordsByCategory } from './queries.js'

/**
 * @param {string} action - `bulk`.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output.
 */
export async function runBulkAdmin(action, ctx) {
  const { args, exec, records, settings, ops, recordView, snapshotFor } = ctx

  const operation = typeof args?.operation === 'string' ? args.operation : ''
  const BULK_OPERATIONS = ['archive', 'restore', 'pin', 'unpin', 'retag']
  if (!BULK_OPERATIONS.includes(operation)) {
    throw new Error(`memory: bulk "operation" must be one of ${BULK_OPERATIONS.join('/')}`)
  }
  const explicitIds = Array.isArray(args?.ids)
    ? [...new Set(args.ids.filter((value) => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim()))]
    : []
  const category = typeof args?.category === 'string' ? args.category.trim() : ''
  if (explicitIds.length === 0 && !category) {
    throw new Error('memory: bulk needs "ids" (array) or "category"')
  }
  if (explicitIds.length > 0 && category) {
    throw new Error('memory: pass either "ids" or "category", not both')
  }
  let targets
  if (explicitIds.length > 0) {
    targets = explicitIds.map((id) => requireRecord(records, id))
  } else {
    if (!settings.categories.includes(category)) {
      throw new Error(`memory: unknown category "${category}"; valid categories: ${settings.categories.join(', ')}`)
    }
    const targetStatus = operation === 'restore' ? 'archived' : 'active'
    targets = recordsByCategory(records, category, targetStatus)
  }
  if (targets.length === 0) {
    return {
      action,
      count: 0,
      message: `bulk ${operation}: no matching records.`,
      bulk: { operation, dryRun: false, affected: [], skipped: [], errors: [] },
    }
  }
  if (targets.length > BULK_MAX) {
    throw new Error(`memory: bulk is capped at ${BULK_MAX} records per call; ${targets.length} matched. Narrow the category or split the ids.`)
  }
  const addTags = Array.isArray(args?.tags) ? normalizeTags(args.tags) ?? [] : []
  const removeTags = Array.isArray(args?.removeTags)
    ? args.removeTags.filter((tag) => typeof tag === 'string' && tag.trim().length > 0).map((tag) => tag.trim())
    : []
  if (operation === 'retag' && addTags.length === 0 && removeTags.length === 0) {
    throw new Error('memory: bulk retag needs "tags" (to add) and/or "removeTags" (to remove)')
  }
  const dryRun = args?.dryRun === true
  const reason = normalizeReason(args?.reason) ?? `bulk ${operation}`
  const protectedIds = operation === 'archive'
    ? targets.filter((record) => isResident(record, settings)).map((record) => record.id)
    : []
  const retagGuard = (record) => {
    if (operation !== 'retag') return ''
    if (!isResident(record, settings) || record.layer === 'self') return ''
    const residencyTags = (record.tags ?? []).filter((tag) => isResidentCategoryTag(tag, settings.residentCategories))
    if (residencyTags.length === 0) return ''
    const wouldRemove = removeTags.some((tag) => residencyTags.includes(tag))
    return wouldRemove ? `retag would strip residency tag (${residencyTags.join('/')})` : ''
  }
  const pendingIds = targets
    .filter((record) => record.review === 'pending')
    .map((record) => ({ id: record.id, reason: 'pending review; use approve or reject' }))
  const actionable = targets.filter((record) => {
    if (record.review === 'pending') return false
    if (operation === 'archive' && isResident(record, settings)) return false
    return !retagGuard(record)
  })
  const guardedIds = targets
    .filter((record) => record.review !== 'pending' && retagGuard(record))
    .map((record) => ({ id: record.id, reason: retagGuard(record) }))
  const dryRunList = actionable.map((record) => `[${record.id}] ${record.title}`).join('; ')
  const allSkipped = [
    ...protectedIds.map((id) => ({ id, reason: 'resident, protected from bulk archive' })),
    ...pendingIds,
    ...guardedIds,
  ]
  if (dryRun) {
    return {
      action,
      count: actionable.length,
      message: `dryRun bulk ${operation}: would affect ${actionable.length} record(s)${allSkipped.length > 0 ? `, skip ${allSkipped.length} protected record(s)` : ''}: ${dryRunList}`,
      bulk: { operation, dryRun: true, affected: actionable.map((r) => r.id), skipped: allSkipped, errors: [] },
    }
  }
  if (args?.confirm !== true) {
    return {
      action,
      count: 0,
      message: `bulk ${operation} would affect ${actionable.length} record(s)${allSkipped.length > 0 ? ` and skip ${allSkipped.length} protected record(s)` : ''}: ${dryRunList}. Resend with "confirm": true to apply, or "dryRun": true to preview.`,
    }
  }
  const snapName = await snapshotFor(`bulk ${operation}`)
  const affected = []
  const skipped = allSkipped
  const errors = []
  for (const record of actionable) {
    try {
      if (operation === 'archive') {
        await ops.setArchived(record.id, true, reason)
      } else if (operation === 'restore') {
        await ops.setArchived(record.id, false, '')
      } else if (operation === 'pin' || operation === 'unpin') {
        await ops.updateMemory(records, { id: record.id, pinned: operation === 'pin' }, exec)
      } else if (operation === 'retag') {
        const nextTags = new Set(record.tags ?? [])
        for (const tag of removeTags) nextTags.delete(tag)
        for (const tag of addTags) nextTags.add(tag)
        await ops.updateMemory(records, { id: record.id, tags: [...nextTags] }, exec)
      }
      affected.push(record.id)
    } catch (error) {
      errors.push({ id: record.id, error: messageOf(error) })
    }
  }
  const parts = [
    `applied to ${affected.length} record(s)`,
    skipped.length > 0 ? `skipped ${skipped.length}` : '',
    errors.length > 0 ? `${errors.length} error(s): ${errors.map((e) => `[${e.id}] ${e.error}`).join('; ')}` : '',
  ].filter(Boolean)
  const affectedRecords = affected
    .map((id) => records.get(id))
    .filter(Boolean)
    .slice(0, 20)
  return {
    action,
    count: affected.length,
    message: `bulk ${operation} (${reason}): ${parts.join(', ')}.${snapName ? ` Snapshot taken first: ${snapName}.` : ''}`,
    memories: affectedRecords.map(recordView),
    bulk: { operation, dryRun: false, affected, skipped, errors },
  }
}
