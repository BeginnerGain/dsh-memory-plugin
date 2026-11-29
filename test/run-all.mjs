/**
 * One-command suite runner: `npm test`.
 *
 * Runs every test file in this directory in a child process, inheriting stdio,
 * and stops at the first failure. `memory-harness.mjs` is a shared helper, not a
 * suite, so it is skipped. Each suite gets its own process so one leaked timer
 * or a session-level DSH_HOME cannot change the next suite's result.
 */
import { readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const HELPERS = new Set(['run-all.mjs', 'memory-harness.mjs'])
const suites = (await readdir(testDir))
  .filter((name) => name.endsWith('.mjs') && !HELPERS.has(name))
  .sort()

let passed = 0
const failed = []
const startedAt = Date.now()
for (const file of suites) {
  process.stdout.write(`=== ${file} ===\n`)
  const result = spawnSync(process.execPath, [join(testDir, file)], {
    stdio: 'inherit',
    env: process.env,
  })
  if (result.status !== 0) {
    failed.push({ file, status: result.status ?? result.signal })
    process.stderr.write(`FAILED: ${file} (exit ${result.status ?? result.signal})\n`)
    continue
  }
  passed += 1
}

const summary = { suites: suites.length, passed, failed: failed.length, elapsedMs: Date.now() - startedAt }
console.log(`\n${JSON.stringify(summary)}`)
if (failed.length > 0) {
  for (const item of failed) console.error(`- ${item.file} (exit ${item.status})`)
  process.exitCode = 1
}