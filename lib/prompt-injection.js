/**
 * The per-request prompt block: cached resident half, per-turn dynamic half.
 *
 * This is the only place the injected memory text is produced. It is split out
 * of `index.js` because it has one job and three failure modes of its own
 * (digest build, dynamic lookup, fault line), and because the cache rule —
 * rebuild only when a write changed the resident half — is easier to trust when
 * it sits next to nothing else.
 * @module lib/prompt-injection
 */

import { residentDigest, composeDigest } from './tiers.js'
import { errorText } from './faults.js'

/**
 * @param {object} deps - `{ store, records, settings, faults, debugLog, dynamicIds, onShown }`.
 * @returns {{ text: () => string }} the prompt context callback.
 */
export function createPromptInjection({ store, records, settings, faults, debugLog, dynamicIds, onShown }) {
  /**
   * Cached resident half of the prompt block, keyed by `store.digestVersion`.
   *
   * Version -1 on start, so the first request always builds it. Only writes
   * that can change the block bump the version; a plain search or get does not.
   */
  let residentCache = { version: -1, value: null }

  /** @returns {string} the memory block, or '' when nothing is stored. */
  function text() {
    const ids = typeof dynamicIds === 'function' ? dynamicIds() : []
    const version = store.digestVersion
    let resident = residentCache.version === version ? residentCache.value : null
    if (!resident) {
      try {
        resident = residentDigest(records, settings)
        residentCache = { version, value: resident }
        faults.clear('digest')
        // Logged on rebuild, not per request: the same content was the bulk of
        // the old log, and "it was rebuilt" is the event worth recording.
        debugLog(`digest rebuilt: version=${version} records=${records.size} resident=${resident.empty ? 0 : resident.residentUsed}`, `digest:${version}`)
      } catch (error) {
        // A digest that cannot be built must not break the prompt: degrade to
        // the fault line only, and try again on the next request.
        faults.set('digest', `提示词装配失败：${errorText(error)}`)
        resident = { empty: true }
      }
    }
    return composeDigest(resident, records, settings, {
      dynamicIds: ids,
      faultLine: faults.summary(),
      onShown,
    })
  }

  return { text }
}
