/**
 * Recovery-point actions for one record: its version history, a rollback to a
 * captured version, and whole-store snapshots.
 *
 * `history` only reads. `rollback` refuses to proceed when the captured content
 * hash no longer matches the file on disk — a version whose bytes changed is not
 * the version that was approved. `snapshot` restore always writes into a NEW
 * directory; it never touches the live store.
 * @module lib/admin-versions
 */

import { clampLimit, requireId, normalizeReason } from './fields.js'
import { hashContent } from './hashing.js'
import { requireRecord } from './lookup.js'
import { toView } from './record-view.js'
import { createSnapshot, listSnapshots, restoreSnapshot } from './snapshot.js'

/**
 * @param {string} action - history | rollback | snapshot.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output.
 */
export async function runVersionsAdmin(action, ctx) {
  const { args, exec, store, records, settings, ops } = ctx

  switch (action) {
    case 'history': {
      const id = requireId(args?.id)
      if (!records.has(id)) throw new Error(`memory: no record with id [${id}]`)
      const limit = clampLimit(args?.limit) || 10
      const versions = await store.getHistory(id, limit)
      const items = versions.map((v) => ({
        at: v.at,
        title: v.title,
        contentPreview: typeof v.content === 'string' ? v.content.slice(0, 100) : '',
        tags: Array.isArray(v.tags) ? v.tags : [],
        importance: v.importance,
        reason: v.reason,
      }))
      return {
        action,
        count: items.length,
        message: items.length > 0
          ? `History for [${id}]: ${items.length} version(s). Use "rollback" with an "at" timestamp to restore.`
          : `No history found for [${id}].`,
        memories: [],
        history: items,
      }
    }

    case 'rollback': {
      if (args?.confirm !== true) throw new Error('memory: rollback is destructive; pass "confirm": true')
      const id = requireId(args?.id)
      const targetAt = typeof args?.at === 'number' ? args.at : undefined
      if (targetAt === undefined) throw new Error('memory: rollback requires an "at" timestamp')
      requireRecord(records, id)
      const versions = await store.getHistory(id, 50)
      const version = versions.find((v) => v.at === targetAt)
      if (!version) throw new Error(`memory: no history entry at timestamp ${targetAt} for [${id}]`)
      if (typeof version.contentHash === 'string' && version.contentHash.length > 0) {
        const actual = hashContent(typeof version.content === 'string' ? version.content : '')
        if (actual !== version.contentHash) {
          throw new Error(`memory: history entry at ${targetAt} is corrupted (content hash mismatch); refusing to roll back`)
        }
      }
      const rolledBack = await ops.updateMemory(records, {
        id,
        title: version.title,
        content: version.content,
        ...(typeof version.summary === 'string' ? { summary: version.summary } : {}),
        ...(Array.isArray(version.relatedTo) ? { relatedTo: version.relatedTo } : {}),
        tags: version.tags,
        importance: version.importance,
        confirm: true,
      }, exec)
      return {
        action,
        count: 1,
        message: `Rolled back [${id}] to version at ${new Date(targetAt).toISOString()} ("${version.title}", reason: ${version.reason}).`,
        memories: [toView(rolledBack, settings)],
      }
    }

    case 'snapshot': {
      if (settings.readOnly && (args?.create === true || typeof args?.target === 'string')) {
        throw new Error(`memory: read-only mode; "${action}" cannot create or restore`)
      }
      // Restore first: it is the only branch that touches the filesystem outside
      // the store, so it must be explicit and confirmed.
      if (typeof args?.id === 'string' && args.id.trim().length > 0 && typeof args?.target === 'string') {
        if (args?.confirm !== true) throw new Error('memory: restore is destructive; pass "confirm": true')
        const restored = await restoreSnapshot(args.id.trim(), args.target)
        const failed = Array.isArray(restored.failed) ? restored.failed : []
        if (restored.restored === 0 && failed.length > 0) {
          throw new Error(`memory: snapshot restore copied nothing: ${failed.map((item) => `${item.table} (${item.error})`).join('; ')}`)
        }
        const failureNote = failed.length > 0
          ? ` ${failed.length} table(s) failed to copy: ${failed.map((item) => `${item.table} (${item.error})`).join('; ')}.`
          : ''
        return {
          action,
          count: restored.restored,
          message: `Restored snapshot ${args.id.trim()} into ${restored.target} (${restored.restored} record file(s)).${failureNote} The live store was not touched.`,
        }
      }
      if (args?.create === true) {
        const snap = await createSnapshot(normalizeReason(args?.reason) ?? 'manual snapshot')
        return {
          action,
          count: 1,
          message: `Snapshot ${snap.name} created (${snap.files} file(s): ${Object.entries(snap.tables).map(([table, count]) => `${table} ${count}`).join(', ')}).`,
        }
      }
      const snaps = await listSnapshots()
      return {
        action,
        count: snaps.length,
        message: snaps.length === 0
          ? 'No snapshots yet. One is taken automatically before sweep / bulk / forget / merge.'
          : `${snaps.length} snapshot(s) (newest first): ${snaps.map((snap) => `${snap.name} · ${snap.at} · ${snap.files} file(s) · ${snap.reason || 'no reason'}`).join(' | ')}. Restore with {action:"snapshot", id:"<name>", target:"<absolute new dir>", confirm:true}.`,
      }
    }

    default:
      throw new Error(`memory: ${JSON.stringify(action)} is not a version action`)
  }
}
