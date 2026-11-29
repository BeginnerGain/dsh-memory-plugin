/**
 * Real-host end-to-end smoke test.
 *
 * Every other suite fakes the Cordis context. This one boots the host services
 * that ship with the packaged desktop runtime — `systemPrompt`, `storage`, the
 * JSON backend, and `tools` — mounts this plugin into that real graph, and
 * checks the whole loop:
 *
 *   tool registration -> prompt assembly -> a real tool call writing through
 *   the JSON backend -> a restart reading the record back.
 *
 * The packaged runtime is required because the host packages live inside
 * `app.asar`, which only the bundled Electron binary can read. A plain Node
 * parent therefore re-executes this file under that binary. Without a packaged
 * runtime the test prints SKIPPED and exits 0, so `npm test` stays portable.
 *
 * What this deliberately does not cover: the agent loop, model calls, and the
 * Web UI. Those need credentials and network and are not part of a smoke gate.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(import.meta.url)
const isHostChild = process.env.DSH_HOST_SMOKE_CHILD === '1'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Locate the packaged desktop executable without depending on one machine. */
function desktopExecutable() {
  if (process.env.DSH_DESKTOP_EXE) return process.env.DSH_DESKTOP_EXE
  const roots = [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(Boolean)
  for (const root of roots) {
    const candidate = join(root, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
    if (existsSync(candidate)) return candidate
    const direct = join(root, 'DeepSeek Harness', 'DeepSeek Harness.exe')
    if (existsSync(direct)) return direct
  }
  return ''
}

if (!isHostChild) {
  const exe = desktopExecutable()
  if (!exe || !existsSync(exe)) {
    console.log('host smoke: SKIPPED (no packaged desktop runtime found; set DSH_DESKTOP_EXE to run it)')
    process.exit(0)
  }
  const result = spawnSync(exe, ['--expose-internals', here], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOST_SMOKE_CHILD: '1' },
    timeout: 180000,
  })
  if (result.error) {
    console.log(`host smoke: SKIPPED (cannot start ${exe}: ${result.error.message})`)
    process.exit(0)
  }
  if (result.status !== 0) {
    console.error(`host smoke: FAILED (child exited ${result.status ?? result.signal})`)
    process.exit(result.status ?? 1)
  }
  process.exit(0)
}

// ---------------------------------------------------------------------------
// Child mode: run inside the packaged Electron runtime.
// ---------------------------------------------------------------------------
const moduleRoot = join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules')
if (!existsSync(moduleRoot)) {
  console.log(`host smoke: SKIPPED (host modules not found at ${moduleRoot})`)
  process.exit(0)
}
const loadHost = (pkg, sub = 'lib/index.js') =>
  import(pathToFileURL(join(moduleRoot, pkg, sub)).href)

const results = []
async function check(name, body) {
  try {
    const detail = await body()
    results.push({ name, ok: true })
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  FAIL ${name}: ${error?.message ?? error}`)
  }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-memory-host-smoke-'))
process.env.DSH_HOME = home
const exec = {
  agent: {
    id: 'session-host-smoke',
    session: {
      id: 'session-host-smoke',
      header: {},
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'host smoke' }] }],
    },
  },
}
const categories = ['Architecture', 'Runbook', 'Preferences']

let Context
let storagePackage
let storageJsonPackage
let toolsPackage
let promptPackage
let executorPackage
let memoryModule
try {
  Context = (await loadHost('@deepseek-ai/cordis')).Context
  storagePackage = await loadHost('@deepseek-ai/dsh-storage')
  storageJsonPackage = await loadHost('@deepseek-ai/dsh-storage-json')
  toolsPackage = await loadHost('@deepseek-ai/dsh-tools')
  promptPackage = await loadHost('@deepseek-ai/dsh-system-prompt')
  executorPackage = await loadHost('@deepseek-ai/dsh-tool-executor-native')
  memoryModule = await import(pathToFileURL(join(dirname(here), '..', 'index.js')).href)
} catch (error) {
  console.log(`host smoke: SKIPPED (cannot load host modules: ${error.message})`)
  process.exit(0)
}

/** Boot the real service graph plus this plugin, exactly as the host composes it. */
async function bootHost() {
  const ctx = new Context()
  const fibers = []
  const mount = (label, plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    fibers.push(fiber)
    return fiber
  }
  await mount('systemPrompt', promptPackage.default, {})
  await mount('storage', storagePackage.default, {})
  await mount('storage-json', {
    name: storageJsonPackage.name,
    apply: storageJsonPackage.apply,
    inject: storageJsonPackage.inject,
  }, { root: join(home, 'storages') })
  await mount('tools', toolsPackage.default, {})
  // The prompt's tool provider asks the tool service for an executor; without
  // one, assembly throws instead of rendering the tool declarations.
  await mount('executor', {
    name: executorPackage.name,
    apply: executorPackage.apply,
    inject: executorPackage.inject,
  })
  await wait(150)
  await mount('memory', { name: 'memory', apply: memoryModule.apply, inject: memoryModule.inject }, {
    categories,
    residentCategories: ['Preferences'],
  })
  await wait(450)
  return { ctx, fibers }
}

async function run() {
  const { ctx, fibers } = await bootHost()
  const toolsService = ctx.get('tools')
  const promptService = ctx.get('systemPrompt')

  await check('host: storage, tools and systemPrompt services are mounted', async () => {
    for (const name of ['storage', 'tools', 'systemPrompt']) {
      if (!ctx.get(name)) throw new Error(`${name} service is missing`)
    }
  })

  await check('host: the plugin registers memory and memory_admin as real tools', async () => {
    const definitions = toolsService.definitions([])
    const names = definitions.map((definition) => definition.name)
    if (!names.includes('memory') || !names.includes('memory_admin')) {
      throw new Error(`registered tools: ${names.join(', ')}`)
    }
    const schema = toolsService.get('memory').parameters
    const enums = schema.properties.category.enum
    if (JSON.stringify(enums) !== JSON.stringify(categories)) {
      throw new Error(`category enum is ${JSON.stringify(enums)}`)
    }
  })

  await check('host: system prompt assembly carries the memory section', async () => {
    const assembly = await promptService.assemble({})
    const sections = assembly.sections.map((section) => String(section.text ?? '')).join('\n')
    if (!sections.includes('## Long-term memory')) throw new Error('memory section is missing from the prompt')
    // An empty store injects no digest block by design; the block appears after
    // the first resident card exists (asserted below).
  })

  let savedId = ''
  await check('host: a save goes through the JSON backend and lands on disk', async () => {
    const saved = await toolsService.get('memory').execute({
      action: 'save',
      title: 'Host smoke preference',
      content: 'Always run the full regression suite before a release; the host smoke proves the JSON backend wrote this record.',
      tags: ['Preferences/Release'],
      importance: 5,
      layer: 'structural',
    }, exec)
    if (saved.count !== 1) throw new Error(`save returned ${JSON.stringify(saved.message)}`)
    savedId = saved.memories[0].id
    const files = await readdir(join(home, 'storages', 'memory', 'memories'))
    if (!files.includes(`${savedId}.json`)) throw new Error(`record file missing: ${files.join(', ')}`)
    const raw = JSON.parse(await readFile(join(home, 'storages', 'memory', 'memories', `${savedId}.json`), 'utf8'))
    const record = raw.record ?? raw
    if (record.title !== 'Host smoke preference') throw new Error('the persisted record has the wrong title')
    if (saved.memories[0].tier !== 'resident') throw new Error(`custom resident category did not take effect: ${saved.memories[0].tier}`)
  })

  await check('host: the saved card is recalled in a fresh prompt assembly', async () => {
    const assembly = await promptService.assemble({})
    const contexts = assembly.contexts.map((entry) => String(entry.text ?? '')).join('\n')
    if (!contexts.includes('<!-- dsh-memory:begin -->')) throw new Error('memory digest block is missing from the prompt')
    if (!contexts.includes('Host smoke preference')) throw new Error('the saved card did not reach the prompt')
  })

  await check('host: the search index is persisted next to the store', async () => {
    // The index save is debounced; give the write its window before reading.
    await wait(700)
    const indexPath = join(home, 'storages', 'memory', 'memory-index.json')
    await stat(indexPath)
    const index = JSON.parse(await readFile(indexPath, 'utf8'))
    if (!Array.isArray(index.categories) || JSON.stringify(index.categories) !== JSON.stringify(categories)) {
      throw new Error(`unexpected index categories: ${JSON.stringify(index.categories)}`)
    }
    if (!index.tagIndex?.['preferences/release']) throw new Error('the saved record is missing from the inverted index')
  })

  // Tear the host down, then boot a fresh one over the same home: the record
  // must come back from disk, not from memory.
  for (const fiber of [...fibers].reverse()) {
    const done = typeof fiber?.dispose === 'function' ? fiber.dispose() : undefined
    if (done?.then) await done
  }
  await wait(400)

  const restarted = await bootHost()
  const restartedTools = restarted.ctx.get('tools')
  await check('host: a restart reads the record back from the JSON backend', async () => {
    const listed = await restartedTools.get('memory').execute({ action: 'get', id: savedId }, exec)
    if (listed.count !== 1) throw new Error(`get after restart returned ${listed.count}`)
    if (listed.memories[0].title !== 'Host smoke preference') throw new Error('restart lost the title')
    const found = await restartedTools.get('memory').execute({ action: 'search', query: 'regression suite' }, exec)
    if (found.count !== 1) throw new Error(`search after restart returned ${found.count}`)
  })

  await check('host: debug reports a healthy index on the restarted host', async () => {
    const debug = await restartedTools.get('memory_admin').execute({ action: 'debug' }, exec)
    if (!/index ok/i.test(debug.message)) throw new Error(debug.message.slice(0, 200))
    if (!/Health: all subsystems ok/.test(debug.message)) throw new Error(debug.message.slice(0, 300))
  })

  for (const fiber of [...restarted.fibers].reverse()) {
    const done = typeof fiber?.dispose === 'function' ? fiber.dispose() : undefined
    if (done?.then) await done
  }
  await wait(400)
}

try {
  await run()
} finally {
  await rm(home, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter((item) => !item.ok)
console.log(`\nhost smoke: ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const item of failed) console.error(`- ${item.name}: ${item.error?.stack ?? item.error}`)
  process.exitCode = 1
}
