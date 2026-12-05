#!/usr/bin/env node
/**
 * D-31-4 live browser acceptance.
 *
 * Serves the BUILT `packages/web/lib/client.js` over a local HTTP origin with a
 * deterministic snapshot and the real task-availability route shape, then drives
 * headless Chrome over the DevTools protocol and asserts three URL scenarios:
 *
 *   1. `?task=ARCH-1` — the graph says archived, so the panel says archived;
 *   2. `?task=MISS-1` — the graph says absent, so the panel says absent;
 *   3. `?task=T-1` — the task is on the snapshot, so its inspector opens and no
 *      "missing" notice appears.
 *
 * The script is deliberately honest about its prerequisites: no Chrome binary or
 * no DSH checkout with React means `SKIP`, not PASS. It is evidence of a real
 * headless browser rendering the shipped bundle, not a substitute for a human
 * visual review.
 *
 * Usage: node scripts/browser-acceptance.mjs [--screenshot <png>]
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const clientBundle = join(repoRoot, 'packages', 'web', 'lib', 'client.js')

function firstExisting(paths) {
  return paths.find(path => path !== undefined && existsSync(path))
}

function chromeBinary() {
  return process.env.CHROME_PATH ?? firstExisting([
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ])
}

function platformCheckout() {
  return process.env.MYWORK_DSH_CHECKOUT
    ?? firstExisting([
      'C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5',
      'C:/Reposit/deepseek-harness/deepseek-harness',
      'C:/Reposit/deepseek-harness/dsh-0.2.1-rc.5',
    ])
}

function skip(reason) {
  process.stdout.write(`browser-acceptance: SKIP ${reason}\n`)
  process.exit(0)
}

const chrome = chromeBinary()
if (chrome === undefined) skip('no Chrome or Edge binary (set CHROME_PATH)')
if (!existsSync(clientBundle)) skip(`missing built client bundle: ${clientBundle} (run the web build)`)
const platform = platformCheckout()
if (platform === undefined) skip('no DSH checkout with React (set MYWORK_DSH_CHECKOUT)')
const react = firstExisting([
  join(platform, 'node_modules/.pnpm/react@18.3.1/node_modules/react/umd/react.production.min.js'),
  join(platform, 'node_modules/react/umd/react.production.min.js'),
])
const reactDom = firstExisting([
  join(platform, 'node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/umd/react-dom.production.min.js'),
  join(platform, 'node_modules/react-dom/umd/react-dom.production.min.js'),
])
if (react === undefined || reactDom === undefined) skip('no React UMD build in the DSH checkout')

const portrait = process.argv.indexOf('--screenshot')
const screenshotPath = portrait === -1 ? undefined : process.argv[portrait + 1]

const SNAPSHOT = {
  viewId: 'default',
  boardRevision: 1,
  cursor: 'e.1',
  panelState: 'ready',
  zones: [{
    zone: 'ready',
    columnRevision: 1,
    cards: [{
      viewId: 'default',
      taskId: 'T-1',
      zone: 'ready',
      exactState: 'ready',
      order: 'a0',
      title: 'Ready task',
      dependsOn: [],
    }],
  }],
  generatedAt: Date.now(),
}

const assets = new Map([
  ['/packages/web/lib/client.js', ['text/javascript', readFileSync(clientBundle)]],
  ['/react.js', ['text/javascript', readFileSync(react)]],
  ['/react-dom.js', ['text/javascript', readFileSync(reactDom)]],
])

const HARNESS = `
window.__scenario = (async () => {
  window.__errors = []
  window.addEventListener('error', event => window.__errors.push(String(event.message)))
  window.addEventListener('unhandledrejection', event => window.__errors.push(String(event.reason?.message ?? event.reason)))
  const taskId = new URLSearchParams(location.search).get('task') ?? ''
  const snapshotAnswer = await fetch('/api/mywork/v1/board/snapshot').then(response => response.json())
  const availabilityAnswer = taskId === ''
    ? undefined
    : await fetch('/api/mywork/v1/board/task?taskId=' + encodeURIComponent(taskId)).then(response => response.json())
  const deepLink = availabilityAnswer?.ok === true ? availabilityAnswer.value : undefined
  let state = { link: 'live', now: Date.now(), snapshot: snapshotAnswer.value, ...(deepLink === undefined ? {} : { deepLink }) }
  const listeners = new Set()
  const publish = next => { state = next; for (const listener of listeners) listener() }
  const feed = {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async refresh() { publish({ ...state, now: Date.now() }) },
    watchTask(taskId) { window.__watchedTask = taskId }, start() {}, stop() {}, retain: () => () => {},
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
  const main = registrations.find(entry => entry.options.name === 'main')
  if (main === undefined) throw new Error('board main registration missing')
  const instance = main.options.store.create()
  function Seat() {
    const view = React.useSyncExternalStore(instance.subscribe, instance.getSnapshot)
    return React.createElement(main.component, { useStore: select => select(view), actions: instance.actions, ...main.options.inject() })
  }
  ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Seat))
  await new Promise(done => setTimeout(done, 100))
  window.__ready = true
})().catch(error => { window.__harnessError = String(error && error.message || error) })
`

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MyWork browser acceptance</title></head>
<body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>window.__ModuleLoader__ = { load(registration) { window.__registration = registration } }</script>
<script src="/packages/web/lib/client.js"></script>
<script>${HARNESS}</script>
</body></html>`

const server = createServer((req, res) => {
  try {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(HTML)
      return
    }
    if (path === '/api/mywork/v1/board/snapshot') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ ok: true, value: SNAPSHOT }))
      return
    }
    if (path === '/api/mywork/v1/board/task') {
      const taskId = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('taskId') ?? ''
      const state = taskId === 'ARCH-1' ? 'archived' : taskId === 'MISS-1' ? 'absent' : taskId === 'T-1' ? 'present' : 'unknown'
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ ok: true, value: { taskId, state, source: 'graph' } }))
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

const profileDir = mkdtempSync(join(tmpdir(), 'mywork-browser-acceptance-'))
const chromeProcess = spawn(chrome, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-debugging-port=0',
  `--user-data-dir=${profileDir}`,
  'about:blank',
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
  server.close()
  throw new Error('Chrome did not publish DevToolsActivePort')
}

async function devtools(path, init) {
  const response = await fetch(`http://127.0.0.1:${devtoolsPort}${path}`, init)
  if (!response.ok) throw new Error(`DevTools ${path} answered ${response.status}`)
  return response.json()
}

const target = await devtools('/json/new?about:blank', { method: 'PUT' })
const socket = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((done, fail) => {
  socket.addEventListener('open', done, { once: true })
  socket.addEventListener('error', () => fail(new Error('DevTools WebSocket failed')), { once: true })
})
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
function command(method, params = {}) {
  sequence += 1
  const id = sequence
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((done, fail) => pending.set(id, { done, fail }))
}
async function evaluate(expression) {
  const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.text ?? 'evaluation failed')
  return result.result?.value
}
async function waitFor(expression, label) {
  const answer = await evaluate(`new Promise(resolve => {
    const started = Date.now()
    const timer = setInterval(() => {
      let value
      try { value = (${expression}) } catch { value = undefined }
      if (value) { clearInterval(timer); resolve(true) }
      else if (Date.now() - started > 15000) { clearInterval(timer); resolve(false) }
    }, 50)
  })`)
  if (answer !== true) throw new Error(`timed out waiting for ${label}`)
}

const findings = []
try {
  await command('Page.enable')
  await command('Runtime.enable')
  const scenarios = [
    {
      taskId: 'ARCH-1',
      async assert() {
        await waitFor("document.querySelector('[data-mw-deeplink-state]')?.getAttribute('data-mw-deeplink-state') === 'archived'", 'archived notice')
        const text = await evaluate("document.querySelector('[data-mw-deeplink-missing]')?.textContent ?? ''")
        if (!/archived/i.test(text)) throw new Error(`archived notice text: ${text}`)
        findings.push({ taskId: 'ARCH-1', state: 'archived', text })
      },
    },
    {
      taskId: 'MISS-1',
      async assert() {
        await waitFor("document.querySelector('[data-mw-deeplink-state]')?.getAttribute('data-mw-deeplink-state') === 'absent'", 'absent notice')
        const text = await evaluate("document.querySelector('[data-mw-deeplink-missing]')?.textContent ?? ''")
        if (!/does not exist/i.test(text)) throw new Error(`absent notice text: ${text}`)
        findings.push({ taskId: 'MISS-1', state: 'absent', text })
      },
    },
    {
      taskId: 'T-1',
      async assert() {
        await waitFor("document.querySelector('[data-mw-inspector]')?.getAttribute('data-mw-inspector') === 'T-1'", 'present inspector')
        const missing = await evaluate("document.querySelector('[data-mw-deeplink-missing]') !== null")
        if (missing) throw new Error('a present task must not render the missing notice')
        findings.push({ taskId: 'T-1', state: 'present', text: 'inspector opened' })
      },
    },
  ]
  for (const scenario of scenarios) {
    await command('Page.navigate', { url: `${origin}/?task=${scenario.taskId}` })
    await waitFor("window.__ready === true || window.__harnessError !== undefined", `${scenario.taskId} harness`)
    const error = await evaluate('window.__harnessError ?? null')
    if (error !== null) throw new Error(`harness error: ${error}`)
    try {
      await waitFor("document.querySelector('[data-mw-panel]')", `${scenario.taskId} panel`)
    } catch (failure) {
      const body = await evaluate('document.body.innerHTML.slice(0, 800)')
      const errors = await evaluate('window.__errors ?? []')
      throw new Error(`${failure instanceof Error ? failure.message : String(failure)}; errors=${JSON.stringify(errors)}; body=${body}`)
    }
    const watched = await evaluate('window.__watchedTask ?? null')
    if (watched !== scenario.taskId) throw new Error(`mountBoard did not watch ${scenario.taskId}: ${String(watched)}`)
    await scenario.assert()
  }
  if (screenshotPath !== undefined) {
    await command('Page.navigate', { url: `${origin}/?task=ARCH-1` })
    await waitFor("document.querySelector('[data-mw-deeplink-state]')", 'screenshot notice')
    const shot = await command('Page.captureScreenshot', { format: 'png' })
    writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'))
  }
  process.stdout.write(`browser-acceptance: PASS ${JSON.stringify(findings)}\n`)
} finally {
  try { socket.close() } catch { /* already closed */ }
  chromeProcess.kill()
  await new Promise(done => server.close(done))
  try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* Chrome may still hold profile files */ }
}
