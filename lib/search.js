/**
 * MemoryIndex — inverted-index acceleration layer for search.
 * @module lib/search
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_LIMIT, INDEX_CATEGORIES, INDEX_VERSION } from './constants.js'
import { indexTokenize } from './utils.js'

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
function indexedIdsOf(index) {
  const ids = new Set()
  for (const list of Object.values(index.tagIndex ?? {})) for (const id of list) ids.add(id)
  for (const list of Object.values(index.keywordIndex ?? {})) for (const id of list) ids.add(id)
  return ids
}

/**
 * Inverted lists are keyed by user-supplied tags. Plain `{}` would inherit
 * `Object.prototype`, so a tag like `__proto__` would resolve to an inherited
 * value and break (or pollute) the index. Null-prototype maps keep every key
 * an ordinary own property.
 * @returns {Record<string, string[]>} empty inverted index.
 */
function emptyIndex() {
  return Object.create(null)
}

/** @param {unknown} data - persisted inverted list. @returns {Record<string, string[]>} safe copy. */
function indexFrom(data) {
  const out = emptyIndex()
  if (data && typeof data === 'object') {
    for (const [key, ids] of Object.entries(data)) {
      if (Array.isArray(ids)) out[key] = ids
    }
  }
  return out
}

/**
 * Inverted-index structure that accelerates memory search.
 *
 * The index is persisted as `memory-index.json` inside the storage directory
 * and is rebuilt automatically when missing or version-mismatched.  All public
 * mutation methods are best-effort: callers should wrap calls in try/catch so
 * an index failure never blocks the primary operation.
 */
export class MemoryIndex {
  /**
   * @param {string} storageDir - absolute path to `~/.dsh/storages/memory/`.
   * @param {{ categories?: string[] }} [options] - configured category list.
   */
  constructor(storageDir, options = {}) {
    /** @type {string} */
    this.storageDir = storageDir
    /** @type {string[]} */
    this.categories = Array.isArray(options.categories) && options.categories.length > 0
      ? [...options.categories]
      : [...INDEX_CATEGORIES]
    /** @type {string} */
    this.filePath = join(storageDir, 'memory-index.json')
    /** @type {boolean} */
    this.ready = false

    // Internal index structures (reset on load / buildFull)
    /** @type {Record<string, string[]>} tag → record ids */
    this.tagIndex = emptyIndex()
    /** @type {Record<string, string[]>} category → record ids */
    this.categoryIndex = emptyIndex()
    /** @type {Record<string, string[]>} keyword → record ids */
    this.keywordIndex = emptyIndex()
    /** @type {ReturnType<typeof setTimeout>|null} debounce timer for save() */
    this._saveTimer = null
    /**
     * Why the index is unusable, or '' when healthy. Non-empty means search
     * falls back to the full scan and `stats` reports a degraded state.
     * @type {string}
     */
    this.degradedReason = ''
    /** @type {string} hash of the store the on-disk index was built from */
    this.storeHash = ''
    /** @type {number} epoch ms of the last successful write */
    this.lastSavedAt = 0
    /** @type {number} number of successful index writes since process start */
    this.saveCount = 0
  }

  /**
   * Load the index from disk.  Returns silently when the file is absent or
   * the version does not match — the caller should then trigger buildFull().
   * @returns {Promise<void>}
   */
  async load() {
    this.degradedReason = ''
    try {
      const raw = await readFile(this.filePath, 'utf-8')
      const data = JSON.parse(raw)
      if (data.version !== INDEX_VERSION) {
        this.ready = false
        this.degradedReason = `version mismatch (file ${data.version}, expected ${INDEX_VERSION})`
        return
      }
      // A profile that changes `categories` would otherwise search an index whose
      // buckets no longer match the configured list. Treat it as stale.
      if (Array.isArray(data.categories) && JSON.stringify(data.categories) !== JSON.stringify(this.categories)) {
        this.ready = false
        this.degradedReason = 'categories changed'
        return
      }
      this.tagIndex = indexFrom(data.tagIndex)
      this.categoryIndex = indexFrom(data.categoryIndex)
      this.keywordIndex = indexFrom(data.keywordIndex)
      this.storeHash = typeof data.storeHash === 'string' ? data.storeHash : ''
      this.ready = true
    } catch (error) {
      this.ready = false
      this.degradedReason = error?.code === 'ENOENT'
        ? 'index file absent'
        : `index unreadable: ${error?.message ?? String(error)}`
    }
  }

  /**
   * Build the full index from the in-memory store Map.
   * @param {Map<string, object>} store - all records.
   * @returns {void}
   */
  buildFull(store) {
    this.tagIndex = emptyIndex()
    this.categoryIndex = emptyIndex()
    this.keywordIndex = emptyIndex()

    // Pre-populate empty category buckets
    for (const cat of this.categories) {
      this.categoryIndex[cat] = []
    }

    for (const [id, record] of store) {
      if (record.review === 'pending') continue
      this._addToIndex(id, record)
    }
    this.storeHash = computeIndexHash(store)
    this.ready = true
    this.degradedReason = ''
  }

  /**
   * Incrementally update (or re-index) a single record.
   * @param {string} id - record id.
   * @param {object} record - current record data.
   * @returns {void}
   */
  updateRecord(id, record) {
    // Remove stale entry first, then re-add
    this.removeRecord(id)
    if (record && record.review !== 'pending') {
      this._addToIndex(id, record)
    }
  }

  /**
   * Remove a record from every inverted list and the summary map.
   * @param {string} id - record id.
   * @returns {void}
   */
  removeRecord(id) {
    // Tag index
    for (const tag of Object.keys(this.tagIndex)) {
      const arr = this.tagIndex[tag]
      const idx = arr.indexOf(id)
      if (idx !== -1) arr.splice(idx, 1)
      if (arr.length === 0) delete this.tagIndex[tag]
    }
    // Category index
    for (const cat of this.categories) {
      const arr = this.categoryIndex[cat]
      if (!arr) continue
      const idx = arr.indexOf(id)
      if (idx !== -1) arr.splice(idx, 1)
    }
    // Keyword index
    for (const kw of Object.keys(this.keywordIndex)) {
      const arr = this.keywordIndex[kw]
      const idx = arr.indexOf(id)
      if (idx !== -1) arr.splice(idx, 1)
      if (arr.length === 0) delete this.keywordIndex[kw]
    }
  }

  /**
   * Debounced save — coalesces rapid successive writes into a single disk flush.
   * Call `saveNow()` to force an immediate write (e.g. on shutdown).
   * @param {Map<string, object>|number} [storeOrDelay] - record map for hash refresh, or legacy delayMs.
   * @param {number} [delayMs=500] debounce window in milliseconds.
   */
  save(storeOrDelay, delayMs = 500) {
    let delay = delayMs
    if (typeof storeOrDelay === 'number') {
      delay = storeOrDelay
    } else if (storeOrDelay) {
      this._pendingStore = storeOrDelay
    }
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      const pendingStore = this._pendingStore
      this._pendingStore = undefined
      this.saveNow(pendingStore).catch(() => {})
    }, delay)
  }

  /**
   * Immediately persist the index to disk.
   * Writes to a sibling `.tmp` file and renames it into place, so a crash
   * mid-write can never leave a truncated index behind.
   * @param {Map<string, object>} [store] - when given, stores its content hash
   *   so the next load can prove the index is current.
   * @returns {Promise<void>}
   */
  async saveNow(store) {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null }
    if (store) this.storeHash = computeIndexHash(store)
    const allIds = indexedIdsOf(this)

    const payload = {
      version: INDEX_VERSION,
      builtAt: new Date().toISOString(),
      totalRecords: allIds.size,
      storeHash: this.storeHash,
      categories: this.categories,
      categoryIndex: this.categoryIndex,
      tagIndex: this.tagIndex,
      keywordIndex: this.keywordIndex,
    }
    const tmpPath = `${this.filePath}.tmp`
    await mkdir(this.storageDir, { recursive: true })
    await writeFile(tmpPath, JSON.stringify(payload), 'utf-8')
    await rename(tmpPath, this.filePath).catch(async (error) => {
      // Windows can refuse rename over an existing file; fall back to unlink+rename
      if (error?.code !== 'EPERM' && error?.code !== 'EEXIST') throw error
      await unlink(this.filePath).catch(() => {})
      await rename(tmpPath, this.filePath)
    })
    this.lastSavedAt = Date.now()
    this.saveCount += 1
  }

  /**
   * Verify that a record is reachable through the inverted lists.
   * @param {string} id - record id.
   * @returns {boolean} whether any list contains the id.
   */
  contains(id) {
    return indexedIdsOf(this).has(id)
  }

  /**
   * Diagnostic snapshot for the `debug` action.
   * @param {Map<string, object>} [store] - record map for drift comparison.
   * @returns {object} index health report.
   */
  diagnostics(store) {
    const indexed = indexedIdsOf(this)
    const activeIds = store
      ? [...store.values()].filter((r) => !r.archived && r.review !== 'pending').map((r) => r.id)
      : []
    const missing = activeIds.filter((id) => !indexed.has(id))
    const currentHash = store ? computeIndexHash(store) : ''
    return {
      ready: this.ready,
      degradedReason: this.degradedReason,
      version: INDEX_VERSION,
      lastSavedAt: this.lastSavedAt,
      saveCount: this.saveCount,
      tagCount: Object.keys(this.tagIndex).length,
      keywordCount: Object.keys(this.keywordIndex).length,
      categoryCount: Object.keys(this.categoryIndex).length,
      indexedRecords: indexed.size,
      activeRecords: activeIds.length,
      missingFromIndex: missing.slice(0, 20),
      missingCount: missing.length,
      hashMatches: Boolean(currentHash && this.storeHash && currentHash === this.storeHash),
      storeHash: this.storeHash ? this.storeHash.slice(0, 8) : '',
    }
  }

  /**
   * Search the index.
   * @param {string} query - user query string.
   * @param {{limit?: number, includeArchived?: boolean, category?: string, store?: Map}} options
   *   When `store` is provided, archived filtering and sorting read from it
   *   instead of the internal recordSummaries map (which can be removed to save space).
   * @returns {string[]|null} ordered record ids, or null when the index cannot serve the query.
   */
  /**
   * Mark the index unusable without discarding it. Search then returns null so
   * callers fall back to the full scan, and `stats` reports the reason.
   * @param {string} reason - human-readable cause.
   * @returns {void}
   */
  markDegraded(reason) {
    this.ready = false
    this.degradedReason = reason
  }

  search(query, options = {}) {
    if (!this.ready) return null
    const { limit = DEFAULT_LIMIT, includeArchived = true, category, store } = options
    const q = query.trim().toLowerCase()
    if (q.length === 0) return null

    let candidateIds = null

    // 1. Exact category match (case-insensitive, e.g. "技术架构" / "项目事实")
    const exactCategory = !category
      ? this.categories.find((c) => c.toLowerCase() === q)
      : undefined
    if (exactCategory) {
      const ids = this.categoryIndex[exactCategory] ?? []
      candidateIds = new Set(ids)
    } else {
      // 2. Tag exact match
      const tagMatches = this.tagIndex[q]
      if (tagMatches) {
        candidateIds = new Set(tagMatches)
      }

      // 3. Keyword match (exact query + indexTokenize terms, aligned with _addToIndex)
      const keywordMatches = new Set()
      if (this.keywordIndex[q]) {
        for (const id of this.keywordIndex[q]) keywordMatches.add(id)
      }
      for (const token of indexTokenize(query)) {
        if (this.keywordIndex[token]) {
          for (const id of this.keywordIndex[token]) keywordMatches.add(id)
        }
      }

      // Merge tag + keyword (union)
      if (candidateIds === null) {
        candidateIds = keywordMatches
      } else {
        for (const id of keywordMatches) candidateIds.add(id)
      }
    }

    if (!candidateIds || candidateIds.size === 0) return []

    // 4. Category filter (intersection)
    if (category && this.categories.includes(category)) {
      const catIds = new Set(this.categoryIndex[category] ?? [])
      const filtered = new Set()
      for (const id of candidateIds) {
        if (catIds.has(id)) filtered.add(id)
      }
      candidateIds = filtered
    }

    // Helper: get record metadata from store (recordSummaries was removed in v3)
    const getMeta = (id) => {
      if (store) return store.get(id) || null
      return null
    }

    // 5. Filter archived unless requested
    if (!includeArchived) {
      for (const id of candidateIds) {
        const meta = getMeta(id)
        if (meta && meta.archived) candidateIds.delete(id)
      }
    }

    // 6. Rank by how much of the query each candidate actually contains, then by
    //    protection and importance.
    //
    //    The inverted index only says "this record matched at least one term", so
    //    ranking by importance alone let a resident anchor head every result list
    //    that shared one common word with the query: a search for
    //    "project docs location" returned an unrelated identity anchor first,
    //    while the record whose title matches verbatim sat at position 5. Counting
    //    matched terms per record — what the full-scan fallback already does —
    //    fixes the order without changing which records are candidates.
    //
    //    No candidate penalty here on purpose: importance is a coarse 0–5
    //    integer and most records share a level, so demoting candidates inside
    //    search would push them past the result window and lose recall. The
    //    candidate tier is expressed elsewhere — never resident, ranked last by
    //    `list`, and dropped from the dynamic injection block when budget is tight.
    const terms = [...indexTokenize(query)]
    const hitsOf = (meta) => {
      const text = `${meta.title ?? ''} ${(meta.tags ?? []).join(' ')} ${meta.content ?? ''}`.toLowerCase()
      let hits = 0
      for (const term of terms) if (text.includes(term)) hits += 1
      return hits
    }
    const results = [...candidateIds]
      .map((id) => {
        const meta = getMeta(id)
        if (!meta) return null
        return { id, hits: hitsOf(meta), importance: meta.importance, layer: meta.layer, tags: meta.tags, anchor: meta.anchor, pinned: meta.pinned }
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (a.hits !== b.hits) return b.hits - a.hits
        const aPin = (a.tags?.includes('身份锚点') || a.layer === 'self' || a.anchor || a.pinned) ? 1 : 0
        const bPin = (b.tags?.includes('身份锚点') || b.layer === 'self' || b.anchor || b.pinned) ? 1 : 0
        if (aPin !== bPin) return bPin - aPin
        return (b.importance || 0) - (a.importance || 0)
      })
      .slice(0, limit)
      .map((r) => r.id)

    return results
  }

  // ---- internal helpers ----

  /**
   * Add one record to all inverted lists and the summary map.
   * @param {string} id
   * @param {object} record
   */
  _addToIndex(id, record) {
    // Tags
    for (const tag of record.tags ?? []) {
      const t = tag.toLowerCase()
      if (!this.tagIndex[t]) this.tagIndex[t] = []
      if (!this.tagIndex[t].includes(id)) this.tagIndex[t].push(id)
      // Category bucket: match bare category or `category/...` sub-tag
      const l1 = this.categories.find((cat) => tag === cat || tag.startsWith(`${cat}/`))
      if (l1) {
        if (!this.categoryIndex[l1]) this.categoryIndex[l1] = []
        if (!this.categoryIndex[l1].includes(id)) this.categoryIndex[l1].push(id)
      }
    }
    // Keywords from title + content
    const text = `${record.title ?? ''} ${record.content ?? ''}`
    const tokens = indexTokenize(text)
    for (const token of tokens) {
      if (!this.keywordIndex[token]) this.keywordIndex[token] = []
      this.keywordIndex[token].push(id)
    }
  }
}
