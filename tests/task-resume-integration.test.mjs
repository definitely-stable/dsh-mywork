/**
 * The evidence-bound recovery edge `needs-attention → integrating` (T08-E, plan 24 :410).
 *
 * Two layers are tested here: the pure task state machine (`core`) and, further
 * down the file, the integrator's `resumeIntegration` re-entry (added with the
 * execution slice). The rule the whole slice exists for is one sentence: the
 * edge is listed in the table, but nothing may walk it without naming the
 * settled operation, its base, its approved head and the decision that approved
 * the resume — and nothing may walk it to `done`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts, core, execution, meta, taskFixture } from './lib/fixtures.mjs'
import * as ledger from './lib/integration-ledger.mjs'

/** A task settled in `needs-attention` at a known revision. */
function settled(overrides = {}) {
  return taskFixture({ state: 'needs-attention', revision: 7, ...overrides })
}

/** Valid recovery evidence for {@link settled}. */
const RECOVERY = {
  kind: 'integration-resume',
  operationId: 'resume-integrate-0123456789abcdef0123456789abcdef',
  baseSha: 'a'.repeat(40),
  approvedHeadSha: 'b'.repeat(40),
  decisionId: 'gate-0123456789abcdef0123456789abcdef',
}

/** Operation identity of a resume: revision and lease are both required. */
function resumeMeta(overrides = {}) {
  return meta({ operationId: 'op-resume-1', correlationId: 'corr-resume-1', expectedRevision: 7, controllerEpoch: 3, ...overrides })
}

test('the recovery edge is in the table but unreachable without evidence', () => {
  // The table must list the edge: §3.1's pure rule delegates to it.
  assert.equal(core.canTransitionTask('needs-attention', 'integrating'), true)
  assert.ok(core.allowedTaskTransitions('needs-attention').includes('integrating'))

  // The generic transition refuses the edge exactly as it refuses a bare admission.
  const bare = core.transitionTask(settled(), { to: 'integrating', at: 100 }, resumeMeta())
  assert.equal(bare.ok, false)
  assert.equal(bare.error.code, 'TASK_CONFLICT')
  assert.deepEqual(bare.error.details, {
    taskId: 'T-1',
    from: 'needs-attention',
    to: 'integrating',
    reason: 'recovery-command-required',
  })
  assert.match(bare.error.message, /may only re-enter "integrating" through integration recovery/)

  // A command that names a different recovery kind is not evidence.
  const wrongKind = core.transitionTask(
    settled(),
    { to: 'integrating', recovery: { ...RECOVERY, kind: 'retry' }, at: 100 },
    resumeMeta(),
  )
  assert.equal(wrongKind.ok, false)
  assert.equal(wrongKind.error.details.reason, 'recovery-command-required')
})

test('isIntegrationRecovery accepts only complete, SHA-shaped evidence', () => {
  assert.equal(core.isIntegrationRecovery(RECOVERY), true)

  const bad = [
    undefined,
    null,
    42,
    'integration-resume',
    [],
    { ...RECOVERY, kind: 'integration-resume-retry' },
    { ...RECOVERY, operationId: '' },
    { ...RECOVERY, operationId: '   ' },
    { ...RECOVERY, operationId: 7 },
    { ...RECOVERY, decisionId: undefined },
    { ...RECOVERY, baseSha: undefined },
    { ...RECOVERY, baseSha: 'A'.repeat(40) }, // uppercase is not a SHA this layer accepts
    { ...RECOVERY, baseSha: 'a'.repeat(6) }, // shorter than the Git abbreviation bound
    { ...RECOVERY, baseSha: 'a'.repeat(65) },
    { ...RECOVERY, approvedHeadSha: 'not-a-sha' },
    { ...RECOVERY, approvedHeadSha: '' },
  ]
  for (const [index, value] of bad.entries()) {
    assert.equal(core.isIntegrationRecovery(value), false, `candidate #${index} must be refused`)
  }
})

test('resumeIntegrationTask moves needs-attention to integrating with a revision bump', () => {
  const task = settled()
  const result = core.resumeIntegrationTask(task, { recovery: RECOVERY, at: 2_000 }, resumeMeta())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.from, 'needs-attention')
  assert.equal(result.value.to, 'integrating')
  assert.equal(result.value.task.state, 'integrating')
  assert.equal(result.value.task.revision, task.revision + 1)
  assert.equal(result.value.task.id, 'T-1')
  assert.equal('activeAttemptId' in result.value.task, false)
  // A recovery is not an admission: the edge emits the state change only.
  assert.deepEqual(
    result.value.events.map(event => event.type),
    ['task.state.changed'],
    'a recovery must not fabricate an attempt admission',
  )
  // The caller's task object is untouched (pure layer).
  assert.equal(task.state, 'needs-attention')
  assert.equal(task.revision, 7)
})

test('resumeIntegrationTask refuses a task that is not waiting for attention', () => {
  for (const state of contracts.TASK_STATES) {
    if (state === 'needs-attention') continue
    const task = taskFixture({ state, revision: 7, ...(core.requiresActiveAttempt(state) ? { activeAttemptId: 'A-1' } : {}) })
    const result = core.resumeIntegrationTask(task, { recovery: RECOVERY, at: 10 }, resumeMeta())
    assert.equal(result.ok, false, `${state} must not resume integration`)
    assert.equal(result.error.code, 'TASK_CONFLICT', `${state} refusal code`)
    assert.deepEqual(result.error.details, { taskId: 'T-1', state, reason: 'task-not-needs-attention' })
  }
})

test('resumeIntegrationTask refuses a stale revision before the evidence is consulted', () => {
  const stale = core.resumeIntegrationTask(settled(), { recovery: RECOVERY, at: 10 }, resumeMeta({ expectedRevision: 6 }))
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'STALE_REVISION')
  assert.deepEqual(stale.error.details, { expected: 6, actual: 7 })

  // Even nonsense evidence stays a revision refusal: the order is the contract.
  const staleBroken = core.resumeIntegrationTask(settled(), { recovery: {}, at: 10 }, resumeMeta({ expectedRevision: 6 }))
  assert.equal(staleBroken.ok, false)
  assert.equal(staleBroken.error.code, 'STALE_REVISION')
})

test('resumeIntegrationTask requires the controller epoch', () => {
  const noEpoch = core.resumeIntegrationTask(settled(), { recovery: RECOVERY, at: 10 }, resumeMeta({ controllerEpoch: undefined }))
  assert.equal(noEpoch.ok, false)
  assert.equal(noEpoch.error.code, 'CONTRACT_MISMATCH')
  assert.deepEqual(noEpoch.error.details, { taskId: 'T-1', reason: 'controller-epoch-required' })
})

test('resumeIntegrationTask refuses missing or malformed recovery evidence', () => {
  const candidates = [undefined, null, {}, { ...RECOVERY, baseSha: 'zz' }, { ...RECOVERY, decisionId: '' }]
  for (const recovery of candidates) {
    const result = core.resumeIntegrationTask(settled(), { recovery, at: 10 }, resumeMeta())
    assert.equal(result.ok, false, `evidence ${JSON.stringify(recovery)} must be refused`)
    assert.equal(result.error.code, 'CONTRACT_MISMATCH')
    assert.deepEqual(result.error.details, { taskId: 'T-1', reason: 'recovery-evidence-missing' })
    assert.match(result.error.message, /carries no usable recovery evidence/)
  }
})

test('needs-attention has no edge to done and resumeIntegrationTask cannot reach it', () => {
  // E-nodirect-done-01: the recovery edge adds exactly one target, never `done`.
  assert.deepEqual(core.allowedTaskTransitions('needs-attention'), ['ready', 'failed', 'cancelled', 'superseded', 'integrating'])
  assert.equal(core.allowedTaskTransitions('needs-attention').includes('done'), false)
  assert.equal(core.TASK_TRANSITIONS['needs-attention'].includes('done'), false)

  const toDone = core.resumeIntegrationTask(
    settled(),
    { recovery: RECOVERY, at: 10 },
    meta({ operationId: 'op-resume-done', correlationId: 'corr-resume-done', expectedRevision: 7, controllerEpoch: 3 }),
  )
  assert.equal(toDone.ok, true, 'the helper itself only targets integrating')

  // The only predecessor of `done` is still `integrating`, and the only
  // predecessors of `integrating` are the approval and the guarded recovery.
  const intoDone = Object.entries(core.TASK_TRANSITIONS)
    .filter(([, targets]) => targets.includes('done'))
    .map(([from]) => from)
  assert.deepEqual(intoDone, ['integrating'])
  const intoIntegrating = Object.entries(core.TASK_TRANSITIONS)
    .filter(([, targets]) => targets.includes('integrating'))
    .map(([from]) => from)
  assert.deepEqual(intoIntegrating, ['approved', 'needs-attention'])
})

test('the recovery edge stays out of the board drop surface', () => {
  // `REZONE_TARGETS` is unchanged and the resolver intersects it with the table:
  // a board drop can never name `integrating`, before or after the table change.
  assert.deepEqual([...contracts.REZONE_TARGETS].sort(), ['blocked', 'cancelled', 'planned', 'ready'])
  assert.equal(contracts.REZONE_TARGETS.includes('integrating'), false)
  for (const state of contracts.TASK_STATES) {
    assert.equal(core.rezoneTargetsOf(state).includes('integrating'), false, `${state} must not rezone to integrating`)
  }
})

// ---------------------------------------------------------------------------
// The execution slice: `Integrator.resumeIntegration` re-enters the ledger
// through a **new** derived identity and never lands a journal that proves a
// commit. The authority that proves the evidence is `integration-resume.test.mjs`;
// here the integrator's own book is under test.
// ---------------------------------------------------------------------------

/** The derivation is deterministic and collision-scoped. */
test('integrationResumeOperationId derives one stable identity per previous+command pair', () => {
  const first = execution.integrationResumeOperationId('integrate-old', 'cmd-1')
  assert.match(first, /^resume-integrate-[0-9a-f]{32}$/)
  assert.equal(first, execution.integrationResumeOperationId('integrate-old', 'cmd-1'), 'a retry derives the same id')
  assert.notEqual(first, execution.integrationResumeOperationId('integrate-old', 'cmd-2'), 'a new command derives a new id')
  assert.notEqual(first, execution.integrationResumeOperationId('integrate-other', 'cmd-1'))
})

/** A direct integrator harness: the task is already `integrating`, as the authority leaves it. */
async function integratorHarness(options = {}) {
  const store = await ledger.openLedgerStore()
  const clock = ledger.manualClock()
  const git = ledger.fakeGit(options.git)
  const graph = ledger.recordingGraph([ledger.taskView(options.taskState ?? 'integrating', options.taskRevision ?? 8)])
  const approval = ledger.fakeApproval(options.approval)
  const integrator = ledger.buildIntegrator({ store, git, graph, approval, clock })
  const previous = ledger.seedRow(store, options.seedRow)
  return { store, clock, git, graph, approval, integrator, previous }
}

/** The integrator command for the seeded row. */
function resumeOf(overrides = {}) {
  const resumeOperationId = execution.integrationResumeOperationId(ledger.OLD_OPERATION, 'cmd-1')
  return {
    previousOperationId: ledger.OLD_OPERATION,
    resumeOperationId,
    reconciliation: 'commit-landed',
    landedHeadSha: ledger.LANDED_HEAD,
    commitSha: ledger.LANDED_HEAD,
    decisionId: ledger.freshGateId(resumeOperationId),
    meta: ledger.meta({ operationId: 'cmd-1' }),
    ...overrides,
  }
}

test('a landed journal is re-entered through a new row without landing', async () => {
  const resumeOperationId = execution.integrationResumeOperationId(ledger.OLD_OPERATION, 'cmd-1')
  const decisionId = ledger.freshGateId(resumeOperationId)
  const h = await integratorHarness({
    seedRow: { landedHeadSha: ledger.LANDED_HEAD, commitSha: ledger.LANDED_HEAD },
    git: { targetHead: ledger.LANDED_HEAD },
    approval: { decisions: [[decisionId, { decisionId, state: 'approved' }]] },
  })
  const result = await h.integrator.resumeIntegration(resumeOf())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.operationId, resumeOperationId)
  assert.equal(result.value.state, 'done')
  assert.equal(h.git.calls.filter(call => call.op === 'land').length, 0, 'a landed journal must not land')

  const row = ledger.readRow(h.store, resumeOperationId)
  assert.equal(row.state, 'done')
  assert.equal(row.taskId, ledger.TASK_ID)
  assert.equal(row.attemptId, ledger.ATTEMPT_ID)
  assert.equal(row.workspaceId, ledger.WORKSPACE)
  assert.equal(row.baseSha, ledger.BASE_SHA)
  assert.equal(row.approvedHeadSha, ledger.APPROVED_HEAD)
  assert.equal(row.approvedDiffHash, ledger.APPROVED_DIFF)
  assert.equal(row.landedHeadSha, ledger.LANDED_HEAD)
  assert.equal(row.commitSha, ledger.LANDED_HEAD)
  assert.equal(row.decisionMarker, decisionId, 'the fresh decision is recorded on the resume row')
  assert.equal(ledger.readRow(h.store, ledger.OLD_OPERATION).state, 'needs-attention', 'the settled row is untouched')
  assert.equal(ledger.ledgerCount(h.store), 2)
})

test('a previous operation that is still in progress is refused, not reopened', async () => {
  const h = await integratorHarness({
    seedRow: { state: 'landed', landedHeadSha: ledger.LANDED_HEAD, commitSha: ledger.LANDED_HEAD },
    git: { targetHead: ledger.LANDED_HEAD },
  })
  const result = await h.integrator.resumeIntegration(resumeOf({ reconciliation: 'nothing-landed', landedHeadSha: undefined, commitSha: undefined }))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'TASK_CONFLICT')
  assert.equal(result.error.details.reason, 'integration-in-progress')
  assert.equal(ledger.ledgerCount(h.store), 1, 'no resume row is written for an operation the continuation owns')
  assert.equal(ledger.readRow(h.store, resumeOf().resumeOperationId), undefined)
  assert.deepEqual(h.graph.transitions, [])
})

test('a resume of a done operation replays its recorded outcome', async () => {
  const resumeOperationId = execution.integrationResumeOperationId(ledger.OLD_OPERATION, 'cmd-1')
  const h = await integratorHarness({
    seedRow: { state: 'done', landedHeadSha: ledger.LANDED_HEAD, commitSha: ledger.LANDED_HEAD, graphRevision: 9 },
    git: { targetHead: ledger.LANDED_HEAD },
    approval: { decisions: [[ledger.freshGateId(resumeOperationId), { decisionId: ledger.freshGateId(resumeOperationId), state: 'approved' }]] },
  })
  const result = await h.integrator.resumeIntegration(resumeOf())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.state, 'done')
  assert.equal(ledger.ledgerCount(h.store), 1, 'a settled operation is replayed, never rewritten')
  assert.equal(h.git.calls.length, 0, 'a replay reads no Git state')
})

test('the settlement fields must agree with the reconciliation before anything is written', async () => {
  const h = await integratorHarness({ git: { targetHead: ledger.BASE_SHA } })
  await assert.rejects(
    () => h.integrator.resumeIntegration(resumeOf({ reconciliation: 'nothing-landed' })),
    /must not name a landed head or a commit/,
    'a nothing-landed resume must not carry a landed head or commit',
  )
  await assert.rejects(
    () => h.integrator.resumeIntegration(resumeOf({ landedHeadSha: undefined, commitSha: undefined })),
    /must name both the landed head and the commit/,
    'a landed reconciliation must carry both fields',
  )
  await assert.rejects(
    () => h.integrator.resumeIntegration(resumeOf({ reconciliation: 'foreign-head' })),
    /unknown integration reconciliation/,
  )
  assert.equal(ledger.ledgerCount(h.store), 1, 'no row is written before the validation passes')
})

test('a second call of the same resume replays instead of writing a second row', async () => {
  const resumeOperationId = execution.integrationResumeOperationId(ledger.OLD_OPERATION, 'cmd-1')
  const decisionId = ledger.freshGateId(resumeOperationId)
  const h = await integratorHarness({
    seedRow: { landedHeadSha: ledger.LANDED_HEAD, commitSha: ledger.LANDED_HEAD },
    git: { targetHead: ledger.LANDED_HEAD },
    approval: { decisions: [[decisionId, { decisionId, state: 'approved' }]] },
  })
  const first = await h.integrator.resumeIntegration(resumeOf())
  assert.equal(first.ok, true, first.ok ? '' : first.error.message)
  const second = await h.integrator.resumeIntegration(resumeOf())
  assert.equal(second.ok, true, second.ok ? '' : second.error.message)
  assert.equal(second.value.operationId, resumeOperationId)
  assert.equal(ledger.ledgerCount(h.store), 2, 'exactly one resume row')
  assert.equal(h.graph.transitions.filter(transition => transition.to === 'done').length, 1, 'exactly one transition into done')
})

test('the integrator still refuses to perform the recovery edge itself', async () => {
  // `ensureIntegrating` refuses `needs-attention`; that refusal is what keeps the
  // integrator out of the recovery edge even when a caller names a resume row.
  const resumeOperationId = execution.integrationResumeOperationId(ledger.OLD_OPERATION, 'cmd-1')
  const decisionId = ledger.freshGateId(resumeOperationId)
  const h = await integratorHarness({
    taskState: 'needs-attention',
    taskRevision: 7,
    approval: { decisions: [[decisionId, { decisionId, state: 'approved' }]] },
  })
  const result = await h.integrator.resumeIntegration(resumeOf({ reconciliation: 'nothing-landed', landedHeadSha: undefined, commitSha: undefined }))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'TASK_CONFLICT')
  assert.equal(result.error.details.reason, 'task-not-approved')
  assert.equal((await h.graph.get(ledger.TASK_ID)).state, 'needs-attention', 'the graph never moved')
  assert.equal((await h.graph.get(ledger.TASK_ID)).revision, 7)
  assert.deepEqual(h.graph.transitions, [])

  // And a bare `integrate` of the waiting task is refused the same way.
  const bare = await h.integrator.integrate({
    attemptId: ledger.ATTEMPT_ID,
    expectedRevision: 7,
    meta: ledger.meta({ operationId: 'integrate-bare' }),
  })
  assert.equal(bare.ok, false)
  assert.equal(bare.error.code, 'TASK_CONFLICT')
  assert.equal((await h.graph.get(ledger.TASK_ID)).state, 'needs-attention')
  assert.deepEqual(h.graph.transitions, [])
})

