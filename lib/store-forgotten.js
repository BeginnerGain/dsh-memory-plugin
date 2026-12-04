/**
 * The forgotten-topic blocklist: what may never be stored again, and why.
 *
 * A blocked topic is a promise, not a preference — `forget` adds to it by default,
 * and every write passes through `checkForgotten`. This module owns the durable
 * side (add/remove) and the ordering that makes a block visible in the write log;
 * the gate that refuses the write lives in `lib/gates.js`.
 * @module lib/store-forgotten
 */

import { FORGOTTEN_TABLE } from './constants.js'
import { normalizeTitle } from './fields.js'
import { forgottenTitleKey } from './hashing.js'

/**
 * @param {object} state - the store's mutable state object.
 * @param {{ serialize: Function }} writes - from `lib/store-writes.js`.
 * @param {{ appendWriteLog: Function }} logs - from `lib/store-logs.js`.
 * @returns {{ blockTopic: Function, unblockTopic: Function }} blocklist operations.
 */
export function createStoreForgotten(state, { serialize }, { appendWriteLog }) {
  /**
   * Add one topic to the forgotten list.
   * @param {string} title - topic title.
   * @param {string} reason - why it is blocked.
   * @param {string} [contentHash] - exact content hash to block as well.
   * @param {string} [contentPreview] - leading text kept for near-duplicate detection.
   * @returns {Promise<object>} stored entry.
   */
  async function blockTopic(title, reason, contentHash, contentPreview) {
    const normalized = normalizeTitle(title)
    if (!normalized) throw new Error('memory: a topic title is required to block')
    const key = `f-${forgottenTitleKey(normalized)}`
    const existing = state.forgottenTopics.get(key)
    const now = Date.now()
    const entry = {
      key,
      title: normalized,
      titleKey: forgottenTitleKey(normalized),
      contentHash: contentHash ?? existing?.contentHash ?? '',
      contentPreview: String(contentPreview ?? existing?.contentPreview ?? '').slice(0, 400),
      reason: String(reason ?? 'forgotten').slice(0, 240),
      at: existing?.at ?? now,
      updatedAt: now,
    }
    await serialize(async () => {
      if (!state.unit) throw new Error('memory storage is unavailable: the store was disposed')
      await state.unit.putRecord(FORGOTTEN_TABLE, key, entry)
      state.forgottenTopics.set(key, entry)
    })
    await appendWriteLog({
      at: now,
      action: 'block',
      memoryId: '',
      contentHash: entry.contentHash,
      gateStatus: 'blocked',
      checks: ['forgotten'],
    })
    return entry
  }

  /**
   * Remove one topic from the forgotten list.
   * @param {string} title - topic title.
   * @returns {Promise<boolean>} whether an entry was removed.
   */
  async function unblockTopic(title) {
    const normalized = normalizeTitle(title)
    if (!normalized) throw new Error('memory: a topic title is required to unblock')
    const key = `f-${forgottenTitleKey(normalized)}`
    if (!state.forgottenTopics.has(key)) return false
    await serialize(async () => {
      if (!state.unit) throw new Error('memory storage is unavailable: the store was disposed')
      await state.unit.deleteRecord(FORGOTTEN_TABLE, key)
      state.forgottenTopics.delete(key)
    })
    await appendWriteLog({
      at: Date.now(),
      action: 'unblock',
      memoryId: '',
      contentHash: '',
      gateStatus: 'unblocked',
      checks: ['forgotten'],
    })
    return true
  }

  return { blockTopic, unblockTopic }
}
