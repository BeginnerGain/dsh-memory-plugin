/**
 * Tiering, residency, evidence ranking, record views, and system-prompt digest
 * assembly — compatibility barrel.
 *
 * The rules live in four single-purpose modules; this file only re-exports them
 * so existing imports keep working. New code should import from the module that
 * owns the question:
 *
 * - `lib/tier.js`        — is it resident, how important, may it be archived
 * - `lib/evidence.js`    — where the content came from and how strong that is
 * - `lib/digest.js`      — how a card is worded, packed, and injected
 * - `lib/record-view.js` — how a record is shown back to the model
 *
 * @module lib/tiers
 */

export * from './tier.js'
export * from './evidence.js'
export * from './digest.js'
export * from './record-view.js'
