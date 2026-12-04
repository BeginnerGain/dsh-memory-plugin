/**
 * Index file format: the hash that proves the index is current, the null-prototype
 * inverted-list containers, and the atomic read/write of `memory-index.json`.
 *
 * The `MemoryIndex` class (`lib/search.js`) owns behaviour; this module owns the
 * bytes on disk. Separating them keeps the "what does a stale index mean" question
 * next to the file operations that decide it.
 * @module lib/index-file
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'

/**
 * Compute a stable hash over the searchable surface of a record set.
 * Changes whenever any record's title, content, tags, archived flag, or
 * review state differs — so a matching hash proves the index is current.
 * @param {Map<string, object>} store - record map.
 * @returns {string} hex digest.
 */
export function computeIndexHash(store) {
  const parts = []
  for (const [id, record] of store) {
    parts.push(`${id}\u0000${record.title ?? ''}\u0000${(record.tags ?? []).join('\u0001')}\u0000${record.summary ?? ''}\u0000${record.content ?? ''}\u0000${(record.relatedTo ?? []).join(',')}\u0000${record.invalidatedAt ?? ''}\u0000${record.archived ? 1 : 0}\u0000${record.review ?? ''}`)
  }
  parts.sort()
  return createHash('sha256').update(parts.join('\u0002')).digest('hex').slice(0, 32)
}

/**
 * Collect every record id that appears in any inverted list.
 * @param {{tagIndex: object, keywordIndex: object}} index - index structures.
 * @returns {Set<string>} indexed record ids.
 */
export function indexedIdsOf(index) {
  const ids = new Set()
  // A truncated write leaves `null` (or a non-object) on disk. Callers use this
  // to decide whether the index is trustworthy, so "no ids" is the honest answer.
  if (!index || typeof index !== 'object') return ids
  for (const list of Object.values(index.tagIndex ?? {})) {
    if (Array.isArray(list)) for (const id of list) ids.add(id)
  }
  for (const list of Object.values(index.keywordIndex ?? {})) {
    if (Array.isArray(list)) for (const id of list) ids.add(id)
  }
  return ids
}

/**
 * Inverted lists are keyed by user-supplied tags. Plain `{}` would inherit
 * `Object.prototype`, so a tag like `__proto__` would resolve to an inherited
 * value and break (or pollute) the index. Null-prototype maps keep every key
 * an ordinary own property.
 * @returns {Record<string, string[]>} empty inverted index.
 */
export function emptyIndex() {
  return Object.create(null)
}

/** @param {unknown} data - persisted inverted list. @returns {Record<string, string[]>} safe copy. */
export function indexFrom(data) {
  const out = emptyIndex()
  if (data && typeof data === 'object') {
    for (const [key, ids] of Object.entries(data)) {
      if (Array.isArray(ids)) out[key] = ids
    }
  }
  return out
}

/**
 * Read and parse `memory-index.json`. Throws on a missing or unreadable file; the
 * caller turns that into a degraded state with a reason.
 * @param {string} filePath - absolute path.
 * @returns {Promise<object>} parsed payload.
 */
export async function readIndexFile(filePath) {
  return JSON.parse(await readFile(filePath, 'utf-8'))
}

/**
 * Write the index payload atomically: a sibling `.tmp` file is renamed into
 * place, so a crash mid-write can never leave a truncated index behind.
 * @param {string} filePath - absolute path of the index file.
 * @param {string} storageDir - directory to create if absent.
 * @param {object} payload - what to serialize.
 * @returns {Promise<void>}
 */
export async function writeIndexFile(filePath, storageDir, payload) {
  const tmpPath = `${filePath}.tmp`
  await mkdir(storageDir, { recursive: true })
  await writeFile(tmpPath, JSON.stringify(payload), 'utf-8')
  await rename(tmpPath, filePath).catch(async (error) => {
    // Windows can refuse rename over an existing file; fall back to unlink+rename
    if (error?.code !== 'EPERM' && error?.code !== 'EEXIST') throw error
    await unlink(filePath).catch(() => {})
    await rename(tmpPath, filePath)
  })
}
