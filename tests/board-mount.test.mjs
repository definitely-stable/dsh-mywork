/**
 * The board's composition in the controller row (ADR-029; B-18, B-20).
 *
 * Three claims, each of which a unit test of the routes cannot make:
 *
 * - the controller still mounts on a bare Cordis context — the web stack is an
 *   opportunity, not a dependency;
 * - when `webServer` and `connection` exist, both routes are registered inside an
 *   effect that unloading removes again, and the fence in front of them is the
 *   platform's own `connection`;
 * - the board reads the **resolved** adapter: a taskgraph adapter with `list()`
 *   is read whole, and with no taskgraph adapter the panel is `unavailable`, not
 *   an empty board.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterSdk, repoRoot } from './lib/fixtures.mjs'
import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

// The controller opens its state under `$DSH_HOME`; pin it before the bundle loads.
scratchDshHome('board-mount')
assertScratchHome()

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const { Context } = await import('@deepseek-ai/cordis')

const SNAPSHOT_PATH = '/api/mywork/v1/board/snapshot'
const TASK_PATH = '/api/mywork/v1/board/task'
const EVENTS_PATH = '/api/mywork/v1/events'
const MOVES_PATH = '/api/mywork/v1/board/moves'
const DOCTOR_PATH = '/api/mywork/v1/doctor'
const PUBLISH_PATH = '/api/mywork/v1/evidence/publish'
// T10: the on-demand evidence body route. Named through the controller's own
// export, so the path the mount registers and the path a client calls cannot
// drift apart; the pinned literal is asserted in the mount test below.
const EVIDENCE_PATH = controller.BOARD_EVIDENCE_PATH

/** A web server that records registrations and hands back disposers. */
function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    disposed: 0,
    register(route) {
      const key = `${route.kind} ${route.path}`
      if (routes.has(key)) throw new Error(`duplicate ${key}`)
      routes.set(key, route)
      return () => {
        routes.delete(key)
        this.disposed += 1
      }
    },
  }
}

function fakeConnection(status) {
  return {
    calls: 0,
    requestRejection() {
      this.calls += 1
      return status
    },
  }
}

function fakeResponse() {
  const res = new EventEmitter()
  res.chunks = []
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
  }
  res.write = chunk => res.chunks.push(chunk)
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(chunk)
  }
  return res
}

const request = (url, method = 'GET') => Object.assign(new EventEmitter(), { method, url, headers: {} })

function task(id, state) {
  return { id, workspaceId: 'ws', title: `title ${id}`, description: '', state, revision: 1, dependsOn: [] }
}

/** A task graph that answers whole through `list()`. */
function graphWithList(tasks) {
  return {
    async list() {
      return tasks
    },
    async ready() {
      return []
    },
    async blocked() {
      return []
    },
    async get(id) {
      throw new Error(`no ${id}`)
    },
  }
}

/** Provide services, mount the controller, and return what a test needs. */
async function mount({ web, connection, config } = {}) {
  const ctx = new Context()
  if (web !== undefined) {
    await ctx.plugin({
      name: 'fake-platform-web',
      apply(context) {
        context.provide('webServer', web)
        context.provide('connection', connection)
      },
    })
  }
  const fiber = ctx.plugin(controller, { diagnostics: false, ...config })
  await fiber.await()
  return { ctx, fiber }
}

function registerGraph(ctx, graph) {
  const adapters = ctx.get('myworkAdapters')
  adapters.register({
    kind: 'taskgraph',
    id: 'board-mount-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph,
  })
}

test('the controller mounts and unloads on a bare Cordis context, registering nothing', async () => {
  const { ctx, fiber } = await mount()
  assert.ok(ctx.get('myworkController') !== undefined)
  await fiber.dispose()
  assert.equal(ctx.get('myworkController'), undefined)
})

test('with webServer and connection present, board and all operator routes mount and unload together', async () => {
  assert.equal(EVIDENCE_PATH, '/api/mywork/v1/board/evidence', 'the pinned evidence path is what the route registers')
  const web = fakeWebServer()
  const { fiber } = await mount({ web, connection: fakeConnection(undefined) })
  assert.deepEqual(
    [...web.routes.keys()].sort(),
    [`exact ${SNAPSHOT_PATH}`, `exact ${TASK_PATH}`, `exact ${EVENTS_PATH}`, `exact ${MOVES_PATH}`,
      'exact /api/mywork/v1/decisions/pending', 'exact /api/mywork/v1/decisions/answer',
      'exact /api/mywork/v1/board/attention/resolve',
      'exact /api/mywork/v1/decisions/delivery',
      `exact ${DOCTOR_PATH}`,
      `exact ${PUBLISH_PATH}`,
      'exact /api/mywork/v1/work-acceptance/rerequest',
      // T10: one bounded, authenticated body read per artifact, mounted with the
      // rest of the board envelope.
      `exact ${EVIDENCE_PATH}`].sort(),
  )
  await fiber.dispose()
  assert.equal(web.routes.size, 0, 'unloading the controller removes its routes')
  assert.equal(web.disposed, 12)
})

test('routes follow the services: they appear when the platform arrives later', async () => {
  const { ctx, fiber } = await mount()
  const web = fakeWebServer()
  const provider = ctx.plugin({
    name: 'late-platform-web',
    apply(context) {
      context.provide('webServer', web)
      context.provide('connection', fakeConnection(undefined))
    },
  })
  await provider.await()
  assert.equal(web.routes.size, 12, 'the controller routes mount with the platform')
  await provider.dispose()
  assert.equal(web.routes.size, 0)
  await fiber.dispose()
})

test('the snapshot route reads the resolved adapter: list() is used and the board is ready', async () => {
  const web = fakeWebServer()
  const connection = fakeConnection(undefined)
  const { ctx, fiber } = await mount({ web, connection })
  registerGraph(ctx, graphWithList([task('T-1', 'executing'), task('T-2', 'done')]))

  const res = fakeResponse()
  await web.routes.get(`exact ${SNAPSHOT_PATH}`).handler(request(SNAPSHOT_PATH), res)
  assert.equal(res.statusCode, 200)
  assert.equal(connection.calls, 1)
  const body = JSON.parse(res.chunks.join(''))
  assert.equal(body.ok, true)
  assert.equal(body.value.panelState, 'ready')
  assert.equal(Object.hasOwn(body.value, 'degraded'), false)
  const byZone = Object.fromEntries(body.value.zones.map(zone => [zone.zone, zone.cards.map(card => card.taskId)]))
  assert.deepEqual(byZone['in-progress'], ['T-1'])
  assert.deepEqual(byZone.done, ['T-2'])
  await fiber.dispose()
})

test('a task graph without list() is read through ready and blocked and is partial-read degraded', async () => {
  const web = fakeWebServer()
  const { ctx, fiber } = await mount({ web, connection: fakeConnection(undefined) })
  const ready = task('T-1', 'ready')
  registerGraph(ctx, {
    async ready() {
      return [{ id: 'T-1', state: 'ready' }]
    },
    async blocked() {
      return []
    },
    async get() {
      return ready
    },
  })
  const res = fakeResponse()
  await web.routes.get(`exact ${SNAPSHOT_PATH}`).handler(request(SNAPSHOT_PATH), res)
  const body = JSON.parse(res.chunks.join(''))
  assert.equal(body.value.panelState, 'degraded')
  assert.equal(body.value.degraded.reason, 'partial-read')
  await fiber.dispose()
})

test('with no taskgraph adapter the panel is unavailable, never an empty board', async () => {
  const web = fakeWebServer()
  const { fiber } = await mount({ web, connection: fakeConnection(undefined) })
  const res = fakeResponse()
  await web.routes.get(`exact ${SNAPSHOT_PATH}`).handler(request(SNAPSHOT_PATH), res)
  const body = JSON.parse(res.chunks.join(''))
  assert.equal(res.statusCode, 200)
  assert.equal(body.value.panelState, 'unavailable')
  assert.deepEqual(body.value.zones, [])
  await fiber.dispose()
})

test('doctor gathers live controller findings without invoking the task graph', async () => {
  const web = fakeWebServer()
  const home = assertScratchHome()
  mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
  writeFileSync(join(home, 'settings.yaml'), 'locale: en\n')
  writeFileSync(join(home, 'profiles', 'web', 'package.json'), '{"name":"web"}\n')
  writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: mywork\n')
  const { ctx, fiber } = await mount({ web, connection: fakeConnection(undefined) })
  try {
    const service = ctx.get('myworkController')
    const initial = Object.fromEntries(service.doctor().map(entry => [entry.check, entry]))
    assert.equal(initial['host.preflight'].severity, 'error')
    assert.equal(initial['host.session-query'].severity, 'ok')
    assert.match(initial['host.session-query'].detail, /SESSION_QUERY_DIAGNOSTICS_DISABLED/)
    assert.equal(initial['runtime.node'].detail, `${process.versions.node} (pinned line 24.22.1)`)
    assert.equal(initial['runtime.node'].severity, process.versions.node.startsWith('24.') ? 'ok' : 'warning')
    assert.equal(initial['runtime.sqlite'].severity, 'ok')
    assert.match(initial['storage.controller'].detail, /schema=\d+; migrations=\d+; journal=wal; synchronous=NORMAL; walAutocheckpoint=\d+; durability=crash-only/)
    assert.match(initial['storage.registry'].detail, /journal=wal; synchronous=NORMAL; walAutocheckpoint=\d+; durability=crash-only/)
    assert.match(initial['storage.schema'].detail, /unknown=0; missing=0/)
    assert.equal(initial['execution.verification'].detail, 'on (all work types)')
    for (const check of ['execution.attempts', 'execution.review-path', 'execution.integration', 'execution.integration-approval', 'execution.evidence']) {
      assert.ok(initial[check] !== undefined, `${check} is reported`)
      assert.match(initial[check].severity, /^(ok|warning)$/)
    }
    assert.equal(initial['profile.fingerprint'].severity, 'ok')
    assert.match(initial['profile.fingerprint'].detail, /fingerprint=[0-9a-f]{12}; drift=none/)
    // D-31-3: the check is read-only and compares the current bytes with the
    // baseline captured at mount. A changed profile is drift, not a silent `ok`.
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: mywork\n  config:\n    diagnostics: true\n')
    const drifted = service.doctor().find(entry => entry.check === 'profile.fingerprint')
    assert.equal(drifted.severity, 'warning')
    assert.match(drifted.detail, /drift=changed profiles\/web\/cordis\.patch\.yml/)
    assert.equal(initial['board.pending-ops'].severity, 'ok')
    assert.match(initial['board.pending-ops'].detail, /unresolved=0/)
    assert.equal(initial['decisions.pending'].severity, 'ok')
    assert.match(initial['decisions.pending'].detail, /pending=0/)
    assert.match(initial['controller.lease'].detail, /epoch=\d+; holdsLease=true/)
    assert.equal(initial['taskgraph.adapter'].severity, 'warning')
    assert.equal(initial['model-request.book'].severity, 'ok')
    let graphCalls = 0
    const unexpected = () => { graphCalls += 1; throw new Error('doctor must only inspect the adapter registry') }
    registerGraph(ctx, { list: unexpected, doctor: unexpected })

    const res = fakeResponse()
    await web.routes.get(`exact ${DOCTOR_PATH}`).handler(request(DOCTOR_PATH), res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    const body = JSON.parse(res.chunks.join(''))
    assert.deepEqual(body, { ok: true, value: service.doctor() })
    const taskgraph = body.value.find(entry => entry.check === 'taskgraph.adapter')
    assert.equal(taskgraph.severity, 'ok')
    assert.match(taskgraph.detail, /board-mount-fixture/)
    assert.equal(graphCalls, 0)

    const stderr = []
    const origWrite = process.stderr.write
    process.stderr.write = chunk => { stderr.push(String(chunk)); return true }
    try {
      service.attachHostPreflight(service.hostPreflight(), { quiet: true })
      assert.equal(stderr.length, 0)
      service.attachHostPreflight(service.hostPreflight())
      assert.match(stderr.join(''), /host preflight REFUSED/)
    } finally {
      process.stderr.write = origWrite
    }
  } finally {
    await fiber.dispose()
  }
})

test('the doctor names the effective verification mode, default on and explicit opt-out', async () => {
  const on = await mount()
  try {
    const finding = on.ctx.get('myworkController').doctor().find(entry => entry.check === 'execution.verification')
    assert.equal(finding.detail, 'on (all work types)')
  } finally {
    await on.fiber.dispose()
  }
  const off = await mount({ config: { enforceVerification: false } })
  try {
    const finding = off.ctx.get('myworkController').doctor().find(entry => entry.check === 'execution.verification')
    assert.equal(finding.detail, 'off')
  } finally {
    await off.fiber.dispose()
  }
})

test('the platform fence runs first: a rejected request never reaches the adapter', async () => {
  const web = fakeWebServer()
  const { ctx, fiber } = await mount({ web, connection: fakeConnection(403) })
  let reads = 0
  registerGraph(ctx, {
    ...graphWithList([task('T-1', 'ready')]),
    async list() {
      reads += 1
      return []
    },
  })
  for (const path of [SNAPSHOT_PATH, EVENTS_PATH, DOCTOR_PATH]) {
    const res = fakeResponse()
    await web.routes.get(`exact ${path}`).handler(request(path), res)
    assert.equal(res.statusCode, 403, path)
  }
  assert.equal(reads, 0)
  await fiber.dispose()
})
