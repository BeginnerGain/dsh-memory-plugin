/**
 * Store lookups and message text helpers.
 *
 * These are the two-line questions every action asks before it does anything:
 * "give me this record, or fail clearly", "which record already has this title",
 * and "what did this message actually say".
 * @module lib/lookup
 */

import { randomUUID } from 'node:crypto'
import { requireId } from './fields.js'

/**
 * @param {Map<string, object>} store - record map.
 * @returns {string} unused id.
 */
export function createId(store) {
  for (;;) {
    const id = `m-${randomUUID().replace(/-/g, '').slice(0, 10)}`
    if (!store.has(id)) return id
  }
}

/**
 * @param {Map<string, object>} store - record map.
 * @param {string} title - normalized title.
 * @returns {object | undefined} case-insensitive title match.
 */
export function findRecordByTitle(store, title) {
  const wanted = title.toLowerCase()
  for (const record of store.values()) {
    if (record.review === 'pending') continue
    if (record.title.toLowerCase() === wanted) return record
  }
  return undefined
}

/**
 * @param {Map<string, object>} store - record map.
 * @param {unknown} id - raw id.
 * @returns {object} the record.
 */
export function requireRecord(store, id) {
  const key = requireId(id)
  const record = store.get(key)
  if (!record) throw new Error(`memory: no record with id [${key}]`)
  return record
}

/**
 * @param {Map<string, object>} log - archive log.
 * @returns {object | undefined} newest entry.
 */
export function latestLogEntry(log) {
  let latest
  for (const entry of log.values()) {
    if (!latest || entry.at > latest.at) latest = entry
  }
  return latest
}

/**
 * Join the text blocks of one message.
 * @param {unknown} content - message content.
 * @returns {string} plain text.
 */
export function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Whether a model-supplied quote really appears in the session's user messages.
 *
 * The extraction model is asked for a verbatim quote as evidence. Models
 * paraphrase by nature, so a quote that cannot be found word-for-word is not
 * evidence — the caller then falls back to picking a message itself. Comparing
 * with collapsed whitespace keeps line wrapping from breaking a genuine quote.
 * @param {string} quote - candidate quote.
 * @param {{ role?: string, content?: unknown }[]} messages - session messages.
 * @returns {boolean} true when the quote occurs verbatim in a user message.
 */
export function quoteOccursInUserMessages(quote, messages) {
  const needle = String(quote ?? '').replace(/\s+/g, ' ').trim()
  if (needle.length === 0) return false
  return (Array.isArray(messages) ? messages : []).some((message) => {
    if (message?.role !== 'user') return false
    return textOfContent(message.content).replace(/\s+/g, ' ').includes(needle)
  })
}
