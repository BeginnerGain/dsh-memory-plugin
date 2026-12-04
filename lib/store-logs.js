/**
 * The store's two logs and their housekeeping: the hash-chained write log (proves
 * what was committed, and in what order) and the archive log (why a record left
 * the prompt), plus the baseline entry and the chain verification behind `audit`.
 * @module lib/store-logs
 */

import { randomUUID } from 'node:crypto'
import {
  ARCHIVE_LOG_TABLE, WRITE_LOG_TABLE, MAX_TITLE, MAX_ARCHIVE_LOG, MAX_MERGE_RECORDS,
} from './constants.js'
import { computeStoreHash, writeHash } from './hashing.js'
import { normalizeWriteLogEntry } from './stored.js'

/**
 * @param {object} state - the store's mutable state object.
 * @param {{ serialize: Function }} writes - from `lib/store-writes.js`.
 * @param {{ poisonUnknownState: Function }} lifecycle - from `lib/store-open.js`.
 * @returns {object} ensureBaseline/appendWriteLog/appendArchiveLog/auditChain.
 */
export function createStoreLogs(state, { serialize }, { poisonUnknownState }) {
  /**
   * Write one baseline entry for pre-existing records when the write log is empty.
   * @returns {Promise<void>}
   */
  async function ensureBaseline() {
    await state.ready
    if (state.disposed || state.storeError || state.writeLog.length > 0) return
    await appendWriteLog({
      at: Date.now(),
      action: 'baseline',
      memoryId: '',
      contentHash: computeStoreHash(state.records),
      gateStatus: 'baseline',
      checks: [`records:${state.records.size}`],
    })
  }

  /**
   * Append one hash-chained write-log entry.
   * @param {{ at?: number, action: string, memoryId?: string, contentHash?: string, gateStatus?: string, checks?: string[] }} entry - entry fields.
   * @returns {Promise<object>} the stored entry.
   */
  async function appendWriteLog(entry) {
    return serialize(async () => {
      const at = Math.max(entry.at ?? Date.now(), state.lastWriteAt + 1)
      state.lastWriteAt = at
      const record = {
        at,
        action: entry.action,
        memoryId: entry.memoryId ?? '',
        contentHash: entry.contentHash ?? '',
        gateStatus: entry.gateStatus ?? '',
        checks: Array.isArray(entry.checks) ? entry.checks.slice(0, 20).map(String) : [],
        prevHash: state.writeHead,
      }
      record.hash = writeHash(record)
      if (!state.unit) return record
      const key = `w-${record.at}-${randomUUID().slice(0, 6)}`
      try {
        await state.unit.putRecord(WRITE_LOG_TABLE, key, record)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      state.writeLog.push({ ...record, key })
      state.writeHead = record.hash
      while (state.writeLog.length > state.settings.auditLogLimit) {
        const oldest = state.writeLog.shift()
        if (!oldest) break
        await state.unit.deleteRecord(WRITE_LOG_TABLE, oldest.key)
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
      if (!state.unit) throw new Error('memory storage is unavailable: the store was disposed')
      try {
        await state.unit.putRecord(ARCHIVE_LOG_TABLE, key, clean)
      } catch (error) {
        poisonUnknownState(error)
        throw error
      }
      state.archiveLog.set(key, clean)
      while (state.archiveLog.size > MAX_ARCHIVE_LOG) {
        const oldest = [...state.archiveLog.entries()].sort((left, right) => left[1].at - right[1].at)[0]
        if (!oldest) break
        state.archiveLog.delete(oldest[0])
        await state.unit.deleteRecord(ARCHIVE_LOG_TABLE, oldest[0])
      }
    })
  }

  /**
   * Verify the write-log hash chain from durable storage when available.
   * @returns {Promise<{ valid: boolean, count: number, head: string, problems: string[] }>} verification result.
   */
  async function auditChain() {
    let entries = [...state.writeLog]
    try {
      if (state.unit) {
        const loaded = await state.unit.loadAll()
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

  return { ensureBaseline, appendWriteLog, appendArchiveLog, auditChain }
}
