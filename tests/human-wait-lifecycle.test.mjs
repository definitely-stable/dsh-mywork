/**
 * The waiting-human lifecycle (T08-C; ADR-034, plan 24 §7.4, §T08 `:411`).
 *
 * The composed path: a durable wait over the real controller database, the
 * leader's renewal pass, the §49 reaper that must never revoke it, and the expiry
 * chain that ends it — decision deadline → wait `timed-out` → attempt
 * `timed-out` → task `needs-attention` — with the same code the safety tick runs
 * (`humanWait.reconcile`, `createReconciler`).
 *
 * What these tests are for, in the plan's own words:
 * - `:411` — "checkpoint → waiting-human → release; the projection must see the
 *   durable wait after the in-memory ids are gone". The wait is a row in SQLite
 *   here, read back by a fresh store handle in the "restart" case.
 * - ACC wait > lease interval — the lease pass keeps the wait ahead of the
 *   reaper; a wait that is not renewed would be revoked as stalled, which is the
 *   mutation this suite's assertions are shaped to catch.
 * - ACC abort-observation-is-not-stop — an attempt that merely stopped running is
 *   not a confirmed human wait: only the wait store writes `waiting-human`, and
 *   only a confirmed stop may release it (`human-wait` never treats an abort as
 *   one; the stop path's confirmation is `AttemptRunPort.stop`'s, tested in
 *   `attempt-run-port.test.mjs`).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts, core, execution } from './lib/fixtures.mjs'
import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'

/** Operation identity of one pass. */
function meta(operationId = 'human-wait-test', correlationId = 'human-wait') {
  return core.defineOperationMeta({ operationId, correlationId, controllerEpoch: 2 })
}

/** One task row the tests' graph answers. */
function taskFixture(overrides = {}) {
  return {
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'Wait for a person',
    description: 'Ask, then continue',
    state: 'executing',
    revision: 1,
    dependsOn: [],
    ...overrides,
  }
}

/**
 * A graph that answers reads and records guarded transitions.
 *
 * Deliberately not the memory graph: this suite is about the wait lifecycle's
 * ordering, and a graph that ran the domain state machine would need the task to
 * carry the attempt binding the claim saga normally writes. The port contract is
 * the guard (`expectedRevision`, a typed throw on a stale or illegal move), and
 * that is what this fake implements.
 * @param tasks - initial tasks.
 */
function recordingGraph(tasks) {
  const byId = new Map(tasks.map(entry => [entry.id, { ...entry }]))
  return {
    transitions: [],
    async get(id) {
      const found = byId.get(id)
      if (found === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${id}`)
      return { ...found }
    },
    async transition(command) {
      const current = byId.get(command.id)
      if (current === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${command.id}`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== current.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task ${command.id} moved on`)
      }
      if (command.to === 'needs-attention' && current.state !== 'executing') {
        throw new core.MyWorkError('TASK_CONFLICT', `task ${command.id} is not executing`)
      }
      const next = { ...current, state: command.to, revision: current.revision + 1 }
      byId.set(command.id, next)
      this.transitions.push({ id: command.id, to: command.to, expectedRevision: command.expectedRevision })
      return { ...next }
    },
  }
}

/** Insert the claim intent a settlement reads its operation through. */
function insertClaimIntent(store, { attemptId = 'A-wait', taskId = 'T-1', fence = 3 } = {}) {
  store.transaction(tx => tx.run(
    `INSERT INTO claim_intent
       (operation_id, correlation_id, workspace_id, task_id, claimant, controller_epoch, base_revision,
        state, attempt_id, fence, holder, failure, decided_by, decision_reason, agent_id, lease_ms,
        recorded_at, updated_at)
     VALUES ('op-attempt', 'corr-claim', 'W-1', ?, 'worker-1', 2, 1, 'completed', ?, ?, 'worker-1', NULL,
             'test', 'settled', 'agent-1', 900_000, 1_000, 1_000)`,
    taskId, attemptId, fence,
  ))
  store.transaction(tx => tx.run(
    'INSERT INTO task_fence (task_id, fence, updated_at) VALUES (?, ?, 1_000)',
    taskId, fence,
  ))
}

/** Insert one running attempt row and its lease. */
function insertRunningAttempt(store, { attemptId = 'A-wait', taskId = 'T-1', revision = 7, fence = 3, epoch = 2 } = {}) {
  store.transaction(tx => tx.run(
    `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
       lease_expires_at, operation_id, created_at, settled_at)
     VALUES (?, ?, 'W-1', 'agent-1', 'running', ?, ?, ?, 2_000, 'op-attempt', 1_000, NULL)`,
    attemptId, taskId, revision, fence, epoch,
  ))
}

/** The checkpoint one confirmed yield persists. */
function waitCheckpoint(overrides = {}) {
  return {
    schema: contracts.ATTEMPT_WAIT_SCHEMA,
    decisionId: 'D-1',
    attemptId: 'A-wait',
    taskId: 'T-1',
    workspaceId: 'W-1',
    runId: contracts.attemptRunId('A-wait'),
    sessionId: 'session-wait-1',
    turnFloor: 4,
    endTurn: 5,
    endKind: 'completed',
    frozenSnapshot: { artifactId: 'ev-snapshot', hash: 'a'.repeat(64) },
    fence: 3,
    controllerEpoch: 2,
    decisionDeadlineAt: 90_000,
    leaseExpiresAt: 20_000,
    yieldedAt: 2_100,
    ...overrides,
  }
}

/** An expired decision, shaped as the expiry sweep leaves it. */
function expiredDecision(overrides = {}) {
  return {
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Ship it?',
    choices: ['approve', 'reject'],
    reasonRequired: [],
    bindings: { taskId: 'T-1', attemptId: 'A-wait' },
    state: 'expired',
    revision: 2,
    deadlineAt: 90_000,
    createdAt: 5_000,
    requestOperationId: 'op-decision',
    closedAt: 90_000,
    ...overrides,
  }
}

/**
 * One composition over a real database: the saga, the waits, a fresh lease, and
 * the waiting-human surface the safety tick drives.
 */
async function fixture(options = {}) {
  const state = await openState(tempDir())
  const clock = manualClock(10_000)
  insertClaimIntent(state.store)
  insertRunningAttempt(state.store)
  const graph = recordingGraph([taskFixture()])
  if (options.failFirstTaskMove === true) {
    // One transient refusal of the graph: the same shape a concurrent writer's
    // stale revision or a momentarily unreadable backend produces. The pass must
    // leave the wait open and retry, never close a chain that did not finish.
    const transition = graph.transition
    let refused = false
    graph.transition = async function (command) {
      if (!refused) {
        refused = true
        throw new core.MyWorkError('TASK_CONFLICT', 'the graph moved while the pass read it')
      }
      return await transition.call(this, command)
    }
  }
  const saga = execution.createClaimSaga({ store: state.store, graph, clock })
  const waits = execution.createAttemptWaitStore({ store: state.store, clock })
  const humanWait = controller.createHumanWait({
    store: () => state.store,
    waits: () => waits,
    saga: () => saga,
    graph: () => graph,
    controllerEpoch: () => 2,
    clock,
    deliveryPass: () => undefined,
    ...(options.decisions === undefined ? {} : { decisions: () => options.decisions }),
  })
  const yielded = waits.yieldToHuman({
    attemptId: 'A-wait',
    authority: { attemptId: 'A-wait', expectedRevision: 7, controllerEpoch: 2, expectedFence: 3, at: 2_100 },
    checkpoint: waitCheckpoint(options.checkpoint),
    meta: meta('op-yield'),
  })
  assert.equal(yielded.ok, true, yielded.ok ? '' : `${yielded.error.code}: ${yielded.error.message}`)
  assert.equal(yielded.value, 'yielded')
  return {
    state,
    clock,
    graph,
    saga,
    waits,
    humanWait,
    attempt() {
      return state.store.read(reader => reader.get('SELECT * FROM attempt WHERE attempt_id = ?', 'A-wait'))
    },
    wait() {
      return waits.waitOf('A-wait')
    },
    close() {
      state.close()
    },
  }
}

test('T08-C: the confirmed yield is a durable wait, and a fresh process reads it back after a restart', async () => {
  const f = await fixture()
  try {
    const attempt = f.attempt()
    assert.equal(attempt.state, 'waiting-human')
    assert.equal(attempt.settled_at, null, 'a wait is not a settlement')
    assert.equal(attempt.revision, 8)
    const wait = f.wait()
    assert.equal(wait.state, 'open')
    assert.equal(wait.decisionId, 'D-1')
    assert.equal(wait.sessionId, 'session-wait-1')
    assert.equal(wait.endTurn, 5)

    // A second process composes its own store over the same file: the wait is in
    // SQLite, not in an in-memory set, which is what `:411` asks the projection to see.
    const restarted = execution.createAttemptWaitStore({ store: f.state.store, clock: f.clock })
    assert.equal(restarted.waitOf('A-wait').decisionId, 'D-1')
    assert.deepEqual(restarted.openWaits().map(entry => entry.attemptId), ['A-wait'])
  } finally {
    f.close()
  }
})

test('T08-C: the renewal pass keeps a wait ahead of reaper, and the reaper never revokes one (wait > lease)', async () => {
  const f = await fixture()
  try {
    // Ten lease windows would be a stall for a model run; for a human question the
    // leader renews instead, and the reaper must leave the attempt alone.
    for (let round = 1; round <= 10; round += 1) {
      f.clock.advance(contracts.ATTEMPT_WAIT_LEASE_MS)
      const pass = await f.humanWait.reconcile(meta(`human-wait:round-${round}`))
      assert.equal(pass.renewed, 1, `round ${round} renewed the open wait`)
      assert.equal(pass.adopted, 0)
      assert.equal(pass.closed, 0)
      assert.equal(f.wait().state, 'open')
    }
    const before = f.attempt()
    assert.equal(before.state, 'waiting-human')
    assert.ok(Number(before.lease_expires_at) > f.clock.now(), 'the lease is ahead of the clock after the last pass')
    assert.equal(before.revision, 8, 'renewal is not a state transition')

    const reconciler = execution.createReconciler({
      saga: f.saga,
      clock: f.clock,
      epoch: () => 2,
      waits: f.waits,
    })
    const outcome = await reconciler.reconcile()
    assert.equal(outcome.leases, 0, 'the reaper revoked nothing')
    const waitEntry = outcome.entries.find(entry => entry.taskId === 'T-1' && entry.kind === 'attempt')
    assert.ok(waitEntry !== undefined, 'the pass considered the waiting attempt')
    assert.equal(waitEntry.action, 'skipped')
    assert.equal(waitEntry.why, 'waiting-human', 'a human question is skipped by design, never timed out by the reaper')
    assert.equal(f.attempt().state, 'waiting-human')
    assert.equal(f.waits.waitOf('A-wait').state, 'open')
  } finally {
    f.close()
  }
})

test('T08-C: expiry closes the wait, settles the attempt timed-out and moves the task to needs-attention', async () => {
  const f = await fixture()
  try {
    const pass = await f.humanWait.reconcile(meta('human-wait:expiry'), [expiredDecision()])
    assert.equal(pass.closed, 1)
    assert.equal(pass.settled, 1)
    assert.equal(pass.escalated, 1)
    assert.deepEqual(pass.records.map(record => record.outcome), ['timed-out'])

    const wait = f.wait()
    assert.equal(wait.state, 'timed-out')
    assert.equal(wait.closeReason, 'human-gate-deadline-exceeded')
    assert.equal(wait.closedAt, f.clock.now())

    const attempt = f.attempt()
    assert.equal(attempt.state, 'timed-out')
    assert.equal(attempt.settled_at, f.clock.now(), 'the attempt is released through the saga, not by this module')
    assert.equal(attempt.revision, 9)

    assert.deepEqual(f.graph.transitions, [{ id: 'T-1', to: 'needs-attention', expectedRevision: 1 }])
    assert.equal(await f.graph.get('T-1').then(task => task.state), 'needs-attention')

    // The chain is idempotent: the same expiry list again finds no open wait and
    // moves nothing (a repeated tick after a crash must not double-write).
    const again = await f.humanWait.reconcile(meta('human-wait:expiry-2'), [expiredDecision()])
    assert.equal(again.closed, 0)
    assert.equal(again.settled, 0)
    assert.equal(again.escalated, 0)
    assert.equal(f.graph.transitions.length, 1)
    assert.equal(f.attempt().revision, 9)
  } finally {
    f.close()
  }
})

test('T08-C: a waiting attempt still charges activeAttempt and no pool slot while it waits', async () => {
  const f = await fixture()
  try {
    const policy = core.resolveSchedulerPolicy()
    // The durable reservation the application derives from the attempt row (D-24):
    // a waiting attempt is `waiting-human`, whatever the in-memory ids say.
    const occupancy = core.countSchedulerOccupancy([], policy, [{
      attemptId: 'A-wait',
      agentId: 'agent-1',
      pool: 'workers',
      roleId: 'backend-developer',
      workspaceId: 'W-1',
      resource: 'waiting-human',
    }])
    assert.equal(occupancy.activeAttempts, 1, 'the task stays owned')
    assert.deepEqual(occupancy.pools, {}, 'and the pool slot is free for other tasks')
    assert.equal(occupancy.llmCalls, 0)
  } finally {
    f.close()
  }
})

test('T08-C: the answer continuation a delivery asks for moves the attempt running before it observes it', async () => {
  const f = await fixture()
  try {
    // The pure resume guard refuses while the delivery has not answered it.
    const wait = f.wait()
    const decision = { ...expiredDecision(), state: 'answered', revision: 3, answer: { choice: 'approve' } }
    const attempt = f.attempt()
    assert.equal(
      core.attemptResumeRefusal({
        attempt: {
          id: attempt.attempt_id,
          taskId: attempt.task_id,
          workspaceId: attempt.workspace_id,
          agentId: attempt.agent_id,
          state: attempt.state,
          revision: attempt.revision,
          fence: attempt.fence,
          controllerEpoch: attempt.controller_epoch,
          leaseExpiresAt: attempt.lease_expires_at,
          operationId: attempt.operation_id,
          createdAt: attempt.created_at,
        },
        wait,
        decision,
        decisionRevision: 3,
      }),
      undefined,
      'an open wait on an answered decision is resumable, which is exactly what the delivery seam asks',
    )

    // The seam writes the transition before it starts the observer: after the wait
    // store's own resume, the attempt is `running` and the saga can settle it, so
    // no observer is ever started against a `waiting-human` attempt.
    const resumed = f.waits.resumeFromHuman({
      attemptId: 'A-wait',
      authority: { attemptId: 'A-wait', expectedRevision: 8, controllerEpoch: 2, expectedFence: 3, at: 11_000 },
      decisionRevision: 3,
      meta: meta('op-resume'),
    })
    assert.equal(resumed.ok, true, resumed.ok ? '' : resumed.error.message)
    assert.equal(resumed.value, 'resumed')
    assert.equal(f.attempt().state, 'running')
    assert.equal(f.wait().state, 'resumed')
    // A settlement of a `waiting-human` attempt is refused by the saga; the same
    // settlement of the now-running attempt is the normal continuation path.
    const settled = await f.saga.settle({
      authority: { attemptId: 'A-wait', expectedRevision: 9, controllerEpoch: 2, expectedFence: 3, at: 12_000 },
      to: 'completed',
      meta: meta('op-settle'),
    })
    assert.equal(settled.ok, true, settled.ok ? '' : `${settled.error.code}: ${settled.error.message}`)
    assert.equal(f.attempt().state, 'completed', 'the continued turn settles through the worker\'s own path')
  } finally {
    f.close()
  }
})

// ---------------------------------------------------------------------------
// T08-C review findings: durable recovery from a crash, retry-safe chain, and
// the withdrawal path that closes a wait its attempt no longer needs
// ---------------------------------------------------------------------------

/** A decision reader answering one fixed decision (the durable read a recovery pass makes). */
function staleExpiredReader(decision) {
  return { getDecision: decisionId => (decisionId === decision.decisionId ? decision : undefined) }
}

test('T08-C: a crash between the decision expiry and the wait close is recovered from the durable wait', async () => {
  const expired = expiredDecision()
  // The tick that expired the decision is gone; the next pass gets no list — only
  // the open wait and its durable question, which is exactly the crash shape.
  const f = await fixture({ decisions: staleExpiredReader(expired) })
  try {
    const pass = await f.humanWait.reconcile(meta('human-wait:recover-expiry'))
    assert.equal(pass.closed, 1, 'the recovered wait was closed')
    assert.equal(pass.settled, 1, 'the attempt was settled through the saga')
    assert.equal(pass.escalated, 1, 'and the task was moved')
    assert.deepEqual(pass.records.map(record => record.outcome), ['timed-out'])

    assert.equal(f.wait().state, 'timed-out')
    assert.equal(f.wait().closeReason, 'human-gate-deadline-exceeded')
    assert.equal(f.attempt().state, 'timed-out')
    assert.equal(f.attempt().settled_at, f.clock.now())
    assert.deepEqual(f.graph.transitions, [{ id: 'T-1', to: 'needs-attention', expectedRevision: 1 }])

    // Idempotent: the next tick finds no open wait and moves nothing.
    const again = await f.humanWait.reconcile(meta('human-wait:recover-expiry-2'))
    assert.equal(again.closed, 0)
    assert.equal(again.settled, 0)
    assert.equal(again.escalated, 0)
    assert.equal(f.graph.transitions.length, 1)
  } finally {
    f.close()
  }
})

test('T08-C: a refused task move leaves the wait open and the next pass finishes the chain', async () => {
  const expired = expiredDecision()
  const f = await fixture({ decisions: staleExpiredReader(expired), failFirstTaskMove: true })
  try {
    const first = await f.humanWait.reconcile(meta('human-wait:retry-1'))
    assert.equal(first.settled, 1, 'the attempt is settled by the durable first step')
    assert.equal(first.escalated, 0, 'the task move was refused this pass')
    assert.equal(first.closed, 0, 'so the wait must stay open for the retry')
    assert.equal(f.wait().state, 'open')
    assert.equal(f.attempt().state, 'timed-out')
    assert.ok(first.records.some(record => record.outcome === 'refused' && /task-move-refused/.test(record.reason)))

    const second = await f.humanWait.reconcile(meta('human-wait:retry-2'))
    assert.equal(second.settled, 0, 'the settlement is not repeated: its replay answers the pass')
    assert.equal(second.escalated, 1)
    assert.equal(second.closed, 1)
    assert.equal(f.wait().state, 'timed-out')
    assert.deepEqual(f.graph.transitions, [{ id: 'T-1', to: 'needs-attention', expectedRevision: 1 }])
  } finally {
    f.close()
  }
})

test('T08-C: a wait whose attempt an operator settled is closed as cancelled, not left open forever', async () => {
  const f = await fixture()
  try {
    // The stop engine's job, simulated at its durable effect: the attempt is
    // settled `cancelled` while its wait row is still open (the P2 crash window).
    const settled = await f.saga.settle({
      authority: { attemptId: 'A-wait', expectedRevision: 8, controllerEpoch: 2, expectedFence: 3, at: 11_000 },
      to: 'cancelled',
      meta: meta('op-stop-settle'),
    })
    assert.equal(settled.ok, true, settled.ok ? '' : `${settled.error.code}: ${settled.error.message}`)
    assert.equal(f.attempt().state, 'cancelled')
    assert.equal(f.wait().state, 'open', 'the crash left the wait row behind')

    const pass = await f.humanWait.reconcile(meta('human-wait:operator-stop'))
    assert.equal(pass.closed, 1)
    assert.equal(pass.settled, 0, 'the attempt was already terminal: nothing to settle')
    assert.deepEqual(pass.records.map(record => record.outcome), ['cancelled'])
    assert.equal(f.wait().state, 'cancelled', 'the contract\'s cancelled wait state is reachable')
    assert.equal(f.wait().closeReason, 'attempt-ended')
    // A withdrawn wait does not move the task: the stop engine owns that move.
    assert.deepEqual(f.graph.transitions, [])
  } finally {
    f.close()
  }
})

// ---------------------------------------------------------------------------
// Full T09: the wait continuation revalidates the durable work-type plan while
// the attempt is still `waiting-human` (ADR028; plan 28 §B4)
// ---------------------------------------------------------------------------

/** Insert one `waiting-human` attempt row for the continuation tests. */
function insertWaitingAttempt(store, { attemptId = 'A-wait', taskId = 'T-1', revision = 7, fence = 3, epoch = 2 } = {}) {
  store.transaction(tx => tx.run(
    `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
       lease_expires_at, operation_id, created_at, settled_at)
     VALUES (?, ?, 'W-1', 'agent-1', 'waiting-human', ?, ?, ?, 2_000, 'op-attempt', 1_000, NULL)`,
    attemptId, taskId, revision, fence, epoch,
  ))
}

/** A wait store whose one wait is open and resumable, recording the resume call. */
function continuationWaitStore({ attemptId = 'A-wait', sequence } = {}) {
  const calls = []
  const wait = {
    attemptId,
    taskId: 'T-1',
    workspaceId: 'W-1',
    decisionId: 'D-1',
    sessionId: 'session-wait-1',
    state: 'open',
  }
  return {
    calls,
    wait,
    waitOf: id => (id === attemptId ? { ...wait } : undefined),
    resumeFromHuman: ({ attemptId: resumedId, decisionRevision, meta: callMeta }) => {
      calls.push({ attemptId: resumedId, decisionRevision })
      sequence?.push('resumeFromHuman')
      wait.state = 'resumed'
      return core.ok('resumed', callMeta)
    },
  }
}

/** A decision reader answering one answered decision bound to the attempt. */
function answeredDecisionReader() {
  const decision = {
    decisionId: 'D-1',
    state: 'answered',
    revision: 1,
    bindings: { taskId: 'T-1', attemptId: 'A-wait' },
  }
  return { getDecision: id => (id === decision.decisionId ? { ...decision } : undefined) }
}

/** The delivery request the continuation is asked to resume. */
function continuationRequest(overrides = {}) {
  return {
    attemptId: 'A-wait',
    sessionId: 'session-wait-1',
    decisionId: 'D-1',
    decisionRevision: 1,
    taskId: 'T-1',
    deliveryKey: 'delivery-1',
    ...overrides,
  }
}

/** A stub launch surface recording the plan gate and the observer start. */
function stubContinuationLaunch(sequence) {
  return {
    async revalidateWorkType(attemptId) {
      sequence.push(`revalidate:${attemptId}`)
      return core.ok(
        Object.freeze({ attemptId, taskId: 'T-1', workType: 'code', plan: contracts.resolveWorkTypePlan('code') }),
        meta('op-revalidate'),
      )
    },
    async resumeWaiting(request) {
      sequence.push(`resumeWaiting:${request.attemptId}`)
      return core.ok({ attemptId: request.attemptId, taskId: 'T-1', at: 1_000, outcome: 'launched' }, meta('op-observe'))
    },
  }
}

/** A real launch surface over the fixture store and a one-task graph. */
function realContinuationLaunch(store, clock, task = {}) {
  const observed = {
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'Task 1',
    description: 'Do the work',
    state: 'executing',
    revision: 2,
    dependsOn: [],
    ...task,
  }
  return controller.createAttemptLaunch({
    worker: () => undefined,
    store: () => store,
    graph: { async get() { return { ...observed } } },
    agents: async () => [],
    admitting: () => true,
    bindings: () => undefined,
    leaseMs: 60_000,
    clock,
  })
}

/** The continuation over one store, wait store, decision reader and launch surface. */
async function continuationFixture(options = {}) {
  const clock = manualClock(10_000)
  const state = await openState(tempDir())
  insertWaitingAttempt(state.store)
  const sequence = []
  const waits = options.waits ?? continuationWaitStore({ sequence })
  const launch = options.launch === undefined
    ? stubContinuationLaunch(sequence)
    : options.launch(state.store, clock)
  const continuation = controller.createWaitContinuation({
    store: () => state.store,
    waits: () => waits,
    decisions: () => answeredDecisionReader(),
    launch: () => launch,
    clock,
  })
  return { clock, state, waits, sequence, continuation, close: () => state.close() }
}

test('T09: the wait continuation revalidates the durable plan before it moves the attempt', async () => {
  const f = await continuationFixture()
  try {
    const resumed = await f.continuation.resume(continuationRequest())
    assert.equal(resumed.ok, true, resumed.ok ? '' : `${resumed.error.code}: ${resumed.error.message}`)
    // The primary check runs before `resumeFromHuman` and before the observer: a
    // plan mismatch must leave the attempt `waiting-human` and the wait `open`.
    assert.deepEqual(f.sequence, ['revalidate:A-wait', 'resumeFromHuman', 'resumeWaiting:A-wait'])
    assert.equal(f.waits.calls.length, 1)
    assert.equal(f.waits.wait.state, 'resumed', 'the wait store moved it only after the plan passed')
  } finally {
    f.close()
  }
})

test('T09: a plan mismatch leaves the attempt waiting-human, the wait open, and resumes nothing', async () => {
  // The attempt recorded the `code` plan (no work type was readable at claim time);
  // the task now declares `research` — the mismatch the revalidation exists for.
  const f = await continuationFixture({
    launch: (store, clock) => realContinuationLaunch(store, clock, { workType: 'research' }),
  })
  try {
    const refused = await f.continuation.resume(continuationRequest())
    assert.equal(refused.ok, false, 'the continuation must not resume under a changed plan')
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    // The primary check's placement is the point: `resumeFromHuman` never ran, so
    // the attempt is still `waiting-human`, the wait is still `open`, and the
    // delivery pass will record the answer as `unknown` through its existing path.
    assert.equal(f.waits.calls.length, 0, 'the wait was not resumed')
    assert.equal(f.waits.wait.state, 'open', 'the wait row stays open')
    const attempt = f.state.store.transaction(tx => execution.readAttempt(tx, 'A-wait'))
    assert.equal(attempt.state, 'waiting-human', 'the attempt was not moved')
    assert.equal(attempt.revision, 7, 'and was not written')
    assert.equal(attempt.settledAt, undefined, 'the refusal never settles the attempt')
  } finally {
    f.close()
  }
})

test('T09: a launch surface that cannot revalidate refuses the continuation instead of resuming blind', async () => {
  // A surface that throws is a broken composition, not a reason to move a person's
  // answered attempt: the continuation answers `ADAPTER_UNAVAILABLE` and touches
  // nothing.
  const throwing = await continuationFixture({
    launch: () => ({ async revalidateWorkType() { throw new Error('the plan reader is gone') } }),
  })
  try {
    const refused = await throwing.continuation.resume(continuationRequest())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(throwing.waits.calls.length, 0, 'the wait was not resumed')
  } finally {
    throwing.close()
  }

  // A surface that predates the check (no method at all) must not silently skip it
  // either: the TypeError is the same refusal.
  const bare = await continuationFixture({ launch: () => ({}) })
  try {
    const refused = await bare.continuation.resume(continuationRequest())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(bare.waits.calls.length, 0)
  } finally {
    bare.close()
  }
})
