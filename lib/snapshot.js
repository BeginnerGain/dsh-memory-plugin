/**
 * Whole-store snapshots taken before destructive actions.
 *
 * Per-record `history` already exists, but `sweep` / `bulk` / `forget` / `merge`
 * act on the store as a whole. Without a snapshot, a mistake there is only
 * recoverable from the nightly file backup — which may be up to a day old.
 *
 * Rules:
 * - Snapshots copy the record tables, never the live indexes.
 * - Only the newest `SNAPSHOT_KEEP` are retained (names sort chronologically).
 * - A snapshot failure is never allowed to block the action: it is insurance,
 *   not a gate, so callers catch and warn.
 * - `restore` writes into a NEW directory. It never overwrites the live store,
 *   so a half-finished restore cannot corrupt the real data.
 * @module lib/snapshot
 */

import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

/** How many snapshots to keep before pruning the oldest. */
export const SNAPSHOT_KEEP = 3

/** Tables captured by a snapshot. Indexes are derived and stay out of it. */
const COPIED_TABLES = ['memories', 'forgotten', 'archive_log', 'write_log']

const NAME_PATTERN = /^\d{8}-\d{6}-[0-9a-f]{8}$/

/**
 * @returns {string} the profile's memory storage root.
 */
export function storageBasePath() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory')
}

/**
 * @param {string} [base] - storage root.
 * @returns {string} snapshots directory.
 */
export function snapshotsPath(base = storageBasePath()) {
  return join(base, 'snapshots')
}

function stamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

async function countJson(dir) {
  try {
    const files = await readdir(dir)
    return files.filter((file) => file.endsWith('.json')).length
  } catch {
    return 0
  }
}

/**
 * Snapshot names, newest first, ordered by the recorded timestamp rather than
 * the name: two snapshots can land in the same second, and name order would then
 * pick the wrong one to keep.
 * @param {string} dir - snapshots directory.
 * @returns {Promise<string[]>} names, newest first.
 */
async function orderedNames(dir) {
  let names = []
  try {
    names = (await readdir(dir)).filter((name) => NAME_PATTERN.test(name))
  } catch {
    return []
  }
  const entries = []
  for (const name of names) {
    let at = ''
    try {
      at = String(JSON.parse(await readFile(join(dir, name, 'meta.json'), 'utf8')).at ?? '')
    } catch {
      /* missing meta: fall back to the name */
    }
    entries.push({ name, at })
  }
  entries.sort((left, right) => (left.at === right.at ? right.name.localeCompare(left.name) : (left.at < right.at ? 1 : -1)))
  return entries.map((entry) => entry.name)
}

/**
 * Copy the record tables into a new timestamped snapshot directory, then prune.
 * @param {string} reason - why this snapshot exists (shown in `memory snapshot`).
 * @param {{ base?: string, keep?: number, now?: Date }} [options] - overrides.
 * @returns {Promise<{ name: string, dir: string, at: string, reason: string, files: number, tables: Record<string, number> }>}
 */
export async function createSnapshot(reason, options = {}) {
  const base = options.base ?? storageBasePath()
  const keep = Number.isFinite(options.keep) ? options.keep : SNAPSHOT_KEEP
  const dir = snapshotsPath(base)
  await mkdir(dir, { recursive: true })
  const name = `${stamp(options.now ?? new Date())}-${randomBytes(4).toString('hex')}`
  const target = join(dir, name)
  await mkdir(target, { recursive: true })
  const meta = {
    at: (options.now ?? new Date()).toISOString(),
    reason: String(reason ?? '').slice(0, 200),
    tables: /** @type {Record<string, number>} */ ({}),
    files: 0,
  }
  for (const table of COPIED_TABLES) {
    try {
      await stat(join(base, table))
      await cp(join(base, table), join(target, table), { recursive: true, force: true })
      const copied = await countJson(join(target, table))
      meta.tables[table] = copied
      meta.files += copied
    } catch {
      meta.tables[table] = 0
    }
  }
  await writeFile(join(target, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  await pruneSnapshots({ base, keep })
  return { name, dir: target, ...meta }
}

/**
 * @param {{ base?: string }} [options] - storage overrides.
 * @returns {Promise<{ name: string, at: string, reason: string, files: number, tables: Record<string, number> }[]>} newest first.
 */
export async function listSnapshots(options = {}) {
  const dir = snapshotsPath(options.base ?? storageBasePath())
  const names = await orderedNames(dir)
  const out = []
  for (const name of names) {
    let meta = null
    try {
      meta = JSON.parse(await readFile(join(dir, name, 'meta.json'), 'utf8'))
    } catch {
      /* a snapshot without meta is still listable */
    }
    out.push({
      name,
      at: typeof meta?.at === 'string' ? meta.at : '',
      reason: typeof meta?.reason === 'string' ? meta.reason : '',
      files: Number.isFinite(meta?.files) ? meta.files : 0,
      tables: meta?.tables ?? {},
    })
  }
  return out
}

/**
 * Delete snapshots beyond the retention limit.
 * @param {{ base?: string, keep?: number }} [options] - storage overrides.
 * @returns {Promise<{ removed: string[] }>} names deleted.
 */
export async function pruneSnapshots(options = {}) {
  const base = options.base ?? storageBasePath()
  const keep = Number.isFinite(options.keep) ? options.keep : SNAPSHOT_KEEP
  const dir = snapshotsPath(base)
  const names = await orderedNames(dir)
  const removed = []
  for (const name of names.slice(keep)) {
    try {
      await rm(join(dir, name), { recursive: true, force: true })
      removed.push(name)
    } catch {
      /* keep going: pruning is housekeeping */
    }
  }
  return { removed }
}

/**
 * Restore one snapshot into a NEW directory (never over the live store).
 * @param {string} name - snapshot directory name.
 * @param {string} target - absolute destination that does not exist yet (or is empty).
 * @param {{ base?: string }} [options] - storage overrides.
 * @returns {Promise<{ target: string, restored: number, failed: { table: string, error: string }[] }>} record files copied, plus tables that could not be copied.
 */
export async function restoreSnapshot(name, target, options = {}) {
  if (!NAME_PATTERN.test(String(name ?? ''))) throw new Error('memory: invalid snapshot name')
  const destination = String(target ?? '').trim()
  if (destination.length === 0) throw new Error('memory: restore needs a "target" directory')
  if (!/^(?:[a-zA-Z]:[\\/]|\/)/.test(destination)) {
    throw new Error('memory: "target" must be an absolute path')
  }
  // A tool argument is not user authorization: without this boundary the model
  // could restore memory JSON into any directory on the machine.
  const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  const targetPath = resolve(destination)
  const inside = (path, root) => path === root || path.startsWith(root + sep)
  if (!inside(targetPath, home)) {
    throw new Error('memory: "target" must be an absolute directory inside $DSH_HOME')
  }
  const liveRoot = resolve(storageBasePath())
  if (inside(targetPath, liveRoot)) {
    throw new Error('memory: "target" must not be inside the live memory store')
  }
  const source = join(snapshotsPath(options.base ?? storageBasePath()), name)
  try {
    await stat(source)
  } catch {
    throw new Error(`memory: no snapshot named ${name}`)
  }
  let existing = []
  try {
    existing = await readdir(targetPath)
  } catch {
    /* missing target is the normal case */
  }
  if (existing.length > 0) {
    throw new Error(`memory: target ${targetPath} already exists and is not empty; restore into a new directory`)
  }
  // Recheck after the empty-directory test: a racing writer must not turn a
  // restore into an overwrite.
  await mkdir(targetPath, { recursive: true })
  let restored = 0
  const failed = []
  for (const table of COPIED_TABLES) {
    try {
      await stat(join(source, table))
    } catch {
      /* a table may legitimately be absent from an old snapshot */
      continue
    }
    try {
      await cp(join(source, table), join(targetPath, table), { recursive: true, force: false, errorOnExist: true })
      restored += await countJson(join(targetPath, table))
    } catch (error) {
      // A copy that fails here is not "an absent table": the target directory
      // may be unwritable or racing with another writer. Report it instead of
      // returning a successful restore with fewer files than the snapshot holds.
      failed.push({ table, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { target: targetPath, restored, failed }
}
