/**
 * The two write actions a daily caller actually uses: `save` and `update`.
 *
 * This is the only path into the store that runs the confidence gates, and the
 * order is the point:
 *
 * 1. Parse and bound every supplied field (a bad value is rejected here, not
 *    stored).
 * 2. Resolve what is being written — an explicit id, an existing title, or a new
 *    record.
 * 3. Run the deterministic gates (`checkForgotten`, `checkWrite`) and the
 *    anchor-confirm gate. A refusal never writes the offending content; the
 *    *pending_review* case writes nothing but a queued conflict copy.
 * 4. Persist, log the write, then repair links and the index.
 *
 * Every refusal is recorded in the write log with its gate status, so "why was
 * this rejected" is answerable without reproducing the call.
 * @module lib/ops-write
 */

import {
  MAX_IMPORTANCE, DEFAULT_IMPORTANCE, RESIDENT_IMPORTANCE, SCHEMA_VERSION,
  EVIDENCE_KINDS, MemoryGateError,
} from './constants.js'
import {
  normalizeContent, normalizeTitle, normalizeTags, deriveTitle, deriveLayer,
  parseImportance, parseExpiresAt, parseLayer, validateLayer, normalizeOrigin, requireId,
} from './fields.js'
import {
  sanitizeSummary, normalizeRelatedIds, summaryOf, relatedOf, invalidationOf,
  plainContentOf, stripAllMarkers,
} from './markers.js'
import { promoteCandidateLayer, capAutomatedLayer, effectiveScore } from './tier.js'
import { mergeEvidence } from './evidence.js'
import { checkForgotten, checkWrite } from './gates.js'
import { hashContent } from './hashing.js'
import { createId, findRecordByTitle, requireRecord } from './lookup.js'

/**
 * @param {object} deps - `{ store, records, forgottenTopics, settings, syncIndex, snapshotBefore, evidence, links, merge }`.
 * @returns {{ saveMemory: Function, updateMemory: Function }} write actions.
 */
export function createWriteOps({
  store, records, forgottenTopics, settings, syncIndex, snapshotBefore, evidence, links, merge,
}) {
  /**
   * Save a memory: update by id or title, or create a new record.
   * @param {object} args - tool arguments.
   * @param {object} exec - tool execution context.
   * @returns {Promise<object>} the saved record.
   */
  async function saveMemory(args, exec) {
    const normalizedInput = normalizeContent(args?.content, { strict: true })
    const rawBody = stripAllMarkers(normalizedInput)
    const content = rawBody.length > 0 ? rawBody : normalizedInput
    const rawSummary = sanitizeSummary(args?.summary)
    const suppliedRelated = normalizeRelatedIds(args?.relatedTo)
    const truncatedFrom = typeof args?.truncatedFrom === 'number' && Number.isFinite(args.truncatedFrom) && args.truncatedFrom > 0
      ? Math.trunc(args.truncatedFrom)
      : 0

    const now = Date.now()
    const explicitId = typeof args?.id === 'string' && args.id.trim().length > 0
      ? args.id.trim()
      : undefined
    const suppliedTitle = normalizeTitle(args?.title)
    const suppliedTags = normalizeTags(args?.tags)
    const pinned = typeof args?.pinned === 'boolean' ? args.pinned : undefined
    const suppliedImportance = parseImportance(args?.importance)
    const anchor = typeof args?.anchor === 'boolean' ? args.anchor : undefined
    const suppliedLayer = parseLayer(args?.layer)
    const expiresAt = parseExpiresAt(args?.expiresAt)
    const origin = normalizeOrigin(args?.origin)
    const forcedKind = EVIDENCE_KINDS.includes(args?.evidenceKind) ? args.evidenceKind : undefined
    const confirm = args?.confirm === true
    // Only the profile-level switch may relax the secret gate. A per-call flag
    // would let the model itself opt out of a gate it is supposed to pass.
    const allowSensitive = settings.allowSensitive === true

    let existing
    if (explicitId) {
      existing = records.get(explicitId)
      if (!existing) throw new Error(`memory: no record with id [${explicitId}]`)
      if (existing.review === 'pending') {
        throw new MemoryGateError(
          'rejected',
          `memory: [${explicitId}] is pending review; use "approve" or "reject" instead of save`,
          ['pending-review'],
        )
      }
    } else if (suppliedTitle) {
      existing = findRecordByTitle(records, suppliedTitle)
    }

    // Anchor is the only unconditional ticket into the resident (self) layer,
    // so granting one must be deliberate: `confirm: true` on the same call.
    // Automated extraction passes `anchor: false` and rescore never grants it,
    // so this gate also keeps the automated paths out of the identity layer.
    if (anchor === true && existing?.anchor !== true && !confirm) {
      void store.appendWriteLog({
        at: now,
        action: existing ? 'update' : 'save',
        memoryId: existing?.id ?? '',
        contentHash: hashContent(content),
        gateStatus: 'rejected',
        checks: ['anchor-confirm'],
      }).catch(() => {})
      throw new MemoryGateError(
        'rejected',
        'memory: anchor 需要 confirm: true —— 只用于关系定义时刻、明确边界或未完成承诺',
        ['anchor-confirm'],
      )
    }

    let checks
    try {
      checkForgotten(suppliedTitle ?? existing?.title ?? deriveTitle(rawBody), content, forgottenTopics)
      checks = checkWrite({ content, title: suppliedTitle, existing, confirm, allowSensitive })
    } catch (error) {
      if (error instanceof MemoryGateError) {
        void store.appendWriteLog({
          at: now,
          action: existing ? 'update' : 'save',
          memoryId: existing?.id ?? '',
          contentHash: hashContent(content),
          gateStatus: error.status,
          checks: error.checks ?? [],
        }).catch(() => {})
      }
      if (error instanceof MemoryGateError && error.status === 'pending_review' && existing && origin !== 'extracted') {
        const title = suppliedTitle ?? deriveTitle(rawBody)
        const importance = suppliedImportance ?? DEFAULT_IMPORTANCE
        const layer = deriveLayer({ pinned: pinned === true, anchor: anchor === true, importance })
        const pending = {
          id: createId(records),
          title,
          content,
          summary: rawSummary,
          relatedTo: suppliedRelated,
          invalidatedAt: '',
          invalidatedReason: '',
          truncatedFrom,
          tags: suppliedTags ?? [],
          pinned: pinned ?? false,
          importance,
          anchor: anchor === true,
          origin: origin ?? 'agent',
          useCount: 0,
          lastUsedAt: null,
          archived: false,
          archivedAt: null,
          archiveReason: '',
          expiresAt: expiresAt === undefined ? null : expiresAt,
          scoredAt: suppliedImportance === undefined ? 0 : now,
          schemaVersion: SCHEMA_VERSION,
          layer,
          evidence: mergeEvidence([], evidence.pickEvidence(exec, forcedKind, args?.evidenceQuote)),
          contentHash: hashContent(content),
          gate: { version: 1, status: 'pending_review', checks: error.checks, committedAt: now },
          review: 'pending',
          conflictWith: existing.id,
          createdAt: now,
          updatedAt: now,
          source: evidence.sourceOf(exec),
        }
        const saved = await store.persist(pending)
        await store.appendWriteLog({
          at: now,
          action: 'pending_review',
          memoryId: saved.id,
          contentHash: saved.contentHash,
          gateStatus: 'pending_review',
          checks: error.checks,
        })
        error.pendingRecord = saved
      }
      throw error
    }
    const nextEvidence = mergeEvidence(existing?.evidence ?? [], evidence.pickEvidence(exec, forcedKind, args?.evidenceQuote))

    if (existing) {
      snapshotBefore(existing, 'save')
      const nextImportance = suppliedImportance ?? existing.importance
      const nextPinned = pinned ?? existing.pinned
      const nextAnchor = anchor ?? existing.anchor
      const resurrected = existing.archived
        && (nextPinned || nextAnchor || nextImportance >= RESIDENT_IMPORTANCE)
      const previousRelated = relatedOf(existing)
      const effectiveSummary = args?.summary === undefined
        ? summaryOf(existing)
        : rawSummary
      const effectiveRelated = suppliedRelated.length > 0 ? suppliedRelated : previousRelated
      const next = {
        ...existing,
        title: suppliedTitle ?? existing.title,
        content,
        summary: effectiveSummary,
        relatedTo: effectiveRelated,
        invalidatedAt: '',
        invalidatedReason: '',
        truncatedFrom: Math.max(existing.truncatedFrom ?? 0, truncatedFrom),
        tags: suppliedTags ?? existing.tags,
        pinned: nextPinned,
        importance: nextImportance,
        anchor: nextAnchor,
        expiresAt: expiresAt === undefined ? existing.expiresAt : expiresAt,
        scoredAt: suppliedImportance === undefined ? existing.scoredAt : now,
        archived: resurrected ? false : existing.archived,
        archivedAt: resurrected ? null : existing.archivedAt,
        archiveReason: resurrected ? '' : existing.archiveReason,
        layer: capAutomatedLayer(promoteCandidateLayer(
          validateLayer(suppliedLayer, { pinned: nextPinned, anchor: nextAnchor, importance: nextImportance }),
          nextEvidence,
          nextImportance,
        ), origin ?? existing.origin),
        evidence: nextEvidence,
        contentHash: hashContent(content),
        schemaVersion: SCHEMA_VERSION,
        gate: { version: 1, status: 'committed', checks, committedAt: now },
        review: 'none',
        updatedAt: now,
      }
      const saved = await store.persist(next)
      await store.appendWriteLog({
        at: now,
        action: 'update',
        memoryId: saved.id,
        contentHash: saved.contentHash,
        gateStatus: 'committed',
        checks,
      })
      if (resurrected) {
        await store.appendArchiveLog({
          at: now,
          memoryId: saved.id,
          action: 'restore',
          reason: 'saved again with resident importance',
          importance: effectiveScore(saved),
          title: saved.title,
        })
      }
      if (suppliedRelated.length > 0) {
        await links.applyBidirectionalLinks(saved.id, suppliedRelated, records, previousRelated)
      }
      const finalSaved = records.get(saved.id) ?? saved
      syncIndex(finalSaved.id, finalSaved)
      return finalSaved
    }

    const title = suppliedTitle ?? deriveTitle(rawBody)
    const importance = suppliedImportance
      ?? (pinned === true || anchor === true ? MAX_IMPORTANCE : DEFAULT_IMPORTANCE)
    const layer = capAutomatedLayer(
      promoteCandidateLayer(
        validateLayer(suppliedLayer, { pinned: pinned === true, anchor: anchor === true, importance }),
        nextEvidence,
        importance,
      ),
      origin,
    )
    const record = {
      id: createId(records),
      title,
      content,
      summary: rawSummary,
      relatedTo: suppliedRelated,
      invalidatedAt: '',
      invalidatedReason: '',
      truncatedFrom,
      tags: suppliedTags ?? [],
      pinned: pinned ?? false,
      importance,
      anchor: anchor === true,
      origin: origin ?? 'agent',
      useCount: 0,
      lastUsedAt: null,
      archived: false,
      archivedAt: null,
      archiveReason: '',
      expiresAt: expiresAt === undefined ? null : expiresAt,
      scoredAt: suppliedImportance === undefined ? 0 : now,
      schemaVersion: SCHEMA_VERSION,
      layer,
      evidence: nextEvidence,
      contentHash: hashContent(content),
      gate: { version: 1, status: 'committed', checks, committedAt: now },
      review: 'none',
      createdAt: now,
      updatedAt: now,
      source: evidence.sourceOf(exec),
    }
    const saved = await store.persist(record)
    await store.appendWriteLog({
      at: now,
      action: 'save',
      memoryId: saved.id,
      contentHash: saved.contentHash,
      gateStatus: 'committed',
      checks,
    })
    const result = await merge.autoMergeAfterSave(saved)
    if (suppliedRelated.length > 0) {
      // An auto-merge unions both records' links. Re-applying only the new
      // record's ids would overwrite that union and leave one-sided links.
      const previousRelated = relatedOf(result)
      const combined = [...new Set([...previousRelated, ...suppliedRelated])]
      await links.applyBidirectionalLinks(result.id, combined, records, previousRelated)
    }
    const finalResult = records.get(result.id) ?? result
    // A concurrent writer may have merged this id away while the snapshot was
    // being taken. Indexing a record the store no longer holds leaves a ghost
    // entry that masks a real rebuild.
    if (records.has(finalResult.id)) syncIndex(finalResult.id, finalResult)
    return finalResult
  }

  /**
   * Edit one existing record.
   * @param {Map<string, object>} storeMap - record map.
   * @param {object} args - tool arguments.
   * @param {object} exec - tool execution context.
   * @returns {Promise<object>} the updated record.
   */
  async function updateMemory(storeMap, args, exec) {
    const id = requireId(args?.id)
    const current = requireRecord(storeMap, id)
    if (current.review === 'pending') {
      throw new MemoryGateError(
        'rejected',
        `memory: [${id}] is pending review; use "approve" or "reject" instead of update`,
        ['pending-review'],
      )
    }
    const previousRelated = relatedOf(current)
    snapshotBefore(current, 'update')
    const now = Date.now()
    const suppliedImportance = parseImportance(args?.importance)
    const anchor = typeof args?.anchor === 'boolean' ? args.anchor : undefined
    const suppliedLayer = parseLayer(args?.layer)
    const expiresAt = parseExpiresAt(args?.expiresAt)
    const pinned = typeof args?.pinned === 'boolean' ? args.pinned : undefined

    const content = args?.content === undefined
      ? plainContentOf(current)
      : stripAllMarkers(normalizeContent(args.content, { strict: true }))
    const invalidated = args?.content !== undefined
      ? null
      : invalidationOf(current)
    const title = normalizeTitle(args?.title) ?? current.title
    if (title.toLowerCase() !== current.title.toLowerCase()) {
      const duplicate = findRecordByTitle(records, title)
      if (duplicate && duplicate.id !== current.id) {
        throw new MemoryGateError(
          'rejected',
          `memory: title "${title}" is already used by [${duplicate.id}]; merge the records or choose another title`,
          ['duplicate-title'],
        )
      }
    }
    const summary = args?.summary === undefined
      ? summaryOf(current)
      : sanitizeSummary(args.summary)
    const updateRelated = Array.isArray(args?.relatedTo)
      ? normalizeRelatedIds(args.relatedTo)
      : undefined
    // Preserve existing relatedTo links when updating content without touching relatedTo
    const effectiveRelated = updateRelated !== undefined ? updateRelated : previousRelated
    const truncatedFrom = current.truncatedFrom ?? 0

    const confirm = args?.confirm === true
    // Only the profile-level switch may relax the secret gate. A per-call flag
    // would let the model itself opt out of a gate it is supposed to pass.
    const allowSensitive = settings.allowSensitive === true
    if (anchor === true && current.anchor !== true && !confirm) {
      void store.appendWriteLog({
        at: now,
        action: 'update',
        memoryId: id,
        contentHash: hashContent(content),
        gateStatus: 'rejected',
        checks: ['anchor-confirm'],
      }).catch(() => {})
      throw new MemoryGateError(
        'rejected',
        'memory: anchor 需要 confirm: true —— 只用于关系定义时刻、明确边界或未完成承诺',
        ['anchor-confirm'],
      )
    }
    let checks
    try {
      checkForgotten(title, content, forgottenTopics)
      checks = checkWrite({ content, title, existing: current, confirm, allowSensitive })
    } catch (error) {
      if (error instanceof MemoryGateError) {
        void store.appendWriteLog({
          at: now,
          action: 'update',
          memoryId: id,
          contentHash: hashContent(content),
          gateStatus: error.status,
          checks: error.checks ?? [],
        }).catch(() => {})
      }
      throw error
    }
    const nextPinned = pinned ?? current.pinned
    const nextAnchor = anchor ?? current.anchor
    const nextImportance = suppliedImportance ?? current.importance
    const nextEvidence = mergeEvidence(current.evidence, evidence.evidenceOf(exec))
    const next = {
      ...current,
      title,
      content,
      summary,
      relatedTo: effectiveRelated,
      invalidatedAt: invalidated?.at ?? '',
      invalidatedReason: invalidated?.reason ?? '',
      truncatedFrom,
      tags: args?.tags === undefined ? current.tags : normalizeTags(args.tags) ?? current.tags,
      pinned: nextPinned,
      importance: nextImportance,
      anchor: nextAnchor,
      expiresAt: expiresAt === undefined ? current.expiresAt : expiresAt,
      scoredAt: suppliedImportance === undefined ? current.scoredAt : now,
      layer: capAutomatedLayer(promoteCandidateLayer(
        validateLayer(suppliedLayer, { pinned: nextPinned, anchor: nextAnchor, importance: nextImportance }),
        nextEvidence,
        nextImportance,
      ), current.origin),
      evidence: nextEvidence,
      contentHash: hashContent(content),
      schemaVersion: SCHEMA_VERSION,
      gate: { version: 1, status: 'committed', checks, committedAt: now },
      review: 'none',
      updatedAt: now,
    }
    const saved = await store.persist(next)
    if (updateRelated !== undefined) {
      await links.applyBidirectionalLinks(saved.id, updateRelated, records, previousRelated)
    }
    const finalSaved = records.get(saved.id) ?? saved
    await store.appendWriteLog({
      at: now,
      action: 'update',
      memoryId: finalSaved.id,
      contentHash: finalSaved.contentHash,
      gateStatus: 'committed',
      checks,
    })
    syncIndex(finalSaved.id, finalSaved)
    return finalSaved
  }

  return { saveMemory, updateMemory }
}
