/**
 * Storage layer — CRUD, persistence, write-log, archive-log, forgotten topics.
 * Exports a createStore factory that captures ctx and settings.
 * @module lib/store
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  UNIT, TABLE, ARCHIVE_LOG_TABLE, WRITE_LOG_TABLE, FORGOTTEN_TABLE,
  UNIT_VERSION, BACKEND,
  MAX_TITLE, MAX_ARCHIVE_LOG, MAX_MERGE_RECORDS,
  MAX_HISTORY_PER_RECORD,
} from './constants.js'
import {
  messageOf, writeHash, computeStoreHash,
  normalizeStored, normalizeLogEntry, normalizeWriteLogEntry, normalizeForgottenEntry,
  normalizeTitle, forgottenTitleKey, effectiveScore, hashContent, digestKeyOf,
} from './utils.js'

/**
 * Create the memory store.
 * @param {object} ctx - Cordis plugin context (needs ctx.storage).
 * @param {object} settings - plugin settings (needs settings.auditLogLimit).
 * @returns {object} store interface.
 */
export function createStore(ctx, settings) {
  /** @type {Map<string, object>} */
  const records = new Map()
  /** @type {object | undefined} */
  let unit
  let disposed = false
  let storeError
  let writeChain = Promise.resolve()
  let unknownStateError
  let recoveryRequired = false
  let recoveryOperation = ''
  let recoverySnapshot = ''
  /**
   * Monotonic counter bumped whenever a write can change the injected digest.
   *
   * The prompt block is rebuilt only when this changes, so a request that does
   * not write anything reuses the previous block instead of filtering, sorting
   * and packing the whole store again. Everything that persists goes through
   * `persist`, `remove` or `removeMany`, which is why the counter lives here
   * rather than in each action: a missed bump would leave the block silently
   * stale, and one funnel is easier to keep honest than thirty call sites.
   */
  let digestVersion = 0
  /** @type {Map<string, object>} */
  const archiveLog = new Map()
  /** @type {Map<string, object>} */
  const forgottenTopics = new Map()
  /** @type {object[]} */
  const writeLog = []
  let writeHead = ''
  let lastWriteAt = 0
  let lastHistoryAt = 0

  /**
   * Open the durable unit, retrying briefly so a backend that registers just
   * after this plugin activates does not fail the whole store.
   * @returns {Promise<void>}
   */
  async function openStore() {
    let lastError
    for (let attempt = 0; attempt < 60 && !disposed; attempt++) {
      try {
        const backend = ctx.storage.backend.get(BACKEND)
        const kv = backend.kv
        if (!kv) throw new Error(`storage backend "${BACKEND}" exposes no kv facet`)
        const opened = await kv.open({
          name: UNIT,
          version: UNIT_VERSION,
          tables: [TABLE, ARCHIVE_LOG_TABLE, WRITE_LOG_TABLE, FORGOTTEN_TABLE],
          hasGlobal: false,
          layout: 'per-record',
        })
        if (disposed) {
          await opened.close()
          return
        }
        const loaded = await opened.loadAll()
        unit = opened
        for (const [key, raw] of Object.entries(loaded.tables?.[TABLE] ?? {})) {
          const record = normalizeStored(key, raw)
          if (record) records.set(key, record)
          else console.warn(`[memory] skipped invalid stored record: ${key}`)
        }
        for (const [key, raw] of Object.entries(loaded.tables?.[ARCHIVE_LOG_TABLE] ?? {})) {
          const entry = normalizeLogEntry(key, raw)
          if (entry) archiveLog.set(key, entry)
        }
        const loadedWriteLog = Object.entries(loaded.tables?.[WRITE_LOG_TABLE] ?? {})
          .map(([key, raw]) => normalizeWriteLogEntry(key, raw))
          .filter((entry) => entry !== undefined)
          .sort((left, right) => left.at - right.at)
        writeLog.push(...loadedWriteLog)
        writeHead = writeLog.length > 0 ? writeLog[writeLog.length - 1].hash : ''
        lastWriteAt = writeLog.length > 0 ? writeLog[writeLog.length - 1].at : 0
        for (const [key, raw] of Object.entries(loaded.tables?.[FORGOTTEN_TABLE] ?? {})) {
          const entry = normalizeForgottenEntry(key, raw)
          if (entry) forgottenTopics.set(key, entry)
        }
        unknownStateError = undefined
        storeError = undefined
        return
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    storeError = lastError ?? new Error('memory store did not open')
    console.warn('[memory] store unavailable:', storeError)
  }

  /**
   * Wait for the store and fail loudly when it never opened.
   * @returns {Promise<void>}
   */
  async function ensureReady() {
    await ready
    if (storeError) throw new Error(`memory storage is unavailable: ${messageOf(storeError)}`)
    if (unknownStateError) {
      // A half-applied multi-record operation poisons the store and also leaves
      // a recovery snapshot. Keep both facts in one message: "restart" alone
      // hides what to reconcile before trusting the data again.
      const snapshotNote = recoveryRequired && recoverySnapshot
        ? `; recovery snapshot: ${recoverySnapshot}`
        : ''
      throw new Error(`memory storage state is unknown; restart DSH to reopen from durable storage: ${messageOf(unknownStateError)}${snapshotNote}`)
    }
    if (recoveryRequired) {
      throw new Error(`memory storage has incomplete ${recoveryOperation} operation; inspect/reconcile snapshot ${recoverySnapshot} before writing`)
    }
    if (!unit) throw new Error('memory storage is unavailable: the store was disposed')
  }

  function poisonUnknownState(error) {
    unknownStateError = error instanceof Error ? error : new Error(String(error))
    console.error('[memory] durable state is unknown; writes are blocked until restart:', messageOf(unknownStateError))
  }

  function markRecoveryRequired(operation, snapshotName) {
    recoveryRequired = true
    recoveryOperation = operation
    recoverySnapshot = snapshotName
    console.error(`[memory] ${operation} may be partially applied; writes blocked; snapshot=${snapshotName}`)
  }

  async function withMultiRecordRecovery(operation, snapshotName, callback) {
    await ensureReady()
    if (!snapshotName) throw new Error(`memory: ${operation} requires a confirmed pre-operation snapshot`)
    if (recoveryRequired) throw new Error(`memory: ${recoveryOperation} already requires recovery`)
    try {
      const result = await callback()
      if (unknownStateError) throw new Error(`memory storage state is unknown: ${messageOf(unknownStateError)}`)
      return result
    } catch (error) {
      markRecoveryRequired(operation, snapshotName)
      throw new Error(`memory: ${operation} may be partially applied; writes blocked. Reconcile snapshot ${snapshotName}; cause: ${messageOf(error)}`)
    }
  }




  /**
   * Write one baseline entry for pre-existing records when the write log is empty.
   * @returns {Promise<void>}
   */
  async function ensureBaseline() {
    await ready
    if (disposed || storeError || writeLog.length > 0) return
    await appendWriteLog({
      at: Date.now(),
      action: 'baseline',
      memoryId: '',
      contentHash: computeStoreHash(records),
      gateStatus: 'baseline',
      checks: [`records:${records.size}`],
    })
  }

  /**
   * Append one hash-chained write-log entry.
   * @param {{ at?: number, action: string, memoryId?: string, contentHash?: string, gateStatus?: string, checks?: string[] }} entry - entry fields.
   * @returns {Promise<object>} the stored entry.
   */
  async function appendWriteLog(entry) {
    return serialize(async () => {
      const at = Math.max(entry.at ?? Date.now(), lastWriteAt + 1)
      lastWriteAt = at
      const record = {
        at,
        action: entry.action,
        memoryId: entry.memoryId ?? '',
        contentHash: entry.contentHash ?? '',
        gateStatus: entry.gateStatus ?? '',
        checks: Array.isArray(entry.checks) ? entry.checks.slice(0, 20).map(String) : [],
        prevHash: writeHead,
      }
      record.hash = writeHash(record)
      if (!unit) return record
      const key = `w-${record.at}-${randomUUID().slice(0, 6)}`
      try {
        await unit.putRecord(WRITE_LOG_TABLE, key, record)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      writeLog.push({ ...record, key })
      writeHead = record.hash
      while (writeLog.length > settings.auditLogLimit) {
        const oldest = writeLog.shift()
        if (!oldest) break
        await unit.deleteRecord(WRITE_LOG_TABLE, oldest.key)
      }
      return record
    })
  }

  /**
   * Append one archive-log entry and trim the log.
   * @param {object} entry - entry to append.
   * @returns {Promise<void>}
   */
  async function appendArchiveLog(entry) {
    const clean = {
      at: entry.at,
      memoryId: String(entry.memoryId),
      action: entry.action,
      reason: String(entry.reason ?? '').slice(0, 240),
      importance: Number(entry.importance ?? 0),
      title: String(entry.title ?? '').slice(0, MAX_TITLE),
      sources: Array.isArray(entry.sources)
        ? entry.sources.slice(0, MAX_MERGE_RECORDS).map((source) => ({
          id: String(source?.id ?? ''),
          title: String(source?.title ?? '').slice(0, MAX_TITLE),
          content: String(source?.content ?? '').slice(0, 500),
        })).filter((source) => source.id.length > 0)
        : [],
    }
    const key = `l-${clean.at}-${clean.memoryId}-${randomUUID().slice(0, 4)}`
    await serialize(async () => {
      if (!unit) throw new Error('memory storage is unavailable: the store was disposed')
      try {
        await unit.putRecord(ARCHIVE_LOG_TABLE, key, clean)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      archiveLog.set(key, clean)
      while (archiveLog.size > MAX_ARCHIVE_LOG) {
        const oldest = [...archiveLog.entries()].sort((left, right) => left[1].at - right[1].at)[0]
        if (!oldest) break
        archiveLog.delete(oldest[0])
        await unit.deleteRecord(ARCHIVE_LOG_TABLE, oldest[0])
      }
    })
  }

  /**
   * Serialize one durable mutation behind the previous one.
   * @template T
   * @param {() => Promise<T>} operation - operation to run.
   * @returns {Promise<T>} its result.
   */
  function serialize(operation) {
    const run = writeChain.then(operation, operation)
    writeChain = run.then(() => undefined, () => undefined)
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
      if (unknownStateError) throw new Error(`memory storage state is unknown; reopen before writing: ${messageOf(unknownStateError)}`)
      const current = records.get(id)
      if (!current) return undefined
      const next = updater(current)
      if (!next) return current
      if (next.id !== id) throw new Error(`memory: mutate cannot change record id [${id}]`)
      try {
        await unit.putRecord(TABLE, id, next)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      if (digestKeyOf(current) !== digestKeyOf(next)) digestVersion += 1
      records.set(id, next)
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
      if (unknownStateError) throw new Error(`memory storage state is unknown; reopen before writing: ${messageOf(unknownStateError)}`)
      const previous = records.get(record.id)
      try {
        await unit.putRecord(TABLE, record.id, record)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      if (digestKeyOf(previous) !== digestKeyOf(record)) digestVersion += 1
      records.set(record.id, record)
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
      if (!unit) throw new Error('memory storage is unavailable: the store was disposed')
      if (!records.has(id)) return false
      try {
        await unit.deleteRecord(TABLE, id)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      records.delete(id)
      digestVersion += 1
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
      if (!unit) throw new Error('memory storage is unavailable: the store was disposed')
      // The JSON per-record contract allows an interrupted delete batch to be
      // partially applied. Publish each successful deletion to memory at the same
      // point, so a rejected batch cannot leave deleted records in the prompt.
      for (const id of uniqueIds) {
        if (!records.has(id)) continue
        try {
          await unit.deleteRecord(TABLE, id)
        } catch (error) {
          // A per-record delete may have reached disk even when durability
          // confirmation fails. Stop at the first unknown outcome and require a
          // reopen; memory has only been advanced for confirmed deletions.
          poisonUnknownState(error)
          throw error
        }
        records.delete(id)
        digestVersion += 1
      }
    })
  }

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
    const existing = forgottenTopics.get(key)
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
      if (!unit) throw new Error('memory storage is unavailable: the store was disposed')
      await unit.putRecord(FORGOTTEN_TABLE, key, entry)
      forgottenTopics.set(key, entry)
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
    if (!forgottenTopics.has(key)) return false
    await serialize(async () => {
      if (!unit) throw new Error('memory storage is unavailable: the store was disposed')
      await unit.deleteRecord(FORGOTTEN_TABLE, key)
      forgottenTopics.delete(key)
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

  /**
   * Verify the write-log hash chain from durable storage when available.
   * @returns {Promise<{ valid: boolean, count: number, head: string, problems: string[] }>} verification result.
   */
  async function auditChain() {
    let entries = [...writeLog]
    try {
      if (unit) {
        const loaded = await unit.loadAll()
        const durable = Object.entries(loaded.tables?.[WRITE_LOG_TABLE] ?? {})
          .map(([key, raw]) => normalizeWriteLogEntry(key, raw))
          .filter((entry) => entry !== undefined)
          .sort((left, right) => left.at - right.at)
        if (durable.length > 0) entries = durable
      }
    } catch {
      /* fall back to the in-memory log */
    }
    entries.sort((left, right) => left.at - right.at)
    let previous = entries.length > 0 ? entries[0].prevHash : ''
    const problems = []
    for (const entry of entries) {
      if (entry.prevHash !== previous) problems.push(`chain break at ${entry.at}`)
      if (entry.hash !== writeHash(entry)) problems.push(`hash mismatch at ${entry.at}`)
      previous = entry.hash
    }
    return { valid: problems.length === 0, count: entries.length, head: previous, problems }
  }

  /**
   * Write a Markdown mirror of the store.
   * @returns {Promise<{ path: string, count: number, pruned: number }>} export summary.
   */
  async function exportMarkdown() {
    const base = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory', 'export')
    const recordsDir = join(base, 'records')
    await mkdir(recordsDir, { recursive: true })
    const list = [...records.values()].sort((left, right) => (
      left.layer.localeCompare(right.layer) || right.updatedAt - left.updatedAt
    ))
    const lines = [
      '# Memory export',
      '',
      `Generated: ${new Date().toISOString()}`,
      `Records: ${list.length}`,
      '',
    ]
    for (const layer of ['self', 'structural', 'knowledge', 'contextual']) {
      const group = list.filter((record) => record.layer === layer)
      if (group.length === 0) continue
      lines.push(`## ${layer}`, '')
      for (const record of group) {
        const flags = [
          `i=${record.importance}`,
          record.pinned ? 'pinned' : '',
          record.anchor ? 'anchor' : '',
          record.archived ? 'archived' : '',
        ].filter(Boolean).join(' ')
        lines.push(`- [${record.id}] ${record.title} — ${flags}`)
      }
      lines.push('')
    }
    await writeFile(join(base, 'index.md'), lines.join('\n'), 'utf8')
    for (const record of list) {
      const front = [
        '---',
        `id: ${JSON.stringify(record.id)}`,
        `title: ${JSON.stringify(record.title)}`,
        ...(record.summary ? [`summary: ${JSON.stringify(record.summary)}`] : []),
        `layer: ${record.layer}`,
        `importance: ${record.importance}`,
        `pinned: ${record.pinned}`,
        `anchor: ${record.anchor}`,
        `archived: ${record.archived}`,
        ...(record.invalidatedAt ? [`invalidatedAt: ${JSON.stringify(record.invalidatedAt)}`] : []),
        ...(record.invalidatedReason ? [`invalidatedReason: ${JSON.stringify(record.invalidatedReason)}`] : []),
        `createdAt: ${record.createdAt}`,
        `updatedAt: ${record.updatedAt}`,
        `tags: ${JSON.stringify(record.tags)}`,
        ...(Array.isArray(record.relatedTo) && record.relatedTo.length > 0 ? [`relatedTo: ${JSON.stringify(record.relatedTo)}`] : []),
        `contentHash: ${record.contentHash}`,
        '---',
        '',
        record.content,
        '',
      ].join('\n')
      await writeFile(join(recordsDir, `${record.id}.md`), front, 'utf8')
    }
    const keep = new Set(list.map((record) => `${record.id}.md`))
    let pruned = 0
    for (const entry of await readdir(recordsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || keep.has(entry.name)) continue
      await rm(join(recordsDir, entry.name), { force: true })
      pruned += 1
    }
    return { path: base, count: list.length, pruned }
  }

  /**
   * Compute the history directory for a given record id.
   * @param {string} recordId - record id.
   * @returns {string} absolute path to the history directory.
   */
  function historyDir(recordId) {
    const base = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory')
    return join(base, 'history', recordId)
  }

  /**
   * Append one version snapshot for a record (best-effort, never throws).
   * Trims to MAX_HISTORY_PER_RECORD by deleting the oldest files.
   * @param {string} recordId - record id.
   * @param {{ at: number, title: string, content: string, tags: string[], importance: number, reason: string, contentHash?: string }} snapshot - version data.
   * @returns {Promise<void>}
   */
  async function writeHistoryEntry(recordId, snapshot) {
    try {
      const dir = historyDir(recordId)
      await mkdir(dir, { recursive: true })
      const at = Math.max(typeof snapshot.at === 'number' ? snapshot.at : Date.now(), lastHistoryAt + 1)
      lastHistoryAt = at
      const fileName = `${at}.json`
      const filePath = join(dir, fileName)
      // Record a hash of the snapshot body so a rollback can prove the file
      // on disk still holds exactly the content that was captured.
      const body = typeof snapshot.content === 'string' ? snapshot.content : ''
      const entry = { ...snapshot, at, contentHash: hashContent(body) }
      await writeFile(filePath, JSON.stringify(entry, null, 2), 'utf8')

      // Trim old versions beyond the limit
      let entries
      try {
        entries = await readdir(dir)
      } catch {
        return
      }
      const jsonFiles = entries
        .filter((name) => name.endsWith('.json'))
        .sort() // lexicographic sort works because filenames are timestamps
      while (jsonFiles.length > MAX_HISTORY_PER_RECORD) {
        const oldest = jsonFiles.shift()
        if (!oldest) break
        try {
          await rm(join(dir, oldest), { force: true })
        } catch {
          /* best-effort cleanup */
        }
      }
    } catch (error) {
      console.warn(`[memory] appendHistory failed for ${recordId}:`, messageOf(error))
    }
  }

  /**
   * History writes are fire-and-forget (`void store.appendHistory(...)`), so a
   * write never makes a save wait on the filesystem. That left a real race:
   * `history` or `rollback` issued right after an update could read the
   * directory before the version file landed and answer "no history". The chain
   * makes readers wait for writes already queued — writers still do not wait for
   * each other beyond staying ordered.
   */
  let historyChain = Promise.resolve()

  /**
   * Queue one version snapshot. The returned promise settles when it is written.
   * @param {string} recordId - record id.
   * @param {object} snapshot - version data.
   * @returns {Promise<void>}
   */
  function appendHistory(recordId, snapshot) {
    const next = historyChain.then(() => writeHistoryEntry(recordId, snapshot))
    historyChain = next.catch(() => {})
    return next
  }

  /**
   * Read version history for a record, sorted newest-first.
   * @param {string} recordId - record id.
   * @param {number} [limit=10] - max entries to return.
   * @returns {Promise<object[]>} array of snapshot objects with an added `at` field.
   */
  async function getHistory(recordId, limit = 10) {
    // Answer about the state a caller just wrote, not the one before it.
    await historyChain.catch(() => {})
    const dir = historyDir(recordId)
    let entries
    try {
      entries = await readdir(dir)
    } catch {
      return []
    }
    const jsonFiles = entries
      .filter((name) => name.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, limit)
    const results = []
    for (const file of jsonFiles) {
      try {
        const raw = await readFile(join(dir, file), 'utf8')
        const parsed = JSON.parse(raw)
        results.push(parsed)
      } catch {
        /* skip unreadable files */
      }
    }
    return results
  }

  // Start opening the store
  const ready = openStore()

  return {
    /** @type {Map<string, object>} */
    records,
    /** @type {object[]} */
    writeLog,
    /** @type {Map<string, object>} */
    archiveLog,
    /** @type {Map<string, object>} */
    forgottenTopics,
    /** @type {Promise<void>} */
    ready,

    /** Bumped on every write that can change the prompt block (see `digestVersion`). */
    get digestVersion() { return digestVersion },

    get disposed() { return disposed },
    set disposed(value) { disposed = value },

    get unit() { return unit },
    set unit(value) { unit = value },

    /** Why the store never opened, or '' while it is usable. */
    get error() { return storeError ? messageOf(storeError) : '' },

    get writeChain() { return writeChain },

    get recoveryRequired() { return recoveryRequired },
    get recoveryOperation() { return recoveryOperation },
    get recoverySnapshot() { return recoverySnapshot },
    get unknownState() { return unknownStateError ? messageOf(unknownStateError) : '' },
    markRecoveryRequired,
    withMultiRecordRecovery,
    persist,
    mutate,
    remove,
    removeMany,
    ensureReady,
    ensureBaseline,
    appendWriteLog,
    appendArchiveLog,
    auditChain,
    exportMarkdown,
    serialize,
    blockTopic,
    unblockTopic,
    appendHistory,
    async flushHistory() { await historyChain.catch(() => {}) },
    getHistory,
  }
}
