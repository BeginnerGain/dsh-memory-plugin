/**
 * Core record write/mutation operations and index synchronization.
 * @module lib/operations
 */

import {
  MAX_IMPORTANCE, DEFAULT_IMPORTANCE, RESIDENT_IMPORTANCE,
  MAX_CONTENT, UNUSED_ARCHIVE_MS, AUTO_MERGE_SIMILARITY, MAX_MERGE_RECORDS,
  SCHEMA_VERSION, EVIDENCE_KINDS, EVIDENCE_CHARS, MIN_EVIDENCE_QUOTE_CHARS,
  MemoryGateError,
} from './constants.js'
import {
  messageOf, normalizeContent, normalizeTitle, normalizeTags, deriveTitle,
  parseImportance, parseExpiresAt, parseLayer, validateLayer, deriveLayer,
  normalizeOrigin, hashContent, latestNumber, createId, findRecordByTitle,
  requireId, requireRecord, textOfContent, quoteOccursInUserMessages,
} from './normalize.js'
import {
  sanitizeSummary, normalizeRelatedIds,
  summaryOf, relatedOf, invalidationOf, plainContentOf, isInvalidated,
  stripAllMarkers,
} from './markers.js'
import {
  effectiveScore, promoteCandidateLayer, capAutomatedLayer, mergeEvidence, countsOf, shouldAutoArchive,
  isResident,
} from './tiers.js'
import {
  overlapScore, checkForgotten, checkWrite, mergeContents, unionTags, choosePrimary,
} from './gates.js'
import { createSnapshot } from './snapshot.js'
import { indexTokenize } from './graph.js'
import { buildRescorePrompt, parseScores, selectToolModel } from './prompts.js'
import { callModel } from './extract.js'
import { stripInjectedDigest } from './admission.js'


/**
 * Create the operations bound to a plugin instance's store, index, and settings.
 * @param {{ ctx: object, store: object, memIndex: object, settings: object, state: object }} deps
 * @returns {object} operation methods.
 */
export function createOperations({ ctx, store, memIndex, settings, state, createSnapshot: snapshotWriter = createSnapshot }) {
  const { records, forgottenTopics } = store

  /**
   * Keep the inverted index in step with a record write, then prove the record
   * is actually reachable.
   */
  function syncIndex(id, record, options = {}) {
    try {
      if (options.remove) memIndex.removeRecord(id)
      else if (record) memIndex.updateRecord(id, record)
      void memIndex.save(records)
      if (options.remove || !record || record.review === 'pending') return { ok: true, verified: true }
      const hasIndexableTerms = (record.tags?.length ?? 0) > 0
        || indexTokenize(`${record.title ?? ''} ${record.content ?? ''}`).size > 0
      if (!hasIndexableTerms) return { ok: true, verified: true }
      const verified = memIndex.ready && memIndex.contains(id)
      if (!verified) {
        console.warn(`[memory] index lost [${id}] after write; triggering full rebuild`)
        memIndex.buildFull(records)
        const recovered = memIndex.contains(id)
        if (!recovered) {
          memIndex.markDegraded('write verification failed even after rebuild')
        }
        void memIndex.saveNow(records).catch(() => {})
        return { ok: true, verified: recovered }
      }
      return { ok: true, verified }
    } catch (error) {
      const message = messageOf(error)
      console.warn('[memory] index update failed:', message)
      memIndex.markDegraded(`update threw: ${message}`)
      return { ok: false, verified: false, error: message }
    }
  }

  function sourceOf(exec) {
    /** @type {{ sessionId?: string, cwd?: string }} */
    const source = {}
    try {
      if (exec?.agent?.id) source.sessionId = String(exec.agent.id)
      const workingDirectory = ctx.get('workingDirectory')
      const cwd = workingDirectory?.get?.(exec?.agent?.session)
      if (typeof cwd === 'string' && cwd.length > 0) source.cwd = cwd
    } catch {
      /* provenance is optional */
    }
    return source
  }

  function snapshotBefore(record, reason) {
    if (!record || !record.id) return
    void store.appendHistory(record.id, {
      at: Date.now(),
      title: record.title,
      content: plainContentOf(record),
      summary: summaryOf(record),
      relatedTo: relatedOf(record),
      tags: Array.isArray(record.tags) ? [...record.tags] : [],
      importance: record.importance,
      reason,
    })
  }

  /**
   * Best-effort evidence for a write: the last thing the user actually typed.
   *
   * DSH folds its own context (system-reminder, injected memory digest, turn
   * timestamps) into the same user message, so the raw last user message is
   * usually harness noise rather than her words — indexing it would quote the
   * scaffolding instead of her. Strip that first (same logic as the admission
   * seed), and skip pure acknowledgements so a record does not end up quoting
   * "好" or "补上".
   * @param {object} exec - tool execution context.
   * @param {string} [forcedKind] - evidence kind to force.
   * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]} evidence.
   */
  function evidenceOf(exec, forcedKind) {
    const sessionId = String(exec?.agent?.id ?? '')
    let quote = ''
    try {
      const messages = exec?.agent?.session?.deriveMessages?.() ?? []
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message?.role !== 'user') continue
        const stripped = stripInjectedDigest(textOfContent(message.content))
        // Card-id leftovers from an injected digest block are not her words either.
        const meaningful = stripped.replace(/\[m-[0-9a-z]{6,}\]/gi, ' ').replace(/[\s\p{P}\p{S}]/gu, '')
        if (meaningful.length < MIN_EVIDENCE_QUOTE_CHARS) continue
        quote = stripped.slice(0, EVIDENCE_CHARS)
        break
      }
    } catch {
      /* evidence is best-effort */
    }
    if (quote.length === 0) return []
    const kind = forcedKind ?? 'user_statement'
    return [{ sessionId, quote, at: Date.now(), kind }]
  }

  /**
   * Evidence supplied by the extraction model, trusted only after the quote is
   * proven to occur verbatim in the session. Models paraphrase by nature; a
   * paraphrase is not evidence, so callers fall back to evidenceOf().
   * @param {object} exec - tool execution context.
   * @param {unknown} rawQuote - model-supplied verbatim quote.
   * @param {string} [forcedKind] - evidence kind to force.
   * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]} evidence, empty when unverifiable.
   */
  function evidenceFromQuote(exec, rawQuote, forcedKind) {
    const raw = typeof rawQuote === 'string' ? rawQuote : ''
    // A model can "quote" the injected reminder just as easily as the user's own
    // words, and that text lives in the same message — strip it first so only a
    // real sentence of hers can qualify as evidence.
    const quote = stripInjectedDigest(raw).slice(0, EVIDENCE_CHARS)
    const meaningful = quote.replace(/\[m-[0-9a-z]{6,}\]/gi, ' ').replace(/[\s\p{P}\p{S}]/gu, '')
    if (meaningful.length < MIN_EVIDENCE_QUOTE_CHARS) return []
    const sessionId = String(exec?.agent?.id ?? '')
    let messages = []
    try {
      messages = exec?.agent?.session?.deriveMessages?.() ?? []
    } catch {
      return []
    }
    if (!quoteOccursInUserMessages(quote, messages)) return []
    return [{ sessionId, quote, at: Date.now(), kind: forcedKind ?? 'user_statement' }]
  }

  /** Prefer the model's verified quote; fall back to picking a message ourselves. */
  function pickEvidence(exec, forcedKind, rawQuote) {
    const fromQuote = evidenceFromQuote(exec, rawQuote, forcedKind)
    return fromQuote.length > 0 ? fromQuote : evidenceOf(exec, forcedKind)
  }

  async function applyBidirectionalLinks(sourceId, targetIds, storeMap, previousRelated = []) {
    const validTargets = [...new Set(targetIds.filter((id) => id !== sourceId && storeMap.has(id)))]
    const validSet = new Set(validTargets)

    for (const oldTargetId of previousRelated) {
      if (oldTargetId === sourceId || validSet.has(oldTargetId)) continue
      try {
        const updated = await store.mutate(oldTargetId, (current) => {
          const existingRelated = relatedOf(current)
          if (!existingRelated.includes(sourceId)) return undefined
          return { ...current, content: plainContentOf(current), relatedTo: existingRelated.filter((id) => id !== sourceId), updatedAt: Date.now() }
        })
        if (updated) syncIndex(oldTargetId, updated)
      } catch (e) { console.warn(`[memory] unlink related target ${oldTargetId} failed:`, messageOf(e)) }
    }

    if (validTargets.length === 0) return

    const sourceUpdate = await store.mutate(sourceId, (current) => {
      const currentRelated = relatedOf(current)
      const changed = currentRelated.length !== validTargets.length
        || currentRelated.some((id, index) => id !== validTargets[index])
      return changed
        ? { ...current, content: plainContentOf(current), relatedTo: validTargets, updatedAt: Date.now() }
        : undefined
    }).catch((e) => {
      console.warn('[memory] persist related source failed:', messageOf(e))
      return undefined
    })
    if (sourceUpdate) syncIndex(sourceId, sourceUpdate)

    for (const targetId of validTargets) {
      try {
        const updated = await store.mutate(targetId, (current) => {
          const existingRelated = relatedOf(current)
          if (existingRelated.includes(sourceId)) return undefined
          return { ...current, content: plainContentOf(current), relatedTo: [...existingRelated, sourceId], updatedAt: Date.now() }
        })
        if (updated) syncIndex(targetId, updated)
      } catch (e) { console.warn(`[memory] persist related target ${targetId} failed:`, messageOf(e)) }
    }
  }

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
          evidence: mergeEvidence([], pickEvidence(exec, forcedKind, args?.evidenceQuote)),
          contentHash: hashContent(content),
          gate: { version: 1, status: 'pending_review', checks: error.checks, committedAt: now },
          review: 'pending',
          conflictWith: existing.id,
          createdAt: now,
          updatedAt: now,
          source: sourceOf(exec),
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
    const evidence = mergeEvidence(existing?.evidence ?? [], pickEvidence(exec, forcedKind, args?.evidenceQuote))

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
          evidence,
          nextImportance,
        ), origin ?? existing.origin),
        evidence,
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
        await applyBidirectionalLinks(saved.id, suppliedRelated, records, previousRelated)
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
        evidence,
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
      evidence,
      contentHash: hashContent(content),
      gate: { version: 1, status: 'committed', checks, committedAt: now },
      review: 'none',
      createdAt: now,
      updatedAt: now,
      source: sourceOf(exec),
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
    const result = await autoMergeAfterSave(saved)
    if (suppliedRelated.length > 0) {
      // An auto-merge unions both records' links. Re-applying only the new
      // record's ids would overwrite that union and leave one-sided links.
      const previousRelated = relatedOf(result)
      const combined = [...new Set([...previousRelated, ...suppliedRelated])]
      await applyBidirectionalLinks(result.id, combined, records, previousRelated)
    }
    const finalResult = records.get(result.id) ?? result
    // A concurrent writer may have merged this id away while the snapshot was
    // being taken. Indexing a record the store no longer holds leaves a ghost
    // entry that masks a real rebuild.
    if (records.has(finalResult.id)) syncIndex(finalResult.id, finalResult)
    return finalResult
  }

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
    const nextEvidence = mergeEvidence(current.evidence, evidenceOf(exec))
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
      await applyBidirectionalLinks(saved.id, updateRelated, records, previousRelated)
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

  async function touchRecords(found) {
    // Read-only means read-only, including the "harmless" usage counters that
    // would otherwise write on every search and get.
    if (settings.readOnly) return
    const now = Date.now()
    for (const record of found) {
      if (!record || record.archived || record.review === 'pending') continue
      try {
        const updated = await store.mutate(record.id, (current) => {
          if (current.archived || current.review === 'pending') return undefined
          return { ...current, useCount: current.useCount + 1, lastUsedAt: now }
        })
        if (updated) syncIndex(updated.id, updated)
      } catch (error) {
        console.warn('[memory] could not record recall:', messageOf(error))
      }
    }
  }

  async function scoreBatch(llm, selection, batch) {
    try {
      const output = await callModel(llm, selection, buildRescorePrompt(batch), 2000, 60000, state)
      return parseScores(output)
    } catch (error) {
      if (batch.length <= 1) throw error
      console.warn('[memory] batch rescore failed, retrying one record at a time:', messageOf(error))
      const scores = []
      for (const record of batch) {
        const output = await callModel(llm, selection, buildRescorePrompt([record]), 1200, 60000, state)
        scores.push(...parseScores(output))
      }
      return scores
    }
  }

  async function rescoreRecords(exec, args) {
    const llm = ctx.get('llm')
    if (!llm) throw new Error('memory: no llm service is available for rescoring')
    const selection = selectToolModel(ctx, exec)
    if (!selection) throw new Error('memory: no model route is available for rescoring')
    const explicitId = typeof args?.id === 'string' && args.id.trim().length > 0
      ? args.id.trim()
      : undefined
    const candidates = explicitId
      ? [requireRecord(records, explicitId)]
      : [...records.values()].filter((record) => args?.all === true || record.scoredAt === 0)
    if (candidates.length === 0) {
      return {
        updated: 0,
        message: 'Every record already has a score; pass "all": true to rescore them again.',
      }
    }
    let updated = 0
    let lastError = ''
    for (let index = 0; index < candidates.length; index += 4) {
      const batch = candidates.slice(index, index + 4)
      try {
        const scores = await scoreBatch(llm, selection, batch)
        const now = Date.now()
        const allowed = new Set(batch.map((record) => record.id))
        for (const item of scores) {
          if (!allowed.has(item.id)) continue
          const record = records.get(item.id)
          if (!record) continue
          // Rescore may re-judge importance but never grants an anchor: that is
          // a deliberate manual decision (see the anchor-confirm gate).
          const nextAnchor = record.anchor === true
          const next = {
            ...record,
            importance: item.importance,
            anchor: nextAnchor,
            layer: deriveLayer({ pinned: record.pinned, anchor: nextAnchor, importance: item.importance }),
            expiresAt: item.expiresAt === undefined ? record.expiresAt : item.expiresAt,
            scoredAt: now,
          }
          const saved = await store.persist(next)
          await store.appendWriteLog({
            at: now,
            action: 'rescore',
            memoryId: saved.id,
            contentHash: saved.contentHash,
            gateStatus: 'committed',
            checks: ['rescore'],
          })
          syncIndex(saved.id, saved)
          updated += 1
        }
      } catch (error) {
        lastError = messageOf(error)
        console.warn('[memory] rescore failed:', lastError)
      }
    }
    const counts = countsOf(records, settings)
    return {
      updated,
      message: `${updated} record(s) rescored${lastError ? `; last error: ${lastError}` : ''}. ${counts.resident} resident, ${counts.normal} normal, ${counts.candidates} candidate(s), ${counts.archived} archived.`,
    }
  }

  return {
    syncIndex,
    saveMemory,
    updateMemory,
    approveRecord,
    rejectRecord,
    setArchived,
    invalidateRecord,
    clearInvalidation,
    sweepArchive,
    mergeRecords,
    autoMergeAfterSave,
    touchRecords,
    rescoreRecords,
  }
}
