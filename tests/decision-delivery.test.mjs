/**
 * Decision-answer delivery and its completion probe (T08-D, plan 24 §T08:412;
 * DE-design §1-§3, §6.1).
 *
 * Everything here runs without a model, a provider or the live host: the delivery
 * pass is composed directly over a real `controller.sqlite` (the canonical
 * migration list), the deterministic `FakeAgentRuntime`/`FakeAgentHost` pair, an
 * in-memory task graph, and a hand-moved clock. The Host-facing fakes wrap the
 * real fake only to make one call refuse the way a transport or a turn-state race
 * does, so what the pass does with a doubtful acknowledgement is an assertion, not
 * a reading.
 *
 * The unit half pins the table's CHECKs, the claim lease and the answer
 * transaction; the composed half drives D-ask/answer → claim → adopt → deliver →
 * ack → probe and the negative branches (unknown turn state, lost ack, unreadable
 * log, dead session, moved head, stopped task, capacity seam).
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'
import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'
import { execution } from './lib/fixtures.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// The controller bundle is imported below, so its state directory is pinned first.
scratchDshHome('decision-delivery')

const [adapterTesting, contracts] = await Promise.all([
  import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href),
  import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href),
])

const HEAD = 'a'.repeat(40)
const META = operationId => ({ operationId, correlationId: 'decision-delivery-tests' })

/** A host whose turn state is fixed and whose log is recorded by the fake itself. */
function newHost() {
  return new adapterTesting.FakeAgentHost()
}

/**
 * A runtime over the fake host, with scripted refusals layered on one operation.
 *
 * The wrapper only overrides what a test scripts; everything else delegates to
 * the deterministic fake, so the delivery path is the real one up to the one call
 * that must fail.
 */
function scriptedRuntime(inner, scripts = {}) {
  const runtime = {
    start: (...args) => inner.start(...args),
    resume: (...args) => (scripts.resume ?? inner.resume.bind(inner))(...args),
    status: (...args) => inner.status(...args),
    stop: (...args) => inner.stop(...args),
    events: (...args) => (scripts.events ?? inner.events.bind(inner))(...args),
    deliver: (...args) => (scripts.deliver ?? inner.deliver.bind(inner))(...args),
    observe: (...args) => (scripts.observe ?? inner.observe.bind(inner))(...args),
  }
  return runtime
}

/** A transport-looking adapter failure with the structural fields the pass reads. */
function adapterFailure(code, details) {
  return Object.assign(new Error(`scripted ${code} failure`), { code, ...(details === undefined ? {} : { details }) })
}

/** A response that records what a route handler wrote, the way `node:http` would. */
function fakeResponse() {
  const res = new EventEmitter()
  res.statusCode = undefined
  res.headers = undefined
  res.chunks = []
  res.body = () => res.chunks.join('')
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
    return res
  }
  res.write = chunk => {
    res.chunks.push(chunk)
    return true
  }
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(chunk)
  }
  return res
}

/**
 * One composed fixture: real store + runtime + graph + the delivery pass.
 *
 * `live` and `epoch` are references so a test can simulate a failover or swap the
 * runtime between passes; the checkpoint store and the decision store are the real
 * ones over the same database.
 */
async function harness(t, options = {}) {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const clock = manualClock(options.start ?? 20_000)
  const host = options.host ?? newHost()
  const runtimeRef = { current: options.runtime ?? new adapterTesting.FakeAgentRuntime({ host }) }
  const epochRef = { current: options.epoch ?? 3 }
  const taskStates = new Map()
  const graph = {
    async ready() { return [] },
    async get(taskId) {
      if (options.onGraphRead !== undefined) options.onGraphRead()
      const taskState = taskStates.get(taskId) ?? options.taskState ?? 'executing'
      if (taskState === undefined) throw new Error(`no task "${taskId}"`)
      return { id: taskId, workspaceId: options.workspaceId ?? 'W-1', title: `title ${taskId}`, description: '', state: taskState, revision: 1, dependsOn: [] }
    },
  }
  const decisions = controller.createHumanDecisionStore({
    store: state.store, clock, currentEpoch: () => epochRef.current,
  })
  const checkpoints = controller.createAttemptRunCheckpointStore(() => state.store, clock)
  let readHead = options.readHead ?? (async () => undefined)
  const pass = controller.createDecisionDeliveryPass({
    store: () => state.store,
    runtime: () => runtimeRef.current,
    graph,
    readHead: decision => readHead(decision),
    clock,
    currentEpoch: () => epochRef.current,
    ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
    ...(options.waitContinuation === undefined ? {} : { waitContinuation: options.waitContinuation }),
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
  const deliveries = controller.createDecisionDeliveryStore(state.store)

  /** Insert the attempt row, a live lease only while it is not settled. */
  function insertAttempt(attemptId, attemptState, taskId = 'T-1') {
    state.store.transaction(tx => execution.insertAttempt(tx, {
      id: attemptId,
      taskId,
      workspaceId: options.workspaceId ?? 'W-1',
      agentId: 'worker',
      state: attemptState,
      revision: 1,
      fence: 1,
      controllerEpoch: epochRef.current,
      leaseExpiresAt: clock.now() + 900_000,
      operationId: `claim:${attemptId}`,
      createdAt: clock.now(),
      ...(attemptState === 'running' || attemptState === 'waiting-human' ? {} : { settledAt: clock.now() }),
    }))
    taskStates.set(taskId, 'executing')
  }

  /**
   * Open a session for the attempt and save the checkpoint the delivery pass
   * adopts. `mode: 'open'` leaves an open turn, `idle` leaves a closed one.
   */
  function openSession(attemptId, taskId = 'T-1', mode = 'open') {
    const runId = contracts.attemptRunId(attemptId)
    const run = host.open({ runId, workspacePath: `/w/${attemptId}`, prompt: 'attempt' })
    host.admit(run.sessionId)
    if (mode !== 'open') host.settle(run.sessionId)
    checkpoints.save(runId, {
      handle: { runId, sessionId: run.sessionId, turnFloor: 0 },
      workspacePath: `/w/${attemptId}`,
      attemptId,
      scope: { agentPreset: 'mywork-worker' },
    }, META(`checkpoint:${attemptId}`))
    return run.sessionId
  }

  /** Ask and answer one decision bound to the attempt. */
  function answer(attemptId, overrides = {}) {
    const decisionId = overrides.decisionId ?? `D-${attemptId}`
    const taskId = overrides.taskId ?? 'T-1'
    decisions.requestDecision({
      decisionId,
      workspaceId: options.workspaceId ?? 'W-1',
      gate: 'release',
      question: 'Continue?',
      choices: ['proceed', 'rework'],
      reasonRequired: ['rework'],
      deadlineAt: clock.now() + 600_000,
      bindings: {
        taskId,
        attemptId,
        requestedBy: 'worker',
        ...(overrides.headSha === undefined ? {} : { headSha: overrides.headSha }),
      },
    }, META(`ask:${decisionId}`))
    const answered = decisions.decideDecision({
      decisionId,
      workspaceId: options.workspaceId ?? 'W-1',
      expectedRevision: 1,
      controllerEpoch: epochRef.current,
      answer: { choice: 'proceed' },
    }, { kind: 'owner', id: 'owner' }, META(`answer:${decisionId}`), {
      ...(overrides.currentHeadSha === undefined ? {} : { currentHeadSha: overrides.currentHeadSha }),
    })
    assert.equal(answered.ok, true, JSON.stringify(answered))
    return {
      decision: answered.value,
      deliveryKey: controller.decisionDeliveryKey(decisionId, answered.value.revision),
    }
  }

  /** One delivery by key, as reads expose it. */
  function deliveryOf(deliveryKey) {
    return deliveries.get(deliveryKey)
  }

  /** Every prompt the runtime admitted in the fake owner. */
  function promptsOf(sessionId) {
    return host.deliveriesOf(sessionId)
  }

  /** Number of `session.create`-equivalent acts: the fake owner's run count. */
  function createdSessions() {
    return host.runIds.length
  }

  return {
    state, clock, host, graph, decisions, checkpoints, pass, deliveries,
    runtime: runtimeRef, epoch: epochRef,
    insertAttempt, openSession, answer, deliveryOf, promptsOf, createdSessions,
    setRuntime: runtime => { runtimeRef.current = runtime },
    setEpoch: epoch => { epochRef.current = epoch },
    setTaskState: (taskId, taskState) => { taskStates.set(taskId, taskState) },
    setHead: fn => { readHead = fn },
  }
}

/** A running attempt with an open turn and one answered decision. */
async function runningDelivery(t, options = {}) {
  assertScratchHome()
  const h = await harness(t, options)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', options.sessionMode ?? 'open')
  const answered = h.answer('A-1', options.answerOverrides)
  return { ...h, sessionId, ...answered }
}

/** A waiting-human attempt whose turn has closed and one answered decision. */
async function waitingDelivery(t, options = {}) {
  assertScratchHome()
  const h = await harness(t, options)
  h.insertAttempt('A-1', 'waiting-human')
  const sessionId = h.openSession('A-1', 'T-1', 'idle')
  const answered = h.answer('A-1', options.answerOverrides)
  return { ...h, sessionId, ...answered }
}

/** Move an existing delivery row to an acknowledged one, for probe scenarios. */
function markDirectlyAccepted(h, deliveryKey, { deliveredAfterSeq = 5, mode = 'steer', updatedAt = 10_000 } = {}) {
  h.state.store.transaction(tx => tx.run(
    `UPDATE decision_delivery
        SET state = 'accepted', mode = ?, request_id = ?, delivered_after_seq = ?, attempts = 1,
            probe_at = 0, created_at = ?, updated_at = ?
      WHERE delivery_key = ?`,
    mode,
    controller.answerDeliveryRequestId(deliveryKey),
    deliveredAfterSeq,
    updatedAt,
    updatedAt,
    deliveryKey,
  ))
}

test('D-0 the frozen DDL admits every legal delivery row and refuses every illegal one', async t => {
  assertScratchHome()
  const state = await openState(tempDir())
  t.after(() => state.close())
  const table = controller.DECISION_DELIVERY_TABLE
  const base = {
    delivery_key: 'ddo-0',
    decision_id: 'D-0',
    workspace_id: 'W-1',
    task_id: 'T-1',
    attempt_id: 'A-1',
    run_id: contracts.attemptRunId('A-1'),
    revision: 2,
    state: 'pending',
    mode: null,
    request_id: null,
    delivered_after_seq: null,
    turn_seq: null,
    attempts: 0,
    reason: null,
    prompt_digest: 'a'.repeat(64),
    controller_epoch: 0,
    claim_token: null,
    claimed_at: null,
    probe_at: null,
    created_at: 1,
    updated_at: 1,
  }
  let n = 0
  const insert = (overrides = {}, mustFail = false) => {
    n += 1
    const row = { ...base, delivery_key: `ddo-${String(n).padStart(32, '0')}`, decision_id: `D-${n}`, ...overrides }
    const columns = Object.keys(row)
    let threw = false
    try {
      state.store.transaction(tx => tx.run(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        ...columns.map(column => row[column]),
      ))
    } catch {
      threw = true
    }
    assert.equal(threw, mustFail, `row ${n} must ${mustFail ? 'be refused' : 'be admitted'}: ${JSON.stringify(overrides)}`)
  }
  // Legal: one per state, including an acknowledged row kept as `unknown`, and a claim.
  insert()
  insert({ state: 'accepted', mode: 'steer', request_id: 'dsh-mywork-answer-a' })
  insert({ state: 'queued', mode: 'queue', request_id: 'dsh-mywork-answer-b' })
  insert({ state: 'delivered', mode: 'queue', request_id: 'dsh-mywork-answer-c' })
  insert({ state: 'unknown', reason: 'delivery-state-unknown' })
  insert({ state: 'unknown', mode: 'steer', request_id: 'dsh-mywork-answer-kept', reason: 'turn-not-observed' })
  insert({ state: 'failed', reason: 'no-session' })
  insert({ claim_token: 'token', claimed_at: 5, probe_at: 10 })
  // Illegal: every CHECK and the unique answer identity.
  insert({ state: 'bogus' }, true)
  insert({ state: 'accepted' }, true) // admitted states need the Host identity
  insert({ state: 'delivered', mode: 'queue' }, true)
  insert({ state: 'pending', request_id: 'x' }, true)
  insert({ state: 'pending', mode: 'queue' }, true)
  insert({ state: 'unknown' }, true) // terminal doubt needs its reason
  insert({ state: 'failed' }, true)
  insert({ state: 'delivered', mode: 'queue', request_id: 'x', reason: 'why' }, true)
  insert({ revision: 0 }, true)
  insert({ attempts: -1 }, true)
  insert({ mode: 'bogus', state: 'accepted', request_id: 'x' }, true)
  insert({ reason: 'capacity-seam-missing' }, true) // a pending row carries no deferral reason
  insert({ decision_id: 'D-dup', revision: 3 })
  insert({ decision_id: 'D-dup', revision: 3 }, true)
})

test('D-1 the claim is one winner, an expired lease is reclaimed, and an unreadable row is skipped', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.state.store.transaction(tx => {
    tx.run(`INSERT INTO decision_delivery (delivery_key, decision_id, workspace_id, task_id, attempt_id, run_id, revision, state, attempts, prompt_digest, controller_epoch, created_at, updated_at)
            VALUES ('ddo-1', 'D-1', 'W-1', 'T-1', 'A-1', ?, 2, 'pending', 0, ?, 0, 1, 1)`, contracts.attemptRunId('A-1'), 'a'.repeat(64))
  })
  const first = h.deliveries.claim({ now: 1_000, leaseMs: 100, batch: 8 })
  assert.equal(first.length, 1)
  assert.equal(first[0].deliveryKey, 'ddo-1')
  assert.equal(typeof first[0].claimToken, 'string')
  const second = h.deliveries.claim({ now: 1_050, leaseMs: 100, batch: 8 })
  assert.deepEqual(second, [], 'a live claim must not be taken by a second pass')
  const third = h.deliveries.claim({ now: 1_200, leaseMs: 100, batch: 8 })
  assert.deepEqual(third.map(delivery => delivery.deliveryKey), ['ddo-1'], 'an expired lease is reclaimable')

  // A row this build cannot read is not repaired: the safe reader refuses it and
  // the claim filters it out rather than handing it to the pass as evidence.
  h.state.store.transaction(tx => {
    tx.run(`INSERT INTO decision_delivery (delivery_key, decision_id, workspace_id, task_id, attempt_id, run_id, revision, state, attempts, prompt_digest, controller_epoch, created_at, updated_at)
            VALUES ('ddo-bad', 'D-bad', 'W-1', 'T-2', 'A-2', 'mywork-attempt-A-2', 2, 'pending', 0, ?, 0, 2, 2)`, 'b'.repeat(64))
    tx.run("UPDATE decision_delivery SET run_id = 'mismatch' WHERE delivery_key = 'ddo-bad'")
  })
  assert.equal(h.deliveries.get('ddo-bad'), undefined)
  const fourth = h.deliveries.claim({ now: 2_000, leaseMs: 100, batch: 8 })
  assert.deepEqual(fourth.map(delivery => delivery.deliveryKey), ['ddo-1'], 'an unreadable row is never claimed')
})

test('D-ask/answer: a live attempt owes one delivery row and one intent, a settled attempt owes none', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-live', 'waiting-human')
  h.openSession('A-live', 'T-1', 'idle')
  const live = h.answer('A-live')
  const row = h.deliveryOf(live.deliveryKey)
  assert.equal(row?.state, 'pending')
  assert.equal(row?.decisionId, live.decision.decisionId)
  assert.equal(row?.runId, contracts.attemptRunId('A-live'))
  assert.equal(row?.promptDigest.length, 64)
  const intents = h.state.store.outbox.pending().filter(record => record.envelope.type === 'gate.delivery.requested')
  assert.equal(intents.length, 1)
  assert.equal(intents[0].envelope.eventId, live.deliveryKey)
  assert.equal(intents[0].envelope.payload.deliveryKey, live.deliveryKey)

  // A decision bound to an attempt that is already settled owes nothing: the
  // session it names cannot receive a continuation.
  h.state.store.transaction(tx => execution.insertAttempt(tx, {
    id: 'A-done', taskId: 'T-2', workspaceId: 'W-1', agentId: 'worker', state: 'completed',
    revision: 1, fence: 1, controllerEpoch: 3, leaseExpiresAt: 30_000, operationId: 'claim:A-done',
    createdAt: 20_000, settledAt: 20_000,
  }))
  const settled = h.answer('A-done', { decisionId: 'D-settled', taskId: 'T-2' })
  assert.equal(h.deliveryOf(settled.deliveryKey), undefined)
  // A decision with no attempt at all owes nothing either.
  const unbound = h.answer(undefined, { decisionId: 'D-unbound', taskId: 'T-3', attemptId: undefined })
  assert.equal(h.deliveryOf(unbound.deliveryKey), undefined)
})

test('D-replay: a lost reply re-derives one delivery and one intent, across a new epoch', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'waiting-human')
  h.openSession('A-1', 'T-1', 'idle')
  const first = h.answer('A-1')
  const decisions = controller.createHumanDecisionStore({ store: h.state.store, clock: h.clock, currentEpoch: () => 4 })
  // A lost reply is the *same command* retried — the epoch it carries is part of
  // that command; the controller that replays it may already hold a newer lease.
  const replay = decisions.decideDecision({
    decisionId: first.decision.decisionId,
    workspaceId: 'W-1',
    expectedRevision: 1,
    controllerEpoch: 3,
    answer: { choice: 'proceed' },
  }, { kind: 'owner', id: 'owner' }, META(`answer:${first.decision.decisionId}`))
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.value.revision, first.decision.revision)
  assert.equal(controller.decisionDeliveryKey(first.decision.decisionId, replay.value.revision), first.deliveryKey)
  const rows = h.state.store.read(reader => reader.all('SELECT delivery_key FROM decision_delivery'))
  assert.deepEqual(rows.map(row => row.delivery_key), [first.deliveryKey])
  assert.equal(
    h.state.store.outbox.pending().filter(record => record.envelope.type === 'gate.delivery.requested').length,
    1,
  )
})

test('D-steer: a running attempt with an open turn gets exactly one steered continuation and its consumed turn marks it delivered', async t => {
  assertScratchHome()
  const { sessionId, pass, deliveryKey, promptsOf, deliveryOf, clock, host } = await runningDelivery(t)
  const report = await pass.reconcile({ admitting: true })
  assert.equal(report.claimed, 1)
  assert.equal(report.accepted, 1)
  const prompts = promptsOf(sessionId)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].mode, 'steer')
  assert.equal(prompts[0].requestId, controller.answerDeliveryRequestId(deliveryKey))
  assert.notEqual(
    prompts[0].requestId,
    `${'dsh-mywork-'}${contracts.attemptRunId('A-1')}`,
    'the continuation identity must not be the attempt prompt identity',
  )
  assert.equal(deliveryOf(deliveryKey)?.state, 'accepted')
  assert.equal(deliveryOf(deliveryKey)?.mode, 'steer')
  assert.equal(typeof deliveryOf(deliveryKey)?.deliveredAfterSeq, 'number')

  // The turn that received the steer ends: the answer was consumed.
  host.settle(sessionId)
  clock.advance(60_000)
  const probed = await pass.reconcile({ admitting: true })
  assert.equal(probed.delivered, 1)
  assert.equal(deliveryOf(deliveryKey)?.state, 'delivered')
  assert.equal(typeof deliveryOf(deliveryKey)?.turnSeq, 'number')
  // A second pass delivers and probes nothing: the row is terminal.
  const again = await pass.reconcile({ admitting: true })
  assert.equal(again.claimed, 0)
  assert.equal(again.delivered, 0)
  assert.equal(promptsOf(sessionId).length, 1)
})

test('D-queue: a closed turn receives the answer as the next turn', async t => {
  assertScratchHome()
  const { sessionId, pass, deliveryKey, promptsOf, deliveryOf } = await runningDelivery(t, { sessionMode: 'idle' })
  const report = await pass.reconcile({ admitting: true })
  assert.equal(report.queued, 1)
  const prompts = promptsOf(sessionId)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].mode, 'queue')
  assert.equal(deliveryOf(deliveryKey)?.state, 'queued')
})

test('D-unknown-turn-state: a mode that cannot be observed defers, sends nothing, and the next pass delivers', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  let attempts = 0
  h.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }), {
    deliver: () => {
      attempts += 1
      throw adapterFailure('unavailable', { reason: 'TURN_STATE_UNKNOWN', stage: 'before-delivery' })
    },
  }))
  const deferred = await h.pass.reconcile({ admitting: true })
  assert.equal(deferred.deferred, 1)
  assert.equal(attempts, 1)
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'pending')
  assert.equal(h.promptsOf(sessionId).length, 0, 'nothing may be delivered on an unobservable turn state')
  // The race passes: a readable runtime delivers the same row next tick.
  h.setRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }))
  const delivered = await h.pass.reconcile({ admitting: true })
  assert.equal(delivered.accepted + delivered.queued, 1)
  assert.equal(h.promptsOf(sessionId).length, 1)
})

test('D-steer-unavailable: a steer the platform disproves is unknown, never replayed as a queued message', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  let calls = 0
  h.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }), {
    deliver: () => {
      calls += 1
      throw adapterFailure('unavailable', { reason: 'TURN_STATE_UNKNOWN', stage: 'at-delivery', dshCode: 'session/steer-unavailable' })
    },
  }))
  const report = await h.pass.reconcile({ admitting: true })
  assert.equal(report.unknown, 1)
  assert.equal(calls, 1)
  const row = h.deliveryOf(deliveryKey)
  assert.equal(row.state, 'unknown')
  assert.match(row.reason ?? '', /steer-unavailable/)
  // No queue follow-up: one call was made, and the admission is not repeated.
  assert.equal(h.host.deliveriesOf([...h.host.sessionIds][0]).length, 0)
})

test('D-lost-ack seen: the log proves the admission, so it is recorded without a second call', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  const requestId = controller.answerDeliveryRequestId(deliveryKey)
  // The Host admits the message, then the round-trip dies before the ack is written.
  h.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }), {
    deliver: (handle, text, options) => {
      h.host.admitDelivery(handle.sessionId, text, options.requestId)
      throw adapterFailure('unavailable')
    },
  }))
  const report = await h.pass.reconcile({ admitting: true })
  assert.equal(report.claimed, 1)
  const row = h.deliveryOf(deliveryKey)
  // The mode was never recorded before the crash, so the honest answer is
  // `unknown` (DE §2.8 `accepted-unrecorded`), not an invented mode.
  assert.equal(row.state, 'unknown')
  assert.match(row.reason ?? '', /never recorded/)
  assert.equal(h.promptsOf(sessionId).length, 1, 'the admission reached the Host exactly once')
  assert.equal(requestId, h.host.deliveriesOf(sessionId)[0].requestId)
})

test('D-lost-ack not seen: a readable log proves absence, so the same identity is resent exactly once', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  let firstTry = true
  h.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }), {
    deliver: (...args) => {
      if (firstTry) {
        firstTry = false
        throw adapterFailure('unavailable')
      }
      return new adapterTesting.FakeAgentRuntime({ host: h.host }).deliver(...args)
    },
  }))
  const first = await h.pass.reconcile({ admitting: true })
  assert.equal(first.deferred, 1)
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'pending')
  assert.equal(h.promptsOf(sessionId).length, 0, 'the failed attempt admitted nothing')
  const second = await h.pass.reconcile({ admitting: true })
  assert.equal(second.accepted + second.queued, 1)
  assert.equal(h.promptsOf(sessionId).length, 1, 'the retry used the same identity and delivered once')
  assert.equal(h.promptsOf(sessionId)[0].requestId, controller.answerDeliveryRequestId(deliveryKey))
})

test('D-unreadable-log: doubt ends unknown with zero further Host calls, and no blind resend', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  let delivers = 0
  const inner = new adapterTesting.FakeAgentRuntime({ host: h.host })
  h.setRuntime(scriptedRuntime(inner, {
    deliver: () => {
      delivers += 1
      throw adapterFailure('unavailable')
    },
    observe: async (handle, options = {}) => options.requestId === undefined
      ? inner.observe(handle)
      : { readable: false },
  }))
  const report = await h.pass.reconcile({ admitting: true })
  assert.equal(report.unknown, 1)
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'unknown')
  const callsAfter = delivers
  for (let tick = 0; tick < 10; tick += 1) await h.pass.reconcile({ admitting: true })
  assert.equal(delivers, callsAfter, 'an unreadable log forbids every further Host call for this row')
})

test('D-adoption-never-prompts: a second pass adopts nothing and delivers nothing', async t => {
  assertScratchHome()
  const { sessionId, pass, promptsOf } = await runningDelivery(t)
  await pass.reconcile({ admitting: true })
  assert.equal(promptsOf(sessionId).length, 1)
  for (let tick = 0; tick < 3; tick += 1) await pass.reconcile({ admitting: true })
  assert.equal(promptsOf(sessionId).length, 1, 'adoption must never prompt a session')
})

test('D-dead-session: no checkpoint and a refused adoption fail with zero sessions created', async t => {
  assertScratchHome()
  // No checkpoint: the attempt run cannot be adopted, and no session is invented.
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const { deliveryKey } = h.answer('A-1')
  const sessionsBefore = h.createdSessions()
  const noCheckpoint = await h.pass.reconcile({ admitting: true })
  assert.equal(noCheckpoint.unknown, 1)
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'unknown')
  assert.match(h.deliveryOf(deliveryKey)?.reason ?? '', /no recorded session/)
  assert.equal(h.createdSessions(), sessionsBefore)

  // A checkpoint whose session the owner no longer knows: failed, never recreated.
  const h2 = await harness(t)
  h2.insertAttempt('A-2', 'running')
  h2.checkpoints.save(contracts.attemptRunId('A-2'), {
    handle: { runId: contracts.attemptRunId('A-2'), sessionId: 'session-gone', turnFloor: 0 },
    workspacePath: '/w/A-2', attemptId: 'A-2', scope: { agentPreset: 'myworker' },
  }, META('checkpoint:A-2'))
  const second = h2.answer('A-2')
  const sessions = h2.createdSessions()
  const report = await h2.pass.reconcile({ admitting: true })
  assert.equal(report.failed, 1)
  assert.equal(h2.deliveryOf(second.deliveryKey)?.state, 'failed')
  assert.equal(h2.createdSessions(), sessions, 'a dead session is never created on resume')
  assert.equal(h2.promptsOf('session-gone').length, 0)
})

test('D-head-moved and D-stop-race: the answer is about work that is no longer live', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1', { headSha: HEAD, currentHeadSha: HEAD })
  h.setHead(async () => 'b'.repeat(40))
  const moved = await h.pass.reconcile({ admitting: true })
  assert.equal(moved.unknown, 1)
  assert.match(h.deliveryOf(deliveryKey)?.reason ?? '', /head moved/)
  assert.equal(h.promptsOf([...h.host.sessionIds][0]).length, 0, 'an answer about a vanished artifact is never delivered')

  const h2 = await harness(t)
  h2.insertAttempt('A-2', 'running')
  h2.openSession('A-2', 'T-1', 'open')
  const second = h2.answer('A-2')
  h2.setTaskState('T-1', 'cancelled')
  const stopped = await h2.pass.reconcile({ admitting: true })
  assert.equal(stopped.failed, 1)
  assert.equal(h2.deliveryOf(second.deliveryKey)?.state, 'failed')
  assert.match(h2.deliveryOf(second.deliveryKey)?.reason ?? '', /"cancelled"/)
  assert.equal(h2.promptsOf([...h2.host.sessionIds][0]).length, 0)
})

test('D-capacity: a waiting answer defers without the seams, defers on a refused slot, and releases a lease when delivery fails', async t => {
  assertScratchHome()
  // No wait continuation: delivering would consume the answer and leave the
  // attempt un-settleable, so the row defers before anything is sent.
  const bare = await waitingDelivery(t)
  const bareReport = await bare.pass.reconcile({ admitting: true })
  assert.equal(bareReport.deferred, 1)
  assert.equal(bare.deliveryOf(bare.deliveryKey)?.state, 'pending')
  assert.equal(bare.promptsOf(bare.sessionId).length, 0)
  assert.match(bareReport.records[0].reason, /continuation seam/)

  // Wait seam present, capacity absent: the same deferral for the pool slot.
  const noCapacity = await waitingDelivery(t, { waitContinuation: { resume: async () => ({ ok: true, value: undefined, meta: META('resume') }) } })
  const noCapacityReport = await noCapacity.pass.reconcile({ admitting: true })
  assert.equal(noCapacityReport.deferred, 1)
  assert.match(noCapacityReport.records[0].reason, /capacity seam/)
  assert.equal(noCapacity.promptsOf(noCapacity.sessionId).length, 0)

  // A refused slot defers with the scheduler's own reason.
  const refused = await waitingDelivery(t, {
    waitContinuation: { resume: async () => ({ ok: true, value: undefined, meta: META('resume') }) },
    capacity: {
      reacquire: async () => ({ ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'pool-capacity' }, meta: META('reacquire') }),
      release: () => assert.fail('a refused reacquisition has no lease to release'),
    },
  })
  const refusedReport = await refused.pass.reconcile({ admitting: true })
  assert.equal(refusedReport.deferred, 1)
  assert.equal(refused.promptsOf(refused.sessionId).length, 0)

  // A lease is taken, the acknowledgement is written, and the waiting attempt is
  // handed on in the frozen order; a failure after the lease releases it.
  const resumes = []
  const releases = []
  const leased = await waitingDelivery(t, {
    capacity: {
      reacquire: async request => {
        assert.deepEqual({ attemptId: request.attemptId, admitting: request.admitting }, { attemptId: 'A-1', admitting: true })
        return { ok: true, value: { bindingId: 'binding-1', epoch: 3 }, meta: META('reacquire') }
      },
      release: lease => releases.push(lease),
    },
    waitContinuation: { resume: async request => { resumes.push(request); return { ok: true, value: undefined, meta: META('resume') } } },
  })
  const leasedReport = await leased.pass.reconcile({ admitting: true })
  assert.equal(leasedReport.queued, 1)
  assert.equal(leased.promptsOf(leased.sessionId).length, 1)
  assert.deepEqual(resumes.map(request => [request.attemptId, request.sessionId, request.decisionId]), [['A-1', leased.sessionId, leased.decision.decisionId]])
  assert.deepEqual(releases, [], 'a resumed attempt keeps its charge')

  // Delivery fails after the charge was re-taken: the lease goes back.
  const failing = await waitingDelivery(t, {
    capacity: {
      reacquire: async () => ({ ok: true, value: { bindingId: 'binding-2', epoch: 3 }, meta: META('reacquire') }),
      release: lease => releases.push(lease),
    },
    waitContinuation: { resume: async () => ({ ok: true, value: undefined, meta: META('resume') }) },
  })
  failing.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: failing.host }), {
    deliver: () => { throw adapterFailure('unavailable', { reason: 'TURN_STATE_UNKNOWN', stage: 'at-delivery', dshCode: 'session/steer-unavailable' }) },
  }))
  const failingReport = await failing.pass.reconcile({ admitting: true })
  assert.equal(failingReport.unknown, 1)
  assert.deepEqual(releases.map(lease => lease.bindingId), ['binding-2'], 'a failed delivery must not leave a phantom slot')
})

test('D-attention: an unknown delivery writes its attention record, moves no task, and probes no turn', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  // A row is acknowledged, then the probe horizon passes without a turn end.
  markDirectlyAccepted(h, deliveryKey, { deliveredAfterSeq: 5 })
  h.setTaskState('T-1', 'executing')
  h.clock.advance(31 * 60_000)
  const report = await h.pass.reconcile({ admitting: true })
  assert.equal(report.unknown, 1)
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'unknown')
  const artifact = h.state.store.read(reader => reader.get("SELECT artifact_id, hash FROM artifacts WHERE artifact_id LIKE 'delivery-attention-%'"))
  assert.notEqual(artifact, undefined, 'the attention artifact must exist')
  const audit = h.state.store.read(reader => reader.get("SELECT type, artifact_id FROM audit_events WHERE type = 'human.override'"))
  assert.equal(audit?.type, 'human.override')
  assert.equal(audit?.artifact_id, artifact.artifact_id)
  // The task state is unchanged: a live attempt cannot be parked on needs-attention.
  const graphTask = await h.graph.get('T-1')
  assert.equal(graphTask.state, 'executing')
})

test('D-probe: an older turn stays accepted, the horizon makes it unknown, and a failed read retries later', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  h.host.settle(sessionId) // the attempt's turn ended *before* any answer
  const { deliveryKey } = h.answer('A-1')
  const floor = h.host.lastSeqOf(sessionId)
  markDirectlyAccepted(h, deliveryKey, { deliveredAfterSeq: floor })
  const early = await h.pass.reconcile({ admitting: true })
  assert.equal(early.delivered, 0, 'a turn that opened before the admission is not the continuation\'s turn')
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'accepted')
  // The probe horizon passes without a later turn: the consumption was never observed.
  h.clock.advance(31 * 60_000)
  const late = await h.pass.reconcile({ admitting: true })
  assert.equal(late.unknown, 1)
  assert.match(h.deliveryOf(deliveryKey)?.reason ?? '', /no turn end was observed/)
})

test('D-reads: the published reads answer by decision and task, and fail closed without a store', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  h.openSession('A-1', 'T-1', 'open')
  const { decision, deliveryKey } = h.answer('A-1')
  const byDecision = h.pass.reads.ofDecision(decision.decisionId, META('read-decision'))
  assert.equal(byDecision.ok, true)
  assert.equal(byDecision.value.deliveryKey, deliveryKey)
  const byTask = h.pass.reads.ofTask('T-1', META('read-task'))
  assert.equal(byTask.ok, true)
  assert.deepEqual(byTask.value.map(delivery => delivery.deliveryKey), [deliveryKey])
  const missing = h.pass.reads.ofDecision('D-none', META('read-missing'))
  assert.equal(missing.ok, true)
  assert.equal(missing.value, undefined)
  // The reads are the application's surface over a store that exists only while
  // the controller leads: with no store they fail closed.
  const closed = controller.createDecisionDeliveryPass({
    store: () => undefined, runtime: () => undefined, graph: h.graph,
    readHead: async () => undefined, clock: h.clock, currentEpoch: () => undefined,
  })
  assert.equal(closed.reads.ofDecision(decision.decisionId, META('read-closed')).error.code, 'ADAPTER_UNAVAILABLE')
})

test('D-atomicity: a delivery write that cannot commit fails the whole answer and leaves the decision pending', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'waiting-human')
  h.openSession('A-1', 'T-1', 'idle')
  // Squat on the delivery's intent identity with different content: the answer
  // transaction's outbox append then refuses, and the whole answer must roll back.
  const deliveryKey = controller.decisionDeliveryKey('D-1', 2)
  h.state.store.transaction(tx => tx.outbox.append({
    event: { type: 'gate.decided', payload: { squatted: true } },
    workspaceId: 'W-1',
    correlationId: 'squatter',
    eventId: deliveryKey,
  }))
  const asked = h.decisions.requestDecision({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Continue?',
    choices: ['proceed', 'rework'],
    deadlineAt: h.clock.now() + 600_000,
    bindings: { taskId: 'T-1', attemptId: 'A-1' },
  }, META('ask:D-1'))
  assert.equal(asked.ok, true, JSON.stringify(asked))
  const answered = h.decisions.decideDecision({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    expectedRevision: 1,
    controllerEpoch: 3,
    answer: { choice: 'proceed' },
  }, { kind: 'owner', id: 'owner' }, META('answer:D-1'))
  assert.equal(answered.ok, false, 'the answer must not commit without its delivery intent')
  assert.equal(h.decisions.getDecision('D-1')?.state, 'pending', 'a failed delivery write rolls the answer back')
  assert.equal(h.deliveryOf(deliveryKey), undefined)
})

test('D-replay after delivery: the committed delivery is never reset and no second prompt is sent', async t => {
  assertScratchHome()
  const h = await runningDelivery(t)
  await h.pass.reconcile({ admitting: true })
  const accepted = h.deliveryOf(h.deliveryKey)
  assert.equal(accepted?.state, 'accepted')
  const replayed = h.decisions.decideDecision({
    decisionId: h.decision.decisionId,
    workspaceId: 'W-1',
    expectedRevision: 1,
    controllerEpoch: 3,
    answer: { choice: 'proceed' },
  }, { kind: 'owner', id: 'owner' }, META(`answer:${h.decision.decisionId}`))
  assert.equal(replayed.ok, true, 'the replay answers the stored decision')
  const after = h.deliveryOf(h.deliveryKey)
  assert.equal(after?.state, 'accepted', 'a replayed answer must not reset the delivery state machine')
  assert.equal(after?.requestId, accepted?.requestId)
  const second = await h.pass.reconcile({ admitting: true })
  assert.equal(second.claimed, 0)
  assert.equal(h.promptsOf(h.sessionId).length, 1, 'a replayed answer never asks the session twice')
})

/** Wait until a condition the test just started has become true, without timers. */
async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`decision-delivery tests: timed out waiting for ${what}`)
}

/** A second process over the same durable owner: the same store, graph and clock. */
function newPass(h) {
  return controller.createDecisionDeliveryPass({
    store: () => h.state.store,
    runtime: () => h.runtime.current,
    graph: h.graph,
    readHead: async () => undefined,
    clock: h.clock,
    currentEpoch: () => h.epoch.current,
  })
}

test('D-crash-after-accept: a reclaimed pending row is reconciled before any resend (C4)', async t => {
  assertScratchHome()

  // Arm 1 — the Host admitted the continuation and the process died before the ack.
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  let admitted = false
  h.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }), {
    deliver: (handle, text, options) => {
      h.host.admitDelivery(handle.sessionId, text, options.requestId)
      admitted = true
      // The process is gone: the call never settles and no acknowledgement is written.
      return new Promise(() => {})
    },
  }))
  void h.pass.reconcile({ admitting: true })
  await waitFor(() => admitted, 'the Host admission of the crashed pass')
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'pending')
  assert.equal(h.deliveryOf(deliveryKey)?.requestId, undefined, 'the crash happened before the ack write')

  // A new process claims the row after the lease expires. It must ask the durable
  // log first: the identity is there, so it acknowledges instead of delivering again.
  h.clock.advance(121_000)
  let deliverCalls = 0
  h.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h.host }), {
    deliver: (...args) => {
      deliverCalls += 1
      return new adapterTesting.FakeAgentRuntime({ host: h.host }).deliver(...args)
    },
  }))
  const second = newPass(h)
  const report = await second.reconcile({ admitting: true })
  assert.equal(report.unknown, 1)
  assert.equal(deliverCalls, 0, 'a proven admission must never be resent')
  assert.equal(h.promptsOf(sessionId).length, 1, 'the continuation reached the Host exactly once')
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'unknown')
  assert.match(h.deliveryOf(deliveryKey)?.reason ?? '', /never recorded/)

  // Arm 2 — same crash, but the new process cannot read the log: unknown, no resend.
  const h2 = await harness(t)
  h2.insertAttempt('A-2', 'running')
  h2.openSession('A-2', 'T-1', 'open')
  const secondDelivery = h2.answer('A-2')
  let admitted2 = false
  h2.setRuntime(scriptedRuntime(new adapterTesting.FakeAgentRuntime({ host: h2.host }), {
    deliver: (handle, text, options) => {
      h2.host.admitDelivery(handle.sessionId, text, options.requestId)
      admitted2 = true
      return new Promise(() => {})
    },
  }))
  void h2.pass.reconcile({ admitting: true })
  await waitFor(() => admitted2, 'the second crashed pass admission')
  h2.clock.advance(121_000)
  let deliverCalls2 = 0
  const inner2 = new adapterTesting.FakeAgentRuntime({ host: h2.host })
  h2.setRuntime(scriptedRuntime(inner2, {
    deliver: (...args) => {
      deliverCalls2 += 1
      return inner2.deliver(...args)
    },
    observe: async () => ({ readable: false }),
  }))
  const third = newPass(h2)
  const unreadable = await third.reconcile({ admitting: true })
  assert.equal(unreadable.unknown, 1)
  assert.equal(deliverCalls2, 0, 'an unreadable log forbids any resend')
  assert.equal(h2.deliveryOf(secondDelivery.deliveryKey)?.state, 'unknown')
  assert.match(h2.deliveryOf(secondDelivery.deliveryKey)?.reason ?? '', /could not be read/)
})

test('D-wait-not-resumed: an attempt that leaves waiting-human in the delivery window releases the charge and ends unknown', async t => {
  assertScratchHome()
  const releases = []
  const resumes = []
  const h = await waitingDelivery(t, {
    capacity: {
      reacquire: async () => ({ ok: true, value: { bindingId: 'binding-1', epoch: 3 }, meta: META('reacquire') }),
      release: lease => releases.push(lease),
    },
    waitContinuation: {
      resume: async request => {
        resumes.push(request)
        return { ok: true, value: undefined, meta: META('resume') }
      },
    },
  })
  // The attempt is torn down while the Host admission is in flight: the delivery
  // was accepted for an attempt that can no longer consume the continuation.
  const inner = new adapterTesting.FakeAgentRuntime({ host: h.host })
  h.setRuntime(scriptedRuntime(inner, {
    deliver: async (handle, text, options) => {
      const ack = await inner.deliver(handle, text, options)
      h.state.store.transaction(tx => tx.run(
        "UPDATE attempt SET state = 'completed', settled_at = ? WHERE attempt_id = 'A-1'",
        h.clock.now() + 1,
      ))
      return ack
    },
  }))
  const report = await h.pass.reconcile({ admitting: true })
  assert.equal(report.unknown, 1)
  assert.equal(h.deliveryOf(h.deliveryKey)?.state, 'unknown')
  assert.match(h.deliveryOf(h.deliveryKey)?.reason ?? '', /wait-not-resumed/)
  assert.deepEqual(releases.map(lease => lease.bindingId), ['binding-1'], 'the re-taken charge goes back')
  assert.deepEqual(resumes, [], 'nothing may resume an attempt that already left the wait')
  assert.equal(h.promptsOf(h.sessionId).length, 1)
})

test('D-store-idempotency: a duplicate answer-transaction write never rewrites a committed delivery row', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'waiting-human')
  h.openSession('A-1', 'T-1', 'idle')
  const { decision, deliveryKey } = h.answer('A-1')
  // The delivery was acknowledged after the answer committed.
  markDirectlyAccepted(h, deliveryKey)
  const accepted = h.deliveryOf(deliveryKey)
  assert.equal(accepted?.state, 'accepted')
  // A duplicate write of the same answer (same decision, revision and intent under
  // the same operation) is a no-op: `ON CONFLICT (delivery_key) DO NOTHING` plus the
  // duplicate-safe outbox append are what make the answer transaction replay-safe.
  h.state.store.transaction(tx => controller.recordAnswerDelivery(tx, decision, META(`answer:${decision.decisionId}`), h.clock.now()))
  const after = h.deliveryOf(deliveryKey)
  assert.equal(after?.state, 'accepted', 'a duplicate write must not reset the delivery state machine')
  assert.equal(after?.requestId, accepted?.requestId)
  assert.equal(h.state.store.read(reader => reader.get('SELECT count(*) AS n FROM decision_delivery').n), 1)
  assert.equal(h.state.store.outbox.pending().filter(record => record.envelope.type === 'gate.delivery.requested').length, 1)
})

test('D-lost-ack unreadable: transport doubt with an unreadable log ends unknown and never resends', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  const { deliveryKey } = h.answer('A-1')
  const inner = new adapterTesting.FakeAgentRuntime({ host: h.host })
  let observes = 0
  let delivers = 0
  h.setRuntime(scriptedRuntime(inner, {
    // The pre-delivery reconciliation sees the readable log; the retry's reconcile
    // finds it unreadable — the exact C7 branch that must not resend.
    observe: async (handle, options) => {
      observes += 1
      return observes <= 1 ? inner.observe(handle, options) : { readable: false }
    },
    deliver: () => {
      delivers += 1
      throw adapterFailure('unavailable')
    },
  }))
  const report = await h.pass.reconcile({ admitting: true })
  assert.equal(report.unknown, 1)
  assert.equal(h.deliveryOf(deliveryKey)?.state, 'unknown')
  assert.equal(delivers, 1, 'one admission was attempted')
  const calls = delivers
  for (let tick = 0; tick < 5; tick += 1) await h.pass.reconcile({ admitting: true })
  assert.equal(delivers, calls, 'an unreadable log forbids every further Host call for this row')
  assert.equal(h.promptsOf(sessionId).length, 0)
})

test('routes: the delivery read route fences first, validates its query, and scopes the record to its workspace', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  h.openSession('A-1', 'T-1', 'open')
  const { decision, deliveryKey } = h.answer('A-1')
  // The route module is driven directly, the way `webServer.register` would.
  let served = 0
  const deliveries = {
    ofDecision: (decisionId, meta) => {
      served += 1
      assert.equal(meta.correlationId, 'decision-delivery-http')
      return h.pass.reads.ofDecision(decisionId, meta)
    },
    ofTask: (taskId, meta) => h.pass.reads.ofTask(taskId, meta),
  }
  const connection = { reject: undefined, requestRejection() { return connection.reject } }
  const route = controller.createDecisionDeliveryRoutes({ connection, deliveries })[0]
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/api/mywork/v1/decisions/delivery')

  const call = async (options = {}) => {
    const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/', headers: {}, ...options })
    const res = fakeResponse()
    await route.handler(req, res)
    return res
  }
  const body = res => JSON.parse(res.body())

  // Method and fence run before anything is read.
  const wrongMethod = await call({ method: 'POST' })
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.allow, 'GET')
  connection.reject = 401
  assert.equal((await call({ url: `/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=${decision.decisionId}` })).statusCode, 401)
  connection.reject = 403
  assert.equal((await call({ url: `/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=${decision.decisionId}` })).statusCode, 403)
  connection.reject = undefined
  assert.equal(served, 0, 'the fence and the method check run before the delivery read is touched')

  // Query validation: both parameters, exactly once.
  for (const url of [
    '/api/mywork/v1/decisions/delivery',
    `/api/mywork/v1/decisions/delivery?workspaceId=W-1`,
    `/api/mywork/v1/decisions/delivery?workspaceId=W-1&workspaceId=W-2&decisionId=${decision.decisionId}`,
    `/api/mywork/v1/decisions/delivery?workspaceId=&decisionId=${decision.decisionId}`,
    '/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=',
    `/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=${decision.decisionId}&decisionId=${decision.decisionId}`,
  ]) {
    const res = await call({ url })
    assert.equal(res.statusCode, 400, url)
    assert.deepEqual(body(res).error.code, 'invalid-request')
  }
  assert.equal(served, 0, 'no state is read for a malformed query')

  // The scoped read: own workspace answers the record, another workspace answers
  // "absent" rather than exposing a foreign record.
  const own = await call({ url: `/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=${decision.decisionId}` })
  assert.equal(own.statusCode, 200)
  assert.equal(own.headers['cache-control'], 'no-store')
  assert.equal(body(own).ok, true)
  assert.equal(body(own).value.deliveryKey, deliveryKey)
  const foreign = await call({ url: `/api/mywork/v1/decisions/delivery?workspaceId=W-2&decisionId=${decision.decisionId}` })
  assert.equal(foreign.statusCode, 200)
  assert.equal(body(foreign).value, null)
  const unknown = await call({ url: '/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=D-none' })
  assert.equal(body(unknown).value, null)

  // A store that cannot be served is `503` with the shared failure envelope; a
  // route that cannot fence fails closed.
  const broken = {
    ofDecision: (decisionId, meta) => ({ ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'not open' }, meta }),
    ofTask: (taskId, meta) => ({ ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'not open' }, meta }),
  }
  const brokenRoute = controller.createDecisionDeliveryRoutes({ connection, deliveries: broken })[0]
  const unavailable = fakeResponse()
  await brokenRoute.handler(Object.assign(new EventEmitter(), {
    method: 'GET', headers: {}, url: '/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=D-1',
  }), unavailable)
  assert.equal(unavailable.statusCode, 503)
  assert.equal(JSON.parse(unavailable.body()).error.code, 'ADAPTER_UNAVAILABLE')
  const unfenced = controller.createDecisionDeliveryRoutes({ connection: undefined, deliveries })[0]
  const closed = fakeResponse()
  await unfenced.handler(Object.assign(new EventEmitter(), {
    method: 'GET', headers: {}, url: '/api/mywork/v1/decisions/delivery?workspaceId=W-1&decisionId=D-1',
  }), closed)
  assert.equal(closed.statusCode, 503)
})

test('§10.5 no transaction is held across a model call: the Host is never called with a write open', async t => {
  assertScratchHome()
  const h = await harness(t)
  h.insertAttempt('A-1', 'running')
  const sessionId = h.openSession('A-1', 'T-1', 'open')
  h.answer('A-1')
  const realStore = h.state.store
  let openTransactions = 0
  const probing = {
    ...realStore,
    transaction(body) {
      openTransactions += 1
      try {
        return realStore.transaction(body)
      } finally {
        openTransactions -= 1
      }
    },
    read(body) {
      return realStore.read(body)
    },
  }
  const probe = (what) => {
    assert.equal(openTransactions, 0, `a ${what} call must not happen inside a store transaction`)
  }
  const inner = new adapterTesting.FakeAgentRuntime({ host: h.host })
  const guarded = {
    start: (...args) => inner.start(...args),
    resume: (...args) => { probe('resume'); return inner.resume(...args) },
    status: (...args) => inner.status(...args),
    stop: (...args) => inner.stop(...args),
    deliver: (...args) => { probe('deliver'); return inner.deliver(...args) },
    observe: (...args) => { probe('observe'); return inner.observe(...args) },
    events: (...args) => { probe('events'); return inner.events(...args) },
  }
  const pass = controller.createDecisionDeliveryPass({
    store: () => probing, runtime: () => guarded,
    graph: { get: async id => { probe('graph.get'); return h.graph.get(id) }, ready: async () => [] },
    readHead: async () => undefined, clock: h.clock, currentEpoch: () => 3,
  })
  await pass.reconcile({ admitting: true })
  assert.equal(h.promptsOf(sessionId).length, 1)
})
