/**
 * `task.stop-and-cancel` at the engine's own seam (plan 24 §T08, B-37).
 *
 * The suite raises the production engine over a real SQLite store (the canonical
 * schema plus the two T08-B migrations applied directly until the composition
 * root registers them) and an in-memory task graph whose `claim`/`transition`/
 * `bindAttempt` are the saga's own seam. The attempt a stop addresses is created
 * by a real `ClaimSaga.claim`, so the settlement path the engine takes is the
 * production one, and every owner answer is a scripted port that is observed as
 * data.
 *
 * Every assertion names the plan row it protects; the mutation controls live in
 * the same test as the assertion they guard (MASTER §5 rows 2,3,4,9,10,11,15,16,
 * 17,18,22).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { controller, manualClock, memoryGraph, openState, task, tempDir } from './lib/board-state.mjs'
import { core, execution } from './lib/fixtures.mjs'

const OWNER = { kind: 'owner', id: 'owner' }
const meta = operationId => ({ operationId, correlationId: 'task-stop-suite', controllerEpoch: 7 })

/** Unwrap a successful `Result`, failing the test with the whole value otherwise. */
function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.value
}

/** Assert a typed refusal. */
function refused(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error.code, code)
}

/** One graph task, in the shape `openState` fixtures use. */
function graphTask(id, state, overrides = {}) {
  return { id, workspaceId: 'ws', title: `title ${id}`, description: '', state, revision: 1, dependsOn: [], ...overrides }
}

/**
 * The task graph seam the claim saga and the stop engine read.
 *
 * Deliberately not `memoryGraph`: that helper routes every transition through
 * `core.transitionTask`, which refuses `ready → assigned` (admission belongs to
 * `admitAttempt`) — while the claim saga projects through `transition` and binds
 * the attempt separately, exactly as the Beads adapter does. This fake keeps the
 * same two-step shape and the same guarded revision, without re-implementing the
 * domain machine the saga already ran.
 */
function stopGraph(tasks) {
  const byId = new Map(tasks.map(entry => [entry.id, { ...entry }]))
  const graph = {
    transitions: [],
    async capabilities() {
      return { adapterId: 'fake', contractVersion: 1, capabilities: {}, source: 'declared', workspaceRoot: '/' }
    },
    async ready() {
      return []
    },
    async blocked() {
      return []
    },
    async dependencies() {
      return []
    },
    async get(id) {
      const found = byId.get(id)
      if (found === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${id}`)
      return { ...found }
    },
    async claim(command) {
      return { won: true, task: await graph.get(command.id) }
    },
    async transition(command) {
      const current = byId.get(command.id)
      if (current === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${command.id}`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== current.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task ${command.id} moved on`)
      }
      const next = { ...current, state: command.to, revision: current.revision + 1 }
      if (!['assigned', 'executing'].includes(next.state)) delete next.activeAttemptId
      byId.set(command.id, next)
      graph.transitions.push({ id: command.id, from: current.state, to: command.to })
      return { ...next }
    },
    async bindAttempt(command) {
      const current = byId.get(command.id)
      if (current === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${command.id}`)
      const next = { ...current, activeAttemptId: command.attemptId, revision: current.revision + 1 }
      byId.set(command.id, next)
      return { ...next }
    },
    put(entry) {
      byId.set(entry.id, { ...entry })
    },
  }
  return graph
}

/** The two T08-B schema steps applied directly while the composition root has not numbered them yet. */
function ensureStopSchemas(store) {
  const stopTable = store.read(reader => reader.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_stop_intent'"))
  if (stopTable === undefined) {
    store.transaction(tx => execution.createTaskStopIntentMigration(900).up(tx))
  }
  const integrationSql = store.read(reader =>
    reader.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'integration_operation'")?.sql ?? '')
  if (typeof integrationSql === 'string' && !integrationSql.includes("'cancelled'")) {
    store.transaction(tx => controller.createIntegrationCancelledMigration(901).up(tx))
  }
}

/** A scripted attempt-run port: the owner answer is data, the calls are recorded. */
function runPort(script) {
  const calls = []
  const port = {
    calls,
    async run() {
      throw new Error('the stop suite never starts a run')
    },
    async resume() {
      throw new Error('the stop suite never resumes a run')
    },
    async status() {
      throw new Error('the stop suite never polls status directly')
    },
    async stop(request, callMeta) {
      calls.push({ request, meta: callMeta })
      return await script({ request, meta: callMeta, port })
    },
  }
  return port
}

/** The answer a healthy owner describes. */
function confirmedAnswer(request) {
  return {
    ok: true,
    meta: request,
    value: {
      report: 'stop',
      runId: request.runId,
      attemptId: request.attemptId,
      sessionId: 'session-1',
      state: 'confirmed',
      confirmation: { turnFloor: 1, endTurn: 2, endKind: 'aborted', observedAt: 11_000 },
    },
  }
}

/** The answer an owner that did not settle describes. */
function unknownAnswer(request, reason = 'stop-timeout') {
  return { ok: true, meta: request, value: { report: 'stop', runId: request.runId, attemptId: request.attemptId, state: 'unknown', reason } }
}

/** A review queue fake over mutable claims. */
function reviewQueue(claims) {
  const cancelled = []
  const queue = {
    cancelled,
    queueOf(taskId) {
      return claims.filter(claim => claim.taskId === taskId)
    },
    reviewOf(reviewId) {
      return claims.find(claim => claim.reviewId === reviewId)
    },
    cancelReview(command) {
      const claim = claims.find(entry => entry.reviewId === command.reviewId)
      if (claim === undefined) {
        return { ok: false, error: { code: 'TASK_CONFLICT', message: 'no review', details: {} }, meta: command.meta }
      }
      if (claim.state === 'cancelled') return { ok: true, value: claim, meta: command.meta }
      if (claim.state === 'approved') {
        return { ok: false, error: { code: 'TASK_CONFLICT', message: 'approved', details: { reason: 'review-approved' } }, meta: command.meta }
      }
      if (claim.revision !== command.expectedRevision) {
        claim.revision += 1
        return { ok: false, error: { code: 'STALE_REVISION', message: 'moved', details: {} }, meta: command.meta }
      }
      claim.state = 'cancelled'
      claim.revision += 1
      cancelled.push(command)
      return { ok: true, value: claim, meta: command.meta }
    },
  }
  return queue
}

/**
 * The integration composition seam.
 *
 * It is **not** vacuous about the command: the real integrator looks its ledger
 * row up by `command.meta.operationId`, so the fake refuses a finalize that names
 * any operation other than the ledger's own. Passing the stop's identity here —
 * the defect this guards — makes the call fail and the result a pending stop.
 */
function integrationFake(graph, counter, ledgerId = 'IOP-1') {
  return {
    async integrate() {
      throw new Error('the stop suite never integrates')
    },
    async finalize(command) {
      counter.calls.push(command)
      assert.equal(command.meta.operationId, ledgerId, 'finalize names the ledger operation, not the stop')
      const current = await graph.get('T-1')
      assert.equal(command.expectedRevision, current.revision, 'finalize observes the graph revision the stop saw')
      const moved = await graph.transition({ id: 'T-1', to: 'done', expectedRevision: command.expectedRevision, meta: command.meta })
      return { ok: true, meta: command.meta, value: { state: 'done', taskId: moved.id, operationId: ledgerId } }
    },
    /** A refusable last step: the landed commit must be escalated, never cancelled. */
    async finalizeRefusing(command, code = 'TASK_CONFLICT') {
      counter.calls.push(command)
      return {
        ok: false,
        meta: command.meta,
        error: { code, message: 'dsh-mywork: the integration gates are not green', details: { reason: 'gate-not-passed' } },
      }
    },
    operation() {
      return undefined
    },
    entries() {
      return []
    },
    stats() {
      return {}
    },
  }
}

/** A git port that only answers the head read and records it. */
function gitFake(head) {
  const calls = []
  return {
    calls,
    async resolveHead(cwd, callMeta) {
      calls.push({ cwd, meta: callMeta })
      return head === undefined ? { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'unreadable' }, meta: callMeta } : { ok: true, value: head, meta: callMeta }
    },
  }
}

/** Seed one integration ledger row of a task. */
function seedIntegration(store, overrides = {}) {
  const record = {
    operationId: 'IOP-1', taskId: 'T-1', attemptId: 'A-IOP', workspaceId: 'ws', state: 'landing', strategy: 'merge-no-ff',
    baseSha: 'a'.repeat(40), approvedHeadSha: 'b'.repeat(40), approvedDiffHash: 'c'.repeat(64),
    landedHeadSha: null, commitSha: null, graphRevision: null, gates: null, refusal: null,
    attentionReason: null, attentionMarker: null, decisionMarker: null, createdAt: 10_000, updatedAt: 10_000,
    ...overrides,
  }
  store.transaction(tx => execution.insertIntegrationOperation(tx, record))
  return record
}

/** Count audit rows of one type. */
function audits(store, type) {
  return store.read(reader => Number(reader.get('SELECT count(*) AS n FROM audit_events WHERE type = ?', type).n))
}

/** Count artifacts whose id starts with a prefix. */
function artifactsWith(store, prefix) {
  return store.read(reader =>
    reader.all('SELECT artifact_id FROM artifacts').filter(row => String(row.artifact_id).startsWith(prefix)))
}

/** Run the claim saga so every settlement in the suite goes through the production path. */
async function claim(h, taskId = 'T-1', suffix = 'claim') {
  const claimed = await h.saga.claim({
    taskId,
    workspaceId: 'ws',
    claimant: 'worker',
    agentId: 'agent-1',
    expectedRevision: 1,
    leaseMs: 60_000,
    meta: meta(`claim-${suffix}`),
  })
  assert.equal(claimed.ok, true, JSON.stringify(claimed))
  return claimed.value
}

/** The engine raised over the suite's store, graph and seams. */
async function harness(t, options = {}) {
  const state = await openState(tempDir())
  t.after(() => state.close())
  ensureStopSchemas(state.store)
  const clock = manualClock()
  const graph = options.graph ?? stopGraph(options.tasks ?? [graphTask('T-1', 'ready')])
  let epoch = options.epoch ?? 7
  const stopIntents = execution.createTaskStopIntentStore({ store: state.store, clock })
  const saga = execution.createClaimSaga({ store: state.store, graph: options.sagaGraph ?? graph, clock, stopIntents })
  const runs = options.runs
  const launches = options.inFlight ?? []
  const engine = controller.createTaskStopEngine({
    store: () => state.store,
    graph: () => graph,
    currentEpoch: () => epoch,
    saga: () => saga,
    stops: () => stopIntents,
    runs: () => runs,
    queue: () => options.queue,
    decisions: () => options.decisions,
    integration: () => options.integration,
    git: () => options.git,
    liveness: () => options.liveness,
    checkout: () => options.checkout,
    launch: () => (options.launch === undefined ? undefined : { activeAttemptIds: () => launches }),
    clock,
    diagnostics: false,
  })
  return {
    state,
    clock,
    graph,
    saga,
    engine,
    stopIntents,
    epoch: () => epoch,
    setEpoch: next => { epoch = next },
  }
}

/** A stop request for a task, with the revision the graph currently shows. */
async function stopRequest(h, taskId, overrides = {}) {
  const current = await h.graph.get(taskId)
  return {
    operationId: `stop-${taskId}`,
    workspaceId: 'ws',
    taskId,
    expectedRevision: current.revision,
    reason: 'operator cancelled the work',
    ...overrides,
  }
}

test('a ready task is cancelled directly, the intent closes, and a replay rewrites nothing', async t => {
  const h = await harness(t)
  const request = await stopRequest(h, 'T-1')
  const first = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(first.outcome, 'cancelled')
  assert.equal(first.fromState, 'ready')
  assert.equal(first.taskState, 'cancelled')
  assert.equal(first.stop, 'already-terminal')
  assert.deepEqual(h.graph.transitions.map(entry => entry.to), ['cancelled'])
  const intent = h.stopIntents.intentOf(request.operationId)
  assert.equal(intent.phase, 'cancelled')
  assert.equal(intent.result.outcome, 'cancelled')
  assert.equal(h.stopIntents.openFor('T-1'), undefined)
  assert.equal(audits(h.state.store, 'human.override'), 2)

  // MASTER row 10: a lost reply replays the recorded result and writes nothing.
  const replay = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(replay.replayed, true)
  assert.equal(replay.outcome, first.outcome)
  assert.equal(replay.taskRevision, first.taskRevision)
  assert.equal(h.graph.transitions.length, 1)
  assert.equal(audits(h.state.store, 'human.override'), 2)

  // MASTER row 9: the same operation id with another body is refused, not replayed.
  refused(
    await h.engine.stopAndCancel({ ...request, reason: 'a different operator reason' }, OWNER, meta(request.operationId)),
    'OPERATION_ID_REUSED',
  )
})

test('a live attempt is stopped under a new controller, settled as cancelled, and the task leaves through ready', async t => {
  const runs = runPort(({ request }) => confirmedAnswer(request))
  const h = await harness(t, { runs })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  assert.notEqual(attempt, undefined)
  const request = await stopRequest(h, 'T-1')
  const result = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  // MASTER row 2/3: real owner stop, confirmed, assigned → ready → cancelled.
  assert.equal(runs.calls.length, 1)
  assert.equal(runs.calls[0].request.attemptId, attempt.id)
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.stop, 'confirmed')
  assert.equal(result.fromState, 'assigned')
  assert.equal(result.taskState, 'cancelled')
  assert.deepEqual(h.graph.transitions.map(entry => entry.to).slice(-2), ['ready', 'cancelled'])
  const settled = h.state.store.read(reader => reader.get('SELECT state, settled_at FROM attempt WHERE attempt_id = ?', attempt.id))
  assert.equal(settled.state, 'cancelled')
  assert.notEqual(settled.settled_at, null)
  // No direct executing → cancelled edge was ever asked for.
  assert.equal(h.graph.transitions.some(entry => entry.from === 'executing' && entry.to === 'cancelled'), false)
})

test('an owner that never confirms escalates: the task needs attention and nothing is released', async t => {
  const runs = runPort(({ request }) => unknownAnswer(request, 'stop-timeout'))
  const h = await harness(t, { runs })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  const request = await stopRequest(h, 'T-1')
  const result = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  // MASTER row 2: a bounded timeout is a pending recovery, not a false cancel.
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.stop, 'unknown')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.stopIntents.intentOf(request.operationId).phase, 'escalated')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
  const stillLive = h.state.store.read(reader => reader.get('SELECT state, settled_at FROM attempt WHERE attempt_id = ?', attempt.id))
  assert.equal(stillLive.settled_at, null)
  assert.equal(h.graph.transitions.at(-1).to, 'needs-attention')
})

test('a task being stopped admits no new attempt, and its sibling is still admitted', async t => {
  const h = await harness(t, { tasks: [graphTask('T-1', 'ready'), graphTask('T-2', 'ready')] })
  const opened = value(h.stopIntents.open({
    intent: {
      operationId: 'stop-open',
      correlationId: 'task-stop-suite',
      workspaceId: 'ws',
      taskId: 'T-1',
      phase: 'requested',
      expectedRevision: 1,
      controllerEpoch: 7,
      reason: 'operator stopped this task',
    },
    digest: 'digest-open',
    meta: meta('stop-open'),
  }))
  assert.equal(opened.created, true)
  const blocked = await h.saga.claim({
    taskId: 'T-1', workspaceId: 'ws', claimant: 'worker', agentId: 'agent-1',
    expectedRevision: 1, leaseMs: 60_000, meta: meta('claim-blocked'),
  })
  refused(blocked, 'UNSCHEDULABLE')
  assert.equal(blocked.error.details.reason, 'task-stopping')
  const sibling = await h.saga.claim({
    taskId: 'T-2', workspaceId: 'ws', claimant: 'worker2', agentId: 'agent-2',
    expectedRevision: 1, leaseMs: 60_000, meta: meta('claim-sibling'),
  })
  assert.equal(sibling.ok, true, JSON.stringify(sibling))
})

test('an abort observation is not a stop PASS: the task escalates instead of being cancelled (R6)', async t => {
  const runs = runPort(({ request }) => unknownAnswer(request, 'status-unreadable'))
  const h = await harness(t, { runs })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  // The worker settled the attempt on an aborted observation nobody confirmed.
  assert.equal(value(await h.saga.settle({
    authority: { attemptId: attempt.id, expectedRevision: attempt.revision, expectedFence: attempt.fence, controllerEpoch: attempt.controllerEpoch, at: 10_500 },
    to: 'cancelled',
    meta: { operationId: attempt.operationId, correlationId: 'worker-settle', controllerEpoch: attempt.controllerEpoch },
  })).state !== undefined, true)
  const request = await stopRequest(h, 'T-1')
  const result = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
  assert.equal(h.stopIntents.intentOf(request.operationId).phase, 'escalated')
})

test('a reviewing task has its review withdrawn once, CAS-guarded, before the task is cancelled', async t => {
  const queue = reviewQueue([{
    reviewId: 'R-1', taskId: 'T-1', attemptId: 'A-1', workspaceId: 'ws',
    state: 'reviewing', revision: 1,
  }])
  const graph = stopGraph([graphTask('T-1', 'reviewing', { revision: 4, activeAttemptId: 'A-1' })])
  const h = await harness(t, { graph, queue })
  h.state.store.transaction(tx => execution.insertAttempt(tx, {
    id: 'A-1', taskId: 'T-1', workspaceId: 'ws', agentId: 'agent-1', state: 'completed',
    revision: 2, fence: 1, controllerEpoch: 7, leaseExpiresAt: 60_000, operationId: 'claim-1', createdAt: 10_000,
  }))
  h.state.store.transaction(tx =>
    tx.run("UPDATE attempt SET state = 'completed', settled_at = 10_500 WHERE attempt_id = 'A-1'"))
  const request = await stopRequest(h, 'T-1')
  const result = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(queue.cancelled.length, 1)
  assert.equal(queue.cancelled[0].reason, 'task-cancelled')
  assert.equal(result.outcome, 'cancelled')
  assert.equal((await h.graph.get('T-1')).state, 'cancelled')
})

test('a late completion after the stop was requested cancels the task without a second settlement', async t => {
  const h = await harness(t, { runs: undefined })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  const beforeAttemptRevision = attempt.revision
  let settled = false
  const runs = runPort(async ({ request }) => {
    // The owner finishes naturally while the stop is in flight: the worker
    // settles the attempt `completed` and the task reaches `awaiting-review`.
    if (!settled) {
      settled = true
      const moved = await h.saga.settle({
        authority: {
          attemptId: attempt.id,
          expectedRevision: attempt.revision,
          expectedFence: attempt.fence,
          controllerEpoch: attempt.controllerEpoch,
          at: 10_500,
        },
        to: 'completed',
        meta: { operationId: attempt.operationId, correlationId: 'worker-settle', controllerEpoch: attempt.controllerEpoch },
      })
      assert.equal(moved.ok, true, JSON.stringify(moved))
      const current = await h.graph.get('T-1')
      await h.graph.transition({ id: 'T-1', to: 'awaiting-review', expectedRevision: current.revision, meta: meta('project-review') })
    }
    return unknownAnswer(request, 'stop-timeout')
  })
  const engine = controller.createTaskStopEngine({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch(),
    saga: () => h.saga,
    stops: () => h.stopIntents,
    runs: () => runs,
    queue: () => undefined,
    decisions: () => undefined,
    integration: () => undefined,
    git: () => undefined,
    liveness: () => undefined,
    checkout: () => undefined,
    launch: () => undefined,
    clock: h.clock,
  })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  // MASTER row 17: the natural completion is applied, never settled again.
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.stop, 'unknown')
  assert.equal((await h.graph.get('T-1')).state, 'cancelled')
  const stored = h.state.store.read(reader => reader.get('SELECT state, revision, settled_at FROM attempt WHERE attempt_id = ?', attempt.id))
  assert.equal(stored.state, 'completed')
  assert.equal(stored.revision, beforeAttemptRevision + 1)
  assert.notEqual(stored.settled_at, null)
})

test('an integration that already landed is finalised and reported as already-completed', async t => {
  const counter = { calls: [] }
  const graph = stopGraph([graphTask('T-1', 'integrating')])
  const h = await harness(t, { graph })
  seedIntegration(h.state.store, { state: 'landed', commitSha: 'd'.repeat(40), landedHeadSha: 'd'.repeat(40) })
  const integration = integrationFake(graph, counter)
  const engine = controller.createTaskStopEngine({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch(),
    saga: () => h.saga,
    stops: () => h.stopIntents,
    runs: () => undefined,
    queue: () => undefined,
    decisions: () => undefined,
    integration: () => integration,
    git: () => undefined,
    liveness: () => undefined,
    checkout: () => undefined,
    launch: () => undefined,
    clock: h.clock,
  })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(counter.calls.length, 1)
  assert.equal(result.outcome, 'already-completed')
  assert.equal(result.integrationOperationId, 'IOP-1')
  assert.equal(result.taskState, 'done')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
})

test('an integrating landing at its base head is withdrawn in the ledger, then the task is cancelled', async t => {
  const baseSha = 'a'.repeat(40)
  const git = gitFake(baseSha)
  const graph = stopGraph([graphTask('T-1', 'integrating')])
  const h = await harness(t, { graph })
  seedIntegration(h.state.store, { baseSha })
  const engine = controller.createTaskStopEngine({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch(),
    saga: () => h.saga,
    stops: () => h.stopIntents,
    runs: () => undefined,
    queue: () => undefined,
    decisions: () => undefined,
    integration: () => undefined,
    git: () => git,
    liveness: () => undefined,
    checkout: () => '/checkout',
    launch: () => undefined,
    clock: h.clock,
  })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.integrationOperationId, 'IOP-1')
  const ledger = h.state.store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1'))
  assert.equal(ledger.state, 'cancelled')
  // MASTER row 4: the no-revert rule — the only git call is the barrier read.
  assert.equal(git.calls.length, 1)
  assert.deepEqual(h.graph.transitions.map(entry => entry.to).slice(-2), ['needs-attention', 'cancelled'])
})

test('an indeterminate integrating boundary leaves a manifest and needs attention, with zero repo writes', async t => {
  const git = gitFake('e'.repeat(40))
  const graph = stopGraph([graphTask('T-1', 'integrating')])
  const h = await harness(t, { graph })
  seedIntegration(h.state.store, { baseSha: 'a'.repeat(40) })
  const engine = controller.createTaskStopEngine({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch(),
    saga: () => h.saga,
    stops: () => h.stopIntents,
    runs: () => undefined,
    queue: () => undefined,
    decisions: () => undefined,
    integration: () => undefined,
    git: () => git,
    liveness: () => undefined,
    checkout: () => '/checkout',
    launch: () => undefined,
    clock: h.clock,
  })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.reason, 'reconciliation-divergence')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.graph.transitions.at(-1).to, 'needs-attention')
  const ledger = h.state.store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1'))
  assert.equal(ledger.state, 'landing')
  const manifests = artifactsWith(h.state.store, 'integration-cancel-manifest')
  assert.equal(manifests.length, 1)
  assert.equal(git.calls.length, 1)
})

test('T09-D: a stop over an unlanded non-Git operation is a pending stop with a manifest, never a cancel', async t => {
  // Full T09/D-review F4(b): the non-Git barrier branch. An operation that has not
  // recorded its durable publication has no Git barrier this stop can verify; the
  // honest answer is an escalated pending stop with the manifest, not a cancellation
  // and not a fabricated head comparison.
  const graph = stopGraph([graphTask('T-1', 'integrating')])
  const h = await harness(t, { graph })
  seedIntegration(h.state.store, {
    strategy: 'artifact-publish',
    state: 'landing',
    baseSha: null,
    approvedHeadSha: null,
    approvedDiffHash: null,
  })
  const engine = engineFor(h, {})
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.reason, controller.NON_GIT_BARRIER_REASON)
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
  assert.equal(h.stopIntents.intentOf(request.operationId).phase, 'escalated')
  assert.equal(h.state.store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1')).state, 'landing')
  assert.equal(artifactsWith(h.state.store, 'integration-cancel-manifest').length, 1, 'the manifest records the un-settleable row')
})

test('a terminal task answers already-terminal and rewrites nothing', async t => {
  const h = await harness(t, { tasks: [graphTask('T-1', 'done', { revision: 5 })] })
  const request = { operationId: 'stop-done', workspaceId: 'ws', taskId: 'T-1', expectedRevision: 5, reason: 'too late' }
  const result = value(await h.engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'already-terminal')
  assert.equal(result.taskRevision, 5)
  assert.equal(h.graph.transitions.length, 0)
  assert.equal(h.stopIntents.intentOf(request.operationId), undefined)
})

test('recovery finishes a stop a crash left in stopping', async t => {
  const runs = runPort(({ request }) => confirmedAnswer(request))
  const h = await harness(t, { runs })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  // A crash left the intent after `stopping` was written but before the answer.
  const opened = value(h.stopIntents.open({
    intent: {
      operationId: 'stop-crashed',
      correlationId: 'task-stop-suite',
      workspaceId: 'ws',
      taskId: 'T-1',
      phase: 'requested',
      expectedRevision: (await h.graph.get('T-1')).revision,
      controllerEpoch: 7,
      attemptId: attempt.id,
      reason: 'operator stopped the work',
    },
    digest: 'digest-crashed',
    meta: meta('stop-crashed'),
  }))
  value(h.stopIntents.advance('stop-crashed', 'requested', 'stopping', { at: 10_100, attemptId: attempt.id, detail: 'owner-stop' }, meta('stop-crashed')))
  const pass = await h.engine.reconcile(meta('stop-reconcile'))
  assert.equal(pass.settled, 1)
  assert.equal(h.stopIntents.intentOf('stop-crashed').phase, 'cancelled')
  assert.equal((await h.graph.get('T-1')).state, 'cancelled')
  assert.equal(opened.created, true)
})

/** The engine with the given seams overridden; everything else is the suite's harness. */
function engineFor(h, overrides = {}) {
  return controller.createTaskStopEngine({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch(),
    saga: () => h.saga,
    stops: () => h.stopIntents,
    runs: () => overrides.runs,
    queue: () => overrides.queue,
    decisions: () => overrides.decisions,
    integration: () => overrides.integration,
    git: () => overrides.git,
    liveness: () => overrides.liveness,
    checkout: () => overrides.checkout,
    launch: () => overrides.launch,
    clock: h.clock,
  })
}

/** A liveness port answering from a fixed map of session ids. */
function livenessFake(live) {
  return {
    isLive: sessionId => live.has(String(sessionId)),
    liveSessions: () => [...live],
  }
}

test('a refused finalize escalates the landed integration and cancels nothing (plan 24 :409)', async t => {
  const graph = stopGraph([graphTask('T-1', 'integrating')])
  const h = await harness(t, { graph })
  seedIntegration(h.state.store, { state: 'landed', commitSha: 'd'.repeat(40), landedHeadSha: 'd'.repeat(40) })
  const calls = []
  const integration = {
    integrate: async () => { throw new Error('never') },
    finalize: async command => {
      calls.push(command)
      return {
        ok: false,
        meta: command.meta,
        error: { code: 'TASK_CONFLICT', message: 'gates are not green', details: { reason: 'gate-not-passed' } },
      }
    },
    operation: () => undefined,
    entries: () => [],
    stats: () => ({}),
  }
  const engine = engineFor(h, { integration })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].meta.operationId, 'IOP-1', 'finalize names the ledger operation')
  assert.equal(result.outcome, 'pending-stop')
  assert.match(result.reason, /^integration-finalize-refused:/)
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
  assert.equal(h.state.store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1')).state, 'landed')
})

test('the real integrator finalizes a landed operation the stop asked about (non-vacuous probe)', async t => {
  const approvedHead = 'b'.repeat(40)
  const approvedDiff = 'c'.repeat(64)
  const commit = 'd'.repeat(40)
  const graph = stopGraph([graphTask('T-1', 'integrating', { revision: 5 })])
  const h = await harness(t, { graph })
  const greenGates = JSON.stringify([{
    id: 'unit', headSha: commit, exitCode: 0, verdict: 'pass', artifactRef: { artifactId: 'gate-unit', hash: 'h' },
  }])
  seedIntegration(h.state.store, {
    state: 'landed', commitSha: commit, landedHeadSha: commit,
    approvedHeadSha: approvedHead, approvedDiffHash: approvedDiff,
    decisionMarker: 'D-1', gates: greenGates,
  })
  const schemaVersion = h.state.store.migrations.find(migration => migration.name === 'integration-operation').version
  const integrator = execution.createIntegrator({
    controllerEpoch: () => 7,
    store: h.state.store,
    git: gitFake(approvedHead),
    graph: h.graph,
    records: {
      read: async (_attemptId, callMeta) => core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused'), callMeta),
      reviewOf: async (_attemptId, callMeta) => core.ok({
        id: 'R-1', taskId: 'T-1', attemptId: 'A-IOP', reviewerId: 'reviewer', state: 'approved', revision: 2,
        requestedAt: 1_000, artifact: { headSha: approvedHead, diffHash: approvedDiff },
      }, callMeta),
      liveAttempts: async (_taskId, callMeta) => core.ok([], callMeta),
      openReviews: async (_taskId, callMeta) => core.ok([], callMeta),
    },
    gates: { run: async (_request, callMeta) => core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused'), callMeta) },
    escalation: {
      attention: async (_request, callMeta) => core.ok('attention-marker', callMeta),
      decision: async (_request, callMeta) => core.ok('decision-marker', callMeta),
    },
    approval: {
      request: async (_operation, callMeta) => core.ok('D-1', callMeta),
      read: async (_operation, callMeta) => core.ok({ decisionId: 'D-1', state: 'approved' }, callMeta),
    },
    // T09: the required finish-criteria port. This probe seeds a green gate run
    // for `code`, so the completion gate is satisfied by the facts stated here.
    finishCriteria: {
      async factsFor(_taskId, _attemptId, callMeta) {
        return core.ok(Object.freeze({ present: Object.freeze(['diff', 'test-report']), acceptance: 'none' }), callMeta)
      },
    },
    // Full T09: the two non-Git ports are required integrator dependencies. This
    // probe is the accepted Git path, so reaching either one would be a defect.
    acceptance: {
      async request() {
        throw new Error('the Git stop path must not request a work acceptance')
      },
      async read() {
        throw new Error('the Git stop path must not read a work acceptance')
      },
    },
    publication: {
      async publishDeliverable() {
        throw new Error('the Git stop path must not publish a deliverable')
      },
      async publicationOf() {
        throw new Error('the Git stop path must not read a publication')
      },
    },
    clock: h.clock,
    integrationSchemaVersion: schemaVersion,
  })
  const engine = engineFor(h, {
    integration: {
      integrate: async () => { throw new Error('never') },
      finalize: command => integrator.finalize(command),
      operation: operationId => integrator.operation(operationId),
      entries: () => integrator.entries(),
      stats: () => integrator.stats(),
    },
  })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'already-completed')
  assert.equal(result.taskState, 'done')
  assert.equal((await h.graph.get('T-1')).state, 'done')
  assert.equal(h.state.store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1')).state, 'done')
})

test('T09-D: a landed non-Git integration waiting acceptance is not reported completed by a stop', async t => {
  // Full T09/D-review F2: `finalize.ok` is not completion. A non-Git operation whose
  // durable publication is recorded but whose work acceptance is still pending
  // answers a successful **non-terminal** outcome; the stop boundary must classify on
  // the graph state (`done`), so the operator sees a pending stop (existing escalation
  // path) and the intent is not closed as cancelled.
  const graph = stopGraph([graphTask('T-1', 'integrating', { revision: 4 })])
  const h = await harness(t, { graph })
  seedIntegration(h.state.store, {
    state: 'landed',
    strategy: 'artifact-publish',
    baseSha: null,
    approvedHeadSha: null,
    approvedDiffHash: null,
    decisionMarker: 'accept-1',
  })
  const calls = []
  const integration = {
    integrate: async () => { throw new Error('the stop suite never integrates') },
    finalize: async command => {
      calls.push(command)
      return {
        ok: true,
        meta: command.meta,
        value: {
          operationId: 'IOP-1',
          taskId: 'T-1',
          attemptId: 'A-IOP',
          workspaceId: 'ws',
          state: 'landed',
          strategy: 'artifact-publish',
          baseSha: null,
          approvedHeadSha: null,
          approvedDiffHash: null,
          landedHeadSha: null,
          commitSha: null,
          graphRevision: null,
          gates: [],
          escalation: null,
          approval: null,
          acceptance: { decisionId: 'accept-1', state: 'pending' },
          at: 10_000,
        },
      }
    },
    operation: () => undefined,
    entries: () => [],
    stats: () => ({}),
  }
  const engine = engineFor(h, { integration })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].meta.operationId, 'IOP-1', 'finalize names the ledger operation')
  assert.equal(result.outcome, 'pending-stop', 'ok-but-not-done is never already-completed')
  assert.equal(result.reason, 'integration-finalize-incomplete:integrating')
  assert.equal(result.taskState, 'needs-attention', 'the existing escalation path moved the task')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
  assert.equal(h.stopIntents.intentOf(request.operationId).phase, 'escalated', 'the stop intent is honoured, not closed as cancelled')
  assert.equal(h.state.store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1')).state, 'landed')
})

test('recovery continues a requested stop after the task revision moved (BC §5.3)', async t => {
  const graph = stopGraph([graphTask('T-1', 'ready')])
  const h = await harness(t, { graph })
  value(h.stopIntents.open({
    intent: {
      operationId: 'stop-moved',
      correlationId: 'task-stop-suite',
      workspaceId: 'ws',
      taskId: 'T-1',
      phase: 'requested',
      expectedRevision: 1,
      controllerEpoch: 7,
      reason: 'operator stopped a task another writer then moved',
    },
    digest: 'digest-moved',
    meta: meta('stop-moved'),
  }))
  // Another writer moves the task behind the stop's back.
  await h.graph.transition({ id: 'T-1', to: 'blocked', expectedRevision: 1, meta: meta('other-writer') })
  const pass = await h.engine.reconcile(meta('stop-reconcile'))
  assert.equal(pass.settled, 1)
  assert.equal(pass.pending, 0)
  assert.equal(h.stopIntents.intentOf('stop-moved').phase, 'cancelled')
  assert.equal((await h.graph.get('T-1')).state, 'cancelled')
})

test('a dead session is not believed without the liveness port (R6, plan 24 :407)', async t => {
  const runs = runPort(({ request }) => unknownAnswer(request, 'session-gone'))
  const h = await harness(t, { runs })
  await claim(h)
  const engine = engineFor(h, { runs })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
  assert.equal(h.stopIntents.intentOf(request.operationId).phase, 'escalated')
})

test('a session the liveness port proves dead authorises the detached revoke and the cancel', async t => {
  const runs = runPort(({ request }) => ({ ...unknownAnswer(request, 'session-gone'), value: { report: 'stop', runId: request.runId, attemptId: request.attemptId, sessionId: 'session-1', state: 'unknown', reason: 'session-gone' } }))
  const h = await harness(t, { runs })
  await claim(h)
  const engine = engineFor(h, { runs, liveness: livenessFake(new Set()) })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.taskState, 'cancelled')
  assert.equal(h.stopIntents.intentOf(request.operationId).phase, 'cancelled')
})

test('an aborted settled attempt stays uncancelled on a vanished session without proof (R6)', async t => {
  const runs = runPort(({ request }) => ({ ...unknownAnswer(request, 'session-gone'), value: { report: 'stop', runId: request.runId, attemptId: request.attemptId, sessionId: 'session-1', state: 'unknown', reason: 'session-gone' } }))
  const h = await harness(t, { runs })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  value(await h.saga.settle({
    authority: { attemptId: attempt.id, expectedRevision: attempt.revision, expectedFence: attempt.fence, controllerEpoch: attempt.controllerEpoch, at: 10_500 },
    to: 'cancelled',
    meta: { operationId: attempt.operationId, correlationId: 'worker-settle', controllerEpoch: attempt.controllerEpoch },
  }))
  const engine = engineFor(h, { runs })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(h.graph.transitions.some(entry => entry.to === 'cancelled'), false)
})

test('an aborted settled attempt whose session is proved dead may be cancelled', async t => {
  const runs = runPort(({ request }) => ({ ...unknownAnswer(request, 'session-gone'), value: { report: 'stop', runId: request.runId, attemptId: request.attemptId, sessionId: 'session-1', state: 'unknown', reason: 'session-gone' } }))
  const h = await harness(t, { runs })
  await claim(h)
  const attempt = h.saga.attemptOf('T-1')
  value(await h.saga.settle({
    authority: { attemptId: attempt.id, expectedRevision: attempt.revision, expectedFence: attempt.fence, controllerEpoch: attempt.controllerEpoch, at: 10_500 },
    to: 'cancelled',
    meta: { operationId: attempt.operationId, correlationId: 'worker-settle', controllerEpoch: attempt.controllerEpoch },
  }))
  const engine = engineFor(h, { runs, liveness: livenessFake(new Set()) })
  const request = await stopRequest(h, 'T-1')
  const result = value(await engine.stopAndCancel(request, OWNER, meta(request.operationId)))
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.taskState, 'cancelled')
  assert.equal(result.stop, 'already-terminal')
  assert.equal(result.outcome, 'cancelled')
})
