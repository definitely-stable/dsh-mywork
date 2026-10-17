/**
 * The `/v1` write envelope (B-19) on `POST /api/mywork/v1/board/moves`.
 *
 * Order is the security argument and it is pinned here: method → fence →
 * media type → size → JSON → `operationId` → shape → board. A request refused at
 * any step never reaches the command service, so it reads and writes nothing.
 * The end-to-end scenarios run the real command service over a real store.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'

import { contracts } from './lib/fixtures.mjs'
import { boardOver, controller, dropOf, memoryGraph, openState, task, tempDir, zoneIds } from './lib/board-state.mjs'

const MOVES = '/api/mywork/v1/board/moves'

/** A request with a body, the way node:http hands it to a handler. */
function postRequest({ body = '', headers = {}, method = 'POST' } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const stream = Readable.from(text === '' ? [] : [Buffer.from(text)])
  return Object.assign(stream, {
    method,
    url: MOVES,
    headers: { host: '127.0.0.1', 'content-type': 'application/json', ...headers },
  })
}

/** A response that records what the handler wrote. */
function fakeResponse() {
  const res = new EventEmitter()
  res.chunks = []
  res.body = () => JSON.parse(res.chunks.join(''))
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
    return res
  }
  res.write = chunk => res.chunks.push(chunk)
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(chunk)
  }
  return res
}

/** A command service that records every call. */
function fakeCommands(outcome = { ok: true, value: { replayed: false } }) {
  const commands = {
    calls: [],
    available: () => true,
    async move(intent) {
      commands.calls.push(intent)
      return outcome
    },
    async moveMany(intents) {
      commands.calls.push(...intents)
      return intents.map(() => outcome)
    },
  }
  return commands
}

const pass = { requestRejection: () => undefined }

/** The move route of a route set. */
function movesRoute(options) {
  const route = controller.createBoardRoutes({ board: { snapshot: async () => ({}), current: () => undefined, subscribe: () => () => {} }, ...options })
    .find(entry => entry.path === MOVES)
  assert.ok(route !== undefined)
  return route
}

const INTENT = Object.freeze({
  viewId: 'default',
  taskId: 'T-1',
  fromZone: 'ready',
  toZone: 'ready',
  expectedColumnRevision: 1,
})

async function call(route, request) {
  const res = fakeResponse()
  await route.handler(request, res)
  return res
}

test('B-19 (а): a POST without operationId is 400 idempotency-key-required and reaches nothing', async () => {
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  for (const body of [{ intent: INTENT }, { operationId: '', intent: INTENT }, { operationId: '   ', intent: INTENT }]) {
    const res = await call(route, postRequest({ body }))
    assert.equal(res.statusCode, 400)
    assert.equal(res.body().error.code, 'idempotency-key-required')
  }
  assert.equal(commands.calls.length, 0, 'the command service was never called')
  assert.ok(contracts.API_ENVELOPE_ERROR_CODES.includes('idempotency-key-required'))
})

test('B-19 (г): a body that is not application/json is 415', async () => {
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', '']) {
    const res = await call(route, postRequest({ body: { operationId: 'op', intent: INTENT }, headers: { 'content-type': type } }))
    assert.equal(res.statusCode, 415, type)
    assert.equal(res.body().error.code, 'unsupported-media-type')
  }
  const charset = await call(route, postRequest({ body: { operationId: 'op', intent: INTENT }, headers: { 'content-type': 'application/json; charset=utf-8' } }))
  assert.equal(charset.statusCode, 200, 'a charset parameter is fine')
  assert.equal(commands.calls.length, 1)
})

test('B-19 (д): a body over the limit is 413, by its declared length or by what it streams', async () => {
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  const declared = await call(route, postRequest({ body: '{}', headers: { 'content-length': String(contracts.API_BODY_MAX_BYTES + 1) } }))
  assert.equal(declared.statusCode, 413)
  assert.equal(declared.body().error.code, 'payload-too-large')
  const streamed = await call(route, postRequest({ body: { operationId: 'op', intent: { ...INTENT, reason: 'x'.repeat(contracts.API_BODY_MAX_BYTES) } } }))
  assert.equal(streamed.statusCode, 413)
  assert.equal(commands.calls.length, 0)
})

test('B-19: the fence runs before the envelope, and a non-POST is 405', async () => {
  const commands = fakeCommands()
  const rejecting = movesRoute({ connection: { requestRejection: () => 403 }, commands })
  const res = await call(rejecting, postRequest({ body: 'not json', headers: { 'content-type': 'text/plain' } }))
  assert.equal(res.statusCode, 403, 'a foreign request learns nothing about the envelope')
  const closed = movesRoute({ connection: undefined, commands })
  assert.equal((await call(closed, postRequest({ body: { operationId: 'op', intent: INTENT } }))).statusCode, 503)
  const get = await call(movesRoute({ connection: pass, commands }), postRequest({ method: 'GET' }))
  assert.equal(get.statusCode, 405)
  assert.equal(get.headers.allow, 'POST')
  assert.equal(commands.calls.length, 0)
})

test('B-19: malformed JSON or shape is 400 invalid-request; a read-only board is 503', async () => {
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  for (const body of [
    '{not json',
    '[]',
    { operationId: 'op' },
    { operationId: 'op', intent: INTENT, intents: [INTENT] },
    { operationId: 'op', intent: { ...INTENT, toZone: 'nowhere' } },
    { operationId: 'op', intent: { ...INTENT, toState: 'started' } },
    { operationId: 'op', intent: { ...INTENT, expectedColumnRevision: '1' } },
    { operationId: 'op', intents: [] },
    { operationId: 'op', intents: Array.from({ length: contracts.BOARD_MOVE_BATCH_MAX + 1 }, () => INTENT) },
    { operationId: 'x'.repeat(contracts.API_OPERATION_ID_MAX_LENGTH + 1), intent: INTENT },
  ]) {
    const res = await call(route, postRequest({ body }))
    assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 80))
    assert.equal(res.body().error.code, 'invalid-request')
  }
  assert.equal(commands.calls.length, 0)
  const readOnly = movesRoute({ connection: pass })
  assert.equal((await call(readOnly, postRequest({ body: { operationId: 'op', intent: INTENT } }))).statusCode, 503)
})

test('B-19: a drop takes the request key; batch members take <key>:<index>', async () => {
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  await call(route, postRequest({ body: { operationId: 'op-one', intent: INTENT } }))
  const batch = await call(route, postRequest({ body: { operationId: 'op-many', intents: [INTENT, { ...INTENT, operationId: 'op-many:1' }] } }))
  assert.deepEqual(commands.calls.map(intent => intent.operationId), ['op-one', 'op-many:0', 'op-many:1'])
  assert.equal(batch.statusCode, 200)
  assert.equal(batch.body().value.results.length, 2)
})

test('review F7: an intent may not name a key other than its request\'s, and a batch key leaves room for its suffix', async () => {
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  const single = await call(route, postRequest({ body: { operationId: 'op-one', intent: { ...INTENT, operationId: 'other' } } }))
  assert.equal(single.statusCode, 400)
  assert.equal(single.body().error.code, 'operation-id-mismatch')
  const member = await call(route, postRequest({ body: { operationId: 'op-many', intents: [INTENT, { ...INTENT, operationId: 'own' }] } }))
  assert.equal(member.statusCode, 400)
  assert.equal(member.body().error.code, 'operation-id-mismatch')
  assert.equal(commands.calls.length, 0, 'a refused request applies none of its members')
  // A batch key so long that `<key>:<19>` would pass the limit is refused up front.
  const longKey = 'k'.repeat(contracts.API_OPERATION_ID_MAX_LENGTH - 2)
  const long = await call(route, postRequest({ body: { operationId: longKey, intents: [INTENT] } }))
  assert.equal(long.statusCode, 400)
  assert.equal(long.body().error.code, 'invalid-request')
  const fits = await call(route, postRequest({ body: { operationId: longKey, intent: INTENT } }))
  assert.equal(fits.statusCode, 200, 'a single drop may use the whole length')
})

/** A route over the real command service and a real store. */
async function liveRoute(tasks) {
  const state = await openState(tempDir())
  const graph = memoryGraph(tasks)
  const wired = boardOver({ store: state.store, graph })
  const route = controller.createBoardRoutes({ board: wired.board, connection: pass, commands: wired.commands })
    .find(entry => entry.path === MOVES)
  return { ...wired, graph, route, close: () => { wired.board.stop(); state.close() } }
}

test('B-19 (б): a repeated POST with the same operationId answers the same and moves no revision', async () => {
  const h = await liveRoute([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const intent = dropOf(seen, 'T-2', { beforeTaskId: 'T-1' })
    delete intent.operationId
    const body = { operationId: 'op-same', intent }
    const first = await call(h.route, postRequest({ body }))
    assert.equal(first.statusCode, 200)
    const revision = (await h.board.fresh()).boardRevision
    const second = await call(h.route, postRequest({ body }))
    assert.equal(second.statusCode, 200)
    assert.equal(second.body().value.replayed, true)
    assert.equal(second.body().value.boardRevision, first.body().value.boardRevision)
    assert.equal((await h.board.fresh()).boardRevision, revision, 'the replay moved nothing')
    assert.deepEqual(zoneIds(await h.board.fresh(), 'ready'), ['T-2', 'T-1'])
  } finally {
    h.close()
  }
})

test('B-19 (в): a stale column revision is 409 STALE_COLUMN_REVISION and changes nothing', async () => {
  const h = await liveRoute([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const intent = dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'x', expectedColumnRevision: 99 })
    const res = await call(h.route, postRequest({ body: { operationId: 'op-stale', intent: { ...intent, operationId: 'op-stale' } } }))
    assert.equal(res.statusCode, 409)
    assert.equal(res.body().ok, false)
    assert.equal(res.body().error.code, 'STALE_COLUMN_REVISION')
    assert.deepEqual(h.graph.transitions, [])
    // A domain refusal keeps what the caller needs to repair the drop.
    const illegal = await call(h.route, postRequest({ body: { operationId: 'op-bad', intent: dropOf(seen, 'T-1', { toZone: 'error', operationId: 'op-bad' }) } }))
    assert.equal(illegal.statusCode, 409)
    assert.equal(illegal.body().error.code, 'TASK_CONFLICT')
    assert.deepEqual(illegal.body().error.details.legalTargets, ['ready', 'blocked', 'cancelled'])
  } finally {
    h.close()
  }
})

test('review m7: a chunked body over the limit is a 413 on a real socket, not a reset', async () => {
  const { createServer, request } = await import('node:http')
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const answer = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: MOVES, method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, body: text }))
      })
      req.on('error', reject)
      // No content-length: the body arrives chunked, and only its size gives it away.
      const chunk = 'x'.repeat(16 * 1024)
      for (let sent = 0; sent < contracts.API_BODY_MAX_BYTES * 3; sent += chunk.length) req.write(chunk)
      req.end()
    })
    assert.equal(answer.status, 413)
    assert.equal(JSON.parse(answer.body).error.code, 'payload-too-large')
    assert.equal(commands.calls.length, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('review nit: an intent that contradicts itself is a 400, a refused move a 409', async () => {
  const h = await liveRoute([task('T-1')])
  try {
    const seen = await h.board.fresh()
    const contradicted = await call(h.route, postRequest({ body: { operationId: 'op-c', intent: dropOf(seen, 'T-1', { toZone: 'ready', toState: 'blocked', operationId: 'op-c' }) } }))
    assert.equal(contradicted.statusCode, 400)
    assert.equal(contradicted.body().error.code, 'CONTRACT_MISMATCH')
  } finally {
    h.close()
  }
})

test('review F5: a body that keeps streaming past the drain bound is cut off, not read forever', async () => {
  const { createServer, request } = await import('node:http')
  const commands = fakeCommands()
  const route = movesRoute({ connection: pass, commands })
  let received = 0
  const server = createServer((req, res) => {
    req.on('data', chunk => { received += chunk.length })
    void route.handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const outcome = await new Promise(resolve => {
      const req = request({ host: '127.0.0.1', port, path: MOVES, method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode }))
      })
      req.on('error', error => resolve({ error: error.code }))
      // A client that never stops: 16 KiB chunks until the socket goes away.
      const chunk = 'x'.repeat(16 * 1024)
      const pump = () => {
        if (req.destroyed) return
        if (req.write(chunk)) setImmediate(pump)
        else req.once('drain', pump)
      }
      req.on('close', () => resolve({ closed: true }))
      pump()
    })
    assert.ok(outcome.status === 413 || outcome.error !== undefined || outcome.closed === true, 'the server answered or hung up')
    // The server stopped reading a little past the bound, never anywhere near "forever".
    assert.ok(received < 2 * 1024 * 1024 + 64 * 1024, `the server kept reading: ${received} bytes`)
    assert.equal(commands.calls.length, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
