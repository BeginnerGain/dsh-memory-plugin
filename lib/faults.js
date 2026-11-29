/**
 * What went wrong and is still wrong — shown wherever a human or the model can
 * see it, and cleared as soon as that work succeeds again. One line per
 * subsystem; `summary()` is the compact form used in the digest header.
 *
 * There is deliberately **no `track()` helper**. Recording a fault and
 * swallowing the failure are separate decisions: the call site writes
 * `.catch(() => {})` so a broken subsystem never stops the agent, and
 * `faults.set()` only records. A helper that did both would hide that
 * discipline, and the first caller who forgot the catch would take the host
 * down — the exact bug this file exists to prevent.
 * @module lib/faults
 */

export class Faults {
  /** @type {Map<string, string>} key → human-readable text (no timestamps, no counts). */
  entries = new Map()

  /**
   * @param {string} key - subsystem name, e.g. `dynamic`.
   * @param {string} text - what is wrong, in words a person can act on.
   * @returns {void}
   */
  set(key, text) { this.entries.set(key, text) }

  /**
   * @param {...string} keys - subsystems whose work just succeeded.
   * @returns {void}
   */
  clear(...keys) { for (const key of keys) this.entries.delete(key) }

  /** @returns {string[]} one line per broken subsystem. */
  list() { return [...this.entries.values()] }

  /** @returns {string[]} the subsystem names only. */
  keys() { return [...this.entries.keys()] }

  /** @returns {string} `'dynamic, extract'`, or `''` when everything is fine. */
  summary() { return this.keys().join(', ') }
}

/**
 * @param {unknown} error - thrown value.
 * @returns {string} its message, or a string form.
 */
export const errorText = (error) => (error instanceof Error ? error.message : String(error))
