/**
 * Bidirectional `relatedTo` maintenance.
 *
 * A link is stored on both records, so writing one side is not enough: the other
 * record must be updated too, and links that are no longer in the new list must be
 * removed from it. Every step here is best-effort — a failed unlink logs and moves
 * on — because a dangling link must not fail the save that caused it.
 * @module lib/ops-links
 */

import { messageOf } from './fields.js'
import { relatedOf, plainContentOf } from './markers.js'

/**
 * @param {object} deps - `{ store, records, syncIndex }`.
 * @returns {{ applyBidirectionalLinks: Function }} the link writer.
 */
export function createLinkMaintenance({ store, records, syncIndex }) {
  /**
   * Make `sourceId`'s links exactly `targetIds`, and keep the other end in step.
   * @param {string} sourceId - record being written.
   * @param {string[]} targetIds - ids it should link to.
   * @param {Map<string, object>} storeMap - record map (defaults to the live one).
   * @param {string[]} [previousRelated] - links the source had before.
   * @returns {Promise<void>}
   */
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

  return { applyBidirectionalLinks }
}
