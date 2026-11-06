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
const EVENTS_PATH = '/api/mywork/v1/events'
const MOVES_PATH = '/api/mywork/v1/board/moves'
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
async function mount({ web, connection } = {}) {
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
  const fiber = ctx.plugin(controller, { diagnostics: false })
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
    [`exact ${SNAPSHOT_PATH}`, `exact ${EVENTS_PATH}`, `exact ${MOVES_PATH}`,
      'exact /api/mywork/v1/decisions/pending', 'exact /api/mywork/v1/decisions/answer',
      'exact /api/mywork/v1/board/attention/resolve',
      'exact /api/mywork/v1/decisions/delivery',
      // T10: one bounded, authenticated body read per artifact, mounted with the
      // rest of the board envelope.
      `exact ${EVIDENCE_PATH}`].sort(),
  )
  await fiber.dispose()
  assert.equal(web.routes.size, 0, 'unloading the controller removes its routes')
  assert.equal(web.disposed, 8)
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
  assert.equal(web.routes.size, 8, 'the board envelope including the T10 evidence route mounts with the platform')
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
  for (const path of [SNAPSHOT_PATH, EVENTS_PATH]) {
    const res = fakeResponse()
    await web.routes.get(`exact ${path}`).handler(request(path), res)
    assert.equal(res.statusCode, 403, path)
  }
  assert.equal(reads, 0)
  await fiber.dispose()
})
