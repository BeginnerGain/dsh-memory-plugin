/**
 * Hash helpers: content digests, the write-log chain hash, the store root hash,
 * and the stable key of a forgotten topic.
 *
 * Everything here is a pure function of its argument — no store, no I/O — so the
 * definitions of "same content" and "same topic" live in exactly one file.
 * @module lib/hashing
 */

import { createHash } from 'node:crypto'
import { normalizeTitle } from './fields.js'

/**
 * @param {object} entry - write-log entry fields.
 * @returns {string} sha256 hash over the entry and its predecessor.
 */
export function writeHash(entry) {
  return createHash('sha256')
    .update([
      entry.prevHash ?? '',
      entry.at,
      entry.action,
      entry.memoryId,
      entry.contentHash,
      entry.gateStatus,
      Array.isArray(entry.checks) ? entry.checks.join(',') : '',
    ].join('|'))
    .digest('hex')
}

/**
 * @param {Map<string, object>} store - record map.
 * @returns {string} sha256 root over sorted record ids and content hashes.
 */
export function computeStoreHash(store) {
  const lines = [...store.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((record) => `${record.id}:${record.contentHash}`)
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

/**
 * @param {string} content - record content.
 * @returns {string} sha256 hex digest.
 */
export function hashContent(content) {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Stable short key for the forgotten list: the normalized title, lowercased.
 * @param {string} title - topic title.
 * @returns {string} 16 hex characters.
 */
export function forgottenTitleKey(title) {
  return createHash('sha256')
    .update((normalizeTitle(title) ?? '').toLowerCase())
    .digest('hex')
    .slice(0, 16)
}
