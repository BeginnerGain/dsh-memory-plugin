/**
 * Auxiliary-model prompts, response parsing, transcript building, and route selection.
 * @module lib/prompts
 */

import {
  MAX_IMPORTANCE,
  EXTRACT_MAX_MESSAGES, EXTRACT_MAX_INPUT_CHARS, EXTRACT_MAX_RECORDS,
} from './constants.js'
import { textOfContent } from './normalize.js'

/**
 * Build a bounded transcript from recent user/assistant text.
 * @param {object[]} messages - derived session messages.
 * @returns {string} conversation excerpt.
 */
export function buildTranscript(messages) {
  const parts = []
  for (const message of messages.slice(-EXTRACT_MAX_MESSAGES)) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue
    const text = textOfContent(message.content)
    if (!text) continue
    parts.push(`${message.role === 'user' ? 'USER' : 'ASSISTANT'}: ${text}`)
  }
  const joined = parts.join('\n\n')
  return joined.length > EXTRACT_MAX_INPUT_CHARS
    ? joined.slice(joined.length - EXTRACT_MAX_INPUT_CHARS)
    : joined
}

/**
 * Build the extraction request from recent text messages.
 * @param {string} transcript - conversation excerpt.
 * @param {object[]} existingRecords - current non-archived records.
 * @param {object[]} forgottenEntries - current forgotten topics.
 * @returns {string} prompt text.
 */
export function buildExtractionPrompt(transcript, existingRecords, forgottenEntries) {
  const existing = existingRecords
    .filter((record) => !record.archived)
    // A record with a non-string body must not stop extraction from running: this
    // prompt is rebuilt every turn, so one damaged file would disable extraction
    // entirely rather than degrade it.
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, 30)
    .map((record) => `- ${record.title ?? ''} (importance ${record.importance ?? 0}): ${String(record.content ?? '').replace(/\s+/g, ' ').slice(0, 140)}`)
    .join('\n') || '(none)'
  const blocked = forgottenEntries
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, 30)
    .map((entry) => `- ${entry.title ?? ''}`)
    .join('\n') || '(none)'
  return `You maintain the long-term memory of an AI assistant. Read the conversation excerpt and extract only durable, reusable knowledge that will help in future sessions.

Rules:
- Save stable user preferences, project conventions, confirmed decisions and their reasons, environment facts, and recurring corrections.
- Do not save transient requests, one-off tasks, unfinished plans, raw file contents, secrets, credentials, or anything already covered by an existing memory.
- Do not save the conversation's own process: what we did, in what order, intermediate findings, or "we just finished X". Keep only the reusable conclusion. When the topic is maintaining the memory system itself, save at most ONE record for the reusable method — never the steps, the intermediate state, or a restatement of a record that already exists.
- Write only what the conversation actually supports, and never on the future self's behalf. Three things are forbidden, not merely discouraged:
  · Do not turn a reaction into a verdict about a person. If she says "烦死了" or "太晚了", record the occasion and what she said; never write "她今天心情不好" or any other conclusion about her mood, character or intent.
  · Do not record a promise as already made. "我会继续跟进", "下次先查日志" and the like belong to whoever will act later; a memory cannot sign on their behalf. Record a plan only as something she actually asked for.
  · Do not invent a to-do out of a passing thought. "也许该顺便看看 X" is a thought, not a commitment: if it matters, record that it came up, never as a pending task.
- Never save a blocked topic, even if the conversation mentions it.
- If the conversation corrects an existing memory, reuse that memory's exact title and give the corrected content.
- If a candidate overlaps an existing memory, reuse that memory's exact title and merge the new information into its content instead of creating a second record.
- Give each record an "importance" from 0 to 5: 4-5 only for lasting preferences, explicit boundaries, or facts that change future work; 2-3 for useful context; 0-1 for transient details.
- Never set "anchor": true. Anchors are granted only by a deliberate manual write with confirmation; an extracted record that deserves one will be promoted by hand.
- Set "expiresAt": "YYYY-MM-DD" only when the fact stops being true after a known date; otherwise null.
- Each record must be self-contained, concise, and written in the language of the conversation. At most ${EXTRACT_MAX_RECORDS} records.
- For "evidence_kind": record where the CONTENT came from, not which channel it arrived in.
  · "user_statement" — she said it herself, in her own words, about her own life, work, preferences or decisions.
  · "external_source" — it comes from material she pasted, quoted or forwarded: documentation, a repo README, a web page, another person's words, a log she copied in. It sits inside her message, but it is not something she asserted.
  · "model_inference" — you concluded it yourself.
  Never label your own inference as user_statement, and never label pasted outside material as user_statement just because it arrived in her message.
- For "evidence_quote": copy the words that most directly justify this record, VERBATIM from the conversation (at most 120 characters, one sentence) — her own sentence, or the exact pasted passage when "evidence_kind" is "external_source". Never paraphrase, translate, or summarise. Use "" when the record comes from your own inference rather than from anything said or pasted. A quote that does not appear word-for-word in the conversation is discarded by the caller.
- Return [] when nothing is worth saving.

Existing memories:
${existing}

Blocked topics (never save these):
${blocked}

Conversation:
${transcript}

Return ONLY a JSON array, with no prose and no code fence. Each item has this shape:
{"title": "short unique title", "content": "one or two sentences", "tags": ["optional"], "importance": 3, "anchor": false, "expiresAt": null, "evidence_kind": "user_statement", "evidence_quote": "verbatim words from the conversation, or empty"}`
}

/**
 * Build the rescore request for one batch of records.
 * @param {object[]} batch - records to score.
 * @returns {string} prompt text.
 */
export function buildRescorePrompt(batch) {
  const lines = batch.map((record) => {
    const tags = record.tags.length > 0 ? record.tags.join(', ') : '(none)'
    return `- id: ${record.id}
  title: ${record.title}
  current importance: ${record.importance}
  pinned: ${record.pinned}
  tags: ${tags}
  content: ${record.content.replace(/\s+/g, ' ').slice(0, 320)}`
  }).join('\n')
  return `Score these long-term memories for an AI assistant. Importance means non-reconstructability times future impact.

Scoring guide (0-5):
5 — a relationship-defining moment, explicit boundary, or unfinished promise, or a fact that is both hard to reconstruct and changes future behavior
4 — hard to reconstruct AND changes future behavior
3 — one of the two strongly
2 — useful context, but reconstructable or narrow
1 — one-off or transient, little future impact
0 — obsolete, duplicated, or no future value

Set "anchor" to false always: it is granted only by a manual confirmed write, and the caller ignores any change here. Keep existing anchors untouched.
Set "expiresAt" to an ISO date only when the fact stops being true after a known date; otherwise null.

Memories:
${lines}

Return ONLY a JSON array, with no prose and no code fence:
[{"id": "exact id", "importance": 0, "anchor": false, "expiresAt": null}]`
}

/**
 * Parse a JSON array from model output, tolerating fences or prose.
 * @param {string} text - model output.
 * @returns {Record<string, unknown>[]} candidate records.
 */
export function parseCandidates(text) {
  if (typeof text !== 'string') return []
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let parsed
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
}

/**
 * Parse rescore output into validated score updates.
 * @param {string} text - model output.
 * @returns {{ id: string, importance: number, anchor: boolean, expiresAt: number | null | undefined }[]} updates.
 */
export function parseScores(text) {
  const scores = []
  for (const item of parseCandidates(text)) {
    if (typeof item.id !== 'string') continue
    if (typeof item.importance !== 'number' || !Number.isFinite(item.importance)) continue
    let expiresAt
    if (item.expiresAt === null) expiresAt = null
    else if (typeof item.expiresAt === 'string' && item.expiresAt.length > 0) {
      const time = Date.parse(item.expiresAt)
      if (!Number.isNaN(time)) expiresAt = time
    }
    scores.push({
      id: item.id,
      importance: Math.max(0, Math.min(MAX_IMPORTANCE, Math.round(item.importance))),
      anchor: item.anchor === true,
      expiresAt,
    })
  }
  return scores
}

/**
 * Reuse the session's own route for the auxiliary call.
 * @param {object} ctx - plugin context.
 * @param {object[]} messages - derived session messages.
 * @returns {{ provider: string, model: string } | undefined} extraction route.
 */
export function selectExtractionModel(ctx, messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const provider = message.source?.provider
    const model = message.source?.model
    if (typeof provider === 'string' && typeof model === 'string') return { provider, model }
  }
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch {
    /* no default selection available */
  }
  return undefined
}

/**
 * Reuse the tool caller's session route for an auxiliary call.
 * @param {object} ctx - plugin context.
 * @param {object} exec - run context.
 * @returns {{ provider: string, model: string } | undefined} route.
 */
export function selectToolModel(ctx, exec) {
  try {
    const messages = exec?.agent?.session?.deriveMessages?.()
    if (Array.isArray(messages) && messages.length > 0) {
      const selection = selectExtractionModel(ctx, messages)
      if (selection) return selection
    }
  } catch {
    /* fall through to the default selection */
  }
  return selectExtractionModel(ctx, [])
}
