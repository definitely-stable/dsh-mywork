/**
 * The integration continuation (`T05-D2a`, WP2): the reconciliation pass that
 * turns an approved review into exactly one integration operation and keeps an
 * admitted operation from being stranded by a crash or a human wait.
 *
 * What this suite holds:
 *
 * - `ReviewQueue.approvedReviews` is the durable source: only `approved` rows,
 *   oldest first, workspace-filterable, every binding the integrator needs;
 * - one pass **resumes** every open integration operation before it starts
 *   anything, and a start is guarded by the deterministic operation id — so a
 *   human sees exactly one decision request and a repeat replays the same
 *   operation instead of starting a second one;
 * - a start is bounded by `maxStartsPerPass` and happens only while admission is
 *   open; under a hold the resume half still runs;
 * - a typed refusal, a missing seam, a dead store or a throw is recorded as an
 *   outcome of the pass, never thrown at the tick.
 *
 * The store is a real MyWork database; the graph, the review queue and the
 * integration composition are injected, so the pass is tested against the states
 * it acts on rather than through Git and sessions.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { core, execution } from './lib/fixtures.mjs'
import { controller, manualClock, memoryGraph, openState, task, tempDir } from './lib/board-state.mjs'

const WORKSPACE = 'W-1'
const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const DIFF = 'c'.repeat(64)

/** Operation identity of one call. */
function meta(operationId, correlationId = 'corr') {
  return { operationId, correlationId }
}

/** An approved review claim, as the queue holds it. */
function claim(reviewId, overrides = {}) {
  const index = Number(reviewId.replace(/\D/g, '')) || 1
  return {
    reviewId,
    attemptId: `A-${index}`,
    taskId: 'T-1',
    workspaceId: WORKSPACE,
    workerAgentId: 'agent-worker',
    headSha: HEAD,
    diffHash: DIFF,
    state: 'approved',
    revision: 4,
    requestedAt: 1_000 + index,
    updatedAt: 1_000 + index,
    ...overrides,
  }
}

/** One integration ledger row, as the integrator writes it on admission. */
function operationRecord(overrides = {}) {
  return {
    operationId: `integrate-${'1'.repeat(32)}`,
    taskId: 'T-1',
    attemptId: 'A-1',
    workspaceId: WORKSPACE,
    state: 'landing',
    strategy: 'merge-no-ff',
    baseSha: BASE,
    approvedHeadSha: HEAD,
    approvedDiffHash: DIFF,
    landedHeadSha: null,
    commitSha: null,
    graphRevision: null,
    gates: null,
    refusal: null,
    attentionReason: null,
    attentionMarker: null,
    decisionMarker: null,
    createdAt: 10_000,
    updatedAt: 10_000,
    ...overrides,
  }
}

/** The outcome the fake integrator answers a call with. */
function outcome(record, approvalState) {
  return {
    operationId: record.operationId,
    taskId: record.taskId,
    attemptId: record.attemptId,
    workspaceId: WORKSPACE,
    state: 'landing',
    strategy: 'merge-no-ff',
    baseSha: BASE,
    approvedHeadSha: HEAD,
    approvedDiffHash: DIFF,
    landedHeadSha: null,
    commitSha: null,
    graphRevision: null,
    gates: [],
    escalation: null,
    approval: { decisionId: `gate-${'0'.repeat(32)}`, state: approvalState },
    at: 10_000,
  }
}

/**
 * A fake integration composition.
 *
 * It models the one fact the continuation relies on beyond the call's answer: the
 * ledgers it writes. `ledger` seeds rows the pass must resume; `answer` decides
 * what each call returns; every call is recorded with the operation id it carried
 * so a test can assert "the same operation, not a second one".
 */
function fakeIntegration(options = {}) {
  const calls = []
  const operations = new Map(options.ledger ?? [])
  return {
    calls,
    operations,
    operation(operationId) {
      return operations.get(operationId)
    },
    async integrate(command) {
      calls.push(command)
      const operationId = command.meta?.operationId
      const known = operations.get(operationId)
      if (known === undefined && options.writeLedger !== false) {
        const record = operationRecord({
          operationId,
          attemptId: command.attemptId,
          taskId: options.taskId ?? 'T-1',
          createdAt: 10_000,
          updatedAt: 10_000,
        })
        if (options.store !== undefined) {
          options.store.transaction(tx => execution.insertIntegrationOperation(tx, record))
        }
        operations.set(operationId, record)
      }
      if (typeof options.answer === 'function') return options.answer(command, operations.get(operationId))
      const record = operations.get(operationId)
      return core.ok(outcome(record, options.approvalState ?? 'pending'), command.meta)
    },
  }
}

/** A fake review queue carrying the claims a pass may start. */
function fakeQueue(claims) {
  const calls = []
  return {
    calls,
    approvedReviews(workspaceId) {
      calls.push(workspaceId)
      return claims
    },
  }
}

/** One harness: a real database, a fake graph, queue and integration. */
async function harness(options = {}) {
  const state = await openState(tempDir())
  const clock = manualClock(10_000)
  const reviews = options.claims ?? [claim('R-1')]
  const graph = options.graph ?? memoryGraph([task('T-1', options.taskState ?? 'approved')])
  // Open operations the pass must find in the ledger: seeded into the real store
  // and into the fake's own book, so the resume half reads durable state and the
  // start half sees the same rows.
  const ledger = options.ledger ?? []
  for (const [, record] of ledger) {
    state.store.transaction(tx => execution.insertIntegrationOperation(tx, record))
  }
  const integration = options.integration ?? fakeIntegration({ store: state.store, ledger, ...(options.integrationOptions ?? {}) })
  const queue = options.queue ?? fakeQueue(reviews)
  const continuation = controller.createIntegrationContinuation({
    store: () => (options.storeClosed === true ? undefined : state.store),
    graph,
    queue: () => (options.queueClosed === true ? undefined : queue),
    integration: () => (options.integrationClosed === true ? undefined : integration),
    clock,
    controllerEpoch: options.controllerEpoch ?? (() => 3),
    ...(options.maxStartsPerPass === undefined ? {} : { maxStartsPerPass: options.maxStartsPerPass }),
    ...(options.diagnostics === true ? { diagnostics: true } : {}),
  })
  return { state, clock, graph, integration, queue, continuation, reviews, close: () => state.close() }
}

/** The value of a successful result. */
function value(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

test('continuation requires ownership and refuses a pass whose epoch changed during graph reads', async () => {
  let epoch = 3
  const h = await harness({ controllerEpoch: () => epoch })
  try {
    const get = h.graph.get.bind(h.graph)
    h.graph.get = async id => { const task = await get(id); epoch = 4; return task }
    const pass = await h.continuation.reconcile()
    assert.equal(pass.started, 0)
    assert.equal(pass.records[0].code, 'LEASE_LOST')
    assert.equal(h.integration.calls.length, 0)
    epoch = undefined
    const lost = await h.continuation.reconcile({ admitting: false })
    assert.equal(lost.records[0].code, 'LEASE_LOST')
    assert.equal(h.integration.calls.length, 0)
  } finally { h.close() }
})

test('continuation carries its lease epoch while admission is held', async () => {
  const operationId = controller.integrationOperationId('R-1')
  const h = await harness({ ledger: [[operationId, operationRecord({ operationId })]] })
  try {
    const pass = await h.continuation.reconcile({ admitting: false })
    assert.equal(pass.resumed, 1)
    assert.equal(h.integration.calls[0].meta.controllerEpoch, 3)
  } finally { h.close() }
})

test('T05-D2a: the operation id is deterministic from the review and fits the id budget', () => {
  const id = controller.integrationOperationId('R-1')
  assert.match(id, /^integrate-[0-9a-f]{32}$/)
  assert.equal(id, controller.integrationOperationId('R-1'))
  assert.notEqual(id, controller.integrationOperationId('R-2'))
  assert.ok(id.length <= 64)
  assert.equal(controller.INTEGRATION_OPERATION_PREFIX, 'integrate-')
  assert.equal(controller.DEFAULT_MAX_INTEGRATION_STARTS_PER_PASS, 8)
})

test('T05-D2a: one approved review starts exactly one integration, and a repeat resumes it', async () => {
  const h = await harness()
  try {
    const first = await h.continuation.reconcile({ admitting: true })
    assert.equal(first.started, 1)
    assert.equal(first.resumed, 0)
    assert.equal(first.waiting, 1, 'a fresh gate is waiting, not integrated')
    assert.equal(first.records.length, 1)
    assert.equal(first.records[0].outcome, 'waiting')
    assert.equal(first.records[0].reviewId, 'R-1')
    assert.equal(h.integration.calls.length, 1)

    const operationId = controller.integrationOperationId('R-1')
    assert.equal(h.integration.calls[0].meta.operationId, operationId)
    assert.equal(h.integration.calls[0].attemptId, 'A-1')
    assert.equal(h.integration.calls[0].expectedRevision, 1)

    // The second pass finds the open operation and resumes it — the same id, no
    // second start, no second decision.
    const second = await h.continuation.reconcile({ admitting: true })
    assert.equal(second.started, 0)
    assert.equal(second.resumed, 1)
    assert.equal(second.waiting, 1)
    assert.equal(h.integration.calls.length, 2)
    assert.equal(h.integration.calls[1].meta.operationId, operationId)
    assert.equal(h.integration.operations.size, 1, 'one operation, however many passes')

    // The operator sees the accumulated answer, not only the last pass.
    const stats = h.continuation.stats()
    assert.equal(stats.started, 1)
    assert.equal(stats.resumed, 1)
    assert.equal(stats.waiting, 2)
    assert.equal(h.continuation.entries().length, 2)
  } finally {
    h.close()
  }
})

test('T05-D2a: starts are bounded per pass, and the bound is what stops a herd', async () => {
  const claims = Array.from({ length: 12 }, (_, index) => claim(`R-${index + 1}`))
  const h = await harness({ claims })
  try {
    const pass = await h.continuation.reconcile()
    assert.equal(pass.started, 8, 'the default bound')
    assert.equal(pass.records.length, 8)
    assert.equal(h.integration.calls.length, 8)
  } finally {
    h.close()
  }

  const wide = await harness({ claims, maxStartsPerPass: 3 })
  try {
    const pass = await wide.continuation.reconcile()
    assert.equal(pass.started, 3)
    assert.equal(wide.integration.calls.length, 3)
  } finally {
    wide.close()
  }

  // The bound is validated where it is wired, not silently ignored.
  assert.throws(
    () => controller.createIntegrationContinuation({
      store: () => undefined,
      graph: memoryGraph([]),
      queue: () => undefined,
      integration: () => undefined,
      clock: manualClock(),
      maxStartsPerPass: 0,
    }),
    TypeError,
  )
})

test('T05-D2a: an admission hold stops starts but still resumes open operations', async () => {
  const operationId = controller.integrationOperationId('R-1')
  const ledger = [[operationId, operationRecord({ operationId })]]
  const h = await harness({ ledger })
  try {
    const pass = await h.continuation.reconcile({ admitting: false })
    assert.equal(pass.started, 0, 'nothing new is admitted under a hold')
    assert.equal(pass.resumed, 1)
    assert.equal(pass.waiting, 1)
    assert.equal(h.integration.calls.length, 1)
    assert.equal(h.integration.calls[0].meta.operationId, operationId)
  } finally {
    h.close()
  }
})

test('T09-D: a continuation pass reports a non-Git work-acceptance wait as waiting and keeps the row open', async () => {
  // Full T09/D-review F4(c): the non-Git acceptance wait is a successful
  // non-terminal outcome, and the continuation pass must report it as `waiting`
  // (not `resumed`/`integrated`) so an operator sees the open question. Without this
  // test the branch in `run()` could be removed and the suite would stay green.
  const operationId = 'integrate-nongit-acceptance'
  const record = operationRecord({
    operationId,
    state: 'landed',
    strategy: 'artifact-publish',
    baseSha: null,
    approvedHeadSha: null,
    approvedDiffHash: null,
  })
  const calls = []
  const integration = {
    calls,
    operation: id => (id === operationId ? record : undefined),
    async integrate(command) {
      calls.push(command)
      return core.ok(Object.freeze({
        operationId,
        taskId: 'T-1',
        attemptId: 'A-1',
        workspaceId: WORKSPACE,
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
        acceptance: Object.freeze({ decisionId: 'accept-1', state: 'pending' }),
        at: 10_000,
      }), command.meta)
    },
  }
  const h = await harness({ ledger: [[operationId, record]], integration, taskState: 'integrating' })
  try {
    const pass = await h.continuation.reconcile({ admitting: false })
    assert.equal(pass.resumed, 1, 'the open non-Git row is resumed by the same pass')
    assert.equal(pass.waiting, 1, 'a pending acceptance is a wait, not an integration')
    assert.equal(pass.integrated, 0)
    const waiting = pass.records.find(entry => entry.outcome === 'waiting')
    assert.notEqual(waiting, undefined)
    assert.equal(waiting.reason, 'waiting for work acceptance "accept-1"')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].meta.operationId, operationId)
    // The row is still open at the durable step, so the next pass resumes it again.
    assert.equal(h.state.store.read(reader => execution.readIntegrationOperation(reader, operationId)).state, 'landed')
  } finally {
    h.close()
  }
})

test('T05-D2a: a settled operation is never resumed and never started twice', async () => {
  const operationId = controller.integrationOperationId('R-1')
  const settled = operationRecord({ operationId, state: 'done', landedHeadSha: 'd'.repeat(40) })
  const ledger = [[operationId, settled]]
  const h = await harness({ ledger })
  try {
    const pass = await h.continuation.reconcile()
    assert.equal(pass.resumed, 0, 'a terminal operation is not in the open set')
    assert.equal(pass.started, 0, 'its review is not started again')
    assert.equal(h.integration.calls.length, 0)
  } finally {
    h.close()
  }
})

test('T05-D2a: a typed refusal is recorded, never thrown at the tick', async () => {
  const h = await harness({
    integrationOptions: {
      answer: (command) => core.fail(new core.MyWorkError('TASK_CONFLICT', 'the review is not current'), command.meta),
    },
  })
  try {
    const pass = await h.continuation.reconcile()
    assert.equal(pass.refused, 1)
    assert.equal(pass.records[0].outcome, 'refused')
    assert.equal(pass.records[0].code, 'TASK_CONFLICT')
  } finally {
    h.close()
  }

  const deferred = await harness({
    integrationOptions: {
      answer: (command) => core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the gate port is not composed', {
        details: { integrationSeam: 'gates' },
      }), command.meta),
    },
  })
  try {
    const pass = await deferred.continuation.reconcile()
    assert.equal(pass.deferred, 1)
    assert.equal(pass.records[0].code, 'ADAPTER_UNAVAILABLE')
  } finally {
    deferred.close()
  }

  // A throw from a port outside its contract is one failed record, not a failed tick.
  const thrown = await harness({
    integrationOptions: {
      answer: () => {
        throw new Error('the port exploded')
      },
    },
  })
  try {
    const pass = await thrown.continuation.reconcile()
    assert.equal(pass.failed, 1)
    assert.equal(pass.records[0].code, 'CONTINUATION_FAILED')
  } finally {
    thrown.close()
  }
})

test('T05-D2a: an uncomposed seam is reported by code instead of throwing', async () => {
  const integration = await harness({ integrationClosed: true })
  try {
    const pass = await integration.continuation.reconcile()
    assert.equal(pass.deferred, 1)
    assert.equal(pass.records[0].code, 'INTEGRATION_UNAVAILABLE')
    assert.equal(pass.records[0].operationId, '')
  } finally {
    integration.close()
  }

  const store = await harness({ storeClosed: true })
  try {
    const pass = await store.continuation.reconcile()
    assert.equal(pass.deferred, 1)
    assert.equal(pass.records[0].code, 'STORE_UNAVAILABLE')
  } finally {
    store.close()
  }

  const queue = await harness({ queueClosed: true })
  try {
    const pass = await queue.continuation.reconcile()
    assert.equal(pass.deferred, 1)
    assert.equal(pass.records[0].code, 'QUEUE_UNAVAILABLE')
  } finally {
    queue.close()
  }
})

test('T05-D2a: a review whose task is not approved is not started', async () => {
  const h = await harness({ taskState: 'integrating' })
  try {
    const pass = await h.continuation.reconcile()
    assert.equal(pass.started, 0)
    assert.equal(h.integration.calls.length, 0)
  } finally {
    h.close()
  }
})

test('T05-D2a: approvedReviews is the durable source — approved only, oldest first, workspace-filtered', async () => {
  const state = await openState(tempDir())
  try {
    const migration = state.migrations.find(entry => entry.name === execution.REVIEW_CLAIM_SCHEMA_NAME)
    assert.ok(migration !== undefined, 'the review-claim migration is in the journal')
    const graph = memoryGraph([])
    const clock = manualClock()
    const queue = execution.createReviewQueue({ store: state.store, graph, clock, migration })

    /** Insert one claim row, as the queue's own write path would. */
    const insert = (entry) => state.store.transaction(tx => tx.run(
      `INSERT INTO ${execution.REVIEW_CLAIM_TABLE}
         (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash,
          state, revision, reviewer_id, evidence, verdict, approval, escalation, handoff,
          requested_at, settled_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      entry.reviewId,
      entry.attemptId,
      entry.taskId,
      entry.workspaceId,
      entry.workerAgentId,
      entry.headSha,
      entry.diffHash,
      entry.state,
      entry.revision,
      entry.requestedAt,
      entry.settledAt ?? null,
      entry.updatedAt,
    ))

    insert(claim('R-new', { requestedAt: 300, updatedAt: 300, attemptId: 'A-new', headSha: 'e'.repeat(40) }))
    insert(claim('R-old', { requestedAt: 100, updatedAt: 100, attemptId: 'A-old', headSha: 'f'.repeat(40) }))
    insert(claim('R-queued', { requestedAt: 50, updatedAt: 50, state: 'queued', attemptId: 'A-queued', headSha: '1'.repeat(40) }))
    insert(claim('R-evidence', { requestedAt: 40, updatedAt: 40, state: 'needs-evidence', attemptId: 'A-evidence', headSha: '2'.repeat(40) }))
    insert(claim('R-other', {
      requestedAt: 20,
      updatedAt: 20,
      workspaceId: 'W-2',
      taskId: 'T-2',
      attemptId: 'A-other',
      headSha: '3'.repeat(40),
    }))

    const all = queue.approvedReviews()
    assert.deepEqual(all.map(entry => entry.reviewId), ['R-other', 'R-old', 'R-new'])
    for (const entry of all) assert.equal(entry.state, 'approved')
    const oldest = all[1]
    assert.equal(oldest.attemptId, 'A-old')
    assert.equal(oldest.taskId, 'T-1')
    assert.equal(oldest.workspaceId, WORKSPACE)
    assert.equal(oldest.headSha, 'f'.repeat(40))
    assert.equal(oldest.diffHash, DIFF)
    assert.ok(Object.isFrozen(all))

    const mine = queue.approvedReviews(WORKSPACE)
    assert.deepEqual(mine.map(entry => entry.reviewId), ['R-old', 'R-new'])
    assert.deepEqual(queue.approvedReviews('W-2').map(entry => entry.reviewId), ['R-other'])
  } finally {
    state.close()
  }
})

test('T05-D2a: overlapping reconciles share one single-flight pass', async () => {
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const h = await harness({
    integrationOptions: {
      answer: async (command, record) => {
        await gate
        return core.ok(outcome(record, 'pending'), command.meta)
      },
    },
  })
  try {
    // The first pass is in flight when the second call arrives — exactly what the
    // safety tick, activation and resumeAdmission can do to each other.
    const first = h.continuation.reconcile()
    const second = h.continuation.reconcile()
    assert.equal(first, second, 'a call made mid-pass is answered with the running pass')
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(a, b, 'both callers observe the same pass')
    assert.equal(a.started, 1)
    assert.equal(a.waiting, 1)
    assert.equal(h.integration.calls.length, 1, 'one integration call, not two')
    assert.equal(h.integration.operations.size, 1, 'one operation, not two')
    assert.equal(h.continuation.stats().started, 1)

    // The guard is released when the pass settles: the next pass runs normally.
    const third = await h.continuation.reconcile()
    assert.notEqual(third, a)
    assert.equal(third.started, 0)
    assert.equal(third.resumed, 1)
    assert.equal(h.integration.calls.length, 2)
    assert.equal(h.continuation.stats().started, 1)
    assert.equal(h.continuation.stats().resumed, 1)
  } finally {
    h.close()
  }
})

test('T05-D2a: every outcome is counted once and call counters never double', async () => {
  // The outcome and a call counter share a name for started/resumed: a successful
  // non-terminal call must increment the call counter once, not once per side.
  const scenarios = [
    ['waiting', (command, record) => core.ok(outcome(record, 'pending'), command.meta)],
    ['integrated', (command, record) => core.ok({ ...outcome(record, 'approved'), state: 'done' }, command.meta)],
    ['refused', command => core.fail(new core.MyWorkError('TASK_CONFLICT', 'the integrator refused the work'), command.meta)],
    ['deferred', command => core.fail(
      new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the gate port is not composed', { details: { integrationSeam: 'gates' } }),
      command.meta,
    )],
    ['failed', () => {
      throw new Error('the port exploded')
    }],
    ['started', (command, record) => core.ok({ ...outcome(record, 'approved'), state: 'landed' }, command.meta)],
  ]
  for (const [name, answer] of scenarios) {
    const h = await harness({ integrationOptions: { answer } })
    try {
      const pass = await h.continuation.reconcile()
      assert.equal(pass.started, 1, `${name}: one start call`)
      assert.equal(pass.resumed, 0, `${name}: no resume call`)
      assert.equal(pass.records.length, 1, `${name}: one record`)
      assert.equal(pass.records[0].outcome, name, `${name}: the record names the outcome`)
      if (name !== 'started') assert.equal(pass[name], 1, `${name}: the pass counts the outcome once`)
      const stats = h.continuation.stats()
      assert.equal(stats.started, 1, `${name}: the call counter is not doubled`)
      assert.equal(stats.resumed, 0, `${name}: no resume was counted`)
      if (name !== 'started') assert.equal(stats[name], 1, `${name}: stats count the outcome once`)
    } finally {
      h.close()
    }
  }

  // The same invariant on the resume half: a non-terminal success is one resume
  // call and one record, not two increments of one counter.
  const operationId = controller.integrationOperationId('R-1')
  const h = await harness({
    ledger: [[operationId, operationRecord({ operationId })]],
    integrationOptions: {
      answer: (command, record) => core.ok({ ...outcome(record, 'approved'), state: 'landed' }, command.meta),
    },
  })
  try {
    const pass = await h.continuation.reconcile({ admitting: false })
    assert.equal(pass.resumed, 1)
    assert.equal(pass.started, 0)
    assert.equal(pass.records.length, 1)
    assert.equal(pass.records[0].outcome, 'resumed')
    const stats = h.continuation.stats()
    assert.equal(stats.resumed, 1, 'the resume call counter is not doubled')
    assert.equal(stats.started, 0)
  } finally {
    h.close()
  }
})
