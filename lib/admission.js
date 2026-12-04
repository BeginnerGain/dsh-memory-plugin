/**
 * Dynamic recall admission — decide whether a candidate actually answers the
 * current turn, instead of injecting everything that merely shares a word.
 *
 * The problem this solves: a project name ("PostgreSQL", "记忆插件") appears in many
 * records, so plain keyword search returns five near-duplicates and none of them
 * is the one the turn is about. Sharing vocabulary is an entry ticket, not
 * evidence.
 *
 * Four rules:
 * 1. A candidate must match at least `minTerms` distinct query terms.
 * 2. Rare terms weigh more: `log1p(pool / occurrences)`. A term that appears in
 *    one record identifies that record; a term in every record identifies none.
 * 3. **Dominance**: if another candidate matches a strict superset of this one's
 *    terms and is more than 1.25× as strong, this one is dropped — it is the
 *    same answer with less to say. Documents and short records are never
 *    compared: their match texts are different things (see rule 4).
 * 4. **Documents match on their subject.** A record longer than
 *    {@link LONG_RECORD_CHARS} is matched against its title, summary and tags
 *    only. Its body never reaches the card — a 220-character slot shows the
 *    opening of a 3000-character note — so a body word says nothing about
 *    whether the turn is about it.
 *
 * Returning nothing is a valid result: "no admissible evidence" beats a wrong
 * card.
 *
 * The seed text (what the user actually said, with harness noise stripped) is
 * built in `lib/seed-text.js` and re-exported here for compatibility.
 * @module lib/admission
 */

import { stripAllMarkers } from './markers.js'

export * from './seed-text.js'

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
  // --- Pronouns and determiners: they point at something, they name nothing ---
  // Added by class, not one at a time: a live turn ("吃完了，那句就是我发出来测试
  // 的") admitted three unrelated cards because 那句 + 是我 and 就是 + 出来 each
  // cleared the two-term threshold by themselves.
  '这句', '那句', '这种', '那种', '这里', '那里', '这边', '那边', '这类', '那类',
  // --- Copulas and judgement words ---
  '就是', '是我', '是你', '不是', '算是', '属于', '正是', '便是',
  // --- Directional complements: 想出来的样子 / 说出来的话 name no subject ---
  '出来', '起来', '下去', '上来', '过去', '过来', '回来', '进去', '出去',
  // --- Time words say *when*, never *what* ---
  '今天', '昨天', '明天', '刚才', '最近', '以后', '今晚', '昨晚',
  // --- Acknowledgements and fillers ---
  '好吧', '好的', '对的', '行吧', '没事', '对啊', '没错',
  // --- Connectives ---
  '不过', '而且', '或者', '其实',
  // A bare noun that fits every sentence and names no topic.
  '东西',
  'the', 'and', 'for', 'this', 'that', 'with', 'was', 'were', 'what', 'which', 'when', 'how',
  'did', 'does', 'previously', 'previous', 'current', 'earlier', 'latest', 'remember', 'please',
  'return', 'task', 'project', 'status', 'continue', 'resume', 'next', 'step', 'tool', 'using',
])

/**
 * Single characters that almost never sit *inside* a content word.
 *
 * The CJK tokenizer slides a two-character window, so a sentence also yields
 * pairs that straddle a word boundary: 「吃完了，那句就是我发出来测试的」 produces
 * 句就 / 试的 / 我发 / 来测. Those are artefacts of the cut, not words, and the
 * rarity weight makes them *stronger* than real ones — 句就 and 试的 are rarer
 * than 测试, so a card could clear the two-term threshold on fragments alone.
 *
 * A bigram containing one of these characters is treated as a suspected fragment:
 * it still adds to the ranking score, but it cannot count toward `minTerms`.
 * @type {Set<string>}
 */
const FRAGMENT_CHARS = new Set('的了着过吗呢吧啊嘛呀哦嗯就是在我你他她它这个们么把被给让从到跟比很太还又再才'.split(''))

/**
 * Real words that happen to contain a character from {@link FRAGMENT_CHARS}.
 * Without these, 存在 / 现在 / 了解 would stop being evidence.
 * @type {Set<string>}
 */
const FRAGMENT_EXCEPTIONS = new Set([
  '存在', '现在', '正在', '了解', '目的', '别的', '有的', '真的', '好的', '实在', '所在', '内在', '外在',
])

/**
 * @param {string} term - a query term.
 * @returns {boolean} true when the term looks like a word-boundary artefact.
 */
export function isFragmentTerm(term) {
  if (FRAGMENT_EXCEPTIONS.has(term)) return false
  for (const character of term) {
    if (FRAGMENT_CHARS.has(character)) return true
  }
  return false
}

/**
 * Terms that may stand as evidence on their own.
 * @param {Iterable<string>} terms - matched terms.
 * @returns {string[]} same terms, minus suspected fragments.
 */
function solidTerms(terms) {
  return [...terms].filter((term) => !isFragmentTerm(term))
}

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
 * Records longer than this are documents, not facts.
 *
 * A dynamic card shows at most ~220 characters, so for a 3000-character note the
 * model reads its opening — which has nothing to do with the turn that matched a
 * word on page nine. Body vocabulary is therefore not evidence for a document:
 * it is recalled through its **subject** (title + summary + tags), the author's
 * own statement of what the note is about. The existing `minTerms` rule then
 * means "at least two subject words", with no second threshold to maintain.
 *
 * Measured against a live store: asking about 「订单服务」 used to admit the
 * 「库存服务」 entry because both bodies mention the name; subject matching picks
 * the right one, and an ordinary conversational turn admits no document at all.
 * @type {number}
 */
export const LONG_RECORD_CHARS = 600

/**
 * @param {object} record - memory record.
 * @returns {string} searchable text: title + body without header markers for a
 *   short record, title + summary + tags for a document (see {@link LONG_RECORD_CHARS}).
 */
function recordText(record) {
  const body = String(record.content ?? '')
  if (body.length > LONG_RECORD_CHARS) {
    return normalizeText(`${record.title ?? ''} ${record.summary ?? ''} ${(record.tags ?? []).join(' ')}`)
  }
  return normalizeText(`${record.title ?? ''} ${stripAllMarkers(body)}`)
}

/**
 * The full text of a record, including the body of a document.
 *
 * Only identifier anchoring reads this: when the turn names a code, the record
 * holding that code must still be found even though its body is not admissible
 * evidence. Everything else uses {@link recordText}.
 * @param {object} record - memory record.
 * @returns {string} full searchable text.
 */
function fullRecordText(record) {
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
    const text = fullRecordText(record)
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
  // A document's match text is its subject, a short record's is its body. Their
  // term counts are not comparable, so dominance must not mix the two.
  const isDocument = pool.map((record) => String(record.content ?? '').length > LONG_RECORD_CHARS)

  // Identifier anchoring: if the turn names a code and *no* candidate contains
  // it, nothing in the pool identifies the turn — admit nothing rather than
  // falling back to records that merely share the subject words. The check reads
  // the full text: a document's body is not admissible evidence, but the code it
  // holds still is.
  const identifiers = identifierTerms(topicalQuery)
  let anchors = []
  const named = new Set()
  if (identifiers.length > 0) {
    const fullTexts = pool.map(fullRecordText)
    anchors = identifiers.filter((code) => fullTexts.some((text) => text.includes(code)))
    if (anchors.length === 0) return []
    fullTexts.forEach((text, index) => {
      if (anchors.some((code) => text.includes(code))) named.add(index)
    })
  }

  const frequency = new Map(terms.map((term) => [term, matched.filter((set) => set.has(term)).length]))
  // Rare terms identify a record; terms present everywhere identify nothing.
  const weight = (term) => Math.log1p(pool.length / Math.max(1, frequency.get(term) ?? 1))
  const strength = (set) => [...set].reduce((sum, term) => sum + weight(term), 0)
  const strengths = matched.map(strength)

  const admitted = []
  for (let index = 0; index < pool.length; index += 1) {
    const own = matched[index]
    const isNamed = named.has(index)
    if (anchors.length > 0 && !isNamed) continue
    // A record the turn names by its identifier answers the turn by itself; it
    // does not need to also share subject vocabulary.
    if (!isNamed) {
      // Fragments of the sliding window do not identify a record: only solid
      // terms may satisfy the threshold. A named identifier is exempt above.
      if (solidTerms(own).length < minTerms) continue
      if (primaryRequired > 0) {
        const ownPrimary = solidTerms(own).filter((term) => primarySet.has(term))
        if (ownPrimary.length < primaryRequired) continue
      }
      const dominated = matched.some((other, otherIndex) => {
        if (otherIndex === index) return false
        if (isDocument[index] !== isDocument[otherIndex]) return false
        if (other.size <= own.size) return false
        const superset = [...own].every((term) => other.has(term))
        return superset && strengths[index] < 0.8 * strengths[otherIndex]
      })
      if (dominated) continue
    }
    admitted.push({ record: pool[index], named: isNamed ? 1 : 0, strength: strengths[index], density: strengths[index] / Math.log2(2 + texts[index].length / 200) })
  }
  // A named identifier outranks everything. Otherwise long records match more
  // words by accident; density breaks ties so a focused note outranks a long
  // dump with the same score.
  admitted.sort((left, right) => right.named - left.named || right.strength - left.strength || right.density - left.density)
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
    const solid = solidTerms(own)
    const ownPrimary = solid.filter((term) => primarySet.has(term))
    const document = String(record.content ?? '').length > LONG_RECORD_CHARS
    const reason = own.length === 0
      ? (document ? 'no subject match (long record)' : 'no term match')
      : solid.length < (options.minTerms ?? 2)
        ? (document
          ? 'fewer than minTerms in title/summary/tags (long record)'
          : own.length > solid.length ? 'only word-boundary fragments matched' : 'fewer than minTerms')
        : primaryRequired > 0 && ownPrimary.length < primaryRequired
          ? 'fewer than minTerms from the current message'
          : 'dominated'
    rejected.push({ id: record.id, reason, terms: own })
  }
  return { admitted: admitted.map((record) => record.id), rejected }
}
