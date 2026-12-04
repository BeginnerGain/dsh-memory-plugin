/**
 * File-system fault injection.
 *
 * Everything that touches disk is exercised against the ways disks fail: the
 * file is missing, truncated mid-JSON, written by another process, or the target
 * directory is gone. The contract: a read reports "absent" rather than throwing,
 * a write reports the failure with its path, and no half-written file is ever
 * treated as truth.
 */
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'dsh-memory-fault-io-'))
process.env.DSH_HOME = home

const { readIndexFile, writeIndexFile, emptyIndex, indexedIdsOf } = await import('../lib/index-file.js')
const { createSnapshot, listSnapshots, pruneSnapshots, restoreSnapshot } = await import('../lib/snapshot.js')
const { createDebugLog, LOG_RING_SIZE } = await import('../lib/debug-log.js')
const { classifyExtractionError, isRetryableFailure, recordExtractionFailure, loadExtractionStats, addPendingReplay, clearPendingReplay, MAX_REPLAY_ATTEMPTS } = await import('../lib/extract-stats.js')
const { sessionsRoot, findSessionFile, readSessionEvents, messagesFromEvents } = await import('../lib/session-transcript.js')
const { createMarkdownExport } = await import('../lib/store-export.js')

const at = (name) => join(home, name)

// --- index file: missing / corrupt / truncated -------------------------------
// Reading is allowed to throw (the caller turns it into a degraded state with a
// reason); what it must never do is return a half-parsed object.
await assert.rejects(
  () => readIndexFile(at('missing.json')),
  (error) => error.code === 'ENOENT',
  'a missing index file is reported to the caller',
)
await writeFile(at('corrupt.json'), '{ "version": 5, "byId": ', 'utf8')
await assert.rejects(
  () => readIndexFile(at('corrupt.json')),
  /JSON|Unexpected|token/i,
  'a truncated index file is reported, not half-parsed',
)
await writeFile(at('null.json'), 'null', 'utf8')
assert.equal(await readIndexFile(at('null.json')), null, 'a literal null parses to null')
await writeFile(at('array.json'), '[]', 'utf8')
assert.ok(Array.isArray(await readIndexFile(at('array.json'))), 'an array parses as itself')
assert.equal(indexedIdsOf(await readIndexFile(at('array.json'))).size, 0, 'a non-index object contributes no ids')

// A write into a directory that does not exist must report, not hang or succeed.
await assert.rejects(
  () => writeIndexFile(at('no-such-dir/index.json'), home, { index: emptyIndex(), version: 6 }),
  'writing into a missing directory is reported as a failure',
)

// --- snapshots: absent source, missing target -------------------------------
const snapshots = await listSnapshots()
assert.ok(Array.isArray(snapshots), 'listing snapshots of an empty home is an array')

await assert.rejects(
  () => restoreSnapshot('no-such-snapshot', at('restored')),
  'restoring a snapshot that does not exist is an error',
)
// The live store must never be a restore target.
await assert.rejects(
  () => restoreSnapshot('anything', home),
  'restoring onto the home directory itself is refused',
)
await assert.doesNotReject(() => pruneSnapshots(), 'pruning snapshots with nothing to prune succeeds')

// --- debug log: an unwritable path degrades, it does not throw --------------
const unwritable = createDebugLog({ path: at('no-such-dir/debug.log') })
assert.doesNotThrow(() => unwritable.debugLog('event', 'k1'), 'logging to an unwritable path does not throw')
const ringOnly = createDebugLog({ path: at('debug.log') })
for (let i = 0; i < LOG_RING_SIZE + 20; i += 1) ringOnly.debugLog(`event ${i}`)
assert.ok(ringOnly.ring.length <= LOG_RING_SIZE, 'the ring is bounded')
assert.ok(ringOnly.ring.length > 0, 'the ring records even when the disk write is not awaited')
// Keyed events are de-duplicated: the same key with the same text writes once.
const keyed = createDebugLog({ path: at('debug2.log') })
keyed.debugLog('same', 'k')
keyed.debugLog('same', 'k')
assert.equal(keyed.ring.length, 1, 'an identical keyed event is logged once')

// --- extraction stats: a missing or corrupt file resets counters ------------
const emptyStats = { pending: [], failures: {} }
await assert.doesNotReject(() => loadExtractionStats(emptyStats), 'a missing stats file does not fail the plugin')
assert.equal(typeof classifyExtractionError(new Error('timed out after 30s')), 'string', 'a timeout is classified')
assert.equal(classifyExtractionError(new Error('timed out after 30s')), 'timeout', 'a timeout lands in its bucket')
assert.equal(isRetryableFailure('timeout'), true, 'a timeout is retryable')
assert.equal(isRetryableFailure('transcript'), false, 'a broken transcript is not retryable')
assert.doesNotThrow(() => recordExtractionFailure(emptyStats, new Error('boom')), 'recording a failure mutates stats safely')
assert.doesNotThrow(() => addPendingReplay(emptyStats, 's-1', new Error('boom')), 'adding a pending replay works')
assert.doesNotThrow(() => clearPendingReplay(emptyStats, 's-1'), 'clearing a pending replay works')
assert.ok(MAX_REPLAY_ATTEMPTS >= 1, 'the replay cap is a positive number')

// --- session transcript: missing files and torn JSONL -----------------------
assert.equal(typeof sessionsRoot(), 'string', 'the sessions root is resolvable')
assert.equal(findSessionFile('no-such-session'), null, 'a missing session resolves to null')
const missingSession = await readSessionEvents('no-such-session')
assert.equal(missingSession.ok, false, 'a missing session reports a failure instead of looking empty')
assert.match(String(missingSession.reason), /transcript/i, 'the failure names the missing transcript')
assert.deepEqual(messagesFromEvents(null), [], 'null events yield no messages')
assert.deepEqual(messagesFromEvents([{ type: 'nonsense' }]), [], 'unknown event types are ignored')

// --- markdown export: a hostile record set does not break the exporter -------
const exportFn = createMarkdownExport([
  { id: 'a', title: 'T', content: 'body', tags: ['x'], importance: 3 },
  { id: 'b', title: 42, content: null, tags: 'not-an-array' },
  { id: 'c' },
])
assert.doesNotThrow(() => exportFn(), 'exporting a hostile record set does not throw')

// The exporter writes its files without awaiting them, so the directory can still
// be settling when the test ends. Wait, then retry: a flaky teardown would make
// this suite look like a product failure.
await new Promise((resolve) => setTimeout(resolve, 150))
await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {})
console.log('memory io-fault self-test: OK')