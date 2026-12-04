/**
 * The seed text for dynamic recall: what the user actually said this turn, with
 * everything the harness (and this plugin) added stripped back out.
 *
 * Why it has to exist at all: DSH folds context providers into the user message,
 * so the message the model sees contains the injected memory digest, the runtime
 * context block, and the turn timestamp — in the same string as the user's own
 * words. Feeding that back as a search seed makes the plugin reinforce whatever it
 * injected last time, and quotes harness scaffolding as if it were her sentence.
 * @module lib/seed-text
 */

import { DIGEST_SENTINEL_BEGIN, DIGEST_SENTINEL_END } from './constants.js'

/**
 * Remove the plugin's own injected digest from a message.
 *
 * The block is cut greedily to the LAST end marker on purpose: a stored card can
 * contain the literal end sentinel, and a non-greedy match would stop there and
 * leave the rest of our injected block in the user seed. Dropping a few trailing
 * user words is safer than letting the digest reinforce itself.
 * @param {string} text - raw message text.
 * @returns {string} text without our injected block.
 */
export function stripInjectedDigest(text) {
  let out = String(text ?? '')
  // Runtime context follows the user's words in the same message. Cut at the
  // first injected block: everything after it is ours (or the harness's), and
  // keeping it both dilutes retrieval and can hide the user text behind a cap.
  const contextStart = out.search(/<system-reminder>|The following information describes your current session:|Time sampled while preparing/i)
  if (contextStart >= 0) out = out.slice(0, contextStart)
  const begin = DIGEST_SENTINEL_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const end = DIGEST_SENTINEL_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Greedy to the LAST end marker. A stored card can contain the literal end
  // sentinel; a non-greedy match would stop there and leave the rest of our
  // injected block in the user seed. Dropping a few trailing user words is
  // safer than letting the digest reinforce itself.
  out = out.replace(new RegExp(`${begin}[\\s\\S]*${end}`, 'g'), ' ')
  // Strip stray markers from older blocks or from card text that survived.
  out = out.split(begin).join(' ').split(end).join(' ')
  // Digest injected before sentinels existed: drop the trailing block only when it
  // carries the unmistakable header signature. Both header shapes are accepted.
  out = out.replace(/(?:^|\n)## Recalled memories \([^)\n]*(?:\bbudget \d+\/\d+|\bshowing \d+ of \d+)[^)\n]*\)[\s\S]*$/, '')
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * Turn a message `content` field into plain text.
 * @param {unknown} content - string or content parts.
 * @returns {string} text.
 */
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ')
}

/**
 * Build the text that seeds admission.
 *
 * Two ordering facts decide this:
 * - the **newest** message matters most, so it goes first;
 * - inside one message the user's own words come **first**, while injected
 *   runtime context (system reminders, our digest) is appended after them — so
 *   the cap must keep the head, not the tail.
 * @param {{ role?: string, content?: unknown }[]} messages - derived session messages.
 * @param {string} [extraText] - the message being handled, when it is not in `messages` yet.
 * @param {number} [limit] - character cap.
 * @returns {string} recent user text.
 */
export function recentUserText(messages, extraText = '', limit = 500) {
  const texts = []
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue
    const text = stripInjectedDigest(messageText(message.content))
    if (text.length > 0) texts.push(text)
  }
  const extra = stripInjectedDigest(extraText)
  if (extra.length > 0 && !texts.includes(extra)) texts.push(extra)
  const joined = texts.slice(-3).reverse().join(' ')
  return joined.length > limit ? joined.slice(0, limit) : joined
}

/**
 * The message that actually carries this turn's topic.
 *
 * `recentUserText` deliberately keeps the last three user messages, because a
 * follow-up ("那第二个呢") only means something with what came before it. But the
 * window must not become the topic: with 47 characters of three messages the
 * "at least two terms" rule is satisfied by almost any record, and a topic from
 * two turns ago keeps getting re-admitted. So admission gets both — the window
 * for vocabulary, this for the topic.
 * @param {{ role?: string, content?: unknown }[]} messages - derived session messages.
 * @param {string} [extraText] - the message being handled, when it is not in `messages` yet.
 * @param {number} [limit] - character cap.
 * @returns {string} the newest user text ('' when there is none).
 */
export function primaryUserText(messages, extraText = '', limit = 160) {
  const extra = stripInjectedDigest(extraText)
  let newest = extra
  if (newest.length === 0) {
    for (const message of messages ?? []) {
      if (message?.role !== 'user') continue
      const text = stripInjectedDigest(messageText(message.content))
      if (text.length > 0) newest = text
    }
  }
  return newest.length > limit ? newest.slice(0, limit) : newest
}
