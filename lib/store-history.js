/**
 * Per-record version history on disk: one JSON file per snapshot, newest kept,
 * hash of the body so a rollback can prove the file was not edited.
 *
 * History writes are fire-and-forget (`void store.appendHistory(...)`), so a save
 * never waits on the filesystem. That left a real race: `history` or `rollback`
 * issued right after an update could read the directory before the version file
 * landed and answer "no history". The chain makes readers wait for writes already
 * queued — writers still do not wait for each other beyond staying ordered.
 * @module lib/store-history
 */

import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAX_HISTORY_PER_RECORD } from './constants.js'
import { messageOf } from './fields.js'
import { hashContent } from './hashing.js'

/**
 * @param {object} state - the store's mutable state object.
 * @returns {object} appendHistory/flushHistory/getHistory.
 */
export function createStoreHistory(state) {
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
      const at = Math.max(typeof snapshot.at === 'number' ? snapshot.at : Date.now(), state.lastHistoryAt + 1)
      state.lastHistoryAt = at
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
   * Queue one version snapshot. The returned promise settles when it is written.
   * @param {string} recordId - record id.
   * @param {object} snapshot - version data.
   * @returns {Promise<void>}
   */
  function appendHistory(recordId, snapshot) {
    const next = state.historyChain.then(() => writeHistoryEntry(recordId, snapshot))
    state.historyChain = next.catch(() => {})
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
    await state.historyChain.catch(() => {})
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

  /** Wait for history writes already queued. */
  async function flushHistory() {
    await state.historyChain.catch(() => {})
  }

  return { appendHistory, flushHistory, getHistory }
}
