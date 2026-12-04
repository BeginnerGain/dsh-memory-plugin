/**
 * Merging records: the deliberate `merge` action, and the automatic
 * post-save de-duplication.
 *
 * A merge touches several records at once, so it is the one write path that can
 * leave the store half-changed. Two rules keep that honest:
 *
 * - It refuses to start without a confirmed pre-operation snapshot; a failure
 *   part-way fences the store and names that snapshot, so the next call says
 *   "reconcile first" instead of quietly overwriting.
 * - A deterministic gate refusal (a secret, a blocked topic) throws before
 *   anything is touched and never fences: nothing was half-applied.
 *
 * `autoMergeAfterSave` uses the same path but may never turn a save that already
 * committed into an error — a convenience merge that fails is skipped and logged.
 * @module lib/ops-merge
 */

import {
  MAX_CONTENT, AUTO_MERGE_SIMILARITY, MAX_MERGE_RECORDS, SCHEMA_VERSION, MemoryGateError,
} from './constants.js'
import { normalizeContent, deriveLayer, latestNumber, messageOf } from './fields.js'
import {
  summaryOf, relatedOf, invalidationOf, plainContentOf, isInvalidated, stripAllMarkers,
} from './markers.js'
import { effectiveScore, isResident } from './tier.js'
import { mergeEvidence } from './evidence.js'
import {
  overlapScore, checkForgotten, checkWrite, mergeContents, unionTags, choosePrimary,
} from './gates.js'
import { hashContent } from './hashing.js'
import { requireRecord } from './lookup.js'

/**
 * @param {object} deps - `{ store, records, memIndex, settings, forgottenTopics, syncIndex, snapshotBefore, snapshotWriter }`.
 * @returns {{ mergeRecords: Function, autoMergeAfterSave: Function }} merge operations.
 */
export function createMergeOps({
  store, records, memIndex, settings, forgottenTopics, syncIndex, snapshotBefore, snapshotWriter,
}) {
  /**
   * Merge several records into one, with the recovery fence.
   * @param {string[]} rawIds - ids to merge.
   * @param {{ keep?: string, title?: string, content?: string, reason?: string, snapshotName?: string }} [options] - overrides.
   * @returns {Promise<object>} merged record (with `snapshotName`).
   */
  async function mergeRecords(rawIds, options = {}) {
    const ids = [...new Set(rawIds)].slice(0, MAX_MERGE_RECORDS)
    if (ids.length < 2) throw new Error('memory: merge needs at least two distinct record ids')
    for (const id of ids) requireRecord(records, id)
    if (!options.snapshotName) throw new Error('memory: merge requires a confirmed pre-operation snapshot')
    try {
      const merged = await mergeRecordsApply(ids, options)
      return { ...merged, snapshotName: options.snapshotName }
    } catch (error) {
      // A deterministic gate refusal touches nothing: it must not fence the
      // store as if a multi-record write had been half applied.
      if (error instanceof MemoryGateError) throw error
      store.markRecoveryRequired('merge', options.snapshotName)
      throw new Error(`memory: merge may be partially applied; stop writes and inspect snapshot ${options.snapshotName}. Cause: ${messageOf(error)}`)
    }
  }

  async function mergeRecordsApply(ids, options = {}) {
    const selected = ids.map((id) => requireRecord(records, id))
    for (const rec of selected) snapshotBefore(rec, 'merge')
    const keepId = options.keep && ids.includes(options.keep) ? options.keep : undefined
    const primary = keepId ? records.get(keepId) : choosePrimary(selected)
    const others = selected.filter((record) => record.id !== primary.id)
    // A manual content override is a write like any other: run the same gates
    // before replacing two records with it, including the forgotten list.
    const override = typeof options.content === 'string' ? normalizeContent(options.content, { strict: true }) : ''
    if (override.length > 0) {
      const title = options.title ?? primary.title
      checkForgotten(title, override, forgottenTopics)
      checkWrite({ content: override, title, allowSensitive: settings.allowSensitive === true })
    }
    const mergedSource = options.content
      ? stripAllMarkers(override)
      : mergeContents(primary.content, others.map((record) => record.content))
    // A merge can exceed the limit on its own. Cap it here and keep the length it
    // would have had, so the record says "this was cut" instead of pretending.
    const mergedTruncatedFrom = mergedSource.length > MAX_CONTENT
      ? mergedSource.length
      : Math.max(primary.truncatedFrom ?? 0, ...others.map((record) => record.truncatedFrom ?? 0))
    const mergedBody = mergedSource.length > MAX_CONTENT ? mergedSource.slice(0, MAX_CONTENT) : mergedSource
    const mergedSummary = summaryOf(primary)
    const allInvalidated = selected.every((record) => isInvalidated(record))
    const mergedInvalidated = allInvalidated
      ? (invalidationOf(primary) ?? invalidationOf(others[0]))
      : null
    const mergedRelated = [...new Set(
      selected.flatMap((record) => relatedOf(record)),
    )].filter((relId) => !ids.includes(relId))
    const now = Date.now()
    const allArchived = selected.every((record) => record.archived)
    const allFiniteExpiry = selected.every((record) => typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt))
    const merged = {
      ...primary,
      title: options.title ?? primary.title,
      content: mergedBody,
      summary: mergedSummary,
      relatedTo: mergedRelated,
      invalidatedAt: mergedInvalidated?.at ?? '',
      invalidatedReason: mergedInvalidated?.reason ?? '',
      truncatedFrom: mergedTruncatedFrom,
      tags: unionTags(selected),
      pinned: selected.some((record) => record.pinned),
      importance: Math.max(...selected.map((record) => record.importance)),
      anchor: selected.some((record) => record.anchor),
      origin: primary.origin,
      useCount: selected.reduce((sum, record) => sum + record.useCount, 0),
      lastUsedAt: latestNumber(selected.map((record) => record.lastUsedAt)),
      archived: allArchived,
      archivedAt: allArchived ? latestNumber(selected.map((record) => record.archivedAt)) : null,
      archiveReason: allArchived ? primary.archiveReason : '',
      expiresAt: allFiniteExpiry
        ? Math.max(...selected.map((record) => record.expiresAt))
        : null,
      scoredAt: Math.max(...selected.map((record) => record.scoredAt)),
      createdAt: Math.min(...selected.map((record) => record.createdAt)),
      updatedAt: now,
      source: primary.source ?? selected.find((record) => record.source)?.source,
    }
    merged.layer = deriveLayer(merged)
    merged.evidence = mergeEvidence([], selected.flatMap((record) => record.evidence ?? []))
    merged.contentHash = hashContent(merged.content)
    merged.schemaVersion = SCHEMA_VERSION
    merged.gate = { version: 1, status: 'committed', checks: ['merge'], committedAt: now }
    merged.review = 'none'
    const saved = await store.persist(merged)
    await store.removeMany(others.map((record) => record.id))
    // Repoint any third-party record that linked to a removed record so no dangling links remain.
    const removedIdSet = new Set(others.map((record) => record.id))
    for (const otherRecord of [...records.values()]) {
      if (otherRecord.id === saved.id) continue
      const rel = relatedOf(otherRecord)
      if (!rel.some((relId) => removedIdSet.has(relId))) continue
      const repointed = [...new Set(rel.map((relId) => (removedIdSet.has(relId) ? saved.id : relId)))]
        .filter((relId) => relId !== otherRecord.id)
      const updatedOther = { ...otherRecord, content: plainContentOf(otherRecord), relatedTo: repointed, updatedAt: now }
      await store.persist(updatedOther).catch((e) => console.warn(`[memory] repoint related target ${otherRecord.id} failed:`, messageOf(e)))
      syncIndex(otherRecord.id, records.get(otherRecord.id) ?? updatedOther)
    }
    await store.appendArchiveLog({
      at: now,
      memoryId: saved.id,
      action: 'merge',
      reason: options.reason ?? 'manual merge',
      importance: effectiveScore(saved),
      title: saved.title,
      sources: selected.map((record) => ({
        id: record.id,
        title: record.title,
        content: record.content,
      })),
    })
    await store.appendWriteLog({
      at: now,
      action: 'merge',
      memoryId: saved.id,
      contentHash: saved.contentHash,
      gateStatus: 'committed',
      checks: ['merge'],
    })
    try {
      for (const other of others) memIndex.removeRecord(other.id)
    } catch (e) { console.warn('[memory] index update failed:', messageOf(e)) }
    syncIndex(saved.id, saved)
    return saved
  }

  /**
   * After a successful save, fold a near-duplicate into it when one exists.
   * @param {object} record - the record just saved.
   * @returns {Promise<object>} the surviving record.
   */
  async function autoMergeAfterSave(record) {
    if (!record || record.archived) return record
    const automated = record.origin === 'extracted'
    let best
    for (const other of records.values()) {
      if (other.id === record.id || other.archived || other.review === 'pending') continue
      if (isInvalidated(other)) continue
      // Automated extraction may deduplicate ordinary notes, but it must never
      // append inferred/quoted text to a protected identity or a resident record.
      if (automated && (other.anchor || other.pinned || other.layer === 'self' || isResident(other, settings))) continue
      const score = overlapScore(record, other)
      if (score < AUTO_MERGE_SIMILARITY) continue
      if (!best || score > best.score) best = { other, score }
    }
    if (!best) return record
    // Merging rewrites both records, so it needs the same recovery point the
    // manual action requires. Take one here; if it cannot be taken, skip the
    // merge rather than fail the save — the record has already landed, and an
    // automatic convenience must never turn a committed write into an error.
    if (settings.snapshotBeforeBulk === false) return record
    let snapshotName = ''
    try {
      const snap = await snapshotWriter(`auto-merge ${record.id} with ${best.other.id}`)
      snapshotName = snap?.name ?? ''
    } catch (error) {
      console.warn('[memory] auto-merge skipped, snapshot failed:', messageOf(error))
      return record
    }
    if (!snapshotName) return record
    // The snapshot is an await: another writer may have merged either record
    // away in the meantime. Re-check after it, and let a lost race skip the
    // merge instead of failing a save that has already committed.
    const surviving = () => records.get(record.id) ?? records.get(best.other.id) ?? record
    if (!records.has(record.id) || !records.has(best.other.id)) return surviving()
    const keepProtected = (best.other.anchor || best.other.pinned) && !(record.anchor || record.pinned)
    try {
      return await mergeRecords([record.id, best.other.id], {
        keep: keepProtected ? best.other.id : record.id,
        reason: `auto-merge: overlap ${best.score.toFixed(2)} with "${best.other.title}"`,
        snapshotName,
      })
    } catch (error) {
      // The save has already committed. A convenience merge — including a
      // backend failure part-way through it — must not turn that committed
      // write into an error. If the failure left the store fenced, the next
      // call still reports it through ensureReady() with the snapshot name.
      console.warn('[memory] auto-merge skipped after write failure:', messageOf(error))
      return surviving()
    }
  }

  return { mergeRecords, autoMergeAfterSave }
}
