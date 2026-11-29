/**
 * Plugin settings: config in, one normalized object out.
 *
 * Every default lives here so the rest of the plugin never has to answer "what
 * happens when the key is missing" twice. Kept pure (no `ctx`, no I/O) so a test
 * can assert the defaults without booting a store.
 * @module lib/settings
 */

import {
  PROMPT_RECORDS, IDENTITY_RECORDS, IDENTITY_CONTENT_CHARS, IDENTITY_BUDGET_CHARS,
  PROMPT_BUDGET_CHARS, MAX_WRITE_LOG, DYNAMIC_RECORDS,
  INDEX_CATEGORIES, DEFAULT_RESIDENT_CATEGORIES,
} from './constants.js'
import { positiveInt, normalizeCategoryList } from './normalize.js'
import { DYNAMIC_COOLDOWN_TURNS } from './cooldown.js'

/**
 * `positiveInt` treats 0 as "missing", but `dynamicCooldownTurns: 0` is a
 * meaningful setting ("off"), so this one needs its own parser.
 * @param {unknown} value - candidate.
 * @param {number} fallback - default.
 * @returns {number} non-negative integer or the fallback.
 */
export function nonNegativeInt(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback
}

/**
 * @param {object} [config] - plugin config from the profile.
 * @returns {object} normalized settings.
 */
export function parseSettings(config = {}) {
  return {
    readOnly: config?.readOnly === true,
    allowSensitive: config?.allowSensitive === true,
    promptBudgetChars: positiveInt(config?.promptBudgetChars, PROMPT_BUDGET_CHARS),
    maxPromptRecords: positiveInt(config?.maxPromptRecords, PROMPT_RECORDS),
    identityBlock: config?.identityBlock !== false,
    identityRecords: positiveInt(config?.identityRecords, IDENTITY_RECORDS),
    identityContentChars: positiveInt(config?.identityContentChars, IDENTITY_CONTENT_CHARS),
    identityBudgetChars: positiveInt(config?.identityBudgetChars, IDENTITY_BUDGET_CHARS),
    auditLogLimit: positiveInt(config?.auditLogLimit, MAX_WRITE_LOG),
    snapshotBeforeBulk: config?.snapshotBeforeBulk !== false,
    dynamicAdmission: config?.dynamicAdmission !== false,
    dynamicMaxRecords: positiveInt(config?.dynamicMaxRecords, DYNAMIC_RECORDS),
    dynamicCooldownTurns: nonNegativeInt(config?.dynamicCooldownTurns, DYNAMIC_COOLDOWN_TURNS),
    categories: normalizeCategoryList(config?.categories, INDEX_CATEGORIES),
    residentCategories: normalizeCategoryList(
      config?.residentCategories,
      DEFAULT_RESIDENT_CATEGORIES,
      { allowEmpty: true },
    ),
  }
}
