/**
 * The one vocabulary rule: how text becomes the terms the index and the
 * full-scan fallback both search.
 *
 * Two tokenizers exist on purpose. `tokenize` keeps whole words and is used for
 * matching a user's query; `indexTokenize` also emits CJK bigrams, because a
 * Chinese phrase has no spaces to split on and single characters are too common
 * to rank. Keeping both here means search and the index cannot disagree about
 * what a "term" is.
 * @module lib/tokenize
 */

import { INDEX_STOP_WORDS } from './constants.js'

/**
 * Tokenize text into lowercase word-like terms.
 * @param {string} text - input.
 * @returns {string[]} terms.
 */
export function tokenize(text) {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 1)
}

/**
 * Extract index tokens from text: English words (>=3 chars) lowercased, plus
 * Chinese character bigrams with stop-word filtering.
 * @param {string} text - raw text.
 * @returns {Set<string>} unique tokens.
 */
export function indexTokenize(text) {
  const tokens = new Set()
  const enWords = text.match(/[a-zA-Z][\w-]{2,}/g) || []
  for (const w of enWords) tokens.add(w.toLowerCase())
  const cnSegments = text.match(/[\u4e00-\u9fff]+/g) || []
  for (const seg of cnSegments) {
    for (let i = 0; i < seg.length - 1; i++) {
      const bigram = seg.slice(i, i + 2)
      if (!INDEX_STOP_WORDS.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}
