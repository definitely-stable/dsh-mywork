import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'

const PENDING = '/api/mywork/v1/decisions/pending'
const ANSWER = '/api/mywork/v1/decisions/answer'
const command = { decisionId: 'D-1', workspaceId: 'W-1', expectedRevision: 1, controllerEpoch: 3, answer: { choice: 'approve' } }

async function harness(t, rejection) {
  const state = await openState(tempDir())
  let closed = false
  const close = () => { if (!closed) { state.close(); closed = true } }
  t.after(close)
  const commands = controller.createHumanDecisionCommands({
    store: () => state.store, clock: manualClock(), currentEpoch: () => 3, readHead: async () => undefined,
  })
  const opened = commands.request({
    decisionId: 'D-1', workspaceId: 'W-1', gate: 'release', question: 'Accept?',
    choices: ['approve', 'reject'], deadlineAt: 20_000, bindings: { taskId: 'T-1' },
  }, { operationId: 'open', correlationId: 'http-test' })
  assert.equal(opened.ok, true)
  const routes = controller.createBoardRouteSet({
    board: {}, connection: { requestRejection: () => rejection }, decisions: commands,
  }).routes
  async function call(path, { method = path === ANSWER ? 'POST' : 'GET', body, raw, headers = {} } = {}) {
    const req = Object.assign(new EventEmitter(), {
      method, url: path, headers: { 'content-type': 'application/json', ...headers },
      resume() {}, pause() {}, destroy() {},
    })
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers }, end(text) { this.body = JSON.parse(text) } }
    const route = routes.find(route => route.path === path.split('?')[0])
    assert.notEqual(route, undefined, `missing route ${path}`)
    const work = route.handler(req, res)
    req.emit('data', Buffer.from(raw ?? JSON.stringify(body ?? {})))
    req.emit('end')
    await work
    return res
  }
  return { call, state, close }
}

test('decision HTTP lists a workspace inbox and stamps the owner on an idempotent answer', async t => {
  const h = await harness(t)
  const inbox = await h.call(`${PENDING}?workspaceId=W-1`)
  assert.equal(inbox.status, 200)
  assert.equal(inbox.headers['cache-control'], 'no-store')
  assert.equal(inbox.body.value.controllerEpoch, 3)
  assert.deepEqual(inbox.body.value.decisions.map(d => d.decisionId), ['D-1'])
  assert.deepEqual((await h.call(`${PENDING}?workspaceId=W-2`)).body.value.decisions, [])
  assert.deepEqual((await h.call(`${PENDING}?workspaceId=W-1&taskId=other`)).body.value.decisions, [])
  const accepted = await h.call(ANSWER, { body: { operationId: 'answer', command } })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.deepEqual(accepted.body.value.answeredBy, { kind: 'owner', id: 'owner' })
  const replay = await h.call(ANSWER, { body: { operationId: 'answer', command } })
  assert.deepEqual(replay.body, accepted.body)
  const late = await h.call(ANSWER, { body: { operationId: 'another-answer', command } })
  assert.equal(late.status, 409)
  assert.equal(late.body.error.code, 'GATE_ALREADY_ANSWERED')
  assert.equal(late.body.error.details?.winner, 'answer')
  assert.deepEqual((await h.call(`${PENDING}?workspaceId=W-1`)).body.value.decisions, [])
  assert.equal(h.state.store.read(r => r.get("SELECT count(*) AS n FROM audit_events WHERE type = 'gate.decided'").n), 1)
})

test('decision HTTP fences both routes before any state is accessed', async t => {
  const h = await harness(t, 403)
  h.close()
  assert.equal((await h.call(`${PENDING}?workspaceId=W-1`)).status, 403)
  assert.equal((await h.call(ANSWER, { body: { operationId: 'answer', command } })).status, 403)
})

test('decision HTTP enforces JSON, body/key limits and a closed envelope, and never accepts a caller actor', async t => {
  const h = await harness(t)
  for (const [options, status] of [
    [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ raw: '{' }, 400], [{ body: {} }, 400],
    [{ body: { operationId: 'x'.repeat(129), command } }, 400],
    [{ body: { operationId: 'answer', command, actor: { kind: 'owner', id: 'forged' } } }, 400],
    [{ body: { operationId: 'answer', command: { ...command, actor: { kind: 'owner', id: 'forged' } } } }, 400],
    [{ body: { operationId: 'answer', command: { ...command, answer: null } } }, 400],
    [{ body: { operationId: 'answer', command: { ...command, decisionId: true } } }, 400],
    [{ body: { operationId: 'answer', command: { ...command, decisionId: {} } } }, 400],
    [{ body: { operationId: 'answer', command: { ...command, decisionId: '' } } }, 400],
    [{ body: { operationId: 'answer', command: { ...command, workspaceId: null } } }, 400],
    [{ headers: { 'content-length': '65537' } }, 413],
    [{ raw: 'x'.repeat(65537) }, 413],
    [{ method: 'GET' }, 405],
  ]) {
    assert.equal((await h.call(ANSWER, options)).status, status, JSON.stringify(options).slice(0, 160))
  }
  assert.equal((await h.call(PENDING)).status, 400)
  const foreign = await h.call(ANSWER, { body: { operationId: 'foreign', command: { ...command, workspaceId: 'W-2' } } })
  assert.equal(foreign.status, 403)
  const stale = await h.call(ANSWER, { body: { operationId: 'stale', command: { ...command, controllerEpoch: 2 } } })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'LEASE_LOST')
  assert.equal((await h.call(`${PENDING}?workspaceId=W-1`)).body.value.decisions[0].state, 'pending')
})
