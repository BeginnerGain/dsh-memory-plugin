/**
 * Evidence provenance: where a record's content came from, and how strong the
 * claim is.
 *
 * Two decisions ride on this file and are kept deliberately identical:
 * `promoteCandidateLayer` treats `user_statement` / `tool_observation` as solid,
 * and `evidenceBadge` cancels the `[外部]` label on exactly the same pair. If the
 * label and the promotion rule ever disagreed, the prompt would show a card as
 * "outside material" while the tiering treated it as corroborated.
 * @module lib/evidence
 */

import { MAX_EVIDENCE, EVIDENCE_KIND_RANK } from './constants.js'
import { normalizeEvidenceKind } from './fields.js'

/**
 * @param {object} record - record carrying an evidence array.
 * @returns {string} highest-ranked kind, or '' when the record has none.
 */
export function evidenceKindOf(record) {
  const evidence = Array.isArray(record?.evidence) ? record.evidence : []
  let best = ''
  let bestRank = 0
  for (const item of evidence) {
    const kind = normalizeEvidenceKind(item?.kind)
    const rank = EVIDENCE_KIND_RANK[kind] ?? 0
    if (rank > bestRank) {
      bestRank = rank
      best = kind
    }
  }
  return best
}

/**
 * The label a card carries about **where its content came from**, or `''`.
 *
 * Two different claims, one badge — never both, always the strongest true one:
 *
 * - `[外部]` — nothing first-hand stands behind it. The record rests on an
 *   outside document or service and neither the user said it nor a tool of ours
 *   showed it. This is the one place where a fetched README, a pasted error
 *   page or someone else's code can pass for "something she said": once
 *   extracted, the injection renders it exactly like her own words.
 * - `[推断]` — nothing but the assistant's own conclusion.
 *
 * A user statement **or a tool observation** cancels `[外部]`: the record has
 * been corroborated — by her mouth or by our own machine — so it is no longer
 * outside material, and the badge would be a lie. This is the same "solid
 * evidence" bar `promoteCandidateLayer` uses, kept deliberately identical so
 * the label and the promotion rule cannot disagree.
 *
 * Records with no evidence at all (legacy rows) stay unmarked rather than
 * guessed at — the same reasoning as `DEFAULT_EVIDENCE_KIND`.
 * @param {object} record - record carrying an evidence array.
 * @returns {string} badge including its trailing space, or `''`.
 */
export function evidenceBadge(record) {
  const items = Array.isArray(record?.evidence) ? record.evidence : []
  const kinds = new Set(items.map((item) => normalizeEvidenceKind(item?.kind)).filter(Boolean))
  const firstHand = kinds.has('user_statement') || kinds.has('tool_observation')
  if (!firstHand && kinds.has('external_source')) return '[外部] '
  if (evidenceKindOf(record) === 'model_inference') return '[推断] '
  return ''
}

/**
 * @param {Map<string, object>} store - record map.
 * @returns {Record<string, number>} counts per kind plus `none`.
 */
export function evidenceKindCounts(store) {
  const counts = { user_statement: 0, tool_observation: 0, external_source: 0, model_inference: 0, none: 0 }
  for (const record of store.values()) {
    if (record.archived || record.review === 'pending') continue
    const kind = evidenceKindOf(record)
    if (kind in counts) counts[kind] += 1
    else counts.none += 1
  }
  return counts
}

/**
 * Merge new evidence into an existing list, deduplicating quotes.
 * @param {{ sessionId: string, quote: string, at: number, kind?: string }[]} current
 * @param {{ sessionId: string, quote: string, at: number, kind?: string }[]} fresh
 * @returns {{ sessionId: string, quote: string, at: number, kind: string }[]}
 */
export function mergeEvidence(current, fresh) {
  const merged = []
  const seen = new Set()
  for (const item of [...(current ?? []), ...(fresh ?? [])]) {
    if (!item || typeof item !== 'object') continue
    const quote = typeof item.quote === 'string' ? item.quote : ''
    if (quote.length === 0 || seen.has(quote)) continue
    seen.add(quote)
    merged.push({
      sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
      quote,
      at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
      kind: normalizeEvidenceKind(item.kind),
    })
    if (merged.length > MAX_EVIDENCE) merged.shift()
  }
  return merged
}
