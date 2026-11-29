// Shared in-memory storage context for lifecycle and failure-injection tests.
export function createMemoryHarness() {
  const tables = { memories: new Map(), archive_log: new Map(), write_log: new Map(), forgotten: new Map() }
  const log = []
  let failOnce = null
  const unit = {
    async loadAll() {
      const out = {}
      for (const [name, table] of Object.entries(tables)) out[name] = Object.fromEntries(table)
      return { tables: out, global: null }
    },
    async putRecord(table, key, value) {
      log.push({ type: 'put', table, key, value })
      tables[table].set(key, value)
      if (failOnce?.type === 'put' && failOnce.table === table) {
        const error = failOnce.error
        failOnce = null
        throw error
      }
    },
    async deleteRecord(table, key) {
      log.push({ type: 'delete', table, key })
      tables[table].delete(key)
      if (failOnce?.type === 'delete' && failOnce.table === table) {
        const error = failOnce.error
        failOnce = null
        throw error
      }
    },
    async close() {},
  }
  const ctx = {
    storage: { backend: { get: () => ({ kv: { open: async () => unit } }) } },
    get: () => undefined,
    effect: (callback) => { callback() },
    on: () => () => {},
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: () => () => {} },
  }
  return {
    ctx,
    tables,
    log,
    failNext(type, table, error = Object.assign(new Error('injected post-commit failure'), { code: 'EIO' })) {
      failOnce = { type, table, error }
    },
  }
}
