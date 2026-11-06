import assert from 'node:assert/strict'
import test from 'node:test'

import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'
import { contracts, execution, planner } from './lib/fixtures.mjs'

const HEAD = 'a'.repeat(40)
const OWNER = { kind: 'owner', id: 'owner' }
const meta = operationId => ({ operationId, correlationId: 'decision-commands' })
const request = (overrides = {}) => ({
  decisionId: 'D-1', workspaceId: 'W-1', gate: 'release', question: 'Accept this head?',
  choices: ['approve', 'reject'], reasonRequired: ['reject'], deadlineAt: 20_000,
  bindings: { taskId: 'T-1', requestedBy: 'worker', headSha: HEAD }, ...overrides,
})
const command = (overrides = {}) => ({
  decisionId: 'D-1', workspaceId: 'W-1', expectedRevision: 1, controllerEpoch: 3,
  answer: { choice: 'approve' }, ...overrides,
})
function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.value
}
function refused(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error.code, code)
}

async function harness(t) {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const clock = manualClock()
  let store = state.store
  let epoch = 3
  let readHead = async () => HEAD
  const commands = controller.createHumanDecisionCommands({
    store: () => store, currentEpoch: () => epoch, clock,
    readHead: decision => readHead(decision),
  })
  return { commands, state, clock,
    epoch: value => { epoch = value }, store: value => { store = value },
    head: fn => { readHead = fn },
  }
}

test('decision commands fail closed without an open store or a durable writer, including withdrawal and expiry', async t => {
  const h = await harness(t)
  value(h.commands.request(request(), meta('open')))
  h.epoch(undefined)
  refused(h.commands.request(request({ decisionId: 'D-2' }), meta('open-2')), 'LEASE_LOST')
  refused(await h.commands.answer(command(), OWNER, meta('answer')), 'LEASE_LOST')
  refused(h.commands.cancel('D-1', { workspaceId: 'W-1', expectedRevision: 1, reason: 'stop' }, meta('cancel')), 'LEASE_LOST')
  refused(h.commands.expire(meta('expire')), 'LEASE_LOST')
  assert.equal(value(h.commands.pending('W-1', meta('read'))).decisions.length, 1)
  h.store(undefined)
  refused(h.commands.pending('W-1', meta('read-closed')), 'ADAPTER_UNAVAILABLE')
})

test('decision commands check workspace before reading a head and preserve head/revision/actor refusals', async t => {
  const h = await harness(t)
  value(h.commands.request(request(), meta('open')))
  h.head(async () => { assert.fail('a foreign workspace must not read the checkout') })
  refused(await h.commands.answer(command({ workspaceId: 'W-2' }), OWNER, meta('foreign')), 'SECURITY_DENIED')
  h.head(async () => 'b'.repeat(40))
  refused(await h.commands.answer(command(), OWNER, meta('moved')), 'STALE_APPROVAL')
  h.head(async () => { throw new Error('checkout unavailable') })
  refused(await h.commands.answer(command(), OWNER, meta('unread')), 'ADAPTER_UNAVAILABLE')
  h.head(async () => HEAD)
  refused(await h.commands.answer(command({ expectedRevision: 2 }), OWNER, meta('stale')), 'STALE_REVISION')
  refused(await h.commands.answer(command({ actor: OWNER }), OWNER, meta('spoof')), 'CONTRACT_MISMATCH')
  refused(await h.commands.answer(command(), { kind: 'owner', id: 'worker' }, meta('self')), 'SECURITY_DENIED')
  assert.equal(value(h.commands.pending('W-2', meta('foreign-read'))).decisions.length, 0)
  assert.equal(value(h.commands.pending('W-1', meta('read'))).decisions[0].state, 'pending')
})

test('decision commands recheck leadership and the open store after the asynchronous head read', async t => {
  const h = await harness(t)
  value(h.commands.request(request(), meta('open')))
  h.head(async () => { h.epoch(undefined); return HEAD })
  refused(await h.commands.answer(command(), OWNER, meta('lease-lost')), 'LEASE_LOST')
  h.epoch(3)
  h.head(async () => { h.store(undefined); return HEAD })
  refused(await h.commands.answer(command(), OWNER, meta('store-closed')), 'LEASE_LOST')
  const stored = controller.createHumanDecisionStore({ store: h.state.store, clock: h.clock, currentEpoch: () => 3 })
  assert.equal(stored.getDecision('D-1').state, 'pending')
})

test('lost answer replay survives a new command service, lease epoch and unreadable head with one audit/event', async t => {
  const h = await harness(t)
  value(h.commands.request(request(), meta('open')))
  const first = value(await h.commands.answer(command(), OWNER, meta('answer')))
  const reopened = controller.createHumanDecisionCommands({
    store: () => h.state.store, clock: h.clock, currentEpoch: () => 4,
    readHead: async () => { throw new Error('head gone after acceptance') },
  })
  assert.deepEqual(value(await reopened.answer(command(), OWNER, meta('answer'))), first)
  refused(await reopened.answer(command({ answer: { choice: 'reject', reason: 'changed' } }), OWNER, meta('answer')), 'OPERATION_ID_REUSED')
  assert.equal(h.state.store.read(r => r.get("SELECT count(*) AS n FROM audit_events WHERE type = 'gate.decided'").n), 1)
  assert.equal(h.state.store.outbox.pending().filter(row => row.envelope.type === 'gate.decided').length, 1)
})

test('the application owns decisions across stop/restart and expires overdue requests at activation', async t => {
  const home = tempDir()
  const clock = manualClock()
  const app = controller.createMyWorkApplication({ dshHome: home, clock })
  t.after(() => app.stop())
  await app.start()
  value(app.humanDecisions.request(request({ bindings: { taskId: 'T-1' } }), meta('app-open')))
  const inbox = value(app.humanDecisions.pending('W-1', meta('app-read')))
  assert.equal(inbox.controllerEpoch, app.lease.info().epoch)
  await app.stop()
  refused(app.humanDecisions.pending('W-1', meta('app-closed')), 'ADAPTER_UNAVAILABLE')
  clock.advance(10_001)
  await app.start()
  assert.equal(value(app.humanDecisions.pending('W-1', meta('app-restored'))).decisions.length, 0)
  assert.equal(app.store.read(r => r.get("SELECT state FROM human_decision WHERE decision_id = 'D-1'").state), 'expired')
})

test('application answers resolve the exact attempt checkout and refuse a binding from another task or workspace', async t => {
  const reads = []
  const app = controller.createMyWorkApplication({
    dshHome: tempDir(), clock: manualClock(),
    gateHeadReader: async path => { reads.push(path); return HEAD },
  })
  t.after(() => app.stop())
  await app.start()
  app.store.transaction(tx => {
    execution.insertAttempt(tx, {
      id: 'A-1', taskId: 'T-1', workspaceId: 'W-1', agentId: 'worker', state: 'completed',
      revision: 1, fence: 1, controllerEpoch: app.lease.info().epoch, leaseExpiresAt: 30_000,
      operationId: 'attempt', createdAt: 10_000, settledAt: 10_000,
    })
    execution.insertAttemptWorktree(tx, { attemptId: 'A-1', path: 'trusted-checkout', branch: 'build/attempt', baseSha: HEAD, createdAt: 10_000 })
  })
  for (const [id, bindings] of [
    ['wrong-task', { taskId: 'T-2', attemptId: 'A-1', headSha: HEAD }],
    ['wrong-workspace', { taskId: 'T-1', attemptId: 'A-1', headSha: HEAD }],
    ['exact', { taskId: 'T-1', attemptId: 'A-1', headSha: HEAD }],
  ]) {
    const workspaceId = id === 'wrong-workspace' ? 'W-2' : 'W-1'
    value(app.humanDecisions.request(request({ decisionId: id, workspaceId, bindings }), meta(`open-${id}`)))
    const answered = await app.humanDecisions.answer(command({ decisionId: id, workspaceId, controllerEpoch: app.lease.info().epoch }), OWNER, meta(`answer-${id}`))
    if (id === 'exact') assert.equal(value(answered).state, 'answered')
    else refused(answered, 'ADAPTER_UNAVAILABLE')
  }
  assert.deepEqual(reads, ['trusted-checkout'])
})

test('a durable admission hold still permits owner decisions and startup expiry under the held lease', async t => {
  const clock = manualClock()
  const app = controller.createMyWorkApplication({ dshHome: tempDir(), clock })
  t.after(() => app.stop())
  await app.start()
  value(app.humanDecisions.request(request({ bindings: { taskId: 'T-1' } }), meta('hold-open')))
  value(app.humanDecisions.request(request({ decisionId: 'due', deadlineAt: 10_001, bindings: { taskId: 'T-1' } }), meta('due-open')))
  app.store.transaction(tx => planner.holdAdmission(tx, {
    holdId: 'hold-1', workspaceId: 'W-1', operationId: 'plan-op', reason: planner.PLAN_MUTATION_HOLD_REASON, heldAt: clock.now(),
  }))
  await app.stop()
  clock.advance(2)
  await app.start()
  assert.equal(app.admitting, false)
  assert.equal(app.lease.holdsLease(), true)
  const inbox = value(app.humanDecisions.pending('W-1', meta('held-inbox')))
  assert.equal(inbox.controllerEpoch, app.lease.info().epoch)
  assert.deepEqual(inbox.decisions.map(decision => decision.decisionId), ['D-1'])
  const accepted = await app.humanDecisions.answer(command({ controllerEpoch: inbox.controllerEpoch }), OWNER, meta('held-answer'))
  assert.equal(value(accepted).state, 'answered')
  assert.equal(app.admitting, false)
})

test('a non-string decision id cannot resolve one checkout and answer a different decision through string coercion', async t => {
  const h = await harness(t)
  for (const id of ['1', 'true']) value(h.commands.request(request({ decisionId: id }), meta(`open-${id}`)))
  let reads = 0
  h.head(async () => { reads += 1; return HEAD })
  refused(await h.commands.answer(command({ decisionId: true }), OWNER, meta('boolean-id')), 'CONTRACT_MISMATCH')
  assert.equal(reads, 0)
  assert.deepEqual(value(h.commands.pending('W-1', meta('read'))).decisions.map(d => d.decisionId).sort(), ['1', 'true'])
})

/** Insert the attempt one answered decision is bound to. */
function insertAttempt(h, attemptId, state, settledAt) {
  h.state.store.transaction(tx => execution.insertAttempt(tx, {
    id: attemptId,
    taskId: 'T-1',
    workspaceId: 'W-1',
    agentId: 'worker',
    state,
    revision: 1,
    fence: 1,
    controllerEpoch: 3,
    leaseExpiresAt: 900_000,
    operationId: `claim:${attemptId}`,
    createdAt: 0,
    ...(settledAt === undefined ? {} : { settledAt }),
  }))
}

/** The delivery row one answered decision revision is owed. */
function deliveryRowOf(h, decision) {
  const deliveryKey = controller.decisionDeliveryKey(decision.decisionId, decision.revision)
  return {
    deliveryKey,
    row: h.state.store.read(reader => reader.get('SELECT * FROM decision_delivery WHERE delivery_key = ?', deliveryKey)),
  }
}

test('answering a live attempt writes one pending delivery row and its outbox intent in the answer transaction', async t => {
  const h = await harness(t)
  insertAttempt(h, 'A-1', 'waiting-human')
  value(h.commands.request(request({ bindings: { taskId: 'T-1', attemptId: 'A-1', headSha: HEAD } }), meta('open-attempt')))
  const answered = value(await h.commands.answer(command(), OWNER, meta('answer-attempt')))
  assert.equal(answered.state, 'answered')
  const { deliveryKey, row } = deliveryRowOf(h, answered)
  assert.equal(row?.state, 'pending')
  assert.equal(row?.decision_id, 'D-1')
  assert.equal(row?.attempt_id, 'A-1')
  assert.equal(row?.run_id, contracts.attemptRunId('A-1'))
  assert.equal(row?.workspace_id, 'W-1')
  assert.equal(row?.task_id, 'T-1')
  assert.equal(row?.revision, answered.revision)
  const intents = h.state.store.outbox.pending().filter(record => record.envelope.type === 'gate.delivery.requested')
  assert.equal(intents.length, 1)
  assert.equal(intents[0].envelope.eventId, deliveryKey, 'the intent id is the delivery key')
  assert.equal(intents[0].envelope.payload.deliveryKey, deliveryKey)
  assert.equal(intents[0].envelope.payload.attemptId, 'A-1')
  // No Host call happened: the answer command never waits on delivery.
  assert.equal(h.state.store.read(reader => reader.get('SELECT attempts FROM decision_delivery WHERE delivery_key = ?', deliveryKey)).attempts, 0)
})

test('answering an attempt that already settled owes no delivery, and a replayed answer still owes exactly one', async t => {
  const h = await harness(t)
  insertAttempt(h, 'A-1', 'completed', 5)
  value(h.commands.request(request({ bindings: { taskId: 'T-1', attemptId: 'A-1', headSha: HEAD } }), meta('open-settled')))
  const answered = value(await h.commands.answer(command(), OWNER, meta('answer-settled')))
  assert.equal(answered.state, 'answered')
  assert.equal(deliveryRowOf(h, answered).row, undefined, 'a settled attempt cannot receive a continuation')
  assert.equal(h.state.store.outbox.pending().filter(record => record.envelope.type === 'gate.delivery.requested').length, 0)

  // A live attempt: the first answer writes the pair, the replayed command writes nothing new.
  const live = await harness(t)
  insertAttempt(live, 'A-2', 'running')
  value(live.commands.request(request({ decisionId: 'D-2', bindings: { taskId: 'T-1', attemptId: 'A-2', headSha: HEAD } }), meta('open-live')))
  const first = value(await live.commands.answer(command({ decisionId: 'D-2' }), OWNER, meta('answer-live')))
  const replayed = value(await live.commands.answer(command({ decisionId: 'D-2' }), OWNER, meta('answer-live')))
  assert.equal(replayed.revision, first.revision)
  assert.equal(deliveryRowOf(live, first).row?.state, 'pending')
  assert.equal(live.state.store.read(reader => reader.get('SELECT count(*) AS n FROM decision_delivery').n), 1)
  assert.equal(live.state.store.outbox.pending().filter(record => record.envelope.type === 'gate.delivery.requested').length, 1)
})
