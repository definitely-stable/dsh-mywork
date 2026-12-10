#!/usr/bin/env node
/**
 * T12 live headless-Chrome acceptance (B-34, B-35, B-39).
 *
 * Serves the BUILT `packages/web/lib/client.js` over a local HTTP origin with a
 * stateful snapshot and real `/api/mywork/v1/board/moves` batch handler, then
 * drives headless Chrome over DevTools Protocol to prove:
 *   1. Keyboard-only navigation (arrows, Space, Shift+Space, Ctrl+A <= 20 guard,
 *      `/` search, `M` bulk sheet, `Enter` inspector, `Escape` priority, and
 *      deterministic focus retention on card removal);
 *   2. Bulk move intersection, mixed per-card outcomes, and replay-safe retry
 *      reusing the exact batch `operationId` and member IDs;
 *   3. Dark theme, `prefers-contrast: more`, `prefers-reduced-motion: reduce`,
 *      Russian locale (`ru`), and 400% zoom reflow (`320px` CSS viewport width
 *      with zero horizontal document overflow).
 *
 * Honest prerequisites: missing Chrome/Edge or missing DSH React UMD exits 0
 * with `SKIP`, never a synthetic PASS.
 *
 * Usage: node scripts/t12-browser-acceptance.mjs [--screenshot-dir <dir>]
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const clientBundle = join(repoRoot, 'packages', 'web', 'lib', 'client.js')

const ZONE_OF = {
  draft: 'backlog', planned: 'backlog', ready: 'ready', assigned: 'in-progress', executing: 'in-progress',
  'awaiting-review': 'review', reviewing: 'review', approved: 'review', integrating: 'review', done: 'done',
  blocked: 'blocked', 'changes-requested': 'error', failed: 'error', cancelled: 'cancelled', superseded: 'cancelled',
  'needs-attention': 'blocked',
}
const ZONES = ['backlog', 'ready', 'in-progress', 'review', 'blocked', 'error', 'done', 'cancelled']

const MOVES = {
  rezoneTargets: {
    draft: ['planned', 'cancelled'],
    planned: ['ready', 'blocked', 'cancelled'],
    ready: ['planned', 'blocked', 'cancelled'],
    assigned: [],
    executing: [],
    'awaiting-review': [],
    reviewing: [],
    approved: [],
    integrating: [],
    done: [],
    blocked: ['planned', 'ready', 'cancelled'],
    'changes-requested': ['ready', 'cancelled'],
    failed: ['ready', 'cancelled'],
    cancelled: [],
    superseded: [],
    'needs-attention': ['ready', 'cancelled'],
  },
  reasonRequired: ['blocked', 'cancelled'],
  targetZones: { planned: 'backlog', ready: 'ready', blocked: 'blocked', cancelled: 'cancelled' },
}

export function parseArgs(argv) {
  const dirFlag = argv.indexOf('--screenshot-dir')
  const screenshotDir = dirFlag === -1 ? undefined : argv[dirFlag + 1]
  return { screenshotDir }
}

export function buildT12Snapshot(readyCount = 22, includeR2 = true) {
  const cards = [
    ['P-1', 'planned', 'Plan batch check'],
    ...Array.from({ length: readyCount }, (_, i) => [`R-${i + 1}`, 'ready', `Ready item ${i + 1}`])
      .filter(([id]) => includeR2 || id !== 'R-2'),
    ['D-1', 'done', 'Completed task'],
  ]
  const zones = ZONES.map(zone => ({
    zone,
    columnRevision: 1,
    cards: cards
      .filter(([, state]) => ZONE_OF[state] === zone)
      .map(([taskId, exactState, title], index) => ({
        viewId: 'default',
        taskId,
        exactState,
        zone,
        title,
        order: String(index),
        columnRevision: 1,
        boardRevision: 7,
        dependsOn: [],
      })),
  }))
  return {
    viewId: 'default',
    boardRevision: 7,
    cursor: 'e.7',
    panelState: 'ready',
    zones,
    moves: MOVES,
    generatedAt: Date.now(),
  }
}

export function applySimulatedBatch(body, seenBatches) {
  const opId = body.operationId
  const intents = Array.isArray(body.intents) ? body.intents : []
  const prior = seenBatches.get(opId)
  if (prior !== undefined) {
    // Second call (retry): first member replays, previously refused member succeeds.
    const results = intents.map((intent, idx) => ({
      ok: true,
      value: {
        operationId: intent.operationId,
        command: 'board.rezone',
        taskId: intent.taskId,
        fromState: idx === 0 ? 'planned' : 'ready',
        toState: intent.toState,
        zone: ZONE_OF[intent.toState],
        order: String(idx),
        boardRevision: 9,
        replayed: prior[idx] === true,
      },
    }))
    return { status: 200, body: { ok: true, value: { results } } }
  }
  const succeededMap = intents.map((_, idx) => idx === 0)
  seenBatches.set(opId, succeededMap)
  const results = intents.map((intent, idx) => (
    idx === 0
      ? {
          ok: true,
          value: {
            operationId: intent.operationId,
            command: 'board.rezone',
            taskId: intent.taskId,
            fromState: 'planned',
            toState: intent.toState,
            zone: ZONE_OF[intent.toState],
            order: '0',
            boardRevision: 8,
            replayed: false,
          },
        }
      : { ok: false, error: { code: 'TASK_CONFLICT', message: 'simulated partial conflict' } }
  ))
  return { status: 200, body: { ok: true, value: { results } } }
}

function firstExisting(paths) {
  return paths.find(p => p !== undefined && existsSync(p))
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
  return process.env.MYWORK_DSH_CHECKOUT ?? firstExisting([
    'C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5',
    'C:/Reposit/deepseek-harness/deepseek-harness',
    'C:/Reposit/deepseek-harness/dsh-0.2.1-rc.5',
  ])
}

function skip(reason) {
  process.stdout.write(`t12-browser-acceptance: SKIP ${reason}\n`)
  process.exit(0)
}

async function main() {
  const { screenshotDir } = parseArgs(process.argv.slice(2))
  const chrome = chromeBinary()
  if (chrome === undefined) skip('no Chrome or Edge binary (set CHROME_PATH)')
  if (!existsSync(clientBundle)) skip(`missing built client bundle: ${clientBundle}`)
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

  if (screenshotDir !== undefined) mkdirSync(screenshotDir, { recursive: true })

  let activeSnapshot = buildT12Snapshot(22, true)
  const recordedBatchPosts = []
  const seenBatches = new Map()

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
    const params = new URLSearchParams(location.search)
    const lang = params.get('lang') === 'ru' ? 'ru' : 'en'
    const dark = params.get('dark') === '1'
    document.documentElement.lang = lang
    if (dark) {
      document.documentElement.style.colorScheme = 'dark'
      document.body.setAttribute('data-ds-dark-theme', 'true')
      document.body.style.background = '#14171c'
      document.body.style.color = '#e6edf3'
      const darkTokens = {
        '--dsw-alias-bg-base': '#14171c',
        '--dsw-alias-bg-layer-1': '#1b2028',
        '--dsw-specific-input-major': '#222834',
        '--dsw-alias-bg-module-platform': '#1f2530',
        '--dsw-alias-label-primary': '#f0f6fc',
        '--dsw-alias-label-secondary': '#b1bac4',
        '--dsw-alias-border-l1': '#30363d',
        '--dsw-alias-border-l2': '#484f58',
        '--dsw-alias-border-l3': '#6e7681',
        '--dsw-alias-state-business-primary': '#58a6ff',
        '--dsw-alias-state-success-primary': '#3fb950',
        '--dsw-alias-state-warn-primary': '#d29922',
        '--dsw-alias-state-error-primary': '#f85149',
        '--dsw-alias-state-idle-primary': '#8b949e',
        '--dsw-alias-button-primary-fill': '#f0f6fc',
        '--dsw-alias-button-primary-hover': '#d0d7de',
        '--dsw-alias-label-primary-foreground': '#0d1117',
        '--dsw-focus-ring-color': '#58a6ff',
      }
      for (const [token, val] of Object.entries(darkTokens)) {
        document.body.style.setProperty(token, val)
      }
    } else {
      document.documentElement.style.colorScheme = 'light'
      document.body.style.background = '#ffffff'
      document.body.style.color = '#111827'
    }
    window.__contrastRatio = (fgCss, bgCss) => {
      const parse = css => {
        const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/i.exec(css)
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]
      }
      const lum = ([r, g, b]) => {
        const ch = [r, g, b].map(v => {
          const s = v / 255
          return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
        })
        return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
      }
      const l1 = lum(parse(fgCss))
      const l2 = lum(parse(bgCss))
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }
    const snapshotAnswer = await fetch('/api/mywork/v1/board/snapshot').then(r => r.json())
    let state = { link: 'live', now: Date.now(), snapshot: snapshotAnswer.value }
    const listeners = new Set()
    const publish = next => { state = next; for (const listener of listeners) listener() }
    const feed = {
      getState: () => state,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      async refresh() {
        const res = await fetch('/api/mywork/v1/board/snapshot').then(r => r.json())
        publish({ ...state, now: Date.now(), snapshot: res.value })
      },
      watchTask() {},
      start() {},
      stop() {},
      retain: () => () => {},
    }
    window.__feedRefresh = () => feed.refresh()
    const store = { defineStore: spec => ({
      create() {
        let value = spec.init()
        const subscribers = new Set()
        const actions = Object.fromEntries(Object.entries(spec.actions).map(([name, fn]) => [name, (...p) => {
          const draft = { ...value }; fn(draft, ...p); value = draft
          for (const listener of subscribers) listener()
        }]))
        return { actions, getSnapshot: () => value, subscribe(l) { subscribers.add(l); return () => subscribers.delete(l) } }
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
    await new Promise(done => setTimeout(done, 120))
    window.__ready = true
  })().catch(error => { window.__harnessError = String(error && error.message || error) })
  `

  const HTML = `<!doctype html>
  <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MyWork T12 browser acceptance</title>
  <style>html, body, #root { margin: 0; padding: 0; height: 100%; width: 100%; }</style>
  </head>
  <body><div id="root"></div>
  <script src="/react.js"></script><script src="/react-dom.js"></script>
  <script>window.__ModuleLoader__ = { load(registration) { window.__registration = registration } }</script>
  <script src="/packages/web/lib/client.js"></script>
  <script>${HARNESS}</script>
  </body></html>`

  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(HTML)
        return
      }
      if (url.pathname === '/api/mywork/v1/board/snapshot') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ ok: true, value: activeSnapshot }))
        return
      }
      if (url.pathname === '/api/mywork/v1/board/moves' && req.method === 'POST') {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          recordedBatchPosts.push(body)
          const answer = applySimulatedBatch(body, seenBatches)
          res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify(answer.body))
        })
        return
      }
      const asset = assets.get(url.pathname)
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

  const profileDir = mkdtempSync(join(tmpdir(), 'mywork-t12-browser-'))
  const chromeProcess = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] })

  const devtoolsFile = join(profileDir, 'DevToolsActivePort')
  let devtoolsPort
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(devtoolsFile)) {
      try {
        devtoolsPort = readFileSync(devtoolsFile, 'utf8').split(/\r?\n/)[0]
        if (devtoolsPort !== '') break
      } catch {
        // Retry if Chrome briefly locks DevToolsActivePort while writing.
      }
    }
    await delay(100)
  }
  if (devtoolsPort === undefined || devtoolsPort === '') {
    chromeProcess.kill()
    server.close()
    throw new Error('Chrome did not publish DevToolsActivePort')
  }

  const devtools = async (path, init) => {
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
  const command = (method, params = {}) => {
    sequence += 1
    const id = sequence
    socket.send(JSON.stringify({ id, method, params }))
    return new Promise((done, fail) => pending.set(id, { done, fail }))
  }
  const evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluation failed')
    }
    return result.result?.value
  }
  const waitFor = async (expression, label) => {
    const answer = await evaluate(`new Promise(resolve => {
      const started = Date.now()
      const timer = setInterval(() => {
        let value
        try { value = (${expression}) } catch { value = undefined }
        if (value) { clearInterval(timer); resolve(true) }
        else if (Date.now() - started > 15000) { clearInterval(timer); resolve(false) }
      }, 40)
    })`)
    if (answer !== true) throw new Error(`timed out waiting for ${label}`)
  }
  const dispatchKey = async (key, code, modifiers = 0, windowsVirtualKeyCode = 0) => {
    await command('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key, code, modifiers, windowsVirtualKeyCode,
      ...(key.length === 1 ? { text: key } : {}),
    })
    await command('Input.dispatchKeyEvent', {
      type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode,
    })
  }
  const saveShot = async name => {
    if (screenshotDir === undefined) return
    const shot = await command('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(screenshotDir, name), Buffer.from(shot.data, 'base64'))
  }

  const evidence = {}
  try {
    await command('Page.enable')
    await command('Runtime.enable')
    await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })

    // 1. Light + English + keyboard-only + bulk mixed outcome + replay + focus fallback
    await command('Page.navigate', { url: `${origin}/?lang=en` })
    await waitFor("window.__ready === true && document.querySelector('[data-mw-panel]') !== null", 'en board mount')
    const harnessErr1 = await evaluate('window.__harnessError ?? null')
    if (harnessErr1 !== null) throw new Error(`en harness error: ${harnessErr1}`)

    // Focus P-1 and arrow down/right into ready lane, Space, Ctrl+A (capped at 20), Esc
    await evaluate("document.querySelector('[data-mw-card=\"P-1\"]').focus()")
    await dispatchKey('ArrowRight', 'ArrowRight', 0, 39)
    await waitFor("document.activeElement?.getAttribute('data-mw-card') === 'R-1'", 'roving ArrowRight to R-1')
    await dispatchKey('ArrowDown', 'ArrowDown', 0, 40)
    await waitFor("document.activeElement?.getAttribute('data-mw-card') === 'R-2'", 'roving ArrowDown to R-2')
    await dispatchKey(' ', 'Space', 0, 32)
    await waitFor("document.querySelector('[data-mw-card=\"R-2\"]')?.hasAttribute('data-mw-selected')", 'Space selects R-2')
    await evaluate("document.querySelector('[data-mw-card=\"R-4\"]').focus()")
    await dispatchKey(' ', 'Space', 8, 32) // Shift+Space range select R-2..R-4
    await waitFor("document.querySelectorAll('[data-mw-card][data-mw-selected]').length === 3", 'Shift+Space selects range R-2..R-4')
    await dispatchKey('a', 'KeyA', 2, 65) // Ctrl+A
    await waitFor("document.querySelectorAll('[data-mw-card][data-mw-selected]').length === 20", 'Ctrl+A caps at 20')
    const limitBanner = await evaluate("document.querySelector('[data-mw-bulk-limit]')?.textContent ?? ''")
    if (!/20/.test(limitBanner)) throw new Error(`missing batch limit text: ${limitBanner}`)
    await dispatchKey('Escape', 'Escape', 0, 27)
    await waitFor("document.querySelector('[data-mw-bulk-bar]') === null", 'Esc clears selection')
    const lightContrast = await evaluate(`(() => {
      const title = document.querySelector('.mw-card-title');
      const card = document.querySelector('.mw-card');
      const csT = getComputedStyle(title);
      const csC = getComputedStyle(card);
      return window.__contrastRatio(csT.color, csC.backgroundColor);
    })()`)
    if (lightContrast < 4.5) throw new Error(`light card text contrast ${lightContrast} < 4.5`)

    // `/` search filter and Escape clear
    await dispatchKey('/', 'Slash', 0, 191)
    await waitFor("document.activeElement?.hasAttribute('data-mw-search')", '/ focuses search input')
    await dispatchKey('Escape', 'Escape', 0, 27)

    // Select P-1 and R-1 via keyboard Space, press M for bulk menu, pick Blocked + reason, submit -> partial, then Retry
    await evaluate("document.querySelector('[data-mw-card=\"P-1\"]').focus()")
    await dispatchKey(' ', 'Space', 0, 32)
    await evaluate("document.querySelector('[data-mw-card=\"R-1\"]').focus()")
    await dispatchKey(' ', 'Space', 0, 32)
    await waitFor("document.querySelector('[data-mw-bulk-scope]')?.getAttribute('data-mw-bulk-scope') === 'multi'", 'multi-lane scope visible')
    await dispatchKey('m', 'KeyM', 0, 77)
    await waitFor("document.querySelector('[data-mw-move-menu=\"bulk\"]') !== null", 'M opens bulk move sheet')
    // Verify Escape on BulkMoveSheetView restores focus to a card (never drops to document.body)
    await dispatchKey('Escape', 'Escape', 0, 27)
    await waitFor("document.querySelector('[data-mw-move-menu=\"bulk\"]') === null", 'Esc closes bulk move sheet')
    await waitFor("document.activeElement?.hasAttribute('data-mw-card')", 'closing bulk sheet returns focus to card')
    await dispatchKey('m', 'KeyM', 0, 77)
    await waitFor("document.querySelector('[data-mw-move-menu=\"bulk\"]') !== null", 'M re-opens bulk move sheet')
    const bulkTargets = await evaluate("[...document.querySelectorAll('[data-mw-move-menu] [data-mw-target]')].map(n => n.getAttribute('data-mw-target'))")
    if (bulkTargets.join(',') !== 'blocked,cancelled') throw new Error(`unexpected bulk targets: ${bulkTargets.join(',')}`)
    await evaluate("document.querySelector('[data-mw-move-menu] [data-mw-target=\"blocked\"]').click()")
    await waitFor("document.querySelector('[data-mw-move-menu=\"bulk-reason\"]') !== null", 'reason step opens')
    await evaluate(`(() => {
      const ta = document.querySelector('[data-mw-move-menu] textarea.mw-reason');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'bulk QA check');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await waitFor("document.querySelector('[data-mw-move-menu] .mw-button-primary')?.disabled === false", 'confirm enabled')
    await evaluate("document.querySelector('[data-mw-move-menu] .mw-button-primary').click()")
    await waitFor("document.querySelector('[data-mw-bulk-report=\"partial\"]') !== null", 'partial bulk report visible')
    await saveShot('t12-light-bulk-partial.png')

    // Click Retry and verify exact replay operationId + done report
    await evaluate("document.querySelector('[data-mw-bulk-report] .mw-button-primary').click()")
    await waitFor("document.querySelector('[data-mw-bulk-report=\"done\"]') !== null", 'retry done report visible')
    if (recordedBatchPosts.length !== 2) throw new Error(`expected 2 batch POSTs, got ${recordedBatchPosts.length}`)
    if (recordedBatchPosts[0].operationId !== recordedBatchPosts[1].operationId) {
      throw new Error(`retry changed operationId: ${recordedBatchPosts[0].operationId} vs ${recordedBatchPosts[1].operationId}`)
    }
    const post1Ids = recordedBatchPosts[0].intents.map(i => `${i.operationId}:${i.taskId}`).join(',')
    const post2Ids = recordedBatchPosts[1].intents.map(i => `${i.operationId}:${i.taskId}`).join(',')
    if (post1Ids !== post2Ids) throw new Error(`retry changed participants: ${post1Ids} vs ${post2Ids}`)
    await dispatchKey('Escape', 'Escape', 0, 27) // clear selection
    await dispatchKey('Escape', 'Escape', 0, 27) // dismiss bulk report
    await waitFor("document.querySelector('[data-mw-bulk-report]') === null", 'Esc dismisses bulk report')
    await waitFor("document.activeElement?.hasAttribute('data-mw-card')", 'dismissing bulk report returns focus to card')

    // Enter opens inspector, Escape closes
    await evaluate("document.querySelector('[data-mw-card=\"R-2\"]').focus()")
    await dispatchKey('Enter', 'Enter', 0, 13)
    await waitFor("document.querySelector('[data-mw-inspector=\"R-2\"]') !== null", 'Enter opens inspector')
    await dispatchKey('Escape', 'Escape', 0, 27)
    await waitFor("document.querySelector('[data-mw-inspector]') === null", 'Esc closes inspector')

    // Focus retention when active card R-2 is removed from snapshot
    await evaluate("document.querySelector('[data-mw-card=\"R-2\"]').focus()")
    activeSnapshot = buildT12Snapshot(22, false)
    await evaluate('window.__feedRefresh()')
    await waitFor("document.querySelector('[data-mw-card=\"R-2\"]') === null", 'R-2 removed from DOM')
    await waitFor("document.activeElement?.getAttribute('data-mw-card') === 'R-3'", 'focus fell back to next sibling R-3')
    const errorsEn = await evaluate('window.__errors')
    if (errorsEn.length > 0) throw new Error(`page errors in en flow: ${errorsEn.join('; ')}`)
    evidence.keyboardAndBulk = {
      rovingAndLimitBanner: limitBanner,
      lightContrast: Number(lightContrast.toFixed(2)),
      bulkTargets,
      batchOperationId: recordedBatchPosts[0].operationId,
      retryMatchesOperationId: true,
      retryMatchesParticipants: true,
      focusFallbackAfterRemoval: 'R-3',
    }

    // 2. Dark + prefers-contrast: more + prefers-reduced-motion: reduce + ru locale
    activeSnapshot = buildT12Snapshot(6, true)
    await command('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-contrast', value: 'more' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    })
    await command('Page.navigate', { url: `${origin}/?lang=ru&dark=1` })
    await waitFor("window.__ready === true && document.querySelector('[data-mw-panel]') !== null", 'ru dark mount')
    const ruCheck = await evaluate(`(() => {
      const title = document.querySelector('.mw-card-title');
      const card = document.querySelector('.mw-card');
      const csT = getComputedStyle(title);
      const csC = getComputedStyle(card);
      const contrastRatio = window.__contrastRatio(csT.color, csC.backgroundColor);
      return {
        contrastMore: matchMedia('(prefers-contrast: more)').matches,
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        darkScheme: matchMedia('(prefers-color-scheme: dark)').matches,
        darkAttr: document.body.getAttribute('data-ds-dark-theme'),
        cardBg: csC.backgroundColor,
        cardColor: csT.color,
        contrastRatio: Number(contrastRatio.toFixed(2)),
        cardAnimation: csC.animationName,
        cardTransitionDuration: csC.transitionDuration,
        searchPlaceholder: document.querySelector('[data-mw-search]')?.getAttribute('placeholder') ?? '',
        laneText: document.querySelector('section[data-mw-lane="ready"] .mw-lane-label')?.textContent ?? '',
        errors: window.__errors,
      };
    })()`)
    if (!ruCheck.contrastMore || !ruCheck.reducedMotion || ruCheck.darkAttr !== 'true') {
      throw new Error(`emulated theme flags failed: ${JSON.stringify(ruCheck)}`)
    }
    if (ruCheck.contrastRatio < 4.5) {
      throw new Error(`dark high-contrast card text ratio ${ruCheck.contrastRatio} < 4.5 (${ruCheck.cardColor} on ${ruCheck.cardBg})`)
    }
    if (ruCheck.cardAnimation !== 'none' || !/^0s$/.test(ruCheck.cardTransitionDuration)) {
      throw new Error(`reduced-motion failed on card: anim=${ruCheck.cardAnimation}, transition=${ruCheck.cardTransitionDuration}`)
    }
    if (ruCheck.errors.length > 0) throw new Error(`ru dark errors: ${ruCheck.errors.join('; ')}`)
    await saveShot('t12-dark-high-contrast-ru.png')
    evidence.darkHighContrastRu = ruCheck

    // 3. 400% zoom reflow (320px CSS viewport)
    await command('Emulation.setEmulatedMedia', { features: [] })
    await command('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false })
    await command('Page.navigate', { url: `${origin}/?lang=en` })
    await waitFor("window.__ready === true && document.querySelector('[data-mw-panel]') !== null", '320px reflow mount')
    await delay(100)
    const reflow = await evaluate(`({
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      panelScrollWidth: document.querySelector('[data-mw-panel]')?.scrollWidth ?? 0,
      panelClientWidth: document.querySelector('[data-mw-panel]')?.clientWidth ?? 0,
      errors: window.__errors,
    })`)
    if (reflow.docScrollWidth > reflow.innerWidth || reflow.panelScrollWidth > reflow.panelClientWidth) {
      throw new Error(`320px horizontal overflow: doc=${reflow.docScrollWidth}/${reflow.innerWidth}, panel=${reflow.panelScrollWidth}/${reflow.panelClientWidth}`)
    }
    await saveShot('t12-reflow-320px.png')
    evidence.reflow320 = reflow

    process.stdout.write(`t12-browser-acceptance: PASS ${JSON.stringify(evidence)}\n`)
  } finally {
    try { socket.close() } catch { /* already closed */ }
    chromeProcess.kill()
    await new Promise(done => server.close(done))
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* Chrome may hold files */ }
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  await main()
}
