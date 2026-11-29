/**
 * The one-line debug log: keyed de-duplication, bounded ring, size rotation.
 *
 * The old log wrote the same injection twice per request and grew to 1 MB in
 * four days; 94% of its lines were byte-identical repeats. A keyed line is
 * written only when its text actually changes. `debugLog` is called from every
 * subsystem, so it must never throw and must never block: write errors are
 * swallowed (a missing log is not a broken plugin), and the last lines also stay
 * in memory so "what did the last injections look like" is answerable.
 * @module lib/debug-log
 */

import { writeFile } from 'node:fs/promises'
import { renameSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Keep the on-disk log from growing without bound across upgrades. */
export const LOG_ROTATE_BYTES = 2 * 1024 * 1024
/** How many recent lines stay in memory for `memory debug` (no disk cost). */
export const LOG_RING_SIZE = 200

/**
 * @param {{ path?: string, rotateBytes?: number, ringSize?: number, readOnly?: boolean }} [options] - overrides, mainly for tests.
 * @returns {{ debugLog: (text: string, key?: string) => void, ring: string[], path: string }} log writer.
 */
export function createDebugLog(options = {}) {
  const logPath = options.path
    ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'memory-plugin-debug.log')
  const rotateBytes = options.rotateBytes ?? LOG_ROTATE_BYTES
  const ringSize = options.ringSize ?? LOG_RING_SIZE
  // `readOnly` means no write reaches the disk, including this diagnostic file.
  // The ring still fills so `debug` can show the recent lines in memory.
  const readOnly = options.readOnly === true
  /** @type {string[]} last few log lines, in memory only. */
  const ring = []
  /** @type {Map<string, string>} key → last text written, so an unchanged event is not logged twice. */
  const lastByKey = new Map()

  if (!readOnly) {
    try {
      if (statSync(logPath).size > rotateBytes) {
        // Windows `rename` refuses to overwrite, so drop the previous `.1` first
        // rather than leaving rotation silently disabled from the second round on.
        try { unlinkSync(`${logPath}.1`) } catch { /* none yet */ }
        renameSync(logPath, `${logPath}.1`)
      }
    } catch { /* absent or unwritable: nothing to rotate */ }
  }

  /**
   * Append one log line, skipping repeats of the same keyed event.
   * @param {string} text - line body.
   * @param {string} [key] - event identity; omit to always write.
   * @returns {void}
   */
  function debugLog(text, key = '') {
    if (key) {
      if (lastByKey.get(key) === text) return
      lastByKey.set(key, text)
    }
    const line = `[${new Date().toISOString()}] ${text}`
    ring.push(line)
    while (ring.length > ringSize) ring.shift()
    if (readOnly) return
    writeFile(logPath, `${line}\n`, { flag: 'a' }).catch(() => {})
  }

  return { debugLog, ring, path: logPath }
}
