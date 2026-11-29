/**
 * Release checklist for dsh-memory-plugin.
 *
 * This is the check that runs right before packaging: it verifies the manifest,
 * the tarball's file list, the version/README agreement, and that every module
 * actually imports. It deliberately does not run the test suites (those are
 * separate files) and does not call npm — `npm pack` is only used as a
 * cross-check by the caller, so this script works offline and inside a
 * file-sandbox that cannot write the global npm cache.
 *
 * Exit code 0 means "nothing blocking"; warnings do not fail the run.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const rows = []
const ok = (name, detail = '') => rows.push({ level: 'ok', name, detail })
const warn = (name, detail = '') => rows.push({ level: 'warn', name, detail })
const fail = (name, detail = '') => rows.push({ level: 'fail', name, detail })

async function exists(path) {
  try {
    await stat(join(root, path))
    return true
  } catch {
    return false
  }
}

/** Expand the subset of globs `package.json#files` actually uses here. */
async function expand(pattern) {
  if (!pattern.includes('*')) return (await exists(pattern)) ? [pattern] : []
  const slash = pattern.lastIndexOf('/')
  const dir = pattern.slice(0, slash)
  const bare = pattern.slice(slash + 1)
  if (!bare.startsWith('*.') || bare.slice(1).includes('*')) return []
  const ext = bare.slice(1)
  let names = []
  try {
    names = (await readdir(join(root, dir), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
      .map((entry) => `${dir}/${entry.name}`)
  } catch {
    return []
  }
  return names.sort()
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------
let manifest
let fatal = false
try {
  manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  ok('package.json parses')
} catch (error) {
  fatal = true
  fail('package.json parses', error.message)
}

if (manifest) {
  for (const field of ['name', 'version', 'type', 'main', 'exports', 'license']) {
    if (manifest[field] === undefined) fail(`manifest has "${field}"`)
  }
  if (manifest.type !== 'module') fail('manifest type is "module"')
  const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
  if (semver.test(String(manifest.version))) ok(`version ${manifest.version} is semver`)
  else fail('version is semver', String(manifest.version))
  if (!manifest.dsh?.bundle?.patch) fail('manifest declares dsh.bundle.patch')
  else if (!(await exists(manifest.dsh.bundle.patch))) fail('dsh.bundle.patch exists', manifest.dsh.bundle.patch)
  else ok('dsh.bundle.patch exists')

  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    if (String(target).includes('*')) {
      const expanded = await expand(String(target).replace('./', ''))
      if (expanded.length === 0) fail(`exports["${key}"] matches files`, String(target))
      else ok(`exports["${key}"] matches ${expanded.length} file(s)`)
    } else if (!(await exists(String(target)))) {
      fail(`exports["${key}"] exists`, String(target))
    } else {
      ok(`exports["${key}"] exists`)
    }
  }
  if (!manifest.engines?.node) warn('manifest declares engines.node')
  else ok(`engines.node ${manifest.engines.node}`)
  if (!manifest.keywords?.length) warn('manifest has keywords')
  if (!manifest.scripts?.test) warn('manifest has scripts.test (one-command suite runner)')
  if (!manifest.description) fail('manifest has description')
}

// ---------------------------------------------------------------------------
// Packaging: everything shipped, nothing private
// ---------------------------------------------------------------------------
let shipped = []
if (manifest) {
  for (const pattern of manifest.files ?? []) {
    const matched = await expand(pattern)
    if (matched.length === 0) fail(`files pattern "${pattern}" matches something`)
    else {
      ok(`files "${pattern}" -> ${matched.length} file(s)`)
      shipped.push(...matched)
    }
  }
  shipped.push('package.json')
  if (await exists('LICENSE')) shipped.push('LICENSE')
  else warn('LICENSE file present', 'package.json says MIT but no LICENSE ships')
  for (const name of ['README.md', 'README.zh-CN.md']) {
    if (!(await exists(name))) continue
    if (!shipped.includes(name)) shipped.push(name)
  }
  const unique = [...new Set(shipped)].sort()
  const libFiles = (await readdir(join(root, 'lib'), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => `lib/${entry.name}`)
  const missingLib = libFiles.filter((file) => !unique.includes(file))
  if (missingLib.length === 0) ok(`all ${libFiles.length} lib/*.js files ship`)
  else fail('all lib/*.js files ship', missingLib.join(', '))

  const privateFiles = unique.filter((file) => file.startsWith('test/'))
  if (privateFiles.length === 0) ok('no test files ship')
  else fail('no test files ship', privateFiles.join(', '))

  const missingShipped = []
  let bytes = 0
  for (const file of unique) {
    try {
      bytes += (await stat(join(root, file))).size
    } catch {
      missingShipped.push(file)
    }
  }
  if (missingShipped.length === 0) ok(`package manifest resolves (${unique.length} files, ${Math.round(bytes / 1024)} KiB unpacked)`)
  else fail('every shipped path exists', missingShipped.join(', '))
}

// ---------------------------------------------------------------------------
// Version and README agreement
// ---------------------------------------------------------------------------
if (manifest) {
  let readme = ''
  try {
    readme = await readFile(join(root, 'README.md'), 'utf8')
  } catch {
    fail('README.md exists')
  }
  if (readme) {
    const latest = /## Changes in (\d+\.\d+\.\d+)/.exec(readme)
    if (!latest) fail('README has a "## Changes in <version>" section')
    else if (latest[1] !== manifest.version) fail('README newest change section matches package.version', `README ${latest[1]}, package ${manifest.version}`)
    else ok(`README newest change section is ${latest[1]}`)

    const referenced = [...new Set([...readme.matchAll(/test\/[A-Za-z0-9._-]+\.mjs/g)].map((match) => match[0]))]
    const missingRefs = []
    for (const file of referenced) {
      if (!(await exists(file))) missingRefs.push(file)
    }
    if (referenced.length === 0) warn('README references its test files')
    else if (missingRefs.length > 0) fail('README test references exist', missingRefs.join(', '))
    else ok(`README test references exist (${referenced.length})`)
  }
}

// ---------------------------------------------------------------------------
// Locale and patch
// ---------------------------------------------------------------------------
for (const locale of ['locale/en.json', 'locale/zh.json']) {
  try {
    const parsed = JSON.parse(await readFile(join(root, locale), 'utf8'))
    if (parsed && typeof parsed === 'object') ok(`${locale} parses`)
    else fail(`${locale} parses`)
  } catch (error) {
    fail(`${locale} parses`, error.message)
  }
}
try {
  const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
  if (patch.trim().length === 0) fail('cordis.patch.yml is not empty')
  else ok('cordis.patch.yml is present')
} catch (error) {
  fail('cordis.patch.yml is present', error.message)
}

// ---------------------------------------------------------------------------
// Import smoke test: a broken import ships green tests and dies on load
// ---------------------------------------------------------------------------
try {
  const mod = await import(pathToFileURL(join(root, 'index.js')).href)
  if (typeof mod.apply !== 'function') fail('index.js exports apply()')
  else if (!Array.isArray(mod.inject) || mod.inject.length === 0) fail('index.js exports inject[]')
  else if (mod.name !== 'memory') fail('index.js exports name "memory"')
  else ok(`index.js imports and exports apply/inject (${mod.inject.length} services)`)
} catch (error) {
  fail('index.js imports without error', error.message)
}
for (const file of (await readdir(join(root, 'lib'))).filter((name) => name.endsWith('.js')).sort()) {
  try {
    await import(pathToFileURL(join(root, 'lib', file)).href)
  } catch (error) {
    fail(`lib/${file} imports without error`, error.message)
  }
}
ok(`lib modules import (${(await readdir(join(root, 'lib'))).filter((name) => name.endsWith('.js')).length} files)`)

// ---------------------------------------------------------------------------
// Suite inventory, so "the tests pass" names what was run
// ---------------------------------------------------------------------------
try {
  const suites = (await readdir(join(root, 'test'))).filter((name) => name.endsWith('-selftest.mjs'))
  const faultSuites = suites.filter((name) => name.startsWith('fault-'))
  ok(`test inventory: ${suites.length} suites (${faultSuites.length} fault-injection)`)
} catch {
  fail('test/ directory is readable')
}

function report() {
  if (fatal) {
    for (const row of rows) {
      const mark = row.level === 'ok' ? ' ok ' : row.level === 'warn' ? 'WARN' : 'FAIL'
      console.log(`${mark}  ${row.name}${row.detail ? ` — ${row.detail}` : ''}`)
    }
    console.log('\nrelease check aborted: package.json is unreadable')
    process.exitCode = 1
    return
  }
  for (const row of rows) {
    const mark = row.level === 'ok' ? ' ok ' : row.level === 'warn' ? 'WARN' : 'FAIL'
    console.log(`${mark}  ${row.name}${row.detail ? ` — ${row.detail}` : ''}`)
  }
  const counts = {
    ok: rows.filter((row) => row.level === 'ok').length,
    warn: rows.filter((row) => row.level === 'warn').length,
    fail: rows.filter((row) => row.level === 'fail').length,
  }
  console.log(`\nrelease check: ${counts.ok} passed, ${counts.warn} warning(s), ${counts.fail} failure(s)`)
  if (counts.fail > 0) process.exitCode = 1
}

report()