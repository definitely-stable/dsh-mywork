/**
 * The HTTP evidence-publish route (T17, `POST /api/mywork/v1/evidence/publish`).
 *
 * Verifies strict envelope order (method -> fence -> media type -> size -> JSON
 * object -> operationId -> closed command shape -> application publishEvidence),
 * replay and CAS status mapping, and secret-free error replies.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)

const PUBLISH_PATH = '/api/mywork/v1/evidence/publish'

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

function fakeRequest({ method = 'POST', url = PUBLISH_PATH, headers = {}, body } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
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
      this.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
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

function routesOf({ connection = fakeConnection(undefined), publish } = {}) {
  return controller.createBoardRoutes({ board: fakeBoard(), connection: connection === null ? undefined : connection, publish })
}

function publishRouteOf(publish, connection = fakeConnection(undefined)) {
  return routesOf({ connection, publish }).find(route => route.path === controller.EVIDENCE_PUBLISH_PATH)
}

function validEnvelope(overrides = {}) {
  const payload = {
    schema: contracts.PUBLISH_EVIDENCE_SCHEMAS['design-doc'],
    taskId: 'T-1',
    operationId: 'op-pub-1',
    actor: { kind: 'owner', id: 'owner' },
    at: 1_700_000_000_000,
    title: 'Design',
    body: 'Spec text',
  }
  const body = new TextDecoder().decode(contracts.serializePublishEvidenceBody(payload))
  return {
    operationId: 'op-pub-1',
    command: {
      taskId: 'T-1',
      kind: 'design-doc',
      contentType: 'application/json',
      body,
      ...overrides,
    },
  }
}

test('evidence publish route mounts conditionally at the documented path', () => {
  assert.equal(controller.EVIDENCE_PUBLISH_PATH, PUBLISH_PATH)
  assert.equal(routesOf().length, 4)
  const route = publishRouteOf(async () => ({ ok: true, value: {} }))
  assert.notEqual(route, undefined)
  assert.equal(route.kind, 'exact')
  assert.equal(routesOf({ publish: async () => ({ ok: true, value: {} }) }).length, 5)
})

test('method and fence guards run before reading body or touching publisher', async () => {
  let called = 0
  const route = publishRouteOf(async () => {
    called += 1
    return { ok: true, value: {} }
  }, fakeConnection(403))

  const getRes = fakeResponse()
  await route.handler(fakeRequest({ method: 'GET' }), getRes)
  assert.equal(getRes.statusCode, 405)
  assert.match(getRes.headers.allow, /POST/)
  assert.equal(jsonBody(getRes).error.code, 'method-not-allowed')

  const forbiddenRes = fakeResponse()
  await route.handler(fakeRequest({ headers: { 'content-type': 'application/json' }, body: '{}' }), forbiddenRes)
  assert.equal(forbiddenRes.statusCode, 403)
  assert.equal(jsonBody(forbiddenRes).error.code, 'forbidden')

  const noConnRoute = publishRouteOf(async () => {
    called += 1
    return { ok: true, value: {} }
  }, null)
  const noConnRes = fakeResponse()
  await noConnRoute.handler(fakeRequest(), noConnRes)
  assert.equal(noConnRes.statusCode, 503)
  assert.equal(called, 0)
})

test('rejects unsupported media type, oversize envelope, malformed fields, and forged extra keys cleanly', async () => {
  let called = 0
  const route = publishRouteOf(async () => {
    called += 1
    return { ok: true, value: {} }
  })

  const badType = fakeResponse()
  await route.handler(fakeRequest({ headers: { 'content-type': 'text/plain' }, body: '{}' }), badType)
  assert.equal(badType.statusCode, 415)

  const huge = fakeResponse()
  const oversize = Buffer.alloc(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES * 6 + 16_384, 'a')
  await route.handler(fakeRequest({
    headers: { 'content-type': 'application/json', 'content-length': String(oversize.length) },
    body: oversize,
  }), huge)
  assert.equal(huge.statusCode, 413)

  const noOp = fakeResponse()
  const missingOp = validEnvelope()
  delete missingOp.operationId
  await route.handler(fakeRequest({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(missingOp),
  }), noOp)
  assert.equal(noOp.statusCode, 400)
  assert.equal(jsonBody(noOp).error.code, 'idempotency-key-required')

  for (const mutate of [
    env => { env.actor = { kind: 'owner', id: 'spoof' } },
    env => { env.command.actor = { kind: 'owner', id: 'spoof' } },
    env => { env.command.operationId = 'op-2' },
    env => { env.command.kind = 'diff' },
    env => { env.command.body = '' },
    env => { env.command.expectedTaskRevision = 0 },
  ]) {
    const env = validEnvelope()
    mutate(env)
    const res = fakeResponse()
    await route.handler(fakeRequest({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(env),
    }), res)
    assert.equal(res.statusCode, 400)
    assert.equal(jsonBody(res).error.code, 'invalid-request')
  }
  assert.equal(called, 0)
})

test('forwards closed command + UTF-8 bytes and maps ok, domain refusals, and thrown errors', async () => {
  const received = []
  let nextReply = { ok: true, value: { artifact: { artifactId: 'a-1', hash: '0'.repeat(64) } } }
  const route = publishRouteOf(async (command, meta) => {
    received.push({ command, meta })
    if (nextReply instanceof Error) throw nextReply
    return nextReply
  })

  const env = validEnvelope({ attemptId: 'att-1', expectedTaskRevision: 4 })
  const okRes = fakeResponse()
  await route.handler(fakeRequest({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(env),
  }), okRes)
  assert.equal(okRes.statusCode, 200)
  assert.deepEqual(jsonBody(okRes), { ok: true, value: { artifact: { artifactId: 'a-1', hash: '0'.repeat(64) } } })
  assert.equal(received.length, 1)
  assert.equal(received[0].command.operationId, 'op-pub-1')
  assert.equal(received[0].command.taskId, 'T-1')
  assert.equal(received[0].command.attemptId, 'att-1')
  assert.equal(received[0].command.expectedTaskRevision, 4)
  assert.ok(received[0].command.body instanceof Uint8Array)
  assert.equal(new TextDecoder().decode(received[0].command.body), env.command.body)
  assert.equal(received[0].meta.operationId, 'op-pub-1')
  assert.equal(received[0].meta.correlationId, 'evidence-publish-http')

  for (const [code, expectedStatus] of [
    ['SECURITY_DENIED', 403],
    ['ADAPTER_UNAVAILABLE', 503],
    ['CONTRACT_MISMATCH', 400],
    ['STALE_REVISION', 409],
    ['OPERATION_ID_REUSED', 409],
  ]) {
    nextReply = { ok: false, error: { code, message: 'refused', details: { reason: 'test' } } }
    const res = fakeResponse()
    await route.handler(fakeRequest({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validEnvelope()),
    }), res)
    assert.equal(res.statusCode, expectedStatus, code)
    assert.equal(jsonBody(res).error.code, code)
  }

  nextReply = new Error('C:\\secret\\token boom')
  const crashRes = fakeResponse()
  await route.handler(fakeRequest({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(validEnvelope()),
  }), crashRes)
  assert.equal(crashRes.statusCode, 500)
  assert.equal(jsonBody(crashRes).error.code, 'internal')
  assert.doesNotMatch(crashRes.body(), /secret|token|boom/)
})
