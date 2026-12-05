#!/usr/bin/env node
/**
 * T11 board benchmark: separate spans, pinned environment, raw samples.
 *
 * The benchmark is deliberately a *reader* of the built packages: it calls the
 * same projector, the same board read service and (optionally) the same Beads
 * adapter the product mounts. It never writes a task graph through the board and
 * never touches a live DSH home. Beads runs in a disposable workspace under the
 * system temp directory; the browser runs the built client bundle in headless
 * Chrome against a synthetic snapshot.
 *
 * Modes:
 *   projector  pure projection + JSON, no IO;
 *   store      real SQLite store (attempt batch + board read service);
 *   beads      real bd workspace seeded through `bd import`;
 *   browser    built client bundle in headless Chrome;
 *   all        every available mode (a missing dependency is SKIP, never PASS).
 *
 * Sampling: 5 cold + 50 warm by default. `--quick` lowers the warm count and is
 * explicitly a developer mode; its numbers are not production evidence.
 *
 * Usage:
 *   node scripts/bench-board.mjs --mode=projector --out .tmp/bench.json
 *   node scripts/bench-board.mjs --mode=all --assert
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { cpus, tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import { fixture, percentile, stats, textOf } from './lib/bench-board-fixtures.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
const built = {
  contracts: join(repoRoot, 'packages/contracts/lib/index.js'),
  core: join(repoRoot, 'packages/core/lib/index.js'),
  controller: join(repoRoot, 'packages/controller/lib/index.js'),
  storage: join(repoRoot, 'packages/storage/lib/index.js'),
  execution: join(repoRoot, 'packages/execution/lib/index.js'),
  beads: join(repoRoot, 'packages/beads-adapter/lib/index.js'),
}
const clientBundle = join(repoRoot, 'packages/web/lib/client.js')

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage(message) {
  if (message !== undefined) process.stderr.write(`bench-board: ${message}\n`)
  process.stderr.write(
    'usage: node scripts/bench-board.mjs [--mode=projector|store|beads|browser|all] '
    + '[--count=100,500,1000,2000] [--cold=5] [--warm=50] [--seed=7] [--quick] '
    + '[--out=<json>] [--assert] [--bd=<path>] [--chrome=<path>] [--dsh-checkout=<dir>]\n',
  )
  process.exit(2)
}

function parseArgs(argv) {
  const options = {
    mode: 'projector',
    counts: [100, 500, 1000, 2000],
    cold: 5,
    warm: 50,
    seed: 7,
    quick: false,
    out: undefined,
    assert: false,
    bd: undefined,
    chrome: undefined,
    dshCheckout: undefined,
  }
  for (const arg of argv) {
    if (arg === '--quick') {
      options.quick = true
      options.cold = 1
      options.warm = 5
      continue
    }
    if (arg === '--assert') {
      options.assert = true
      continue
    }
    const [name, value] = arg.split('=', 2)
    if (value === undefined) usage(`unknown argument ${arg}`)
    switch (name) {
      case '--mode':
        if (!['projector', 'store', 'beads', 'browser', 'all'].includes(value)) usage(`unknown mode ${value}`)
        options.mode = value
        break
      case '--count':
        options.counts = value.split(',').map(part => Number.parseInt(part, 10)).filter(Number.isSafeInteger)
        if (options.counts.length === 0 || options.counts.some(count => count < 1)) usage('--count needs positive integers')
        break
      case '--cold':
        options.cold = Number.parseInt(value, 10)
        if (!Number.isSafeInteger(options.cold) || options.cold < 1) usage('--cold needs a positive integer')
        break
      case '--warm':
        options.warm = Number.parseInt(value, 10)
        if (!Number.isSafeInteger(options.warm) || options.warm < 1) usage('--warm needs a positive integer')
        break
      case '--seed':
        options.seed = Number.parseInt(value, 10)
        if (!Number.isSafeInteger(options.seed)) usage('--seed needs an integer')
        break
      case '--out':
        options.out = resolve(value)
        break
      case '--bd':
        options.bd = resolve(value)
        break
      case '--chrome':
        options.chrome = resolve(value)
        break
      case '--dsh-checkout':
        options.dshCheckout = resolve(value)
        break
      default:
        usage(`unknown argument ${arg}`)
    }
  }
  if (options.quick) options.warm = Math.min(options.warm, 5)
  return options
}

const options = parseArgs(process.argv.slice(2))

/** Strip machine-specific absolute paths from a skip/error message. */
function sanitize(text) {
  return String(text).replace(/[A-Za-z]:\\[^\r\n)]+/g, '<path>')
}

// ---------------------------------------------------------------------------
// Statistics and output
// ---------------------------------------------------------------------------

function round(value) {
  return typeof value === 'number' ? Math.round(value * 1000) / 1000 : value
}

function roundStats(entry) {
  return Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, round(value)]))
}

/** One measurement with named spans; `total` is the wall time the caller measured. */
function sample(index, kind, total, spans, extra = {}) {
  return {
    index,
    kind,
    totalMs: round(total),
    spans: Object.fromEntries(Object.entries(spans).map(([name, value]) => [name, round(value)])),
    ...extra,
  }
}

function configurationOf(count, cold, warm) {
  const spans = new Map()
  for (const entry of [...cold, ...warm]) {
    for (const [name, value] of Object.entries(entry.spans)) {
      if (!spans.has(name)) spans.set(name, { cold: [], warm: [] })
      spans.get(name)[entry.kind].push(value)
    }
  }
  return {
    count,
    samples: { cold, warm },
    stats: Object.fromEntries([...spans.entries()].map(([name, values]) => [
      name,
      { cold: roundStats(stats(values.cold)), warm: roundStats(stats(values.warm)) },
    ])),
  }
}

function environmentFingerprint(extra = {}) {
  let sqlite
  try {
    const database = new DatabaseSync(':memory:')
    try {
      sqlite = database.prepare('SELECT sqlite_version() AS v').get().v
    } finally {
      database.close()
    }
  } catch {
    sqlite = undefined
  }
  return {
    node: process.versions.node,
    sqlite,
    platform: process.platform,
    arch: process.arch,
    cpus: cpus().length,
    repoHead: git(['rev-parse', 'HEAD']),
    sourceDirty: (git(['status', '--porcelain', '--untracked-files=all']) ?? '').trim() !== '',
    client: existsSync(clientBundle)
      ? { bytes: statSync(clientBundle).size, mtimeMs: statSync(clientBundle).mtimeMs, sha256: hashFile(clientBundle) }
      : { exists: false },
    built: Object.fromEntries(Object.entries(built).map(([name, path]) => {
      try {
        const stat = statSync(path)
        return [name, { bytes: stat.size, mtimeMs: stat.mtimeMs, sha256: hashFile(path) }]
      } catch {
        return [name, { exists: false }]
      }
    })),
    ...extra,
  }
}

function git(args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', shell: false })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function hashFile(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Projector mode
// ---------------------------------------------------------------------------

async function projectorMode(counts, coldCount, warmCount) {
  const core = await import(pathToFileURL(built.core).href)
  const results = []
  for (const count of counts) {
    const { tasks, placements } = fixture(count, options.seed)
    const rssBefore = process.memoryUsage().rss
    const cold = []
    const warm = []
    let previous
    for (let index = 0; index < coldCount; index += 1) {
      const started = performance.now()
      const result = core.projectBoardSnapshot({
        viewId: 'bench', tasks, placements, at: 1_700_000_000_000 + index, epoch: 'bench',
      })
      const projectionMs = performance.now() - started
      const jsonStarted = performance.now()
      const json = JSON.stringify(result.snapshot)
      const jsonMs = performance.now() - jsonStarted
      cold.push(sample(index, 'cold', projectionMs + jsonMs, { projection: projectionMs, json: jsonMs }, {
        bytes: Buffer.byteLength(json),
        cards: result.snapshot.zones.reduce((sum, zone) => sum + zone.cards.length, 0),
      }))
      previous = result.state
    }
    for (let index = 0; index < warmCount; index += 1) {
      const started = performance.now()
      const result = core.projectBoardSnapshot({
        viewId: 'bench', tasks, placements, previous, at: 1_700_000_000_000 + coldCount + index, epoch: 'bench',
      })
      const projectionMs = performance.now() - started
      const jsonStarted = performance.now()
      const json = JSON.stringify(result.snapshot)
      const jsonMs = performance.now() - jsonStarted
      warm.push(sample(index, 'warm', projectionMs + jsonMs, { projection: projectionMs, json: jsonMs }, {
        bytes: Buffer.byteLength(json),
        cards: result.snapshot.zones.reduce((sum, zone) => sum + zone.cards.length, 0),
      }))
      previous = result.state
    }
    const configuration = configurationOf(count, cold, warm)
    configuration.memory = { rssBefore, rssAfter: process.memoryUsage().rss }
    results.push(configuration)
  }
  return results
}

// ---------------------------------------------------------------------------
// Store mode
// ---------------------------------------------------------------------------

async function openStore(dir) {
  const storage = await import(pathToFileURL(built.storage).href)
  const controller = await import(pathToFileURL(built.controller).href)
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = controller.myworkDatabaseMigrations(allocator)
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  return { storage, controller, book, store }
}

function attemptRecord(id, taskId, index) {
  return {
    id,
    taskId,
    workspaceId: 'ws-bench',
    agentId: 'agent-bench',
    state: 'running',
    revision: 1,
    fence: index + 1,
    controllerEpoch: 1,
    leaseExpiresAt: 9_000_000,
    operationId: `op-${id}`,
    createdAt: 1_700_000_000_000 + index,
    ...(index % 4 === 0 ? { workType: 'code' } : {}),
  }
}

async function storeMode(counts, coldCount, warmCount) {
  const execution = await import(pathToFileURL(built.execution).href)
  const core = await import(pathToFileURL(built.core).href)
  const controller = await import(pathToFileURL(built.controller).href)
  const results = []
  for (const count of counts) {
    const dir = mkdtempSync(join(tmpdir(), 'mywork-bench-store-'))
    const { book, store } = await openStore(dir)
    try {
      const { tasks, placements } = fixture(count, options.seed)
      const attempts = tasks.map((task, index) => attemptRecord(`A-${String(index + 1).padStart(5, '0')}`, task.id, index))
      for (let offset = 0; offset < attempts.length; offset += 250) {
        store.transaction(tx => {
          for (const attempt of attempts.slice(offset, offset + 250)) {
            execution.insertAttempt(tx, attempt)
          }
        })
      }
      const ids = tasks.map(task => task.id)
      const rssBefore = process.memoryUsage().rss
      const persistence = controller.createBoardPersistence(store)
      persistence.openView('default', () => 'bench')
      persistence.writePlacements('default', [...placements.entries()].map(([taskId, placement]) => ({
        taskId,
        ...placement,
        columnRevision: 0,
        boardRevision: 0,
      })))
      const facts = new Map(tasks.map((task, index) => [task.id, {
        attemptCount: 1,
        attempt: {
          attemptId: `A-${String(index + 1).padStart(5, '0')}`,
          state: 'running',
          live: true,
          startedAt: 1_700_000_000_000 + index,
        },
      }]))
      const graph = { async list() { return tasks } }
      const board = controller.createBoardReadService({
        clock: { now: () => 1_700_000_000_000 },
        epoch: 'bench',
        resolveGraph: () => graph,
        persistence: () => persistence,
        writer: () => true,
        factsOf: () => facts,
      })
      const cold = []
      const warm = []
      for (let index = 0; index < coldCount; index += 1) {
        const snapshotStarted = performance.now()
        const serviceSnapshot = await board.snapshot()
        const snapshotMs = performance.now() - snapshotStarted
        const factsStarted = performance.now()
        const grouped = store.transaction(tx => execution.attemptsForTasks(tx, ids))
        const factsMs = performance.now() - factsStarted
        const started = performance.now()
        const result = core.projectBoardSnapshot({
          viewId: 'bench', tasks, facts, placements, at: 1_700_000_000_000 + index, epoch: 'bench',
        })
        const projectionMs = performance.now() - started
        const jsonStarted = performance.now()
        const json = JSON.stringify(result.snapshot)
        const jsonMs = performance.now() - jsonStarted
        cold.push(sample(index, 'cold', snapshotMs + factsMs + projectionMs + jsonMs, {
          snapshot: snapshotMs, facts: factsMs, projection: projectionMs, json: jsonMs,
        }, {
          bytes: Buffer.byteLength(json),
          attempts: [...grouped.values()].reduce((sum, list) => sum + list.length, 0),
          cards: serviceSnapshot.zones.reduce((sum, zone) => sum + zone.cards.length, 0),
          panelState: serviceSnapshot.panelState,
        }))
      }
      let previous
      for (let index = 0; index < warmCount; index += 1) {
        const snapshotStarted = performance.now()
        const serviceSnapshot = await board.snapshot()
        const snapshotMs = performance.now() - snapshotStarted
        const factsStarted = performance.now()
        const grouped = store.transaction(tx => execution.attemptsForTasks(tx, ids))
        const factsMs = performance.now() - factsStarted
        const started = performance.now()
        const result = core.projectBoardSnapshot({
          viewId: 'bench', tasks, facts, placements, previous, at: 1_700_000_000_000 + coldCount + index, epoch: 'bench',
        })
        const projectionMs = performance.now() - started
        const jsonStarted = performance.now()
        const json = JSON.stringify(result.snapshot)
        const jsonMs = performance.now() - jsonStarted
        warm.push(sample(index, 'warm', snapshotMs + factsMs + projectionMs + jsonMs, {
          snapshot: snapshotMs, facts: factsMs, projection: projectionMs, json: jsonMs,
        }, {
          bytes: Buffer.byteLength(json),
          attempts: [...grouped.values()].reduce((sum, list) => sum + list.length, 0),
          cards: serviceSnapshot.zones.reduce((sum, zone) => sum + zone.cards.length, 0),
          panelState: serviceSnapshot.panelState,
        }))
        previous = result.state
      }
      board.stop()
      const configuration = configurationOf(count, cold, warm)
      configuration.memory = { rssBefore, rssAfter: process.memoryUsage().rss }
      results.push(configuration)
    } finally {
      store.close()
      book.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return results
}

// ---------------------------------------------------------------------------
// Beads mode
// ---------------------------------------------------------------------------

function findBeadsBinary() {
  if (options.bd !== undefined) return options.bd
  const result = spawnSync('where.exe', ['bd'], { encoding: 'utf8', shell: false })
  if (result.status !== 0) return undefined
  const candidates = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return candidates.find(path => /\.exe$/i.test(path))
}

function findChrome() {
  if (options.chrome !== undefined) return options.chrome
  if (process.env.CHROME_PATH !== undefined && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH
  return [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(path => existsSync(path))
}

function findDshCheckout() {
  if (options.dshCheckout !== undefined) return options.dshCheckout
  if (process.env.MYWORK_DSH_CHECKOUT !== undefined && existsSync(process.env.MYWORK_DSH_CHECKOUT)) return process.env.MYWORK_DSH_CHECKOUT
  return [
    'C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5',
    'C:/Reposit/deepseek-harness/deepseek-harness',
    'C:/Reposit/deepseek-harness/dsh-0.2.1-rc.5',
  ].find(path => existsSync(path))
}

async function beadsMode(counts, coldCount, warmCount) {
  const bd = findBeadsBinary()
  const beads = await import(pathToFileURL(built.beads).href)
  let runner
  try {
    runner = bd === undefined
      ? beads.createProcessRunner()
      : beads.createProcessRunner({ binary: bd })
  } catch (error) {
    return { skip: sanitize(error instanceof Error ? error.message : String(error)) }
  }
  const results = []
  let beadsVersion
  for (const count of counts) {
    const dir = mkdtempSync(join(tmpdir(), 'mywork-bench-beads-'))
    try {
      const init = await runner.run({ args: ['init', '--prefix', 'mw', '--skip-agents', '--skip-hooks'], cwd: dir })
      if (init.code !== 0) return { skip: `bd init failed with exit ${init.code}: ${sanitize(init.stderr.slice(0, 200))}` }
      const version = await runner.run({ args: ['--version'], cwd: dir })
      beadsVersion = version.stdout.split(/\r?\n/)[0]?.trim() || undefined
      const lines = []
      for (let index = 0; index < count; index += 1) {
        lines.push(JSON.stringify({
          title: `Bench card ${index + 1}`,
          description: textOf(120 + (index % 3) * 940, `bench-${index}`),
          status: index % 15 === 0 ? 'closed' : index % 7 === 0 ? 'in_progress' : 'open',
          priority: index % 5,
          metadata: { 'mw.bench': String(index) },
        }))
      }
      const imported = await runner.run({ args: ['import', '-'], cwd: dir, stdin: `${lines.join('\n')}\n` })
      if (imported.code !== 0) return { skip: `bd import failed with exit ${imported.code}: ${sanitize(imported.stderr.slice(0, 200))}` }
      const makeAdapter = () => new beads.BeadsTaskGraphAdapter({ runner, cwd: dir })
      let adapter = makeAdapter()
      const rssBefore = process.memoryUsage().rss
      const cold = []
      const warm = []
      for (let index = 0; index < coldCount; index += 1) {
        adapter = makeAdapter()
        const startupStarted = performance.now()
        await adapter.capabilities()
        const startupMs = performance.now() - startupStarted
        const started = performance.now()
        const tasks = await adapter.list()
        const listMs = performance.now() - started
        const getStarted = performance.now()
        if (tasks.length > 0) await adapter.get(tasks[0].id)
        const getMs = performance.now() - getStarted
        cold.push(sample(index, 'cold', startupMs + listMs + getMs, {
          'bd.startup': startupMs, 'bd.list': listMs, 'bd.get': getMs,
        }, { cards: tasks.length }))
      }
      adapter = makeAdapter()
      await adapter.capabilities()
      for (let index = 0; index < warmCount; index += 1) {
        const started = performance.now()
        const tasks = await adapter.list()
        const listMs = performance.now() - started
        const getStarted = performance.now()
        if (tasks.length > 0) await adapter.get(tasks[0].id)
        const getMs = performance.now() - getStarted
        warm.push(sample(index, 'warm', listMs + getMs, { 'bd.list': listMs, 'bd.get': getMs }, { cards: tasks.length }))
      }
      const configuration = configurationOf(count, cold, warm)
      configuration.memory = { rssBefore, rssAfter: process.memoryUsage().rss }
      results.push(configuration)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    }
  }
  return { results, environment: { beads: beadsVersion } }
}

// ---------------------------------------------------------------------------
// Browser mode
// ---------------------------------------------------------------------------

async function browserMode(counts, coldCount, warmCount) {
  const chrome = findChrome()
  if (chrome === undefined) return { skip: 'no Chrome or Edge binary (set --chrome)' }
  if (!existsSync(clientBundle)) return { skip: 'missing built client bundle (run the web build)' }
  const platform = findDshCheckout()
  if (platform === undefined) return { skip: 'no DSH checkout with React (set --dsh-checkout)' }
  const react = [
    join(platform, 'node_modules/.pnpm/react@18.3.1/node_modules/react/umd/react.production.min.js'),
    join(platform, 'node_modules/react/umd/react.production.min.js'),
  ].find(path => existsSync(path))
  const reactDom = [
    join(platform, 'node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/umd/react-dom.production.min.js'),
    join(platform, 'node_modules/react-dom/umd/react-dom.production.min.js'),
  ].find(path => existsSync(path))
  if (react === undefined || reactDom === undefined) return { skip: 'no React UMD build in the DSH checkout' }

  const core = await import(pathToFileURL(built.core).href)
  const snapshots = new Map()
  for (const count of counts) {
    const { tasks, placements } = fixture(count, options.seed)
    const result = core.projectBoardSnapshot({
      viewId: 'bench', tasks, placements, at: 1_700_000_000_000, epoch: 'bench', moves: core.boardMoves(),
    })
    snapshots.set(count, result.snapshot)
  }

  const assets = new Map([
    ['/packages/web/lib/client.js', ['text/javascript', readFileSync(clientBundle)]],
    ['/react.js', ['text/javascript', readFileSync(react)]],
    ['/react-dom.js', ['text/javascript', readFileSync(reactDom)]],
  ])
  const server = createServer((req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(HTML)
        return
      }
      if (path === '/api/mywork/v1/board/snapshot') {
        const count = Number.parseInt(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('count') ?? '0', 10)
        const snapshot = snapshots.get(count)
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ ok: true, value: snapshot }))
        return
      }
      if (path === '/api/mywork/v1/board/task') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ ok: true, value: { taskId: 'T-1', state: 'present', source: 'graph' } }))
        return
      }
      const asset = assets.get(path)
      if (asset === undefined) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'content-type': `${asset[0]}; charset=utf-8`, 'cache-control': 'no-store' }).end(asset[1])
    } catch {
      res.writeHead(500).end()
    }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const profileDir = mkdtempSync(join(tmpdir(), 'mywork-bench-chrome-'))
  const chromeProcess = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] })
  const devtoolsFile = join(profileDir, 'DevToolsActivePort')
  let devtoolsPort
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(devtoolsFile)) {
      devtoolsPort = readFileSync(devtoolsFile, 'utf8').split(/\r?\n/)[0]
      if (devtoolsPort !== '') break
    }
    await delay(100)
  }
  if (devtoolsPort === undefined || devtoolsPort === '') {
    chromeProcess.kill()
    await new Promise(done => server.close(done))
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* Chrome may still hold files */ }
    return { skip: 'Chrome did not publish DevToolsActivePort' }
  }
  const devtools = async (path, init) => {
    const response = await fetch(`http://127.0.0.1:${devtoolsPort}${path}`, init)
    if (!response.ok) throw new Error(`DevTools ${path} answered ${response.status}`)
    return response.json()
  }
  let socket
  try {
    const target = await devtools('/json/new?about:blank', { method: 'PUT' })
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true })
      socket.addEventListener('error', () => fail(new Error('DevTools WebSocket failed')), { once: true })
    })
  } catch (error) {
    chromeProcess.kill()
    await new Promise(done => server.close(done))
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* Chrome may still hold files */ }
    return { skip: sanitize(error instanceof Error ? error.message : String(error)) }
  }
  let sequence = 0
  const pending = new Map()
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id === undefined) return
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) entry.fail(new Error(message.error.message))
    else entry.done(message.result)
  })
  const command = (method, params = {}) => {
    sequence += 1
    const id = sequence
    socket.send(JSON.stringify({ id, method, params }))
    return new Promise((done, fail) => pending.set(id, { done, fail }))
  }
  const evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.text ?? 'evaluation failed')
    return result.result?.value
  }
  const waitFor = async (expression, label, timeout = 30_000) => {
    const answer = await evaluate(`new Promise(resolve => {
      const started = Date.now()
      const timer = setInterval(() => {
        let value
        try { value = (${expression}) } catch { value = undefined }
        if (value) { clearInterval(timer); resolve(true) }
        else if (Date.now() - started > ${timeout}) { clearInterval(timer); resolve(false) }
      }, 25)
    })`)
    if (answer !== true) throw new Error(`timed out waiting for ${label}`)
  }

  const results = []
  let browserVersion
  try {
    await command('Page.enable')
    await command('Runtime.enable')
    browserVersion = (await command('Browser.getVersion')).product
    for (const count of counts) {
      const cold = []
      const warm = []
      for (let index = 0; index < coldCount; index += 1) {
        const nonce = `${Date.now()}-${index}`
        await command('Page.navigate', { url: `${origin}/?count=${count}&cold=${index}&nonce=${nonce}` })
        await waitFor(
          `location.search.includes('nonce=${nonce}') && (window.__ready === true || window.__harnessError !== undefined)`,
          `${count} cold harness`,
        )
        const error = await evaluate('window.__harnessError ?? null')
        if (error !== null) throw new Error(`harness error: ${error}`)
        const perf = await evaluate('window.__perf ?? null')
        cold.push(sample(index, 'cold', perf.totalMs, perf.spans, {
          bytes: perf.bytes, cards: perf.cards, longTasks: perf.longTasks, heapBytes: perf.heapBytes,
        }))
      }
      const warmNonce = `${Date.now()}-warm`
      await command('Page.navigate', { url: `${origin}/?count=${count}&warm=1&nonce=${warmNonce}` })
      await waitFor(
        `location.search.includes('nonce=${warmNonce}') && (window.__ready === true || window.__harnessError !== undefined)`,
        `${count} warm harness`,
      )
      for (let index = 0; index < warmCount; index += 1) {
        const perf = await evaluate(`window.__applySnapshot(${JSON.stringify(snapshots.get(count))})`)
        warm.push(sample(index, 'warm', perf.totalMs, perf.spans, {
          bytes: perf.bytes, cards: perf.cards, longTasks: perf.longTasks, heapBytes: perf.heapBytes,
        }))
      }
      const menu = []
      for (let index = 0; index < warmCount; index += 1) {
        const answer = await evaluate('window.__menuLatency()')
        if (answer.openMs === null) throw new Error(`menu did not open for ${String(count)} cards`)
        menu.push(sample(index, 'warm', answer.openMs, { 'menu.open': answer.openMs }))
        const closed = await evaluate('window.__closeMenu()')
        if (closed !== true) throw new Error(`menu did not close for ${String(count)} cards`)
      }
      const configuration = configurationOf(count, cold, warm)
      configuration.menu = menu
      configuration.stats['menu.open'] = {
        cold: roundStats(stats([])),
        warm: roundStats(stats(menu.map(entry => entry.spans['menu.open']))),
      }
      results.push(configuration)
    }
  } finally {
    try { socket.close() } catch { /* already closed */ }
    chromeProcess.kill()
    await new Promise(done => server.close(done))
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* Chrome may still hold files */ }
  }
  return { results, environment: { chrome: browserVersion } }
}

const HARNESS = `
window.__perf = undefined
window.__harnessError = undefined
window.__errors = []
window.addEventListener('error', event => window.__errors.push(String(event.message)))
window.addEventListener('unhandledrejection', event => window.__errors.push(String(event.reason?.message ?? event.reason)))
window.__longTasks = []
try {
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) window.__longTasks.push(entry.duration)
  })
  observer.observe({ entryTypes: ['longtask'] })
} catch { /* longtask is optional */ }

window.__scenario = (async () => {
  const count = new URLSearchParams(location.search).get('count') ?? '100'
  const t0 = performance.now()
  const snapshotAnswer = await fetch('/api/mywork/v1/board/snapshot?count=' + encodeURIComponent(count)).then(response => response.json())
  const fetchMs = performance.now() - t0
  let state = { link: 'live', now: Date.now(), snapshot: snapshotAnswer.value }
  const listeners = new Set()
  const publish = next => { state = next; for (const listener of listeners) listener() }
  const feed = {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async refresh() { publish({ ...state, now: Date.now() }) },
    watchTask() {}, start() {}, stop() {}, retain: () => () => {},
  }
  const store = { defineStore: spec => ({
    create() {
      let value = spec.init()
      const subscribers = new Set()
      const actions = Object.fromEntries(Object.entries(spec.actions).map(([name, fn]) => [name, (...params) => {
        const draft = { ...value }; fn(draft, ...params); value = draft
        for (const listener of subscribers) listener()
      }]))
      return { actions, getSnapshot: () => value, subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener) } }
    },
  }) }
  const table = { react: React, '@deepseek-ai/dsh-client-store': store }
  const registration = window.__registration
  const ui = registration.factory(name => {
    if (!(name in table)) throw new Error('unknown browser module ' + name)
    return table[name]
  })
  const registrations = []
  ui.mountBoard({
    slots: {
      inject(_seat, callback) { return callback() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    effect(callback) { const dispose = callback(); return typeof dispose === 'function' ? dispose : () => {} },
  }, feed)
  window.__feed = feed
  window.__snapshot = snapshotAnswer.value
  const main = registrations.find(entry => entry.options.name === 'main')
  if (main === undefined) throw new Error('board main registration missing')
  const instance = main.options.store.create()
  function Seat() {
    const view = React.useSyncExternalStore(instance.subscribe, instance.getSnapshot)
    return React.createElement(main.component, { useStore: select => select(view), actions: instance.actions, ...main.options.inject() })
  }
  const root = ReactDOM.createRoot(document.getElementById('root'))
  const mountStarted = performance.now()
  root.render(React.createElement(Seat))
  await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
  const mountMs = performance.now() - mountStarted
  const lanes = document.querySelector('[data-mw-lanes]')
  const scrollStarted = performance.now()
  if (lanes) { lanes.scrollLeft = Math.max(0, lanes.scrollWidth - lanes.clientWidth); lanes.scrollTop = Math.max(0, lanes.scrollHeight - lanes.clientHeight) }
  await new Promise(done => requestAnimationFrame(done))
  const scrollMs = performance.now() - scrollStarted
  window.__perf = {
    totalMs: performance.now() - t0,
    spans: { transfer: fetchMs, 'client.apply': mountMs, 'dom.commit': mountMs, scroll: scrollMs },
    bytes: JSON.stringify(snapshotAnswer.value).length,
    cards: snapshotAnswer.value.zones.reduce((sum, zone) => sum + zone.cards.length, 0),
    longTasks: window.__longTasks.length,
    heapBytes: performance.memory?.usedJSHeapSize,
  }
  window.__applySnapshot = next => new Promise(resolve => {
    const started = performance.now()
    const before = window.__longTasks.length
    // A real fetch parses a new JSON document: every card object is a fresh
    // reference, so React cannot bail out on identity. Reproduce that here;
    // reusing the same object would measure a no-op, not a board update.
    const fresh = JSON.parse(JSON.stringify(next))
    publish({ link: 'live', now: Date.now(), snapshot: fresh })
    const applyMs = performance.now() - started
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const scrollStarted = performance.now()
      const lanesNow = document.querySelector('[data-mw-lanes]')
      if (lanesNow) { lanesNow.scrollLeft = Math.max(0, lanesNow.scrollWidth - lanesNow.clientWidth); lanesNow.scrollTop = Math.max(0, lanesNow.scrollHeight - lanesNow.clientHeight) }
      requestAnimationFrame(() => resolve({
        totalMs: performance.now() - started,
        spans: { 'client.apply': applyMs, 'dom.commit': performance.now() - started, scroll: performance.now() - scrollStarted },
        bytes: JSON.stringify(fresh).length,
        cards: fresh.zones.reduce((sum, zone) => sum + zone.cards.length, 0),
        longTasks: window.__longTasks.length - before,
        heapBytes: performance.memory?.usedJSHeapSize,
      }))
    }))
  })
  window.__menuLatency = () => new Promise(resolve => {
    const button = document.querySelector('.mw-card .mw-card-move')
    if (button === null) { resolve({ openMs: null }); return }
    const started = performance.now()
    button.click()
    const check = () => {
      if (document.querySelector('[data-mw-move-menu]') !== null) { resolve({ openMs: performance.now() - started }); return }
      if (performance.now() - started > 2000) { resolve({ openMs: null }); return }
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })
  window.__closeMenu = () => new Promise(resolve => {
    const dialog = document.querySelector('[data-mw-move-menu]')
    if (dialog === null) { resolve(true); return }
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    requestAnimationFrame(() => resolve(document.querySelector('[data-mw-move-menu]') === null))
  })
  window.__ready = true
})().catch(error => { window.__harnessError = String(error && error.message || error) })
`

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MyWork board benchmark</title></head>
<body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>window.__ModuleLoader__ = { load(registration) { window.__registration = registration } }</script>
<script src="/packages/web/lib/client.js"></script>
<script>${HARNESS}</script>
</body></html>`

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

if (invokedDirectly) {
const missing = Object.entries(built).filter(([, path]) => !existsSync(path)).map(([name]) => name)
if (missing.length > 0 && options.mode !== 'browser') {
  process.stderr.write(`bench-board: missing build output: ${missing.join(', ')}; run the workspace build first\n`)
  process.exit(1)
}
if (options.mode === 'browser' && !existsSync(clientBundle)) {
  process.stderr.write(`bench-board: missing built client bundle: ${clientBundle}\n`)
  process.exit(1)
}

const startedAt = Date.now()
const report = {
  schema: 'mywork.bench-board/v1',
  generatedAt: new Date(startedAt).toISOString(),
  mode: options.mode,
  quick: options.quick,
  seed: options.seed,
  counts: options.counts,
  cold: options.cold,
  warm: options.warm,
  environment: environmentFingerprint(),
  results: {},
  skips: {},
}

const modes = options.mode === 'all' ? ['projector', 'store', 'beads', 'browser'] : [options.mode]
for (const mode of modes) {
  process.stderr.write(`bench-board: ${mode} …\n`)
  try {
    if (mode === 'projector') report.results.projector = await projectorMode(options.counts, options.cold, options.warm)
    else if (mode === 'store') report.results.store = await storeMode(options.counts, options.cold, options.warm)
    else if (mode === 'beads') {
      const answer = await beadsMode(options.counts, options.cold, options.warm)
      if (answer.skip !== undefined) report.skips.beads = answer.skip
      else {
        report.results.beads = answer.results
        if (answer.environment !== undefined) report.environment = { ...report.environment, ...answer.environment }
      }
    } else if (mode === 'browser') {
      const answer = await browserMode(options.counts, options.cold, options.warm)
      if (answer.skip !== undefined) report.skips.browser = answer.skip
      else {
        report.results.browser = answer.results
        if (answer.environment !== undefined) report.environment = { ...report.environment, ...answer.environment }
      }
    }
  } catch (error) {
    report.skips[mode] = sanitize(error instanceof Error ? error.message : String(error))
    process.stderr.write(`bench-board: ${mode} SKIP: ${report.skips[mode]}\n`)
  }
}

report.durationMs = Date.now() - startedAt
const json = JSON.stringify(report, null, 2)
if (options.out !== undefined) writeFileSync(options.out, `${json}\n`)
process.stdout.write(`${json}\n`)

// Human summary on stderr (stdout stays a single JSON document).
for (const [mode, configurations] of Object.entries(report.results)) {
  for (const configuration of configurations) {
    const stats = configuration.stats
    const summary = Object.entries(stats).map(([span, values]) => {
      const warm = values.warm
      return warm.n === 0 ? `${span}: n=0` : `${span}: p50=${round(warm.p50)}ms p95=${round(warm.p95)}ms`
    }).join('; ')
    process.stderr.write(`bench-board: ${mode} ${configuration.count}: ${summary}\n`)
  }
}
for (const [mode, reason] of Object.entries(report.skips)) process.stderr.write(`bench-board: ${mode} SKIP ${reason}\n`)

if (options.assert) {
  const failures = []
  if (options.quick) failures.push('--quick is a developer run, not a production measurement')
  if (options.cold < 5) failures.push(`--cold ${String(options.cold)} is below the required 5`)
  if (options.warm < 50) failures.push(`--warm ${String(options.warm)} is below the required 50`)
  const requireMode = mode => {
    if (!report.results[mode]) failures.push(`${mode}: no measurement (${report.skips[mode] ?? 'not run'})`)
  }
  const check = (mode, count, span, budget) => {
    const configuration = (report.results[mode] ?? []).find(entry => entry.count === count)
    const value = configuration?.stats?.[span]?.warm?.p95
    if (typeof value !== 'number') {
      failures.push(`${mode} ${count} ${span}: no warm samples`)
      return
    }
    if (value > budget) failures.push(`${mode} ${count} ${span}: p95 ${round(value)}ms > ${budget}ms`)
  }
  const wanted = options.mode === 'all' ? ['projector', 'store', 'beads', 'browser'] : [options.mode]
  for (const mode of wanted) requireMode(mode)
  if (wanted.includes('projector')) check('projector', 2000, 'projection', 100)
  if (wanted.includes('store')) {
    check('store', 2000, 'snapshot', 100)
    check('store', 2000, 'facts', 100)
    const storeConfig = (report.results.store ?? []).find(entry => entry.count === 2000)
    if (storeConfig !== undefined && !storeConfig.samples.warm.every(entry => entry.cards === 2000 && entry.panelState === 'ready')) {
      failures.push('store 2000: a warm snapshot was not a ready 2000-card board')
    }
  }
  if (wanted.includes('browser')) {
    check('browser', 2000, 'menu.open', 100)
    check('browser', 2000, 'dom.commit', 200)
  }
  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`bench-board: ASSERT FAIL ${failure}\n`)
    process.exitCode = 1
  } else if (options.mode === 'beads') {
    process.stderr.write('bench-board: ASSERT PASS (measurement present; no numeric target for beads)\n')
  } else {
    process.stderr.write('bench-board: ASSERT PASS\n')
  }
}
}
