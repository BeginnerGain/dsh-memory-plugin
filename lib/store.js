/**
 * Storage layer composition root: builds the durable unit, the serialized write
 * queue, the two logs, per-record history, the forgotten blocklist, and the
 * Markdown mirror, and exposes them as one store interface.
 *
 * The pieces live next door because each answers a different question:
 *
 * - `lib/store-open.js`      — open/retry, readiness, and the unknown-state fence
 * - `lib/store-writes.js`    — the serialized queue and the four mutations
 * - `lib/store-logs.js`      — write log, archive log, baseline, chain audit
 * - `lib/store-history.js`   — per-record version files
 * - `lib/store-forgotten.js` — the blocklist entries
 * - `lib/store-export.js`    — the Markdown mirror
 *
 * `digestVersion` lives here because it is the one counter all writes must bump:
 * keeping it on the single funnel (`persist` / `remove` / `removeMany`) is easier
 * to keep honest than thirty call sites, and a missed bump would leave the prompt
 * block silently stale.
 * @module lib/store
 */

import { createStoreLifecycle } from './store-open.js'
import { createStoreWrites } from './store-writes.js'
import { createStoreLogs } from './store-logs.js'
import { createStoreHistory } from './store-history.js'
import { createStoreForgotten } from './store-forgotten.js'
import { createMarkdownExport } from './store-export.js'
import { messageOf } from './fields.js'

/**
 * Create the memory store.
 * @param {object} ctx - Cordis plugin context (needs ctx.storage).
 * @param {object} settings - plugin settings (needs settings.auditLogLimit).
 * @returns {object} store interface.
 */
export function createStore(ctx, settings) {
  /**
   * One mutable object shared by the store's modules. Sub-modules never keep a
   * second copy of `unit` / `writeChain`: a stale copy is exactly how a store
   * ends up writing after it was disposed, or serializing behind a dead chain.
   */
  const state = {
    ctx,
    settings,
    /** @type {Map<string, object>} */
    records: new Map(),
    /** @type {Map<string, object>} */
    archiveLog: new Map(),
    /** @type {Map<string, object>} */
    forgottenTopics: new Map(),
    /** @type {object[]} */
    writeLog: [],
    /** @type {object | undefined} */
    unit: undefined,
    disposed: false,
    /** @type {unknown} */
    storeError: undefined,
    /** @type {Promise<void>} */
    writeChain: Promise.resolve(),
    /** @type {unknown} */
    unknownStateError: undefined,
    recoveryRequired: false,
    recoveryOperation: '',
    recoverySnapshot: '',
    digestVersion: 0,
    writeHead: '',
    lastWriteAt: 0,
    lastHistoryAt: 0,
    /** @type {Promise<void>} */
    historyChain: Promise.resolve(),
    /** @type {Promise<void> | undefined} */
    ready: undefined,
  }

  const lifecycle = createStoreLifecycle(state)
  const writes = createStoreWrites(state, lifecycle)
  const logs = createStoreLogs(state, writes, lifecycle)
  const history = createStoreHistory(state)
  const forgotten = createStoreForgotten(state, writes, logs)
  const exportMarkdown = createMarkdownExport(state.records)

  // Start opening the store
  state.ready = lifecycle.openStore()

  return {
    /** @type {Map<string, object>} */
    records: state.records,
    /** @type {object[]} */
    writeLog: state.writeLog,
    /** @type {Map<string, object>} */
    archiveLog: state.archiveLog,
    /** @type {Map<string, object>} */
    forgottenTopics: state.forgottenTopics,
    /** @type {Promise<void>} */
    ready: state.ready,

    /** Bumped on every write that can change the prompt block (see `digestVersion`). */
    get digestVersion() { return state.digestVersion },

    get disposed() { return state.disposed },
    set disposed(value) { state.disposed = value },

    get unit() { return state.unit },
    set unit(value) { state.unit = value },

    /** Why the store never opened, or '' while it is usable. */
    get error() { return state.storeError ? messageOf(state.storeError) : '' },

    get writeChain() { return state.writeChain },

    get recoveryRequired() { return state.recoveryRequired },
    get recoveryOperation() { return state.recoveryOperation },
    get recoverySnapshot() { return state.recoverySnapshot },
    get unknownState() { return state.unknownStateError ? messageOf(state.unknownStateError) : '' },
    markRecoveryRequired: lifecycle.markRecoveryRequired,
    withMultiRecordRecovery: lifecycle.withMultiRecordRecovery,
    persist: writes.persist,
    mutate: writes.mutate,
    remove: writes.remove,
    removeMany: writes.removeMany,
    ensureReady: lifecycle.ensureReady,
    ensureBaseline: logs.ensureBaseline,
    appendWriteLog: logs.appendWriteLog,
    appendArchiveLog: logs.appendArchiveLog,
    auditChain: logs.auditChain,
    exportMarkdown,
    serialize: writes.serialize,
    blockTopic: forgotten.blockTopic,
    unblockTopic: forgotten.unblockTopic,
    appendHistory: history.appendHistory,
    flushHistory: history.flushHistory,
    getHistory: history.getHistory,
  }
}
