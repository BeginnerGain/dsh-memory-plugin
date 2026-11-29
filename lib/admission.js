/**
 * Dynamic recall admission — decide whether a candidate actually answers the
 * current turn, instead of injecting everything that merely shares a word.
 *
 * The problem this solves: a project name ("PostgreSQL", "记忆插件") appears in many
 * records, so plain keyword search returns five near-duplicates and none of them
 * is the one the turn is about. Sharing vocabulary is an entry ticket, not
 * evidence.
 *
 * Three rules:
 * 1. A candidate must match at least `minTerms` distinct query terms.
 * 2. Rare terms weigh more: `log1p(pool / occurrences)`. A term that appears in
 *    one record identifies that record; a term in every record identifies none.
 * 3. **Dominance**: if another candidate matches a strict superset of this one's
 *    terms and is more than 1.25× as strong, this one is dropped — it is the
 *    same answer with less to say.
 *
 * Returning nothing is a valid result: "no admissible evidence" beats a wrong
 * card.
 * @module lib/admission
 */

import { stripAllMarkers } from './markers.js'
import { DIGEST_SENTINEL_BEGIN, DIGEST_SENTINEL_END } from './constants.js'

/**
 * Remove the plugin's own injected digest from a message.
 *
 * DSH folds context providers into the user message, so the digest we inject comes
 * back as part of the user's next message. Feeding that back into admission makes
 * the plugin reinforce whatever it injected last time (self-pollution); the seed
 * must contain what the **user** wrote, not what we told the model.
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

/** Latin/CJK function words that carry no subject; they never count as evidence. */
const STOPWORDS = new Set([
  '什么', '怎么', '哪个', '哪些', '如何', '之前', '以前', '后来', '现在', '上次', '记得', '请问',
  '一下', '继续', '进行', '执行', '下一步', '这个', '那个', '我们', '可以', '目前', '核对',
  '输出', '回答', '说明', '报告', '告诉', '使用', '相关', '事情', '最新', '当时', '原文', '文件',
  '只有', '只要', '虽然', '但是', '因此', '然后', '所以', '核实', '证实', '听说', '最初', '最终',
  // Adverbs and quantifiers that turn up in every question and identify nothing.
  // `一遍` cost a real false admission: "检查代码一遍…" admitted a card whose only
  // matching word was that adverb.
  '一遍', '一点', '一些', '一种', '这些', '那些', '这样', '那样', '多少', '几个', '是否',
  '到底', '大概', '大约', '左右', '有没有', '是不是', '为什么', '哪里', '值得',
  '的', '了', '吗', '呢', '与', '和', '是', '有', '在', '将', '用', '我', '你', '它', '这', '那',
  '把', '及', '才', '要', '为', '给', '到', '就', '也', '都', '很', '再', '还', '又', '被', '让',
  'the', 'and', 'for', 'this', 'that', 'with', 'was', 'were', 'what', 'which', 'when', 'how',
  'did', 'does', 'previously', 'previous', 'current', 'earlier', 'latest', 'remember', 'please',
  'return', 'task', 'project', 'status', 'continue', 'resume', 'next', 'step', 'tool', 'using',
])

/**
 * @param {string} text - raw text.
 * @returns {string} NFKC, lowercased, whitespace-collapsed.
 */
function normalizeText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Query terms: latin/digit words plus CJK bigrams, minus stopwords.
 * @param {string} query - user text.
 * @returns {string[]} distinct terms (order preserved, capped at 80).
 */
export function queryTerms(query) {
  const text = normalizeText(query)
  const terms = []
  const seen = new Set()
  const push = (term) => {
    if (term.length < 2 || STOPWORDS.has(term) || seen.has(term)) return
    // A bare number identifies no topic — "10" is in a thousand records ("10 条
    // 判据", "1024x1024", "第 10 节"). Codes that *are* meant as identifiers are
    // handled by `identifierTerms`, which also demands the card contain them.
    if (/^\d+$/.test(term)) return
    seen.add(term)
    terms.push(term)
  }
  for (const chunk of text.split(/[^\p{L}\p{N}]+/u)) {
    if (chunk.length === 0) continue
    // Split mixed-script runs. `插件有bug吗` used to be ONE term, so it could only
    // match a record containing that exact string — a term nobody can hit is not a
    // term. Han and Latin halves are tokenized on their own.
    for (const part of chunk.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? []) {
      if (part.length === 0) continue
      if (/^\p{Script=Han}+$/u.test(part)) {
        // Whole run first (short phrases survive intact), then bigrams.
        if (part.length <= 4) push(part)
        for (let index = 0; index + 1 < part.length; index += 1) push(part.slice(index, index + 2))
      } else if (part.length >= 2) {
        push(part)
      }
      if (terms.length >= 80) break
    }
    if (terms.length >= 80) break
  }
  return terms.slice(0, 80)
}

/**
 * @param {object} record - memory record.
 * @returns {string} searchable text (title + body without header markers).
 */
function recordText(record) {
  return normalizeText(`${record.title ?? ''} ${stripAllMarkers(String(record.content ?? ''))}`)
}

/**
 * Identifier-like query tokens (`402`, `p0`, `m-abc123`). When the user names a
 * code or number, the card that answers them must contain it — a long record
 * that happens to share the topic words is not the answer.
 * @param {string} query - user text.
 * @returns {string[]} identifier tokens.
 */
export function identifierTerms(query) {
  const text = normalizeText(query)
  const found = text.match(/[a-z0-9][a-z0-9_-]*/g) ?? []
  const out = []
  for (const token of new Set(found)) {
    if (!/\d/.test(token)) continue
    // Bare numbers and dates are context noise, not identifiers: "24" and
    // "2026-11-22t13" appear in the runtime header on every turn and would anchor
    // anything that mentions a date or a number.
    if (token.length < 3) continue
    if (/^\d+$/.test(token) && token.length < 3) continue
    if (/^\d{4}[-_]\d{2}/.test(token)) continue
    if (/:/.test(token)) continue
    out.push(token)
  }
  return out.slice(0, 5)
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

/**
 * Records that literally contain an identifier named in the query.
 *
 * Index search ranks by term overlap, so a record holding the specific code can
 * be pushed out of the candidate page by noisy context words. This guarantees the
 * anchoring candidate is present (and the index is only an optimisation, never
 * the sole path to evidence).
 * @param {object[]|Iterable<object>} records - all records.
 * @param {string} query - seed text.
 * @returns {object[]} matching records.
 */
export function identifierMatches(records, query) {
  const codes = identifierTerms(query)
  if (codes.length === 0) return []
  const out = []
  for (const record of records ?? []) {
    if (!record || record.archived || record.review === 'pending') continue
    const text = recordText(record)
    if (codes.some((code) => text.includes(code))) out.push(record)
  }
  return out
}

/**
 * Select which candidates may be injected for this turn.
 * @param {object[]} records - candidate records (already tier-filtered).
 * @param {string} query - the user's recent text (the window).
 * @param {{ max?: number, minTerms?: number, primary?: string }} [options] - caps and the current message.
 * @returns {object[]} admitted records, strongest first (possibly empty).
 */
export function admitDynamic(records, query, options = {}) {
  const max = Number.isFinite(options.max) ? Math.max(0, Math.trunc(options.max)) : 3
  const minTerms = Number.isFinite(options.minTerms) ? Math.max(1, Math.trunc(options.minTerms)) : 2
  if (max === 0) return []
  const terms = queryTerms(query)
  if (terms.length === 0) return []
  // A card has to answer something *this* message says. Without this, a topic from
  // two turns ago is re-admitted every turn simply because its words are still
  // inside the window — the exact failure the cool-down exists to prevent, one
  // layer up.
  const primaryTerms = queryTerms(typeof options.primary === 'string' ? options.primary : '')
  const primarySet = new Set(primaryTerms)
  // How many of the required terms must come from the message itself. A card that
  // matches only words from turns ago is answering a question nobody is asking.
  const primaryRequired = primaryTerms.length > 0 ? Math.min(minTerms, primarySet.size) : 0
  const topicalQuery = primaryTerms.length > 0 ? options.primary : query
  const pool = (records ?? []).filter((record) => record && !record.archived && record.review !== 'pending')
  if (pool.length === 0) return []

  const texts = pool.map(recordText)
  const matched = texts.map((text) => new Set(terms.filter((term) => text.includes(term))))

  // Identifier anchoring: if the turn names a code and *no* candidate contains
  // it, nothing in the pool identifies the turn — admit nothing rather than
  // falling back to records that merely share the subject words.
  const identifiers = identifierTerms(topicalQuery)
  let anchors = []
  if (identifiers.length > 0) {
    anchors = identifiers.filter((code) => texts.some((text) => text.includes(code)))
    if (anchors.length === 0) return []
  }

  const frequency = new Map(terms.map((term) => [term, matched.filter((set) => set.has(term)).length]))
  // Rare terms identify a record; terms present everywhere identify nothing.
  const weight = (term) => Math.log1p(pool.length / Math.max(1, frequency.get(term) ?? 1))
  const strength = (set) => [...set].reduce((sum, term) => sum + weight(term), 0)
  const strengths = matched.map(strength)

  const admitted = []
  for (let index = 0; index < pool.length; index += 1) {
    const own = matched[index]
    if (own.size < minTerms) continue
    if (primaryRequired > 0) {
      const ownPrimary = [...own].filter((term) => primarySet.has(term))
      if (ownPrimary.length < primaryRequired) continue
    }
    if (anchors.length > 0 && !anchors.some((code) => texts[index].includes(code))) continue
    const dominated = matched.some((other, otherIndex) => {
      if (otherIndex === index) return false
      if (other.size <= own.size) return false
      const superset = [...own].every((term) => other.has(term))
      return superset && strengths[index] < 0.8 * strengths[otherIndex]
    })
    if (dominated) continue
    admitted.push({ record: pool[index], strength: strengths[index], density: strengths[index] / Math.log2(2 + texts[index].length / 200) })
  }
  // Long records match more words by accident; density breaks ties so a focused
  // note outranks a long dump with the same score.
  admitted.sort((left, right) => right.strength - left.strength || right.density - left.density)
  return admitted.slice(0, max).map((entry) => entry.record)
}

/**
 * Explain an admission decision (used by tests and `memory debug`-style output).
 * @param {object[]} records - candidates.
 * @param {string} query - user text.
 * @param {{ max?: number, minTerms?: number, primary?: string }} [options] - caps and the current message.
 * @returns {{ admitted: string[], rejected: { id: string, reason: string, terms: string[] }[] }} decision.
 */
export function explainAdmission(records, query, options = {}) {
  const admitted = admitDynamic(records, query, options)
  const admittedIds = new Set(admitted.map((record) => record.id))
  const terms = queryTerms(query)
  const primarySet = new Set(queryTerms(typeof options.primary === 'string' ? options.primary : ''))
  const primaryRequired = primarySet.size > 0 ? Math.min(options.minTerms ?? 2, primarySet.size) : 0
  const pool = (records ?? []).filter(Boolean)
  const texts = pool.map(recordText)
  const rejected = []
  for (let index = 0; index < pool.length; index += 1) {
    const record = pool[index]
    if (admittedIds.has(record.id)) continue
    const own = terms.filter((term) => texts[index].includes(term))
    const ownPrimary = own.filter((term) => primarySet.has(term))
    const reason = own.length === 0
      ? 'no term match'
      : own.length < (options.minTerms ?? 2)
        ? 'fewer than minTerms'
        : primaryRequired > 0 && ownPrimary.length < primaryRequired
          ? 'fewer than minTerms from the current message'
          : 'dominated'
    rejected.push({ id: record.id, reason, terms: own })
  }
  return { admitted: admitted.map((record) => record.id), rejected }
}