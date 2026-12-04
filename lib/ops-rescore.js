/**
 * Rescoring: let the model re-judge importance and expiry of stored records.
 *
 * Deliberately narrow. Rescore may change `importance` and `expiresAt`; it may
 * **never** grant an anchor — that is a manual decision behind `confirm: true`.
 * A model that answers "anchor this" is ignored, and the field is forced back to
 * whatever was stored.
 *
 * Batches of four are asked at once; if a batch fails, the records in it are asked
 * one at a time before the whole batch is given up on. A failure is reported in the
 * result, not thrown: rescoring is maintenance, and a partial improvement is still
 * an improvement.
 * @module lib/ops-rescore
 */

import { deriveLayer, messageOf } from './fields.js'
import { countsOf } from './tier.js'
import { buildRescorePrompt, parseScores, selectToolModel } from './prompts.js'
import { callModel } from './model-call.js'
import { requireRecord } from './lookup.js'

/**
 * @param {object} deps - `{ ctx, store, records, settings, state, syncIndex }`.
 * @returns {{ rescoreRecords: Function }} the rescore action.
 */
export function createRescoreOps({ ctx, store, records, settings, state, syncIndex }) {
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

  /**
   * Rescore one record, every never-scored record, or the whole store.
   * @param {object} exec - tool execution context (for the model route).
   * @param {object} args - tool arguments (`id`, `all`).
   * @returns {Promise<{ updated: number, message: string }>} outcome.
   */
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

  return { rescoreRecords }
}
