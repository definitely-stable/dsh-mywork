/**
 * The production integration approval carrier (`T05-D2a`, WP2): the
 * `IntegrationApprovalPort` the integrator files and reads its human gate
 * through, over the durable T07-C `HumanDecision` store and a real MyWork
 * database.
 *
 * What this suite holds: the port is a **gate**, not a formality.
 *
 * - the decision it files is deterministic per operation, carries the `release`
 *   gate, the two answers and the reason requirement, and is bound to the task,
 *   the attempt and the approved head;
 * - the request is idempotent per operation — a retry, a lost reply and a racing
 *   writer all answer the same decision id, never a second question;
 * - every state of the answer is mapped: pending, approved, rejected, expired,
 *   cancelled;
 * - consumption verifies the bindings: a foreign workspace/task/attempt is
 *   `CONTRACT_MISMATCH`, a decision bound to another head or another
 *   configuration revision is `STALE_APPROVAL`, and a store that is not open or a
 *   decision that is not there is `ADAPTER_UNAVAILABLE` — fail closed.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { evidence, execution } from './lib/fixtures.mjs'
import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'

const WORKSPACE = 'W-1'
const TASK = 'T-1'
const ATTEMPT = 'A-1'
const HEAD = 'a'.repeat(40)
const OTHER_HEAD = 'f'.repeat(40)
const BASE = 'b'.repeat(40)
const DIFF = 'c'.repeat(64)
const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })

/** Operation identity of one call. */
function operationMeta(operationId = 'op-approval') {
  return { operationId, correlationId: 'corr-approval' }
}

/** The admitted operation the approval is bound to, as the integrator hands it over. */
function operation(overrides = {}) {
  return {
    operationId: `integrate-${'1'.repeat(32)}`,
    taskId: TASK,
    attemptId: ATTEMPT,
    workspaceId: WORKSPACE,
    state: 'landing',
    strategy: 'merge',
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

/** A decision request for the deterministic id of `op`, with overrides. */
function decisionRequest(op, overrides = {}) {
  return {
    decisionId: controller.integrationApprovalDecisionId(op.operationId),
    workspaceId: WORKSPACE,
    gate: 'release',
    question: 'Ship it?',
    choices: ['approve', 'reject'],
    reasonRequired: ['reject'],
    deadlineAt: 10_000 + controller.DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS,
    bindings: { taskId: TASK, attemptId: ATTEMPT, headSha: HEAD },
    ...overrides,
  }
}

/** An answer command for revision 1 at epoch 3. */
function answerCommand(decisionId, overrides = {}) {
  return {
    decisionId,
    workspaceId: WORKSPACE,
    expectedRevision: 1,
    controllerEpoch: 3,
    answer: { choice: 'approve' },
    ...overrides,
  }
}

/**
 * The port over a fresh database, with a store, a clock and an epoch the test
 * moves; the decision store is the T07-C one the answers are written through.
 */
async function harness(options = {}) {
  const state = await openState(tempDir())
  const clock = manualClock(10_000)
  let epoch = 3
  let configRevision = options.configRevision
  const approval = controller.createIntegrationApproval({
    store: options.store ?? (() => state.store),
    clock,
    currentEpoch: () => epoch,
    ...(options.configRevision === undefined
      ? {}
      : { configRevision: () => configRevision }),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  })
  const decisions = controller.createHumanDecisionStore({
    store: state.store,
    clock,
    currentEpoch: () => epoch,
  })
  return {
    state,
    clock,
    approval,
    decisions,
    setConfigRevision(value) {
      configRevision = value
    },
    /** Answer the decision as the server, with the bound head readable. */
    answer(decisionId, overrides = {}) {
      return decisions.decideDecision(
        answerCommand(decisionId, overrides),
        OWNER,
        // One operation per answer, as a real caller issues: the store refuses a
        // second, different answer under an operation id it already used.
        operationMeta(`op-answer:${decisionId.slice(-8)}`),
        { currentHeadSha: HEAD },
      )
    },
    close() {
      state.close()
    },
  }
}

/** The value of a successful result. */
function value(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The error of a refusal, checked against `code`. */
function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got a success`)
  assert.equal(result.error.code, code, result.error.message)
  return result.error
}

test('T05-D2a: the gate is the existing release category with two answers and one required reason', () => {
  assert.equal(controller.DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS, 24 * 60 * 60 * 1000)
  assert.equal(controller.INTEGRATION_APPROVAL_GATE, 'release')
  assert.deepEqual([...controller.INTEGRATION_APPROVAL_CHOICES], ['approve', 'reject'])
  assert.deepEqual([...controller.INTEGRATION_APPROVAL_REASON_REQUIRED], ['reject'])
  assert.ok(controller.INTEGRATION_APPROVAL_DECISION_PREFIX === 'gate-')
  // Deterministic from the operation id alone, inside the 64-char id budget.
  const id = controller.integrationApprovalDecisionId('integrate-abc')
  assert.match(id, /^gate-[0-9a-f]{32}$/)
  assert.equal(id, controller.integrationApprovalDecisionId('integrate-abc'))
  assert.notEqual(id, controller.integrationApprovalDecisionId('integrate-abd'))
  assert.ok(id.length <= 64)
})

test('T05-D2a: request files one durable release decision bound to the operation artifact', async () => {
  const h = await harness()
  try {
    const op = operation()
    const decisionId = value(await h.approval.request(op, operationMeta()))
    assert.equal(decisionId, controller.integrationApprovalDecisionId(op.operationId))

    const stored = h.decisions.getDecision(decisionId)
    assert.equal(stored.state, 'pending')
    assert.equal(stored.gate, 'release')
    assert.deepEqual([...stored.choices], ['approve', 'reject'])
    assert.deepEqual([...stored.reasonRequired], ['reject'])
    assert.equal(stored.deadlineAt, h.clock.now() + controller.DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS)
    assert.equal(stored.bindings.taskId, TASK)
    assert.equal(stored.bindings.attemptId, ATTEMPT)
    assert.equal(stored.bindings.headSha, HEAD)
    assert.equal(stored.bindings.configRevision, undefined)

    // The read answers what the request wrote.
    assert.deepEqual(value(await h.approval.read(op, operationMeta())), { decisionId, state: 'pending' })
  } finally {
    h.close()
  }
})

test('T05-D2a: the request is idempotent per operation — a retry asks the same one question', async () => {
  const h = await harness()
  try {
    const op = operation()
    const first = value(await h.approval.request(op, operationMeta('op-first')))
    // A retry arrives after the clock moved and the operation's marker was lost:
    // it must answer the decision that exists, not file a second one.
    h.clock.advance(60_000)
    const second = value(await h.approval.request(op, operationMeta('op-second')))
    assert.equal(second, first)
    const pending = h.decisions.pendingDecisions({ workspaceId: WORKSPACE })
    assert.equal(pending.length, 1, 'exactly one decision for one operation')
  } finally {
    h.close()
  }
})

test('T05-D2a: the answer is mapped — approve is approved, reject is rejected', async () => {
  const h = await harness()
  try {
    const op = operation()
    const approveId = value(await h.approval.request(op, operationMeta()))
    h.clock.advance(1_000)
    value(h.answer(approveId))
    assert.deepEqual(value(await h.approval.read(op, operationMeta())), { decisionId: approveId, state: 'approved' })

    const rejectOp = operation({ operationId: `integrate-${'2'.repeat(32)}` })
    const rejectId = value(await h.approval.request(rejectOp, operationMeta('op-reject')))
    value(h.answer(rejectId, { answer: { choice: 'reject', reason: 'not reviewed enough' } }))
    assert.deepEqual(value(await h.approval.read(rejectOp, operationMeta())), { decisionId: rejectId, state: 'rejected' })

    // The stored answer is the record the ledger will cite.
    const answered = h.decisions.getDecision(rejectId)
    assert.equal(answered.state, 'answered')
    assert.deepEqual(answered.answer, { choice: 'reject', reason: 'not reviewed enough' })
    assert.deepEqual(answered.answeredBy, OWNER)
  } finally {
    h.close()
  }
})

test('T05-D2a: expiry is reported even before the expiry sweep revises the row', async () => {
  const h = await harness()
  try {
    const op = operation()
    const decisionId = value(await h.approval.request(op, operationMeta()))
    // The next read is past the deadline; the store's own sweep has not run.
    h.clock.advance(controller.DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS)
    assert.deepEqual(value(await h.approval.read(op, operationMeta())), { decisionId, state: 'expired' })
    assert.equal(h.decisions.getDecision(decisionId).state, 'pending', 'the read is evidence, not a write')

    // The sweep then writes the expiry, and a late answer is refused.
    const expired = h.decisions.expireDueDecisions('corr-expire')
    assert.equal(expired.length, 1)
    assert.equal(h.decisions.getDecision(decisionId).state, 'expired')
    refused(h.answer(decisionId), 'GATE_EXPIRED')
    assert.deepEqual(value(await h.approval.read(op, operationMeta())), { decisionId, state: 'expired' })
  } finally {
    h.close()
  }
})

test('T05-D2a: a withdrawn decision is cancelled, and a reported state changes nothing', async () => {
  const h = await harness()
  try {
    const op = operation()
    const decisionId = value(await h.approval.request(op, operationMeta()))
    value(h.decisions.cancelDecision(decisionId, {
      workspaceId: WORKSPACE,
      expectedRevision: 1,
      reason: 'the work it was about stopped',
    }, operationMeta('op-cancel')))
    assert.deepEqual(value(await h.approval.read(op, operationMeta())), { decisionId, state: 'cancelled' })
    // The read is a projection of the record: it never writes the operation's row.
    assert.equal(h.decisions.getDecision(decisionId).state, 'cancelled')
  } finally {
    h.close()
  }
})

test('T05-D2a: an already-filed decision with another head is returned by request and refused by read', async () => {
  const h = await harness()
  try {
    const op = operation()
    const decisionId = controller.integrationApprovalDecisionId(op.operationId)
    // A writer filed this operation's decision bound to a head the operation is
    // not at (a moved attempt, another process, a bug). The request must not file
    // a second question and must not claim the bindings are wrong: the drift is
    // the *read's* answer.
    value(h.decisions.requestDecision(
      decisionRequest(op, { bindings: { taskId: TASK, attemptId: ATTEMPT, headSha: OTHER_HEAD } }),
      operationMeta('op-early'),
    ))
    assert.equal(value(await h.approval.request(op, operationMeta())), decisionId)
    const stale = refused(await h.approval.read(op, operationMeta()), 'STALE_APPROVAL')
    assert.equal(stale.details.reason, 'head-mismatch')
    assert.equal(stale.details.boundHeadSha, OTHER_HEAD)
    assert.equal(stale.details.approvedHeadSha, HEAD)
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2a: a decision bound to a configuration revision the workspace moved past is stale', async () => {
  const h = await harness({ configRevision: 2 })
  try {
    const op = operation()
    const decisionId = value(await h.approval.request(op, operationMeta()))
    assert.equal(h.decisions.getDecision(decisionId).bindings.configRevision, 2)
    assert.deepEqual(value(await h.approval.read(op, operationMeta())), { decisionId, state: 'pending' })

    h.setConfigRevision(3)
    const stale = refused(await h.approval.read(op, operationMeta()), 'STALE_APPROVAL')
    assert.equal(stale.details.reason, 'config-revision-moved')
    assert.equal(stale.details.boundConfigRevision, 2)
    assert.equal(stale.details.currentConfigRevision, 3)

    // A deployment that cannot state its current revision cannot consume a bound
    // gate either: fail closed rather than assume the revision held.
    const forgetful = controller.createIntegrationApproval({
      store: () => h.state.store,
      clock: h.clock,
      currentEpoch: () => 3,
    })
    refused(await forgetful.read(op, operationMeta()), 'STALE_APPROVAL')
  } finally {
    h.close()
  }
})

test('T05-D2a: foreign workspace, task or attempt is a contract mismatch', async () => {
  const h = await harness()
  try {
    const op = operation()
    const decisionId = controller.integrationApprovalDecisionId(op.operationId)
    value(h.decisions.requestDecision(
      decisionRequest(op, {
        workspaceId: 'W-other',
        bindings: { taskId: 'T-other', attemptId: ATTEMPT, headSha: HEAD },
      }),
      operationMeta('op-foreign'),
    ))
    const foreign = refused(await h.approval.read(op, operationMeta()), 'CONTRACT_MISMATCH')
    assert.equal(foreign.details.reason, 'foreign-workspace')
    assert.equal(decisionId, controller.integrationApprovalDecisionId(op.operationId))
  } finally {
    h.close()
  }
})

test('T05-D2a: a store that is not open or a decision that is not there is ADAPTER_UNAVAILABLE', async () => {
  const h = await harness()
  try {
    const closed = controller.createIntegrationApproval({
      store: () => undefined,
      clock: h.clock,
    })
    refused(await closed.request(operation(), operationMeta()), 'ADAPTER_UNAVAILABLE')
    refused(await closed.read(operation(), operationMeta()), 'ADAPTER_UNAVAILABLE')

    // A fresh operation with no decision filed yet cannot be read as anything.
    const missing = refused(await h.approval.read(operation({ operationId: `integrate-${'9'.repeat(32)}` }), operationMeta()), 'ADAPTER_UNAVAILABLE')
    assert.equal(missing.details.reason, 'decision-missing')
  } finally {
    h.close()
  }
})

test('T05-D2a: the port fails where it is wired — a malformed dependency throws, not defers', () => {
  const clock = manualClock()
  assert.throws(() => controller.createIntegrationApproval({}), TypeError)
  assert.throws(() => controller.createIntegrationApproval({ store: () => undefined }), TypeError)
  assert.throws(
    () => controller.createIntegrationApproval({ store: () => undefined, clock, deadlineMs: 0 }),
    TypeError,
  )
  assert.throws(
    () => controller.createIntegrationApproval({ store: () => undefined, clock, decisions: {} }),
    TypeError,
  )
})

/**
 * Insert the attempt row the attention carrier reads the scope from.
 *
 * The carrier asks durable state for the workspace (§52 keeps the boundary in the
 * database, not in a request), so the attempt has to exist exactly as the claim
 * saga would have written it.
 */
function insertAttemptRow(state) {
  state.store.transaction(tx => {
    tx.run(
      `INSERT INTO attempt
         (attempt_id, task_id, workspace_id, agent_id, state, revision, fence,
          controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
       VALUES (?, 'T-1', ?, 'agent-1', 'created', 1, 0, 0, 9999999, 'claim-op', 10000, NULL)`,
      ATTEMPT,
      WORKSPACE,
    )
  })
}

/** The retained attention records: `task.modified` audit entries of the workspace. */
function attentionAudits(state) {
  return state.store.read(reader => evidence.readAuditLog(reader, { workspaceId: WORKSPACE, type: 'task.modified' }))
}

test('T05-D2a: attention records a durable task.modified audit row naming the detail artifact', async () => {
  const h = await harness()
  try {
    insertAttemptRow(h.state)
    const attention = controller.createIntegrationAttention({
      store: () => h.state.store,
      clock: h.clock,
      currentEpoch: () => 3,
    })
    const request = {
      taskId: TASK,
      attemptId: ATTEMPT,
      reason: 'reconciliation-divergence',
      detail: 'the merge conflicts in "src/a.ts"',
      at: h.clock.now(),
    }
    const meta = operationMeta('integrate-op-attention')
    const marker = value(await attention.attention(request, meta))
    assert.match(marker, /^integration-attention-[0-9a-f]{32}$/)

    const audits = attentionAudits(h.state)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].type, 'task.modified')
    assert.equal(audits[0].taskId, TASK)
    assert.equal(audits[0].attemptId, ATTEMPT)
    assert.equal(audits[0].artifactId, marker)
    assert.equal(audits[0].correlationId, meta.correlationId)

    // §8/§34: the prose is in the artifact the audit names, not in the audit row.
    const artifact = h.state.store.read(reader => evidence.findArtifact(reader, marker))
    assert.equal(artifact.metadata.kind, 'gate-decision')
    const document = JSON.parse(new TextDecoder().decode(artifact.bytes))
    assert.equal(document.reason, 'reconciliation-divergence')
    assert.equal(document.detail, 'the merge conflicts in "src/a.ts"')
    assert.equal(document.operationId, meta.operationId)

    // A replay of the same escalation (a new clock reading) returns the marker and
    // appends no second audit row.
    h.clock.advance(60_000)
    assert.equal(value(await attention.attention({ ...request, at: h.clock.now() }, meta)), marker)
    assert.equal(attentionAudits(h.state).length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2a: attention files the conflict question through the same durable decision store', async () => {
  const h = await harness()
  try {
    insertAttemptRow(h.state)
    const attention = controller.createIntegrationAttention({
      store: () => h.state.store,
      clock: h.clock,
      currentEpoch: () => 3,
    })
    const meta = operationMeta('integrate-op-conflict')
    const request = {
      taskId: TASK,
      attemptId: ATTEMPT,
      reason: 'reconciliation-divergence',
      question: 'task "T-1" cannot be integrated automatically: the merge conflicts',
      options: [...execution.INTEGRATION_DECISION_OPTIONS],
      requestedAt: h.clock.now(),
    }
    const marker = value(await attention.decision(request, meta))
    assert.equal(marker, controller.integrationConflictDecisionId(meta.operationId))
    assert.notEqual(marker, controller.integrationApprovalDecisionId(`integrate-${'1'.repeat(32)}`), 'the conflict id is not the approval id')

    const stored = h.decisions.getDecision(marker)
    assert.equal(stored.state, 'pending')
    assert.equal(stored.gate, 'release')
    assert.deepEqual([...stored.choices], [...execution.INTEGRATION_DECISION_OPTIONS])
    assert.deepEqual([...stored.reasonRequired], [])
    assert.equal(stored.bindings.taskId, TASK)
    assert.equal(stored.bindings.attemptId, ATTEMPT)
    assert.equal(stored.bindings.headSha, undefined)
    assert.equal(stored.deadlineAt, request.requestedAt + controller.DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS)

    // Idempotent per operation: a retry answers the same decision, never a second.
    h.clock.advance(5_000)
    assert.equal(value(await attention.decision({ ...request, requestedAt: h.clock.now() }, meta)), marker)
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2a: attention fails closed when the store is not open or the attempt does not exist', async () => {
  const h = await harness()
  try {
    const closed = controller.createIntegrationAttention({ store: () => undefined, clock: h.clock })
    const request = { taskId: TASK, attemptId: ATTEMPT, reason: 'reconciliation-divergence', detail: 'x', at: 1 }
    const unavailable = await closed.attention(request, operationMeta())
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.error.code, 'ADAPTER_UNAVAILABLE')

    const open = controller.createIntegrationAttention({ store: () => h.state.store, clock: h.clock })
    const foreign = await open.attention(request, operationMeta('op-no-attempt'))
    assert.equal(foreign.ok, false)
    assert.equal(foreign.error.code, 'CONTRACT_MISMATCH')
    assert.equal(foreign.error.details.reason, 'attempt-missing')
  } finally {
    h.close()
  }
})

test('T05-D2a: a request is fenced by the controller lease — a non-writer writes nothing', async () => {
  const h = await harness()
  try {
    let epoch
    const fenced = controller.createIntegrationApproval({
      store: () => h.state.store,
      clock: h.clock,
      currentEpoch: () => epoch,
    })
    const op = operation()
    // No controller holds the lease: the request is refused with the T07-C code
    // and the durable state is untouched (no decision row, no audit).
    const refusedRequest = await fenced.request(op, operationMeta('op-fenced'))
    assert.equal(refusedRequest.ok, false)
    assert.equal(refusedRequest.error.code, 'LEASE_LOST')
    assert.equal(refusedRequest.error.details.reason, 'lease-lost')
    assert.equal(h.decisions.getDecision(controller.integrationApprovalDecisionId(op.operationId)), undefined)
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 0)

    // The writer holds the lease: the same request is filed.
    epoch = 2
    assert.equal(
      value(await fenced.request(op, operationMeta('op-fenced'))),
      controller.integrationApprovalDecisionId(op.operationId),
    )
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 1)
  } finally {
    h.close()
  }

  // A deployment that states no epoch (unit or legacy composition) is not gated.
  const legacy = await harness()
  try {
    const unfenced = controller.createIntegrationApproval({ store: () => legacy.state.store, clock: legacy.clock })
    const op = operation()
    assert.equal(value(await unfenced.request(op, operationMeta())), controller.integrationApprovalDecisionId(op.operationId))
  } finally {
    legacy.close()
  }
})

test('T05-D2a: attention and the conflict decision are fenced by the controller lease', async () => {
  const h = await harness()
  try {
    insertAttemptRow(h.state)
    let epoch
    const fenced = controller.createIntegrationAttention({
      store: () => h.state.store,
      clock: h.clock,
      currentEpoch: () => epoch,
    })
    const meta = operationMeta('integrate-op-fenced')
    const attentionRequest = {
      taskId: TASK,
      attemptId: ATTEMPT,
      reason: 'reconciliation-divergence',
      detail: 'needs a person',
      at: h.clock.now(),
    }
    const attention = await fenced.attention(attentionRequest, meta)
    assert.equal(attention.ok, false)
    assert.equal(attention.error.code, 'LEASE_LOST')
    assert.equal(attention.error.details.reason, 'lease-lost')
    assert.equal(attentionAudits(h.state).length, 0, 'no audit row is written by a non-writer')

    const decisionRequest = {
      taskId: TASK,
      attemptId: ATTEMPT,
      reason: 'reconciliation-divergence',
      question: 'task "T-1" cannot be integrated automatically',
      options: [...execution.INTEGRATION_DECISION_OPTIONS],
      requestedAt: h.clock.now(),
    }
    const decision = await fenced.decision(decisionRequest, meta)
    assert.equal(decision.ok, false)
    assert.equal(decision.error.code, 'LEASE_LOST')
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 0, 'no decision row is filed by a non-writer')

    // The writer holds the lease: both writes happen.
    epoch = 2
    const marker = value(await fenced.attention(attentionRequest, meta))
    assert.match(marker, /^integration-attention-[0-9a-f]{32}$/)
    assert.equal(attentionAudits(h.state).length, 1)
    assert.equal(
      value(await fenced.decision(decisionRequest, meta)),
      controller.integrationConflictDecisionId(meta.operationId),
    )
  } finally {
    h.close()
  }
})
