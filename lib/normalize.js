/**
 * Normalization, validation, hashing, and basic record helpers — compatibility
 * barrel.
 *
 * The code lives in four single-purpose modules; this file only re-exports them
 * so existing imports (`from './normalize.js'`, `from './utils.js'`) keep
 * working. New code should import from the module that owns the question:
 *
 * - `lib/fields.js`   — parse/normalize a tool argument or a record field
 * - `lib/stored.js`   — normalize a record/log entry read from disk
 * - `lib/hashing.js`  — content, chain, store-root, and forgotten-topic hashes
 * - `lib/lookup.js`   — find/require a record, and message text helpers
 *
 * @module lib/normalize
 */

export * from './fields.js'
export * from './stored.js'
export * from './hashing.js'
export * from './lookup.js'
