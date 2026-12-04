/**
 * Corpus-policy actions: forget and the forgotten blocklist, the sweep, and
 * rescoring.
 *
 * These act on "what the store is allowed to contain" rather than on one record's
 * fields. Two of them are irreversible (`forget` deletes, `sweep` archives in
 * bulk), so both snapshot first by default and say where the recovery point is.
 * @module lib/admin-governance
 */

import { join } from 'node:path'
import { homedir } from 'node:os'
import { normalizeReason, requireId } from './fields.js'
import { hashContent, forgottenTitleKey } from './hashing.js'
import { shouldAutoArchive } from './tier.js'

/**
 * @param {string} action - forget | block | unblock | forgotten | sweep | rescore.
 * @param {object} ctx - dispatcher context (see `createActionContext`).
 * @returns {Promise<object>} tool output.
 */
export async function runGovernanceAdmin(action, ctx) {
  const { args, exec, store, records, forgottenTopics, ops, snapshotFor } = ctx

  switch (action) {
    case 'forget': {
      if (args?.confirm !== true) throw new Error('memory: forget is permanent; pass "confirm": true')
      const id = requireId(args?.id)
      const record = records.get(id)
      const snapName = await snapshotFor('forget')
      const removed = await store.remove(id)
      let blocked = false
      if (removed && args?.block !== false && record) {
        await store.blockTopic(record.title, normalizeReason(args?.reason) ?? 'forgotten', record.contentHash, record.content)
        blocked = true
      }
      if (removed) {
        ops.syncIndex(id, null, { remove: true })
      }
      const base = process.env.DSH_HOME || join(homedir(), '.dsh')
      const storagePath = join(base, 'storages', 'memory')
      const historyPath = join(storagePath, 'history', id)
      const forgottenPath = join(storagePath, 'forgotten', `f-${record ? forgottenTitleKey(record.title) : '<topic-key>'}.json`)
      const snapshotPath = snapName ? join(storagePath, 'snapshots', snapName) : ''
      return {
        action,
        count: removed ? 1 : 0,
        message: removed
          ? `Forgot memory [${id}] from ${join(storagePath, 'memories', `${id}.json`)}${blocked ? ` and blocked the topic at ${forgottenPath}` : ''}. Related history remains at ${historyPath};${snapshotPath ? ` the pre-forget snapshot remains at ${snapshotPath}.` : ' no pre-forget snapshot was confirmed.'}`
          : `No memory with id [${id}].`,
      }
    }

    case 'block': {
      const seedContent = typeof args?.content === 'string' ? args.content : ''
      const seedHash = seedContent ? hashContent(seedContent) : undefined
      const entry = await store.blockTopic(args?.title, normalizeReason(args?.reason) ?? 'manual block', seedHash, seedContent || undefined)
      return {
        action,
        count: 1,
        message: `Blocked topic "${entry.title}"; future saves with this title${seedContent ? ', exact content, or closely matching content' : ' or exact content'} are rejected.`,
      }
    }

    case 'unblock': {
      const removed = await store.unblockTopic(args?.title)
      return {
        action,
        count: removed ? 1 : 0,
        message: removed ? `Unblocked topic "${args?.title}".` : `No blocked topic "${args?.title}".`,
      }
    }

    case 'forgotten': {
      const entries = [...forgottenTopics.values()]
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, 50)
      return {
        action,
        count: entries.length,
        message: entries.length > 0
          ? `Forgotten topics (${entries.length}): ${entries.map((entry) => `"${entry.title}"`).join(', ')}. Use "unblock" with a title to allow it again.`
          : 'The forgotten list is empty.',
      }
    }

    case 'sweep': {
      if (args?.dryRun === true) {
        const now = Date.now()
        const candidates = [...records.values()].filter((record) => shouldAutoArchive(record, now))
        return {
          action,
          count: candidates.length,
          message: candidates.length > 0
            ? `Dry run: would archive ${candidates.map((record) => `[${record.id}] ${record.title}`).join('; ')}.`
            : 'Dry run: no records meet the archive rule (importance <= 1, unused for 90 days, not pinned or anchored).',
        }
      }
      // Predict the same set sweepArchive will touch, so a sweep that can do nothing
      // does not churn the snapshot ring (which would evict a meaningful snapshot).
      const sweepNow = Date.now()
      const willArchive = [...records.values()].some((record) => shouldAutoArchive(record, sweepNow))
      const snapName = willArchive ? await snapshotFor('sweep') : ''
      const archived = await ops.sweepArchive('manual')
      return {
        action,
        count: archived.length,
        message: archived.length > 0
          ? `Archived ${archived.length} low-importance record(s): ${archived.map((record) => `[${record.id}] ${record.title}`).join('; ')}.${snapName ? ` Snapshot: ${snapName}.` : ''}`
          : 'No records met the archive rule (importance <= 1, unused for 90 days, not pinned or anchored).',
      }
    }

    case 'rescore': {
      const result = await ops.rescoreRecords(exec, args)
      return {
        action,
        count: result.updated,
        message: result.message,
      }
    }

    default:
      throw new Error(`memory: ${JSON.stringify(action)} is not a governance action`)
  }
}
