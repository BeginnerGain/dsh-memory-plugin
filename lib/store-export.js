/**
 * The Markdown mirror of the store: `export/index.md` plus one file per record,
 * with stale files pruned so the mirror never outlives its records.
 *
 * This is a human-readable view, not a second store: nothing reads it back, so a
 * write failure here is reported to the caller but never touches the durable
 * records (`action: "export"` is the only entry point).
 * @module lib/store-export
 */

import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * @param {Map<string, object>} records - record map.
 * @returns {() => Promise<{ path: string, count: number, pruned: number }>} the export function.
 */
export function createMarkdownExport(records) {
  /**
   * Write a Markdown mirror of the store.
   * @returns {Promise<{ path: string, count: number, pruned: number }>} export summary.
   */
  return async function exportMarkdown() {
    const base = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory', 'export')
    const recordsDir = join(base, 'records')
    await mkdir(recordsDir, { recursive: true })
    const list = [...records.values()].sort((left, right) => (
      String(left.layer ?? '').localeCompare(String(right.layer ?? ''))
      || (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    ))
    const lines = [
      '# Memory export',
      '',
      `Generated: ${new Date().toISOString()}`,
      `Records: ${list.length}`,
      '',
    ]
    for (const layer of ['self', 'structural', 'knowledge', 'contextual']) {
      const group = list.filter((record) => record.layer === layer)
      if (group.length === 0) continue
      lines.push(`## ${layer}`, '')
      for (const record of group) {
        const flags = [
          `i=${record.importance}`,
          record.pinned ? 'pinned' : '',
          record.anchor ? 'anchor' : '',
          record.archived ? 'archived' : '',
        ].filter(Boolean).join(' ')
        lines.push(`- [${record.id}] ${record.title} — ${flags}`)
      }
      lines.push('')
    }
    await writeFile(join(base, 'index.md'), lines.join('\n'), 'utf8')
    for (const record of list) {
      const front = [
        '---',
        `id: ${JSON.stringify(record.id)}`,
        `title: ${JSON.stringify(record.title)}`,
        ...(record.summary ? [`summary: ${JSON.stringify(record.summary)}`] : []),
        `layer: ${record.layer}`,
        `importance: ${record.importance}`,
        `pinned: ${record.pinned}`,
        `anchor: ${record.anchor}`,
        `archived: ${record.archived}`,
        ...(record.invalidatedAt ? [`invalidatedAt: ${JSON.stringify(record.invalidatedAt)}`] : []),
        ...(record.invalidatedReason ? [`invalidatedReason: ${JSON.stringify(record.invalidatedReason)}`] : []),
        `createdAt: ${record.createdAt}`,
        `updatedAt: ${record.updatedAt}`,
        `tags: ${JSON.stringify(record.tags)}`,
        ...(Array.isArray(record.relatedTo) && record.relatedTo.length > 0 ? [`relatedTo: ${JSON.stringify(record.relatedTo)}`] : []),
        `contentHash: ${record.contentHash}`,
        '---',
        '',
        record.content,
        '',
      ].join('\n')
      await writeFile(join(recordsDir, `${record.id}.md`), front, 'utf8')
    }
    const keep = new Set(list.map((record) => `${record.id}.md`))
    let pruned = 0
    for (const entry of await readdir(recordsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || keep.has(entry.name)) continue
      await rm(join(recordsDir, entry.name), { force: true })
      pruned += 1
    }
    return { path: base, count: list.length, pruned }
  }
}
