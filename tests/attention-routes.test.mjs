/**
 * The resolve-attention HTTP route (T08-F, plan 24 §T08:413).
 *
 * The property under test is the pinned envelope order: method → fence → media
 * type → size → JSON → operationId → closed shape → availability → handler. No
 * request that fails any step reaches the command, and no failure echoes prose,
 * a path or a stack. The wire contract is one `POST` and the shared `{ok,…}`
 * envelope; a typed refusal keeps its §42 code, its message and its details.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { contracts, controller } from './lib/attention-fixtures.mjs'

const PATH = '/api/mywork/v1/board/attention/resolve'

/** A request the way node:http hands it to a handler. */
function fakeRequest({ method = 'POST', headers = { 'content-type': 'application/json' }, url = PATH } = {}) {
  const req = Object.assign(new EventEmitter(), { method, url, headers })
  req.pause = () => {}
  req.resume = () => {}
  req.destroy = () => {}
  return req
}

/** A response that records what the handler wrote. */
function fakeResponse() {
  const res = new EventEmitter()
  res.status = undefined
  res.headers = undefined
  res.body = undefined
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
    return res
  }
  res.end = chunk => {
    res.body = chunk === undefined ? undefined : JSON.parse(chunk)
    res.ended = true
  }
  return res
}

const command = {
  taskId: 'T-1',
  workspaceId: 'W-1',
  expectedRevision: 7,
  controllerEpoch: 3,
  action: 'retry',
  reason: 'attempt-stalled',
}

/** A command surface that records every call; `answer` decides the result. */
function fakeAttention({ answer, available = true } = {}) {
  const attention = {
    calls: [],
    availableCalls: 0,
    available() {
      attention.availableCalls += 1
      return available
    },
    async resolveAttention(request, actor, meta) {
      attention.calls.push({ request, actor, meta })
      return answer === undefined
        ? { ok: true, value: { operationId: meta.operationId, taskId: request.taskId, replayed: false }, meta }
        : answer
    },
  }
  return attention
}

/** One route plus its fake command surface. */
function harness(options = {}) {
  const attention = options.attention ?? fakeAttention(options)
  const connection = 'connection' in options ? options.connection : { requests: [], requestRejection: () => undefined }
  const [route] = controller.createAttentionRoutes({ connection, attention })
  assert.equal(route.path, PATH)
  return { route, attention }
}

/**
 * Call the route and collect the response. The body is emitted after the
 * handler starts, the way a real stream arrives.
 */
async function call(route, options = {}) {
  const req = fakeRequest(options)
  const res = fakeResponse()
  const work = route.handler(req, res)
  if (!req.endedByHandler) {
    req.emit('data', Buffer.from(options.raw ?? JSON.stringify(options.body ?? {})))
    req.emit('end')
  }
  await work
  return res
}

/** A body that is a valid envelope around one command. */
const envelope = overrides => ({ operationId: 'mw-op-1', command: { ...command, ...overrides } })

test('the route is one exact POST at the documented path', () => {
  assert.equal(controller.BOARD_ATTENTION_RESOLVE_PATH, PATH)
  const routes = controller.createAttentionRoutes({ connection: undefined, attention: fakeAttention() })
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'exact')
  assert.equal(typeof routes[0].handler, 'function')
})

test('a non-POST method is answered 405 with allow: POST before the fence or the command', async () => {
  const connection = { requests: [], requestRejection: () => undefined }
  const { route, attention } = harness({ connection })
  const res = await call(route, { method: 'GET', body: envelope({}) })
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'POST')
  assert.equal(res.body.error.code, 'method-not-allowed')
  assert.equal(connection.requests.length, 0)
  assert.equal(attention.availableCalls, 0)
})

test('the fence runs before the commands: 401/403 pass through, and no connection fails closed with 503', async () => {
  for (const [rejection, status, code] of [[401, 401, 'unauthorized'], [403, 403, 'forbidden']]) {
    const connection = { requests: [], requestRejection: () => rejection }
    const { route, attention } = harness({ connection })
    const res = await call(route, { body: envelope({}) })
    assert.equal(res.status, status)
    assert.equal(res.body.error.code, code)
    assert.equal(attention.availableCalls, 0, 'the commands were not asked')
    assert.equal(attention.calls.length, 0)
  }
  const { route, attention } = harness({ connection: undefined })
  const res = await call(route, { body: envelope({}) })
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'unavailable')
  assert.equal(attention.calls.length, 0)
})

test('a fence that throws is a refusal, not a pass', async () => {
  const connection = {
    requests: [],
    requestRejection() {
      throw new Error('boom')
    },
  }
  const { route, attention } = harness({ connection })
  const res = await call(route, { body: envelope({}) })
  assert.equal(res.status, 503)
  assert.equal(attention.calls.length, 0)
})

test('media type, size and JSON are decided before the envelope', async () => {
  const { route, attention } = harness()
  const wrongType = await call(route, { headers: { 'content-type': 'text/plain' }, body: envelope({}) })
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.body.error.code, 'unsupported-media-type')
  const malformed = await call(route, { raw: '{' })
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.error.code, 'invalid-request')
  const array = await call(route, { raw: '[]' })
  assert.equal(array.status, 400)
  const oversize = await call(route, {
    headers: { 'content-type': 'application/json', 'content-length': String(contracts.API_BODY_MAX_BYTES + 1) },
    body: envelope({}),
  })
  assert.equal(oversize.status, 413)
  assert.equal(oversize.body.error.code, 'payload-too-large')
  assert.equal(oversize.headers.connection, 'close')
  assert.equal(attention.calls.length, 0)
})

test('the idempotency key is required and bounded', async () => {
  const { route, attention } = harness()
  const missing = await call(route, { body: { command } })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'idempotency-key-required')
  const blank = await call(route, { body: { operationId: '   ', command } })
  assert.equal(blank.status, 400)
  const long = await call(route, { body: { operationId: 'x'.repeat(contracts.API_OPERATION_ID_MAX_LENGTH + 1), command } })
  assert.equal(long.status, 400)
  assert.equal(long.body.error.code, 'invalid-request')
  assert.equal(attention.calls.length, 0)
})

test('the envelope is closed: unknown keys, a caller actor, or a field outside its union is a 400 before any state read', async () => {
  const cases = [
    { operationId: 'op', command, extra: true },
    { operationId: 'op', command: { ...command, actor: { kind: 'owner', id: 'forged' } } },
    { operationId: 'op', command: { ...command, action: 'approve' } },
    { operationId: 'op', command: { ...command, reason: 'made-up-reason' } },
    { operationId: 'op', command: { ...command, expectedRevision: 0 } },
    { operationId: 'op', command: { ...command, expectedRevision: 1.5 } },
    { operationId: 'op', command: { ...command, controllerEpoch: 'three' } },
    { operationId: 'op', command: { ...command, note: 'x'.repeat(contracts.ATTENTION_NOTE_MAX_LENGTH + 1) } },
    { operationId: 'op', command: { ...command, taskId: 'x'.repeat(contracts.ATTENTION_IDENTIFIER_MAX_LENGTH + 1) } },
    { operationId: 'op', command: [] },
    { operationId: 'op', command: null },
    { operationId: 'op' },
    { operationId: 'op' },
  ]
  for (const body of cases) {
    const { route, attention } = harness()
    const res = await call(route, { body })
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.equal(res.body.error.code, 'invalid-request', JSON.stringify(body))
    assert.equal(attention.availableCalls, 0, 'the commands were not asked')
    assert.equal(attention.calls.length, 0)
  }
  // The legitimate closed shape passes the envelope and reaches the commands.
  const { route, attention } = harness()
  const accepted = await call(route, { body: envelope({ note: 'because' }) })
  assert.equal(accepted.status, 200)
  assert.equal(attention.calls.length, 1)
})

test('availability is asked after the envelope and answers 503 without touching the handler', async () => {
  const { route, attention } = harness({ available: false })
  const res = await call(route, { body: envelope({}) })
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'unavailable')
  assert.equal(attention.availableCalls, 1)
  assert.equal(attention.calls.length, 0)
})

test('a refusal keeps its §42 code, message and details; the status map is the documented one', async () => {
  const refusals = [
    ['TASK_CONFLICT', 409, 'evidence-missing'],
    ['REASON_REQUIRED', 409, 'note-required'],
    ['STALE_REVISION', 409, undefined],
    ['LEASE_LOST', 409, undefined],
    ['OPERATION_ID_REUSED', 409, undefined],
    ['CONTRACT_MISMATCH', 400, undefined],
    ['ADAPTER_UNAVAILABLE', 503, 'unknown-outcome'],
    ['SECURITY_DENIED', 403, 'foreign-workspace'],
  ]
  for (const [code, status, refusal] of refusals) {
    const answer = {
      ok: false,
      error: {
        code,
        message: `dsh-mywork: refused with ${code}`,
        details: refusal === undefined ? Object.freeze({}) : Object.freeze({ refusal }),
      },
    }
    const { route } = harness({ answer })
    const res = await call(route, { body: envelope({ action: 'abandon', note: 'stop' }) })
    assert.equal(res.status, status, code)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error.code, code)
    assert.equal(res.body.error.message, answer.error.message)
    if (refusal !== undefined) assert.equal(res.body.error.details.refusal, refusal)
  }
})

test('the accepted request carries the server actor and the envelope’s operationId, and never a body actor', async () => {
  const { route, attention } = harness()
  const res = await call(route, { body: envelope({ action: 'retry', note: 'why' }) })
  assert.equal(res.status, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.deepEqual(res.body.ok, true)
  assert.equal(attention.calls.length, 1)
  const [callRecord] = attention.calls
  assert.deepEqual(callRecord.actor, { kind: 'owner', id: 'owner' })
  assert.equal(callRecord.meta.operationId, 'mw-op-1')
  assert.equal(callRecord.meta.correlationId, 'attention-http')
  assert.deepEqual(callRecord.request, {
    taskId: 'T-1',
    workspaceId: 'W-1',
    expectedRevision: 7,
    controllerEpoch: 3,
    action: 'retry',
    reason: 'attempt-stalled',
    note: 'why',
  })
})

test('a handler that throws is a 500 internal, without its message', async () => {
  const attention = {
    available: () => true,
    async resolveAttention() {
      throw new Error('secret path /etc/passwd')
    },
  }
  const { route } = harness({ attention })
  const res = await call(route, { body: envelope({}) })
  assert.equal(res.status, 500)
  assert.equal(res.body.error.code, 'internal')
  assert.equal(JSON.stringify(res.body).includes('/etc/passwd'), false)
})
