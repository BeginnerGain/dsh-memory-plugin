/**
 * The write path: one serialized queue, and the four ways a record changes.
 *
 * Every durable mutation goes through `serialize`, so two callers never interleave
 * read-modify-write. `mutate` takes a pure updater and applies it to the **latest**
 * in-memory record inside the queue — that is what keeps a slow usage counter from
 * publishing an older record over a newer content edit.
 * @module lib/store-writes
 */

import { TABLE } from './constants.js'
import { messageOf } from './fields.js'
import { digestKeyOf } from './digest.js'

/**
 * @param {object} state - the store's mutable state object.
 * @param {{ ensureReady: Function, poisonUnknownState: Function }} lifecycle - from `lib/store-open.js`.
 * @returns {object} serialize/mutate/persist/remove/removeMany.
 */
export function createStoreWrites(state, { ensureReady, poisonUnknownState }) {
  /**
   * Serialize one durable mutation behind the previous one.
   * @template T
   * @param {() => Promise<T>} operation - operation to run.
   * @returns {Promise<T>} its result.
   */
  function serialize(operation) {
    const run = state.writeChain.then(operation, operation)
    state.writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Apply a patch to the latest in-memory record inside the write queue.
   * Updaters must be synchronous and return a complete record or `undefined` to
   * leave the record unchanged. This prevents stale read-modify-write callers
   * (usage counters, injection counters, relation maintenance) from publishing an
   * older record after a newer content edit.
   * @param {string} id - record id.
   * @param {(current: object) => object | undefined} updater - pure patch function.
   * @returns {Promise<object | undefined>} saved record, or undefined if missing/skipped.
   */
  async function mutate(id, updater) {
    await ensureReady()
    return serialize(async () => {
      if (state.unknownStateError) throw new Error(`memory storage state is unknown; reopen before writing: ${messageOf(state.unknownStateError)}`)
      const current = state.records.get(id)
      if (!current) return undefined
      const next = updater(current)
      if (!next) return current
      if (next.id !== id) throw new Error(`memory: mutate cannot change record id [${id}]`)
      try {
        await state.unit.putRecord(TABLE, id, next)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      if (digestKeyOf(current) !== digestKeyOf(next)) state.digestVersion += 1
      state.records.set(id, next)
      return next
    })
  }

  /**
   * Persist one record, then publish it in memory.
   * @param {object} record - record to persist.
   * @returns {Promise<object>} the persisted record.
   */
  async function persist(record) {
    await ensureReady()
    return serialize(async () => {
      if (state.unknownStateError) throw new Error(`memory storage state is unknown; reopen before writing: ${messageOf(state.unknownStateError)}`)
      const previous = state.records.get(record.id)
      try {
        await state.unit.putRecord(TABLE, record.id, record)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      if (digestKeyOf(previous) !== digestKeyOf(record)) state.digestVersion += 1
      state.records.set(record.id, record)
      return record
    })
  }

  /**
   * Delete one record durably.
   * @param {string} id - record id.
   * @returns {Promise<boolean>} whether a record was removed.
   */
  async function remove(id) {
    await ensureReady()
    return serialize(async () => {
      if (!state.unit) throw new Error('memory storage is unavailable: the store was disposed')
      if (!state.records.has(id)) return false
      try {
        await state.unit.deleteRecord(TABLE, id)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      state.records.delete(id)
      state.digestVersion += 1
      return true
    })
  }

  /**
   * Delete several records in one serialized write.
   * @param {string[]} ids - record ids.
   * @returns {Promise<void>}
   */
  async function removeMany(ids) {
    await ensureReady()
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return
    await serialize(async () => {
      if (!state.unit) throw new Error('memory storage is unavailable: the store was disposed')
      // The JSON per-record contract allows an interrupted delete batch to be
      // partially applied. Publish each successful deletion to memory at the same
      // point, so a rejected batch cannot leave deleted records in the prompt.
      for (const id of uniqueIds) {
        if (!state.records.has(id)) continue
        try {
          await state.unit.deleteRecord(TABLE, id)
        } catch (error) {
          // A per-record delete may have reached disk even when durability
          // confirmation fails. Stop at the first unknown outcome and require a
          // reopen; memory has only been advanced for confirmed deletions.
          poisonUnknownState(error)
          throw error
        }
        state.records.delete(id)
        state.digestVersion += 1
      }
    })
  }

  return { serialize, mutate, persist, remove, removeMany }
}
