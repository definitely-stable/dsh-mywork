/**
 * Board HTTP and SSE routes (ADR-029; B-15, B-20).
 *
 * The property that matters most is ordering: the platform's trust check runs
 * before the board service is touched, and with no connection service the routes
 * fail closed. Everything else is the wire contract the UI depends on — the JSON
 * envelope, the headers, and the exact bytes of an event.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

const SNAPSHOT_PATH = '/api/mywork/v1/board/snapshot'
const EVENTS_PATH = '/api/mywork/v1/events'
const DOCTOR_PATH = '/api/mywork/v1/doctor'

const settle = () => new Promise(resolve => setImmediate(resolve))

/** A request the way node:http hands it to a handler. */
function fakeRequest({ method = 'GET', url = '/', headers = {} } = {}) {
  return Object.assign(new EventEmitter(), { method, url, headers })
}

/** A response that records what the handler wrote. */
function fakeResponse() {
  const res = new EventEmitter()
  res.statusCode = undefined
  res.headers = undefined
  res.chunks = []
  res.ended = false
  res.body = () => res.chunks.join('')
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
    return res
  }
  res.write = chunk => {
    res.chunks.push(chunk)
    return res.blocked !== true
  }
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(chunk)
    res.ended = true
  }
  res.destroy = () => { res.destroyed = true; res.emit('close'); return res }
  return res
}

/** A snapshot-shaped value; the routes pass it through untouched. */
const SNAPSHOT = Object.freeze({
  viewId: 'default',
  boardRevision: 3,
  cursor: 'e1.3',
  panelState: 'ready',
  zones: [],
  generatedAt: 1000,
})

const FRAME = Object.freeze({ boardRevision: 3, cursor: 'e1.3', panelState: 'ready' })

/** A board service that counts every touch. */
function fakeBoard(options = {}) {
  const frame = 'frame' in options ? options.frame : FRAME
  const snapshot = options.snapshot ?? SNAPSHOT
  const board = {
    calls: { snapshot: 0, current: 0, subscribe: 0, unsubscribe: 0 },
    listeners: new Set(),
    frame,
    snapshotFailure: undefined,
    async snapshot() {
      board.calls.snapshot += 1
      if (board.snapshotFailure !== undefined) throw board.snapshotFailure
      return snapshot
    },
    current() {
      board.calls.current += 1
      return board.frame
    },
    subscribe(listener) {
      board.calls.subscribe += 1
      board.listeners.add(listener)
      return () => {
        board.calls.unsubscribe += 1
        board.listeners.delete(listener)
      }
    },
    emit(next) {
      board.frame = next
      for (const listener of [...board.listeners]) listener(next)
    },
  }
  return board
}

function fakeConnection(status) {
  const connection = {
    requests: [],
    requestRejection(request) {
      connection.requests.push(request)
      return typeof status === 'function' ? status(request) : status
    },
  }
  return connection
}

function fakeTimers() {
  const active = new Map()
  const timeouts = new Map()
  let next = 1
  return {
    active,
    timeouts,
    setInterval(callback, ms) {
      const handle = next++
      active.set(handle, { callback, ms })
      return handle
    },
    clearInterval(handle) {
      active.delete(handle)
    },
    setTimeout(callback, ms) {
      const handle = next++
      timeouts.set(handle, { callback, ms })
      return handle
    },
    clearTimeout(handle) {
      timeouts.delete(handle)
    },
    fire() {
      for (const { callback } of [...active.values()]) callback()
    },
    fireTimeouts() {
      for (const [handle, { callback }] of [...timeouts]) {
        timeouts.delete(handle)
        callback()
      }
    },
  }
}

function routesOf(options) {
  const routes = controller.createBoardRoutes(options)
  return {
    snapshot: routes.find(route => route.path === SNAPSHOT_PATH),
    events: routes.find(route => route.path === EVENTS_PATH),
    routes,
  }
}

const jsonBody = res => JSON.parse(res.body())

test('doctor accepts GET only, fences reads, and does not expose diagnostic exceptions', async () => {
  let reads = 0
  const doctor = () => {
    reads += 1
    throw new Error('private path and credentials')
  }
  for (const [method, rejection, expectedStatus, expectedCode] of [
    ['POST', undefined, 405, 'method-not-allowed'],
    ['GET', 401, 401, 'unauthorized'],
    ['GET', 403, 403, 'forbidden'],
    ['GET', undefined, 500, 'internal'],
  ]) {
    const { routes } = routesOf({ board: fakeBoard(), connection: fakeConnection(rejection), doctor })
    const route = routes.find(route => route.path === DOCTOR_PATH)
    const res = fakeResponse()
    await route.handler(fakeRequest({ method, url: DOCTOR_PATH }), res)
    assert.equal(res.statusCode, expectedStatus)
    assert.equal(jsonBody(res).error.code, expectedCode)
    assert.doesNotMatch(res.body(), /private path and credentials/)
    assert.equal(reads, expectedStatus === 500 ? 1 : 0)
  }
})

test('four exact routes are produced, at the documented paths', () => {
  const { routes, snapshot, events } = routesOf({ board: fakeBoard(), connection: fakeConnection(undefined) })
  assert.equal(routes.length, 4)
  assert.equal(controller.BOARD_MOVES_PATH, '/api/mywork/v1/board/moves')
  assert.ok(routes.every(route => route.kind === 'exact' && typeof route.handler === 'function'))
  assert.equal(controller.BOARD_SNAPSHOT_PATH, SNAPSHOT_PATH)
  assert.equal(controller.BOARD_TASK_PATH, '/api/mywork/v1/board/task')
  assert.equal(controller.BOARD_EVENTS_PATH, EVENTS_PATH)
  assert.ok(snapshot !== undefined && events !== undefined)
})

test('a composed operator adds the resolve-attention route as a fifth exact path', () => {
  const attention = {
    available: () => true,
    async resolveAttention() {
      return { ok: true, value: {} }
    },
  }
  const { routes } = routesOf({ board: fakeBoard(), connection: fakeConnection(undefined), attention })
  assert.equal(routes.length, 5)
  assert.equal(controller.BOARD_ATTENTION_RESOLVE_PATH, '/api/mywork/v1/board/attention/resolve')
  const resolve = routes.find(route => route.path === controller.BOARD_ATTENTION_RESOLVE_PATH)
  assert.notEqual(resolve, undefined)
  assert.equal(resolve.kind, 'exact')
  assert.equal(typeof resolve.handler, 'function')
  // Without the operator the board keeps its four routes: the surface is optional.
  assert.equal(routesOf({ board: fakeBoard(), connection: fakeConnection(undefined) }).routes.length, 4)
})

for (const [label, pick, path] of [
  ['snapshot', routes => routes.snapshot, SNAPSHOT_PATH],
  ['events', routes => routes.events, EVENTS_PATH],
]) {
  test(`${label}: a rejected request is answered 403 or 401 before the board is touched`, async () => {
    for (const [status, code] of [
      [403, 'forbidden'],
      [401, 'unauthorized'],
    ]) {
      const board = fakeBoard()
      const connection = fakeConnection(status)
      const route = pick(routesOf({ board, connection }))
      const req = fakeRequest({ url: path, headers: { host: 'example.test' } })
      const res = fakeResponse()
      await route.handler(req, res)
      assert.equal(res.statusCode, status)
      assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.deepEqual(jsonBody(res), { ok: false, error: { code, message: jsonBody(res).error.message } })
      assert.deepEqual(board.calls, { snapshot: 0, current: 0, subscribe: 0, unsubscribe: 0 }, 'the board was not touched')
      assert.equal(connection.requests.length, 1)
      assert.equal(connection.requests[0], req, 'the real request reaches the platform check')
      assert.equal(req.listenerCount('close'), 0, 'no stream was opened')
    }
  })

  test(`${label}: without a connection service every request fails closed with 503`, async () => {
    const board = fakeBoard()
    const route = pick(routesOf({ board, connection: undefined }))
    const res = fakeResponse()
    await route.handler(fakeRequest({ url: path }), res)
    assert.equal(res.statusCode, 503)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(jsonBody(res).ok, false)
    assert.equal(jsonBody(res).error.code, 'unavailable')
    assert.deepEqual(board.calls, { snapshot: 0, current: 0, subscribe: 0, unsubscribe: 0 })
  })

  test(`${label}: a fence that throws is a refusal, not a pass`, async () => {
    const board = fakeBoard()
    const route = pick(
      routesOf({
        board,
        connection: {
          requestRejection() {
            throw new Error('boom')
          },
        },
      }),
    )
    const res = fakeResponse()
    await route.handler(fakeRequest({ url: path }), res)
    assert.equal(res.statusCode, 503)
    assert.deepEqual(board.calls, { snapshot: 0, current: 0, subscribe: 0, unsubscribe: 0 })
  })

  test(`${label}: a non-GET method is 405 with an allow header, JSON error, no fence and no board`, async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const board = fakeBoard()
      const connection = fakeConnection(undefined)
      const route = pick(routesOf({ board, connection }))
      const res = fakeResponse()
      await route.handler(fakeRequest({ method, url: path }), res)
      assert.equal(res.statusCode, 405, method)
      assert.match(res.headers.allow, /GET/)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(jsonBody(res).error.code, 'method-not-allowed')
      assert.deepEqual(board.calls, { snapshot: 0, current: 0, subscribe: 0, unsubscribe: 0 })
    }
  })
}

test('snapshot: GET returns the envelope with no-store and the exact snapshot', async () => {
  const board = fakeBoard()
  const connection = fakeConnection(undefined)
  const { snapshot } = routesOf({ board, connection })
  const res = fakeResponse()
  await snapshot.handler(fakeRequest({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(Number(res.headers['content-length']), Buffer.byteLength(res.body()))
  assert.deepEqual(jsonBody(res), { ok: true, value: SNAPSHOT })
  assert.equal(board.calls.snapshot, 1)
  assert.equal(connection.requests.length, 1)
})

test('snapshot: HEAD answers the headers without a body', async () => {
  const { snapshot } = routesOf({ board: fakeBoard(), connection: fakeConnection(undefined) })
  const res = fakeResponse()
  await snapshot.handler(fakeRequest({ method: 'HEAD', url: SNAPSHOT_PATH }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.body(), '')
  assert.ok(res.ended)
})

test('snapshot: a board failure is a 500 envelope that leaks no message, stack or path', async () => {
  const board = fakeBoard()
  board.snapshotFailure = new Error('SECRET C:\\Users\\Dmitry\\.dsh\\token')
  const { snapshot } = routesOf({ board, connection: fakeConnection(undefined) })
  const res = fakeResponse()
  await snapshot.handler(fakeRequest({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(jsonBody(res).ok, false)
  assert.equal(jsonBody(res).error.code, 'internal')
  assert.doesNotMatch(res.body(), /SECRET|Dmitry|\.dsh|stack|at /)
})

test('events: headers, retry, and the current frame as an id + data event', async () => {
  const board = fakeBoard()
  const connection = fakeConnection(undefined)
  const timers = fakeTimers()
  const { events } = routesOf({ board, connection, timers })
  const req = fakeRequest({ url: EVENTS_PATH })
  const res = fakeResponse()
  await events.handler(req, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.headers, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  assert.equal(res.chunks[0], 'retry: 5000\n\n')
  assert.equal(res.chunks[1], `id: e1.3\ndata: ${JSON.stringify(FRAME)}\n\n`)
  assert.equal(res.chunks.length, 2)
  assert.equal(board.calls.subscribe, 1)
  assert.equal(res.ended, false, 'the stream stays open')
  assert.equal(timers.active.size, 1)
})

test('events: ?after= equal to the current cursor suppresses the initial frame', async () => {
  const board = fakeBoard()
  const { events } = routesOf({ board, connection: fakeConnection(undefined), timers: fakeTimers() })
  const res = fakeResponse()
  await events.handler(fakeRequest({ url: `${EVENTS_PATH}?after=e1.3` }), res)
  assert.deepEqual(res.chunks, ['retry: 5000\n\n'])
  assert.equal(board.calls.subscribe, 1, 'still subscribed for what comes next')
  // The next change is delivered.
  board.emit({ boardRevision: 4, cursor: 'e1.4', panelState: 'ready' })
  assert.equal(res.chunks.length, 2)
  assert.match(res.chunks[1], /^id: e1\.4\ndata: /)
})

test('events: Last-Event-ID is honoured like ?after=, and a stale cursor still gets the current frame', async () => {
  const same = fakeBoard()
  const a = fakeResponse()
  await routesOf({ board: same, connection: fakeConnection(undefined), timers: fakeTimers() }).events.handler(
    fakeRequest({ url: EVENTS_PATH, headers: { 'last-event-id': 'e1.3' } }),
    a,
  )
  assert.deepEqual(a.chunks, ['retry: 5000\n\n'])

  const behind = fakeBoard()
  const b = fakeResponse()
  await routesOf({ board: behind, connection: fakeConnection(undefined), timers: fakeTimers() }).events.handler(
    fakeRequest({ url: `${EVENTS_PATH}?after=e1.1` }),
    b,
  )
  assert.equal(b.chunks.length, 2)

  // A cursor from another epoch is not "the same": the client gets the frame.
  const otherEpoch = fakeBoard()
  const c = fakeResponse()
  await routesOf({ board: otherEpoch, connection: fakeConnection(undefined), timers: fakeTimers() }).events.handler(
    fakeRequest({ url: EVENTS_PATH, headers: { 'last-event-id': 'e0.3' } }),
    c,
  )
  assert.equal(c.chunks.length, 2)
})

test('events: a frame is never written twice for the same cursor', async () => {
  const board = fakeBoard()
  const { events } = routesOf({ board, connection: fakeConnection(undefined), timers: fakeTimers() })
  const res = fakeResponse()
  await events.handler(fakeRequest({ url: EVENTS_PATH }), res)
  board.emit(FRAME)
  board.emit(FRAME)
  assert.equal(res.chunks.length, 2)
})

test('events: a board that has not read yet produces its first frame from the first read', async () => {
  const board = fakeBoard({ frame: undefined })
  board.snapshot = async () => {
    board.calls.snapshot += 1
    board.frame = FRAME
    return SNAPSHOT
  }
  const { events } = routesOf({ board, connection: fakeConnection(undefined), timers: fakeTimers() })
  const res = fakeResponse()
  await events.handler(fakeRequest({ url: EVENTS_PATH }), res)
  assert.equal(board.calls.snapshot, 1)
  assert.equal(res.chunks.length, 2)
  assert.match(res.chunks[1], /^id: e1\.3\n/)
})

test('events: the heartbeat is a comment on the injected interval and is not a frame', async () => {
  const board = fakeBoard()
  const timers = fakeTimers()
  const { events } = routesOf({ board, connection: fakeConnection(undefined), timers, heartbeatMs: 15_000 })
  const res = fakeResponse()
  await events.handler(fakeRequest({ url: EVENTS_PATH }), res)
  assert.equal([...timers.active.values()][0].ms, 15_000)
  assert.equal(controller.BOARD_HEARTBEAT_MS, 15_000)
  const before = res.chunks.length
  timers.fire()
  timers.fire()
  assert.deepEqual(res.chunks.slice(before), [': ping\n\n', ': ping\n\n'])
  assert.ok(res.chunks.slice(before).every(chunk => !chunk.includes('data:') && !chunk.includes('id:')))
})

test('events: close clears the interval and unsubscribes exactly once, whichever side closes', async () => {
  for (const closer of ['req', 'res', 'both']) {
    const board = fakeBoard()
    const timers = fakeTimers()
    const { events } = routesOf({ board, connection: fakeConnection(undefined), timers })
    const req = fakeRequest({ url: EVENTS_PATH })
    const res = fakeResponse()
    await events.handler(req, res)
    assert.equal(board.listeners.size, 1)
    assert.equal(timers.active.size, 1)
    if (closer !== 'res') req.emit('close')
    if (closer !== 'req') res.emit('close')
    req.emit('close')
    res.emit('close')
    assert.equal(board.calls.unsubscribe, 1, `${closer}: unsubscribed once`)
    assert.equal(board.listeners.size, 0)
    assert.equal(timers.active.size, 0, `${closer}: interval cleared`)
    // Nothing is written to a closed stream.
    const written = res.chunks.length
    board.emit({ boardRevision: 9, cursor: 'e1.9', panelState: 'ready' })
    timers.fire()
    assert.equal(res.chunks.length, written)
  }
})

test('events: a connection that closes before the first read finishes leaves nothing behind', async () => {
  const board = fakeBoard({ frame: undefined })
  let release
  board.snapshot = () =>
    new Promise(resolve => {
      release = () => {
        board.frame = FRAME
        resolve(SNAPSHOT)
      }
    })
  const timers = fakeTimers()
  const { events } = routesOf({ board, connection: fakeConnection(undefined), timers })
  const req = fakeRequest({ url: EVENTS_PATH })
  const res = fakeResponse()
  const handled = events.handler(req, res)
  await settle()
  req.emit('close')
  release()
  await handled
  assert.equal(board.calls.unsubscribe, 1)
  assert.equal(timers.active.size, 0)
  assert.deepEqual(res.chunks, ['retry: 5000\n\n'])
})

test('events: a write that throws closes the stream instead of escaping', async () => {
  const board = fakeBoard({ frame: undefined })
  const timers = fakeTimers()
  const { events } = routesOf({ board, connection: fakeConnection(undefined), timers })
  const req = fakeRequest({ url: EVENTS_PATH })
  const res = fakeResponse()
  await events.handler(req, res)
  res.write = () => {
    throw new Error('socket destroyed')
  }
  assert.doesNotThrow(() => timers.fire())
  assert.equal(board.calls.unsubscribe, 1)
  assert.equal(timers.active.size, 0)
})

test('T11: maxStallMs must be a platform timer budget', () => {
  const board = fakeBoard()
  const connection = fakeConnection(undefined)
  assert.throws(() => controller.createBoardRouteSet({ board, connection, maxStallMs: 0 }), TypeError)
  assert.throws(() => controller.createBoardRouteSet({ board, connection, maxStallMs: 2_147_483_648 }), TypeError)
})

test('SSE pressure: a blocked initial write keeps the stream open with one stall bound', async () => {
  const res = fakeResponse()
  res.blocked = true
  const board = fakeBoard()
  const timers = fakeTimers()
  const set = controller.createBoardRouteSet({ board, connection: fakeConnection(undefined), timers })
  const route = set.routes.find(route => route.path === EVENTS_PATH)
  await route.handler(fakeRequest({ url: EVENTS_PATH }), res)
  assert.deepEqual(res.chunks, ['retry: 5000\n\n'], 'the stalled retry is in the buffer, the frame waits')
  assert.notEqual(res.destroyed, true, 'a blocked stream is not destroyed immediately')
  assert.equal(set.openStreams(), 1)
  assert.equal(timers.timeouts.size, 1, 'the stall bound is armed')
  assert.equal([...timers.timeouts.values()][0].ms, controller.BOARD_SSE_MAX_STALL_MS)
  assert.equal(controller.BOARD_SSE_MAX_STALL_MS, 30_000)
  timers.fireTimeouts()
  assert.equal(res.ended, true, 'past the bound the client reconnects to a fresh snapshot')
  assert.equal(res.destroyed, true, 'the stalled socket is released, not only removed from the registry')
  assert.equal(set.openStreams(), 0)
  assert.equal(board.calls.unsubscribe, 1)
  assert.equal(timers.timeouts.size, 0)
})

test('SSE pressure: one latest invalidate is delivered on drain, not a queue', async () => {
  const res = fakeResponse()
  const board = fakeBoard()
  const timers = fakeTimers()
  const set = controller.createBoardRouteSet({ board, connection: fakeConnection(undefined), timers })
  await set.routes.find(route => route.path === EVENTS_PATH).handler(fakeRequest({ url: EVENTS_PATH }), res)
  const before = res.chunks.length

  res.blocked = true
  board.emit({ ...FRAME, boardRevision: 4, cursor: 'e1.4' })
  assert.equal(res.chunks.length, before + 1, 'the write that hit backpressure is already in the buffer')
  assert.equal(timers.timeouts.size, 1)

  for (let i = 5; i < 10_005; i++) board.emit({ ...FRAME, boardRevision: i, cursor: `e1.${i}` })
  assert.equal(res.chunks.length, before + 1, 'later invalidates replace one pending frame, they do not queue')
  assert.equal(timers.timeouts.size, 1, 'the age bound is not multiplied per frame')

  res.blocked = false
  res.emit('drain')
  assert.equal(res.chunks.length, before + 2, 'the latest frame is written after drain')
  assert.match(res.chunks.at(-1), /^id: e1\.10004\n/)
  assert.equal(timers.timeouts.size, 0, 'draining clears the stall bound')
  assert.equal(set.openStreams(), 1)
  set.closeAll()
  await settle()
  assert.equal(board.calls.unsubscribe, 1)
})

test('SSE pressure: a heartbeat does not write to a blocked stream', async () => {
  const res = fakeResponse()
  const board = fakeBoard()
  const timers = fakeTimers()
  const set = controller.createBoardRouteSet({ board, connection: fakeConnection(undefined), timers })
  await set.routes.find(route => route.path === EVENTS_PATH).handler(fakeRequest({ url: EVENTS_PATH }), res)
  res.blocked = true
  board.emit({ ...FRAME, boardRevision: 4, cursor: 'e1.4' })
  const written = res.chunks.length
  timers.fire()
  assert.equal(res.chunks.length, written, 'a blocked stream has no room for keep-alive comments')
  assert.equal(set.openStreams(), 1)
  timers.fireTimeouts()
  assert.equal(res.ended, true)
  assert.equal(set.openStreams(), 0)
})

/** A board whose subscriptions remember their end callback, as the real service does. */
function endingBoard() {
  const board = fakeBoard()
  board.ends = new Set()
  board.subscribe = (listener, onEnd) => {
    board.calls.subscribe += 1
    board.listeners.add(listener)
    if (onEnd !== undefined) board.ends.add(onEnd)
    return () => {
      board.calls.unsubscribe += 1
      board.listeners.delete(listener)
      board.ends.delete(onEnd)
    }
  }
  board.stop = () => {
    const ends = [...board.ends]
    board.ends.clear()
    for (const end of ends) end()
  }
  return board
}

test('review M1: closeAll ends every open stream, its keep-alive and its subscription', async () => {
  const board = endingBoard()
  const timers = fakeTimers()
  const set = controller.createBoardRouteSet({ board, connection: fakeConnection(undefined), timers })
  const events = set.routes.find(route => route.path === EVENTS_PATH)
  const first = fakeResponse()
  const second = fakeResponse()
  await events.handler(fakeRequest({ url: EVENTS_PATH }), first)
  await events.handler(fakeRequest({ url: EVENTS_PATH }), second)
  await settle()
  assert.equal(set.openStreams(), 2)
  assert.equal(timers.active.size, 2)

  set.closeAll()
  assert.equal(first.ended && second.ended, true, 'the responses are ended, so the browser reconnects elsewhere')
  assert.equal(timers.active.size, 0, 'no keep-alive survives')
  assert.equal(board.calls.unsubscribe, 2, 'no subscription survives')
  assert.equal(set.openStreams(), 0)
  set.closeAll()
  assert.equal(board.calls.unsubscribe, 2, 'closing twice is a no-op')
})

test('review M1: a board that stops ends the streams built on it', async () => {
  const board = endingBoard()
  const timers = fakeTimers()
  const set = controller.createBoardRouteSet({ board, connection: fakeConnection(undefined), timers })
  const res = fakeResponse()
  await set.routes.find(route => route.path === EVENTS_PATH).handler(fakeRequest({ url: EVENTS_PATH }), res)
  await settle()
  board.stop()
  assert.equal(res.ended, true)
  assert.equal(timers.active.size, 0)
  assert.equal(set.openStreams(), 0)
})

test('review NIT: open streams are capped, and the cap answers 503 after the fence', async () => {
  const board = endingBoard()
  const connection = fakeConnection(undefined)
  const set = controller.createBoardRouteSet({ board, connection, timers: fakeTimers(), maxStreams: 1 })
  const events = set.routes.find(route => route.path === EVENTS_PATH)
  await events.handler(fakeRequest({ url: EVENTS_PATH }), fakeResponse())
  const refused = fakeResponse()
  await events.handler(fakeRequest({ url: EVENTS_PATH }), refused)
  assert.equal(refused.statusCode, 503)
  assert.equal(jsonBody(refused).error.code, 'busy')
  assert.equal(connection.requests.length, 2, 'the cap is checked only after the fence')
  assert.equal(board.calls.subscribe, 1, 'the refused stream never subscribed')
})

// ------------------------------------------------ T10 on-demand evidence route

const EVIDENCE_PATH = '/api/mywork/v1/board/evidence'
const EVIDENCE_BODY = Object.freeze({
  artifactId: 'ev-1', taskId: 'T-1', workspaceId: 'ws', kind: 'diff', contentType: 'text/plain', size: 15, text: 'diff --git a b',
})

/** The evidence route URL for one scope; every parameter is required (T10, F5). */
function evidenceUrl({ taskId = 'T-1', workspaceId = 'ws', artifactId = 'ev-1' } = {}) {
  return `${EVIDENCE_PATH}?workspaceId=${workspaceId}&taskId=${taskId}&artifactId=${artifactId}`
}

/** An evidence reader that records requests and answers one fixed outcome. */
function fakeEvidence(outcome) {
  const calls = []
  return {
    calls,
    read(request) {
      calls.push(request)
      return typeof outcome === 'function' ? outcome(request) : outcome
    },
  }
}

/** The evidence route of one route set. */
function evidenceRouteOf(options) {
  return controller.createBoardRouteSet({ board: fakeBoard(), connection: fakeConnection(undefined), ...options })
    .routes.find(route => route.path === EVIDENCE_PATH)
}

/** Call the evidence route with one URL. */
async function callEvidence(route, url, { method = 'GET' } = {}) {
  const res = fakeResponse()
  await route.handler(fakeRequest({ method, url, headers: {} }), res)
  return res
}

test('T10: a composed evidence reader adds the bounded body route as a fifth exact path', () => {
  const bare = controller.createBoardRouteSet({ board: fakeBoard(), connection: fakeConnection(undefined) }).routes
  assert.equal(bare.length, 4, 'without the reader the board keeps its four routes')
  assert.equal(controller.BOARD_EVIDENCE_PATH, EVIDENCE_PATH, 'the pinned path is the exported constant')
  const evidence = fakeEvidence({ ok: true, value: EVIDENCE_BODY })
  const routes = controller.createBoardRouteSet({ board: fakeBoard(), connection: fakeConnection(undefined), evidence }).routes
  assert.equal(routes.length, 5)
  const route = routes.find(candidate => candidate.path === EVIDENCE_PATH)
  assert.notEqual(route, undefined)
  assert.equal(route.kind, 'exact')
  assert.equal(typeof route.handler, 'function')
})

test('T10: the evidence route fences before the store is touched', async () => {
  for (const [status, code] of [[403, 'forbidden'], [401, 'unauthorized']]) {
    const evidence = fakeEvidence({ ok: true, value: EVIDENCE_BODY })
    const set = controller.createBoardRouteSet({
      board: fakeBoard(), connection: fakeConnection(status), evidence,
    })
    const route = set.routes.find(candidate => candidate.path === EVIDENCE_PATH)
    const res = await callEvidence(route, evidenceUrl())
    assert.equal(res.statusCode, status)
    assert.equal(jsonBody(res).error.code, code)
    assert.deepEqual(evidence.calls, [], 'the reader is never reached before the fence')
  }
  // No connection service: fail closed, and the store is not touched either.
  const evidence = fakeEvidence({ ok: true, value: EVIDENCE_BODY })
  const route = controller.createBoardRouteSet({ board: fakeBoard(), connection: undefined, evidence })
    .routes.find(candidate => candidate.path === EVIDENCE_PATH)
  const res = await callEvidence(route, evidenceUrl())
  assert.equal(res.statusCode, 503)
  assert.deepEqual(evidence.calls, [])
})

test('T10: the evidence route serves one body with the board headers', async () => {
  const evidence = fakeEvidence({ ok: true, value: EVIDENCE_BODY })
  const route = evidenceRouteOf({ evidence })
  const res = await callEvidence(route, evidenceUrl())
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.deepEqual(jsonBody(res), { ok: true, value: EVIDENCE_BODY })
  // The whole scope pair (task AND workspace) reaches the reader.
  assert.deepEqual(evidence.calls, [{ taskId: 'T-1', workspaceId: 'ws', artifactId: 'ev-1' }])
})

test('T10: a malformed or method-mismatched evidence request never reaches the reader', async () => {
  const evidence = fakeEvidence({ ok: true, value: EVIDENCE_BODY })
  const route = evidenceRouteOf({ evidence })
  const notGet = await callEvidence(route, evidenceUrl(), { method: 'POST' })
  assert.equal(notGet.statusCode, 405)
  assert.equal(notGet.headers.allow, 'GET')
  for (const url of [
    EVIDENCE_PATH,
    `${EVIDENCE_PATH}?artifactId=ev-1`,
    `${EVIDENCE_PATH}?taskId=T-1&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&taskId=T-1`,
    `${EVIDENCE_PATH}?workspaceId=&taskId=T-1&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&taskId=&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&taskId=T-1&artifactId=`,
    `${EVIDENCE_PATH}?workspaceId=ws&workspaceId=other&taskId=T-1&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&taskId=T-1&taskId=T-2&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&taskId=T-1&artifactId=ev-1&artifactId=ev-2`,
    `${EVIDENCE_PATH}?workspaceId=${'w'.repeat(300)}&taskId=T-1&artifactId=ev-1`,
    `${EVIDENCE_PATH}?workspaceId=ws&taskId=${'t'.repeat(300)}&artifactId=ev-1`,
  ]) {
    const res = await callEvidence(route, url)
    assert.equal(res.statusCode, 400, url)
    assert.equal(jsonBody(res).error.code, 'invalid-request', url)
  }
  assert.deepEqual(evidence.calls, [], 'no malformed request reached the reader')
})

test('T10: every evidence refusal maps onto a stable HTTP status and code', async () => {
  for (const [code, status, envelopeCode] of [
    ['not-found', 404, 'not-found'],
    ['forbidden', 403, 'forbidden'],
    ['kind-not-allowed', 403, 'evidence-kind-not-allowed'],
    ['payload-too-large', 413, 'payload-too-large'],
    ['not-text', 415, 'unsupported-media-type'],
    ['unavailable', 503, 'unavailable'],
  ]) {
    const route = evidenceRouteOf({ evidence: fakeEvidence({ ok: false, code }) })
    const res = await callEvidence(route, evidenceUrl())
    assert.equal(res.statusCode, status, code)
    assert.equal(jsonBody(res).error.code, envelopeCode, code)
    assert.equal(res.headers['cache-control'], 'no-store')
  }
})

test('T10: a throwing evidence reader is a 500 without its message', async () => {
  const route = evidenceRouteOf({
    evidence: fakeEvidence(() => {
      throw new Error('a path and a secret')
    }),
  })
  const res = await callEvidence(route, evidenceUrl())
  assert.equal(res.statusCode, 500)
  assert.equal(jsonBody(res).error.code, 'internal')
  assert.doesNotMatch(jsonBody(res).error.message, /path|secret/)
})
