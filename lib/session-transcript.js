/**
 * Session transcript reader — reads DSH's own persisted session events.
 *
 * DSH already writes every session event to
 * `~/.dsh/sessions/<workspace-slug>/session-<id>/session.v4.jsonl.zstd`
 * as a multi-frame zstd stream of JSONL. This module turns that on-disk
 * record back into the message list an extraction replay needs.
 *
 * **Format coupling is isolated here.** If DSH changes the on-disk format
 * (new file name, new header version, different event shape), only this
 * module needs updating. Every failure path returns `{ ok: false, reason }`
 * — nothing here throws, so a format change degrades replay to "unavailable"
 * instead of breaking extraction or the conversation.
 *
 * @module lib/session-transcript
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** File name DSH uses inside each `session-<id>` directory. */
const SESSION_FILE = 'session.v4.jsonl.zstd'
/** Header version this module knows how to read. */
const SUPPORTED_VERSION = 4
/** Zstd frame magic number; DSH appends one frame per durability batch. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** Event types that carry model-visible conversation text. */
const TEXT_EVENT_TYPES = new Set(['user/message', 'assistant/message'])

/**
 * Root directory holding every persisted session.
 * @returns {string} absolute path.
 */
export function sessionsRoot() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
}

/**
 * Locate the transcript file for one session id. Sessions live one
 * workspace-slug directory deep, so each slug is probed once.
 * @param {string} sessionId - session id (the `session-` prefix is optional).
 * @returns {string | null} absolute file path, or null when absent.
 */
export function findSessionFile(sessionId) {
  const raw = String(sessionId ?? '').trim()
  if (raw.length === 0) return null
  const dirName = raw.startsWith('session-') ? raw : `session-${raw}`
  // The id comes from a persisted stats file, not from a trusted caller. Keep
  // it a single path component so a poisoned id cannot escape the sessions dir.
  if (!/^session-[A-Za-z0-9_-]+$/.test(dirName)) return null
  let slugs
  try {
    slugs = readdirSync(sessionsRoot(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return null
  }
  for (const slug of slugs) {
    const candidate = join(sessionsRoot(), slug, dirName, SESSION_FILE)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      /* not in this slug */
    }
  }
  return null
}

/**
 * Decompress a multi-frame zstd buffer. Node's one-shot and streaming
 * decoders both stop after the first frame, so frames are split on the
 * zstd magic and decoded one by one; a frame that fails to decode is
 * skipped rather than failing the whole file (a false magic match inside
 * compressed data lands here).
 * @param {Buffer} buffer - raw file bytes.
 * @returns {{ text: string, frames: number, failed: number }} decoded text.
 */
function decodeFrames(buffer) {
  const offsets = []
  let cursor = 0
  for (;;) {
    const found = buffer.indexOf(ZSTD_MAGIC, cursor)
    if (found === -1) break
    offsets.push(found)
    cursor = found + ZSTD_MAGIC.length
  }
  if (offsets.length === 0) return { text: '', frames: 0, failed: 1 }
  const chunks = []
  let failed = 0
  for (let index = 0; index < offsets.length; index += 1) {
    const start = offsets[index]
    const end = index + 1 < offsets.length ? offsets[index + 1] : buffer.length
    try {
      chunks.push(zstdDecompressSync(buffer.subarray(start, end)))
    } catch {
      failed += 1
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), frames: offsets.length, failed }
}

/**
 * Read and decode one session's persisted events.
 * @param {string} sessionId - session id.
 * @returns {Promise<{ ok: boolean, reason?: string, file?: string, version?: number, events?: object[], maxSeq?: number, frames?: number }>}
 */
export async function readSessionEvents(sessionId) {
  const file = findSessionFile(sessionId)
  if (!file) return { ok: false, reason: `no transcript file for session ${sessionId}` }
  let buffer
  try {
    buffer = readFileSync(file)
  } catch (error) {
    return { ok: false, reason: `transcript unreadable: ${error?.message ?? String(error)}` }
  }
  const decoded = decodeFrames(buffer)
  if (decoded.text.length === 0) {
    return { ok: false, reason: `transcript decode produced no text (${decoded.frames} frame(s), ${decoded.failed} failed)` }
  }
  const events = []
  let header
  for (const line of decoded.text.split('\n')) {
    if (line.length === 0) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    if (parsed.type === 'session' && header === undefined) {
      header = parsed
      continue
    }
    events.push(parsed)
  }
  // Version probe: a header we cannot parse means the format moved on.
  const version = Number(header?.header?.version ?? header?.version ?? 0)
  if (header === undefined) {
    return { ok: false, reason: 'transcript has no session header (format changed?)' }
  }
  if (version !== SUPPORTED_VERSION) {
    return { ok: false, reason: `unsupported transcript version ${version} (expected ${SUPPORTED_VERSION})`, version }
  }
  let maxSeq = 0
  for (const event of events) {
    const seq = Number(event?.seq)
    if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq
  }
  return { ok: true, file, version, events, maxSeq, frames: decoded.frames }
}

/**
 * Flatten one message content payload into plain text, dropping hidden
 * reasoning blocks so a replay never turns thinking into evidence.
 * @param {unknown} content - message content.
 * @returns {string} visible text.
 */
function visibleText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (!part || typeof part !== 'object') continue
    const kind = String(part.type ?? '').toLowerCase()
    if (/reason|think/.test(kind)) continue
    const text = part.text ?? part.content
    if (typeof text === 'string' && text.length > 0) parts.push(text)
  }
  return parts.join('\n').trim()
}

/**
 * Turn persisted events into the `{ role, content, source }` message shape
 * the extraction prompt builder already understands.
 * @param {object[]} events - events from {@link readSessionEvents}.
 * @returns {object[]} messages.
 */
export function messagesFromEvents(events) {
  const messages = []
  // A failed or torn read can hand back null or an object instead of a list; an
  // absent transcript means "no messages", never a crash inside extraction.
  if (!Array.isArray(events)) return messages
  for (const event of events) {
    if (!TEXT_EVENT_TYPES.has(event?.type)) continue
    const data = event.data ?? {}
    const payload = event.type === 'user/message' ? data : (data.message ?? {})
    const role = payload.role
    if (role !== 'user' && role !== 'assistant') continue
    const text = visibleText(payload.content)
    if (text.length === 0) continue
    messages.push({
      role,
      content: [{ type: 'text', text }],
      source: payload.source,
      seq: Number(event.seq) || 0,
    })
  }
  return messages
}
