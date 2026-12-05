/**
 * The T09 work-acceptance re-request route.
 *
 * Verifies envelope order (method -> fence -> media type -> JSON object ->
 * operationId -> closed body), the application hand-off, and the status mapping
 * for replay, ownership, and unavailable-store refusals.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

const PATH = '/api/mywork/v1/work-acceptance/rerequest'

function fakeBoard() {
  return {
    snapshot: async () => ({}),
    current: () => undefined,
    subscribe: () => () => undefined,
  }
}

function fakeConnection(rejection) {
  const requests = []
  return {
    requests,
    requestRejection(req) {
      requests.push(req)
      return rejection
    },
  }
}

function fakeRequest({ method = 'POST', url = PATH, headers = {}, body } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  req.pause = () => req
  req.resume = () => req
  req.destroy = () => req
  if (body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
      req.emit('end')
    })
  }
  return req
}

function fakeResponse() {
  const chunks = []
  return {
    statusCode: 0,
    headers: {},
    ended: false,
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
    },
    end(chunk = '') {
      if (chunk !== '') chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      this.ended = true
    },
    body() {
      return chunks.join('')
    },
  }
}

const jsonBody = res => JSON.parse(res.body())

function routeOf(rerequest, connection = fakeConnection(undefined)) {
  return controller.createBoardRoutes({
    board: fakeBoard(),
    connection: connection === null ? undefined : connection,
    rerequest,
  }).find(route => route.path === controller.WORK_ACCEPTANCE_REREQUEST_PATH)
}

const valid = (overrides = {}) => ({
  operationId: 'reaccept-1',
  taskId: 'T-1',
  attemptId: 'A-1',
  workType: 'research',
  ...overrides,
})

test('work-acceptance re-request mounts only when the handler is passed', () => {
  assert.equal(controller.WORK_ACCEPTANCE_REREQUEST_PATH, PATH)
  assert.equal(controller.createBoardRoutes({ board: fakeBoard(), connection: fakeConnection(undefined) })
    .find(route => route.path === PATH), undefined)
  assert.notEqual(routeOf(async () => ({ ok: true, value: { decisionId: 'd', state: 'pending' } })), undefined)
})

test('method and fence guards run before body parsing', async () => {
  let called = 0
  const route = routeOf(async () => {
    called += 1
    return { ok: true, value: { decisionId: 'd', state: 'pending' } }
  }, fakeConnection(403))

  const getRes = fakeResponse()
  await route.handler(fakeRequest({ method: 'GET' }), getRes)
  assert.equal(getRes.statusCode, 405)
  assert.equal(jsonBody(getRes).error.code, 'method-not-allowed')

  const forbiddenRes = fakeResponse()
  await route.handler(fakeRequest({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid()) }), forbiddenRes)
  assert.equal(forbiddenRes.statusCode, 403)
  assert.equal(called, 0)
})

test('rejects malformed and extra fields without calling the application', async () => {
  let called = 0
  const route = routeOf(async () => {
    called += 1
    return { ok: true, value: { decisionId: 'd', state: 'pending' } }
  })
  const cases = [
    { headers: { 'content-type': 'text/plain' }, body: '{}', status: 415 },
    { headers: { 'content-type': 'application/json' }, body: '{}', status: 400 },
    { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...valid(), operationId: undefined }), status: 400 },
    { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...valid(), extra: true }), status: 400 },
    { headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid({ workType: 'qa' })), status: 400 },
  ]
  for (const item of cases) {
    const res = fakeResponse()
    await route.handler(fakeRequest({ headers: item.headers, body: item.body }), res)
    assert.equal(res.statusCode, item.status, item.body)
  }
  assert.equal(called, 0)
})

test('forwards the closed command and maps ok, replay, ownership, and unavailable outcomes', async () => {
  const seen = []
  const route = routeOf(async (command, meta) => {
    seen.push({ command, meta })
    if (command.attemptId === 'A-replay') return { ok: false, error: { code: 'GATE_ALREADY_ANSWERED', message: 'already' }, meta }
    if (command.attemptId === 'A-foreign') return { ok: false, error: { code: 'SECURITY_DENIED', message: 'foreign' }, meta }
    if (command.attemptId === 'A-unavailable') return { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'closed' }, meta }
    return { ok: true, value: { decisionId: 'accept-r-1', state: 'pending' }, meta }
  })

  const okRes = fakeResponse()
  await route.handler(fakeRequest({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid()) }), okRes)
  assert.equal(okRes.statusCode, 200)
  assert.equal(jsonBody(okRes).value.decisionId, 'accept-r-1')
  assert.deepEqual(seen[0].command, { taskId: 'T-1', attemptId: 'A-1', workType: 'research' })
  assert.equal(seen[0].meta.operationId, 'reaccept-1')

  for (const [attemptId, status] of [['A-replay', 409], ['A-foreign', 403], ['A-unavailable', 503]]) {
    const res = fakeResponse()
    await route.handler(fakeRequest({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(valid({ attemptId })),
    }), res)
    assert.equal(res.statusCode, status, attemptId)
    assert.equal(jsonBody(res).ok, false)
  }
})

test('a thrown handler is a sanitized 500', async () => {
  const route = routeOf(async () => { throw new Error('private path C:\\secret') })
  const res = fakeResponse()
  await route.handler(fakeRequest({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid()) }), res)
  assert.equal(res.statusCode, 500)
  assert.equal(jsonBody(res).error.code, 'internal')
  assert.doesNotMatch(res.body(), /secret/)
})
