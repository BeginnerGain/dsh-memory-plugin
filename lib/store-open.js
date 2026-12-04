/**
 * Opening and health of the durable store: the open-and-retry loop, readiness,
 * and the fence that blocks writes after an uncertain outcome.
 *
 * One rule runs through this file: an outcome we cannot prove is not success. A
 * failed `putRecord` may still have reached disk, so the store is fenced
 * (`unknownStateError`) and stays fenced until the process restarts and reopens
 * from durable storage. A multi-record operation that fails part-way gets the same
 * treatment, with the recovery snapshot named so a human can reconcile.
 * @module lib/store-open
 */

import { BACKEND, UNIT, UNIT_VERSION, TABLE, ARCHIVE_LOG_TABLE, WRITE_LOG_TABLE, FORGOTTEN_TABLE } from './constants.js'
import { messageOf } from './fields.js'
import { normalizeStored, normalizeLogEntry, normalizeWriteLogEntry, normalizeForgottenEntry } from './stored.js'

/**
 * @param {object} state - the store's mutable state object (see `lib/store.js`).
 * @returns {object} open/readiness/fencing helpers.
 */
export function createStoreLifecycle(state) {
  /**
   * Open the durable unit, retrying briefly so a backend that registers just
   * after this plugin activates does not fail the whole store.
   * @returns {Promise<void>}
   */
  async function openStore() {
    let lastError
    for (let attempt = 0; attempt < 60 && !state.disposed; attempt++) {
      try {
        const backend = state.ctx.storage.backend.get(BACKEND)
        const kv = backend.kv
        if (!kv) throw new Error(`storage backend "${BACKEND}" exposes no kv facet`)
        const opened = await kv.open({
          name: UNIT,
          version: UNIT_VERSION,
          tables: [TABLE, ARCHIVE_LOG_TABLE, WRITE_LOG_TABLE, FORGOTTEN_TABLE],
          hasGlobal: false,
          layout: 'per-record',
        })
        if (state.disposed) {
          await opened.close()
          return
        }
        const loaded = await opened.loadAll()
        state.unit = opened
        for (const [key, raw] of Object.entries(loaded.tables?.[TABLE] ?? {})) {
          const record = normalizeStored(key, raw)
          if (record) state.records.set(key, record)
          else console.warn(`[memory] skipped invalid stored record: ${key}`)
        }
        for (const [key, raw] of Object.entries(loaded.tables?.[ARCHIVE_LOG_TABLE] ?? {})) {
          const entry = normalizeLogEntry(key, raw)
          if (entry) state.archiveLog.set(key, entry)
        }
        const loadedWriteLog = Object.entries(loaded.tables?.[WRITE_LOG_TABLE] ?? {})
          .map(([key, raw]) => normalizeWriteLogEntry(key, raw))
          .filter((entry) => entry !== undefined)
          .sort((left, right) => left.at - right.at)
        state.writeLog.push(...loadedWriteLog)
        state.writeHead = state.writeLog.length > 0 ? state.writeLog[state.writeLog.length - 1].hash : ''
        state.lastWriteAt = state.writeLog.length > 0 ? state.writeLog[state.writeLog.length - 1].at : 0
        for (const [key, raw] of Object.entries(loaded.tables?.[FORGOTTEN_TABLE] ?? {})) {
          const entry = normalizeForgottenEntry(key, raw)
          if (entry) state.forgottenTopics.set(key, entry)
        }
        state.unknownStateError = undefined
        state.storeError = undefined
        return
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    state.storeError = lastError ?? new Error('memory store did not open')
    console.warn('[memory] store unavailable:', state.storeError)
  }

  /**
   * Wait for the store and fail loudly when it never opened.
   * @returns {Promise<void>}
   */
  async function ensureReady() {
    await state.ready
    if (state.storeError) throw new Error(`memory storage is unavailable: ${messageOf(state.storeError)}`)
    if (state.unknownStateError) {
      // A half-applied multi-record operation poisons the store and also leaves
      // a recovery snapshot. Keep both facts in one message: "restart" alone
      // hides what to reconcile before trusting the data again.
      const snapshotNote = state.recoveryRequired && state.recoverySnapshot
        ? `; recovery snapshot: ${state.recoverySnapshot}`
        : ''
      throw new Error(`memory storage state is unknown; restart DSH to reopen from durable storage: ${messageOf(state.unknownStateError)}${snapshotNote}`)
    }
    if (state.recoveryRequired) {
      throw new Error(`memory storage has incomplete ${state.recoveryOperation} operation; inspect/reconcile snapshot ${state.recoverySnapshot} before writing`)
    }
    if (!state.unit) throw new Error('memory storage is unavailable: the store was disposed')
  }

  function poisonUnknownState(error) {
    state.unknownStateError = error instanceof Error ? error : new Error(String(error))
    console.error('[memory] durable state is unknown; writes are blocked until restart:', messageOf(state.unknownStateError))
  }

  function markRecoveryRequired(operation, snapshotName) {
    state.recoveryRequired = true
    state.recoveryOperation = operation
    state.recoverySnapshot = snapshotName
    console.error(`[memory] ${operation} may be partially applied; writes blocked; snapshot=${snapshotName}`)
  }

  async function withMultiRecordRecovery(operation, snapshotName, callback) {
    await ensureReady()
    if (!snapshotName) throw new Error(`memory: ${operation} requires a confirmed pre-operation snapshot`)
    if (state.recoveryRequired) throw new Error(`memory: ${state.recoveryOperation} already requires recovery`)
    try {
      const result = await callback()
      if (state.unknownStateError) throw new Error(`memory storage state is unknown: ${messageOf(state.unknownStateError)}`)
      return result
    } catch (error) {
      markRecoveryRequired(operation, snapshotName)
      throw new Error(`memory: ${operation} may be partially applied; writes blocked. Reconcile snapshot ${snapshotName}; cause: ${messageOf(error)}`)
    }
  }

  return { openStore, ensureReady, poisonUnknownState, markRecoveryRequired, withMultiRecordRecovery }
}
