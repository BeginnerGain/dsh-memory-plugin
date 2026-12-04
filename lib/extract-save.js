/**
 * Turning one model candidate into a stored memory.
 *
 * Extraction is a summary, so this path is deliberately tolerant where a manual
 * write is strict: an over-long candidate is truncated (with its original length
 * recorded, so the cut is never invisible), and a malformed `importance` or
 * `expiresAt` is coerced rather than dropping the record. What it will not do is
 * promote: every extracted record is saved as `contextual`, anchored false, and
 * labelled with the provenance kind the extractor claimed.
 * @module lib/extract-save
 */

import { MAX_CONTENT, EXTRACT_EVIDENCE_KINDS } from './constants.js'
import { normalizeContent, normalizeTitle, normalizeTags, deriveTitle } from './fields.js'
import { stripAllMarkers } from './markers.js'

/**
 * Save one extracted candidate, deduplicating by content.
 * @param {object} session - source session.
 * @param {Record<string, unknown>} candidate - parsed model output.
 * @param {object} store - store interface.
 * @param {Function} saveMemoryFn - the saveMemory function.
 * @returns {Promise<boolean>} whether a record was written.
 */
export async function saveExtracted(session, candidate, store, saveMemoryFn) {
  if (typeof candidate?.content !== 'string') return false
  // Extraction is a summary, so an over-long candidate is truncated rather than
  // dropped — but the original length is recorded so a cut is never invisible.
  const rawLength = candidate.content.trim().length
  // Refuse a too-short candidate before normalizing: `normalizeContent` throws on
  // an empty body, and a useless candidate must be skipped, not fail the turn.
  if (rawLength < 8) return false
  const content = normalizeContent(candidate.content)
  if (content.length < 8) return false
  const normalized = content.replace(/\s+/g, ' ').trim()
  for (const record of store.records.values()) {
    if (stripAllMarkers(record.content).replace(/\s+/g, ' ').trim() === normalized) return false
  }
  const title = normalizeTitle(candidate.title) ?? deriveTitle(content)
  const tags = normalizeTags(candidate.tags) ?? []
  // Extraction is a summary of the conversation, so anything the model did not
  // clearly attribute stays an inference. `external_source` is the one extra
  // label the extractor may set: material the user pasted or quoted (a document,
  // a repo README, a web page, someone else's words) sits inside her message but
  // is not something she asserted, and without this label it reaches the prompt
  // dressed as her own statement.
  //
  // `tool_observation` is deliberately NOT accepted here. It counts as *solid*
  // evidence in `promoteCandidateLayer`, so letting the extractor emit it would
  // change which records leave the candidate tier — a promotion decision, not a
  // provenance label, and not one to make by accident behind a prompt edit.
  const evidenceKind = EXTRACT_EVIDENCE_KINDS.includes(candidate.evidence_kind)
    ? candidate.evidence_kind
    : 'model_inference'
  // The model is asked for a verbatim quote; operations.js verifies it against
  // the session and silently falls back to picking a message when it cannot be
  // found, so a bad quote never blocks the save.
  const evidenceQuote = typeof candidate.evidence_quote === 'string' ? candidate.evidence_quote : ''
  // A freshly extracted record is a candidate: searchable, ranked below
  // confirmed knowledge, never resident until evidence promotes it. Records
  // the model marks as anchored or top-importance bypass that gate.
  // Coerce model-supplied importance/expiresAt tolerantly so a minor format
  // slip (e.g. "4" or an unparsable date string) does not drop the whole record.
  let importance
  if (typeof candidate.importance === 'number' && Number.isFinite(candidate.importance)) {
    importance = candidate.importance
  } else if (typeof candidate.importance === 'string' && candidate.importance.trim() !== '') {
    const parsed = Number(candidate.importance)
    if (Number.isFinite(parsed)) importance = parsed
  }
  let expiresAt
  if (candidate.expiresAt === null || candidate.expiresAt === '') {
    expiresAt = null
  } else if (typeof candidate.expiresAt === 'number' && Number.isFinite(candidate.expiresAt)) {
    expiresAt = candidate.expiresAt
  } else if (typeof candidate.expiresAt === 'string') {
    const time = Date.parse(candidate.expiresAt)
    if (!Number.isNaN(time)) expiresAt = time
  }

  // Automated extraction may never grant an anchor or choose the layer itself.
  // The record lands in the candidate tier and can only reach the prompt every
  // turn after a deliberate manual write (with confirmation) promotes it.
  await saveMemoryFn({
    title,
    content,
    ...(rawLength > MAX_CONTENT ? { truncatedFrom: rawLength } : {}),
    tags,
    ...(importance !== undefined ? { importance } : {}),
    anchor: false,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    origin: 'extracted',
    evidenceKind,
    ...(evidenceQuote ? { evidenceQuote } : {}),
    layer: 'contextual',
  }, { agent: { id: session.id, session } })
  return true
}
