/**
 * Cross-session long-term memory.
 *
 * A durable, schema-tolerant record store opened through the storage hub's
 * `json` KV backend, exposed to the model as two tools (`memory` for daily use,
 * `memory_admin` for maintenance) and recalled automatically through a dynamic
 * system-prompt context. The store is global to the profile, so every session
 * and workspace shares it.
 *
 * This file is the composition root and nothing else: it parses settings, builds
 * the store and the surrounding pieces, wires them into the host, and tears them
 * down in a defined order. Each piece has its own module — `lib/bootstrap.js`
 * (startup), `lib/prompt-injection.js` (the block), `lib/turn-loop.js` (session
 * events), `lib/actions.js` (tool routing), `lib/actions-core.js` /
 * `lib/actions-admin.js` (the actions themselves).
 *
 * @module dsh-memory-plugin
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  RESIDENT_IMPORTANCE, SECTION_TEXT, TOOL_DESCRIPTION, ADMIN_TOOL_DESCRIPTION,
} from './lib/constants.js'
import { parseSettings } from './lib/settings.js'
import { messageOf } from './lib/normalize.js'
import { createDebugLog } from './lib/debug-log.js'
import { createInjectionCounter } from './lib/injection-counter.js'
import { createPromptInjection } from './lib/prompt-injection.js'
import { createTurnLoop } from './lib/turn-loop.js'
import { bootstrapStore } from './lib/bootstrap.js'
import { createStore } from './lib/store.js'
import { MemoryIndex } from './lib/search.js'
import { scheduleExtraction } from './lib/extract.js'
import { createSnapshot } from './lib/snapshot.js'
import { TOOL_OUTPUT, buildToolParameters, buildAdminToolParameters } from './lib/tool-schema.js'
import { createOperations } from './lib/operations.js'
import { executeAction } from './lib/actions.js'
import { Faults } from './lib/faults.js'

/** Cordis plugin name. */
export const name = 'memory'

/** Services this plugin needs before it can activate. */
export const inject = ['tools', 'systemPrompt', 'storage']

/**
 * Register the memory tools and prompt contributions.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} [config] - plugin config.
 */
export function apply(ctx, config, dependencies = {}) {
  const snapshotWriter = dependencies.createSnapshot ?? createSnapshot
  const settings = parseSettings(config)

  const store = createStore(ctx, settings)
  const { records } = store
  if (typeof dependencies.onStore === 'function') dependencies.onStore(store)

  const extractTimers = new Set()
  const extractControllers = new Set()
  const extracting = new Set()
  const extractionStats = {
    attempts: 0,
    saved: 0,
    lastCandidates: 0,
    lastRunAt: 0,
    lastError: '',
    lastSeqBySession: {},
    pending: [],
    failures: {},
    timing: { lastMs: 0, maxMs: 0, totalMs: 0, calls: 0 },
    thinkingFallbacks: 0,
    lastRawLength: 0,
    lastParseOk: null,
  }
  /**
   * What is broken right now, in one place. Every entry clears when its work
   * next succeeds, so a lingering key means "still broken", not "broke once".
   */
  const faults = new Faults()
  const state = {
    extractTimers,
    extractControllers,
    extracting,
    extractionStats,
    faults,
    get disposed() { return store.disposed },
  }

  const { debugLog, ring: logRing } = createDebugLog({ readOnly: settings.readOnly })
  // One physical line per event: an embedded newline split this entry in two and
  // broke every line-based count (the same class of bug as the old `seed`).
  debugLog(`loaded from: ${import.meta.url} | RESIDENT_IMPORTANCE=${RESIDENT_IMPORTANCE}`, 'startup')

  const storageBase = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory')
  const memIndex = new MemoryIndex(storageBase, { categories: settings.categories })
  const ops = createOperations({ ctx, store, memIndex, settings, state, createSnapshot: snapshotWriter })

  void bootstrapStore({
    ctx, store, records, memIndex, faults, debugLog, extractionStats, settings, state, ops,
  })

  const counters = createInjectionCounter({
    store,
    onWriteError: (error, record) => {
      debugLog(`injection counter write failed: ${messageOf(error)}`, `inject-write:${record.id}`)
    },
  })

  const turnLoop = createTurnLoop({
    memIndex,
    records,
    settings,
    faults,
    debugLog,
    onCompletedTurn: (session, seq) => {
      if (settings.readOnly) return
      scheduleExtraction(session, store, settings, ctx, state, ops.saveMemory, seq)
    },
  })

  const injection = createPromptInjection({
    store,
    records,
    settings,
    faults,
    debugLog,
    dynamicIds: turnLoop.dynamicIds,
    // Read-only diagnostics. Skipped under `readOnly`, which must not write.
    onShown: settings.readOnly ? undefined : counters.noteShown,
  })

  ctx.effect(() =>
    ctx.systemPrompt.section({ name: 'memory', order: 900, text: SECTION_TEXT }),
  )
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: 'memory',
      order: 900,
      text: injection.text,
    }),
  )

  const toolDeps = { store, memIndex, settings, extractionStats, ops, faults, logRing, createSnapshot: snapshotWriter }

  ctx.effect(() =>
    ctx.tools.register({
      name: 'memory',
      description: TOOL_DESCRIPTION,
      parameters: buildToolParameters(settings.categories),
      output: TOOL_OUTPUT,
      execute(args, exec) {
        return executeAction(args, exec, toolDeps)
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'memory_admin',
      description: ADMIN_TOOL_DESCRIPTION,
      parameters: buildAdminToolParameters(settings.categories),
      output: TOOL_OUTPUT,
      execute(args, exec) {
        return executeAction(args, exec, toolDeps)
      },
    }),
  )

  ctx.on('session/event', turnLoop.handle)

  ctx.effect(() => () => {
    store.disposed = true
    // Before the store closes: counters are diagnostics, but dropping the last
    // window on every reload would make them quietly incomplete. `flush()` is
    // async — await it, or `store.unit` is cleared while its per-record writes
    // are still queued and most of the batch is lost.
    const flushCounters = counters.flush()
    for (const timer of extractTimers) clearTimeout(timer)
    extractTimers.clear()
    for (const controller of extractControllers) controller.abort()
    const flushIndex = memIndex._saveTimer
      ? memIndex.saveNow(records).catch(() => {})
      : Promise.resolve()
    void Promise.allSettled([
      flushCounters,
      flushIndex,
      store.ready.then(() => store.writeChain),
    ]).then(async () => {
      const describeStoreHealth = () => {
        if (store.unknownState) return `memory store state unknown; restart DSH before writing: ${store.unknownState}`
        if (store.recoveryRequired) return `incomplete ${store.recoveryOperation} may be partially applied; writes blocked. Snapshot: ${store.recoverySnapshot}.`
        return ''
      }
      const storeHealth = describeStoreHealth()
      if (storeHealth) faults.set('store', storeHealth)
      else if (counters.pendingCount() === 0) faults.clear('store')
      const pendingCounterWrites = counters.pendingCount()
      if (pendingCounterWrites > 0) {
        faults.set('store', `${pendingCounterWrites} injection counter delta(s) were not durably confirmed before shutdown`)
      }
      const activeUnit = store.unit
      store.unit = undefined
      if (activeUnit) await activeUnit.close().catch((error) => {
        debugLog(`storage close failed: ${messageOf(error)}`)
      })
    })
  })
}
