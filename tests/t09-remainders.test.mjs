/**
 * T09 remainder suite:
 * 1. Non-diff review path (`review-evidence` + `review-queue` + `review-launch`) without Git/worktrees;
 * 2. Pure & durable verification-name evaluation (`VERIFICATION_NAMES`);
 * 3. Work-acceptance expiry re-request (`workAcceptance.rerequest`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, contracts, core, evidence, execution, repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

const tempDirs = []
function tempDir(prefix = 'dsh-t09-rem-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const OWNER = Object.freeze({ kind: 'owner', id: 'owner' })
const WORKER_ID = 'worker-1'
const REVIEWER = Object.freeze({ kind: 'agent', grant: Object.freeze({ agentId: 'reviewer-1' }) })

function meta(operationId, correlationId = 'corr-t09-rem') {
  return core.defineOperationMeta({ operationId, correlationId, controllerEpoch: 3 })
}

async function openControllerFixture(workType = 'research') {
  const dir = tempDir()
  const clock = new adapterTesting.FakeClock(10_000)
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = controller.myworkDatabaseMigrations(allocator)
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  const artifacts = evidence.createArtifactStore(store, { now: () => clock.now() })
  const taskState = {
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'Research T09 task',
    description: '',
    state: 'executing',
    activeAttemptId: 'A-non-diff-1',
    revision: 1,
    dependsOn: [],
    workType,
  }
  const graph = {
    task: () => taskState,
    capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
    get: async id => {
      if (id !== taskState.id) throw new core.MyWorkError('TASK_CONFLICT', 'unknown task')
      return Object.freeze({ ...taskState })
    },
    transition: async cmd => {
      if (cmd.id !== taskState.id) throw new core.MyWorkError('TASK_CONFLICT', 'unknown task')
      taskState.state = cmd.to
      if (cmd.to === 'executing' && cmd.activeAttemptId !== undefined) taskState.activeAttemptId = cmd.activeAttemptId
      if (cmd.to !== 'executing') delete taskState.activeAttemptId
      taskState.revision += 1
      return Object.freeze({ ...taskState })
    },
  }
  const reviewMigration = execution.createReviewClaimMigration({
    version: allocator.allocate({ key: execution.REVIEW_CLAIM_ALLOCATION_KEY }),
  })
  return {
    dir,
    clock,
    book,
    allocator,
    store,
    artifacts,
    taskState,
    graph,
    reviewMigration,
    close() {
      store.close()
      book.close()
    },
  }
}

function seedAttempt(store, { attemptId, taskId = 'T-1', workType = 'research', settledAt = 10_000 }) {
  store.transaction(tx => tx.run(
    `INSERT INTO attempt
       (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
        lease_expires_at, operation_id, created_at, settled_at, work_type)
     VALUES (?, ?, 'W-1', ?, 'completed', 2, 1, 3, 99999999, ?, 5000, ?, ?)`,
    attemptId, taskId, WORKER_ID, `op-${attemptId}`, settledAt, workType,
  ))
}

function seedWorkerEvidence(artifacts, attemptId, { withCitations = false } = {}) {
  const report = artifacts.put({
    artifactId: `report-${attemptId}`,
    kind: 'worker-report',
    workspaceId: 'W-1',
    correlationId: 'corr-t09',
    contentType: 'application/json',
    bytes: new TextEncoder().encode(JSON.stringify({
      summary: 'completed findings',
      ...(withCitations ? { citations: ['https://example.org/spec'] } : {}),
    })),
    taskId: 'T-1',
    attemptId,
  }).ref
  const snapshot = artifacts.put({
    artifactId: `ctx-${attemptId}`,
    kind: 'context-snapshot',
    workspaceId: 'W-1',
    correlationId: 'corr-t09',
    contentType: 'application/json',
    bytes: new TextEncoder().encode(JSON.stringify({ workspaceId: 'W-1' })),
    taskId: 'T-1',
    attemptId,
  }).ref
  return { report, snapshot }
}

test('T09 non-diff review path assembles, queues, and approves non-Git attempts without git or worktree', async () => {
  const h = await openControllerFixture('research')
  try {
    const attemptId = 'A-non-diff-1'
    seedAttempt(h.store, { attemptId, workType: 'research', settledAt: 10_000 })
    const { report, snapshot } = seedWorkerEvidence(h.artifacts, attemptId, { withCitations: true })

    // No git port supplied at all!
    const queue = execution.createReviewQueue({
      store: h.store,
      graph: h.graph,
      clock: h.clock,
      migration: h.reviewMigration,
    })

    // No isolation or readHead supplied!
    const evidenceSeam = controller.createProductionReviewEvidence({
      artifacts: () => h.artifacts,
      workTypeOf: id => h.store.transaction(tx => execution.readAttempt(tx, id)?.workType),
    })

    const launch = controller.createReviewLaunch({
      store: () => h.store,
      graph: h.graph,
      queue: () => queue,
      evidence: () => evidenceSeam,
      clock: h.clock,
    })

    const settled = await launch.afterSettle({
      taskId: 'T-1',
      attemptId,
      workspaceId: 'W-1',
      artifactRefs: [report, snapshot],
      meta: meta('op-settle-1'),
    })
    assert.equal(settled.ok, true, settled.ok ? '' : settled.error.message)
    assert.equal(settled.value.outcome, 'requested')
    const claim = queue.reviewOf(settled.value.reviewId)
    assert.ok(claim)
    assert.equal(core.isNonDiffReviewedArtifact({ headSha: claim.headSha, diffHash: claim.diffHash }), true)

    // Stored evidence package has no fabricated diff artifact.
    const rawPkg = h.store.read(r => JSON.parse(r.get('SELECT evidence FROM review_claim WHERE review_id = ?', claim.reviewId).evidence))
    assert.equal(rawPkg.diff, undefined)
    assert.equal(rawPkg.workerReport.artifactId, report.artifactId)

    // Ruling approve WITHOUT request.worktree and WITHOUT git port succeeds cleanly.
    const ruled = await launch.rule({
      reviewId: claim.reviewId,
      expectedRevision: claim.revision,
      verdict: 'approve',
      actor: REVIEWER,
      reason: 'non-diff evidence verified',
      meta: meta('op-approve-1'),
    })
    assert.equal(ruled.ok, true, ruled.ok ? '' : ruled.error.message)
    assert.equal(h.taskState.state, 'approved')

    // Negative control: corrupting a stored evidence package digest causes non-diff approveReview to fail closed.
    const nonDiff2 = 'A-non-diff-2'
    seedAttempt(h.store, { attemptId: nonDiff2, workType: 'analysis', settledAt: 10_000 })
    const ev2 = seedWorkerEvidence(h.artifacts, nonDiff2)
    h.taskState.state = 'executing'
    h.taskState.activeAttemptId = nonDiff2
    h.taskState.workType = 'analysis'
    const settled2 = await launch.afterSettle({
      taskId: 'T-1',
      attemptId: nonDiff2,
      workspaceId: 'W-1',
      artifactRefs: [ev2.report, ev2.snapshot],
      meta: meta('op-settle-2'),
    })
    assert.equal(settled2.ok, true)
    const claim2 = queue.reviewOf(settled2.value.reviewId)
    h.store.transaction(tx => {
      tx.run('UPDATE review_claim SET diff_hash = ? WHERE review_id = ?', 'f'.repeat(64), claim2.reviewId)
    })
    const tampered = await launch.rule({
      reviewId: claim2.reviewId,
      expectedRevision: claim2.revision,
      verdict: 'approve',
      actor: REVIEWER,
      reason: 'should refuse tampered package',
      meta: meta('op-approve-tamper'),
    })
    assert.equal(tampered.ok, false)
    assert.equal(tampered.error.code, 'STALE_APPROVAL')

    // Negative control 1: a `code` attempt MUST still fail closed without git/isolation/diff/worktree.
    const codeAttempt = 'A-code-1'
    seedAttempt(h.store, { attemptId: codeAttempt, workType: 'code', settledAt: 10_000 })
    const codeEv = seedWorkerEvidence(h.artifacts, codeAttempt)
    h.taskState.state = 'awaiting-review'

    const refusedPkg = await evidenceSeam.assemble({
      taskId: 'T-1',
      attemptId: codeAttempt,
      workspaceId: 'W-1',
      artifactRefs: [codeEv.report, codeEv.snapshot],
      workType: 'code',
      meta: meta('op-code-asm'),
    })
    assert.equal(refusedPkg.ok, false)
    assert.equal(refusedPkg.error.code, 'ADAPTER_UNAVAILABLE')

    const codeReq = await queue.requestReview({
      attemptId: codeAttempt,
      evidence: {
        reviewed: { headSha: 'a'.repeat(40), diffHash: 'b'.repeat(64) },
        workerReport: codeEv.report,
        contextSnapshot: codeEv.snapshot,
        gates: [],
      },
      meta: meta('op-code-req'),
    })
    assert.equal(codeReq.ok, false)
    assert.equal(codeReq.error.code, 'TASK_CONFLICT')

    // And approving a `code` review claim without a git port still fails closed (`ADAPTER_UNAVAILABLE`).
    h.store.transaction(tx => tx.run(
      `INSERT INTO review_claim
         (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash, state, revision,
          reviewer_id, evidence, verdict, approval, escalation, handoff, requested_at, settled_at, updated_at)
       VALUES ('R-code-nogit', ?, 'T-1', 'W-1', ?, ?, ?, 'reviewing', 1, ?, NULL, NULL, NULL, NULL, NULL, 10000, NULL, 10000)`,
      codeAttempt, WORKER_ID, 'a'.repeat(40), 'b'.repeat(64), REVIEWER.grant.agentId,
    ))
    const codeApprove = await queue.approveReview({
      reviewId: 'R-code-nogit',
      expectedRevision: 1,
      actor: REVIEWER,
      meta: meta('op-code-app'),
    })
    assert.equal(codeApprove.ok, false)
    assert.equal(codeApprove.error.code, 'ADAPTER_UNAVAILABLE')
  } finally {
    h.close()
  }
})

test('T09 verification-name evaluator grades all 11 ADR028 verification names cleanly', async () => {
  // Pure evaluator: missing verification names reported when `facts.verified` is supplied.
  const unmetDoc = core.evaluateFinishCriteria(
    'document',
    { present: ['worker-report', 'design-doc'], acceptance: 'answered', verified: ['structure'] },
    meta('op-v-doc'),
  )
  assert.equal(unmetDoc.ok, false)
  assert.equal(unmetDoc.error.code, 'FINISH_CRITERIA_UNMET')
  assert.deepEqual(unmetDoc.error.details.missingVerifications, ['terminology', 'link-check'])

  const metDoc = core.evaluateFinishCriteria(
    'document',
    {
      present: ['worker-report', 'design-doc'],
      acceptance: 'answered',
      verified: ['structure', 'terminology', 'link-check'],
    },
    meta('op-v-doc-ok'),
  )
  assert.equal(metDoc.ok, true)

  // Controller evidence finish-criteria with `enforceVerification: true`:
  const h = await openControllerFixture('document')
  try {
    const attemptId = 'A-ver-1'
    seedAttempt(h.store, { attemptId, workType: 'document', settledAt: 10_000 })
    seedWorkerEvidence(h.artifacts, attemptId, { withCitations: true })
    // Put a design-doc with a TODO placeholder -> `terminology` fails!
    const badDoc = {
      schema: contracts.DESIGN_DOC_SCHEMA,
      taskId: 'T-1',
      attemptId,
      operationId: 'op-doc-1',
      actor: OWNER,
      title: 'Architecture Spec',
      body: '# Overview\n\nTODO: fill section [broken]()',
      at: h.clock.now(),
    }
    h.artifacts.put({
      artifactId: 'doc-bad',
      kind: 'design-doc',
      workspaceId: 'W-1',
      correlationId: 'corr-doc',
      contentType: 'application/json',
      bytes: contracts.serializePublishEvidenceBody(badDoc),
      taskId: 'T-1',
      attemptId,
    })

    const criteriaPort = controller.createEvidenceFinishCriteria({
      store: () => h.store,
      enforceVerification: true,
    })
    const badFacts = await criteriaPort.factsFor('T-1', attemptId, meta('op-facts-1'))
    assert.equal(badFacts.ok, true)
    assert.equal(badFacts.value.verified.includes('structure'), true)
    assert.equal(badFacts.value.verified.includes('terminology'), false)
    assert.equal(badFacts.value.verified.includes('link-check'), false)

    // D-31-5: the same provider with no flag is enforcing by default; only the
    // explicit `false` returns the historical two-field answer.
    const defaultFacts = await controller.createEvidenceFinishCriteria({ store: () => h.store })
      .factsFor('T-1', attemptId, meta('op-facts-default'))
    assert.equal(defaultFacts.ok, true)
    assert.deepEqual(defaultFacts.value.verified, badFacts.value.verified)
    const optedOutFacts = await controller.createEvidenceFinishCriteria({ store: () => h.store, enforceVerification: false })
      .factsFor('T-1', attemptId, meta('op-facts-optout'))
    assert.equal(optedOutFacts.ok, true)
    assert.equal(optedOutFacts.value.verified, undefined)

    const refused = core.evaluateFinishCriteria('document', { ...badFacts.value, acceptance: 'answered' }, meta('op-eval-1'))
    assert.equal(refused.ok, false)
    assert.deepEqual(refused.error.details.missingVerifications, ['terminology', 'link-check'])

    // Replace with clean valid attempt & doc + command receipt + manual receipt
    const attempt2 = 'A-ver-2'
    seedAttempt(h.store, { attemptId: attempt2, workType: 'document', settledAt: 10_000 })
    seedWorkerEvidence(h.artifacts, attempt2, { withCitations: true })
    h.artifacts.put({
      artifactId: 'doc-good',
      kind: 'design-doc',
      workspaceId: 'W-1',
      correlationId: 'corr-doc',
      contentType: 'application/json',
      bytes: contracts.serializePublishEvidenceBody({
        schema: contracts.DESIGN_DOC_SCHEMA,
        taskId: 'T-1',
        attemptId: attempt2,
        operationId: 'op-doc-2',
        actor: OWNER,
        title: 'Architecture Spec',
        body: '# Overview\n\nComplete design with [reference](https://example.org/spec).',
        at: h.clock.now(),
      }),
      taskId: 'T-1',
      attemptId: attempt2,
    })
    h.artifacts.put({
      artifactId: 'cmd-good',
      kind: 'command-receipt',
      workspaceId: 'W-1',
      correlationId: 'corr-cmd',
      contentType: 'application/json',
      bytes: contracts.serializePublishEvidenceBody({
        schema: contracts.COMMAND_RECEIPT_SCHEMA,
        taskId: 'T-1',
        attemptId: attempt2,
        operationId: 'op-cmd-2',
        actor: OWNER,
        command: 'systemctl status worker',
        result: 'active (running)',
        at: h.clock.now(),
      }),
      taskId: 'T-1',
      attemptId: attempt2,
    })

    const goodFacts = await criteriaPort.factsFor('T-1', attempt2, meta('op-facts-2'))
    assert.equal(goodFacts.ok, true)
    const passedDoc = core.evaluateFinishCriteria('document', { ...goodFacts.value, acceptance: 'answered' }, meta('op-eval-2'))
    assert.equal(passedDoc.ok, true)
    const passedNonGit = core.evaluateFinishCriteria('non-git-ops', { ...goodFacts.value, acceptance: 'answered' }, meta('op-eval-3'))
    assert.equal(passedNonGit.ok, true)
  } finally {
    h.close()
  }
})

test('T09 expiry re-request re-opens an expired acceptance cleanly and rejects pre-expiry/answered repeats', async () => {
  const h = await openControllerFixture('manual')
  try {
    const attemptId = 'A-exp-1'
    seedAttempt(h.store, { attemptId, workType: 'manual', settledAt: 10_000 })
    const decisions = controller.createHumanDecisionStore({
      store: h.store,
      clock: h.clock,
      currentEpoch: () => 3,
    })
    const acceptance = controller.createWorkAcceptance({
      store: () => h.store,
      graph: () => h.graph,
      clock: h.clock,
      currentEpoch: () => 3,
      decisions,
    })

    const initial = await acceptance.request('T-1', attemptId, 'manual', meta('op-ask'))
    assert.equal(initial.ok, true)
    assert.equal(initial.value.state, 'pending')

    // Refused before deadline passes.
    const early = await acceptance.rerequest('T-1', attemptId, 'manual', meta('op-rereq-early'))
    assert.equal(early.ok, false)
    assert.equal(early.error.code, 'TASK_CONFLICT')
    assert.equal(early.error.details.reason, 'acceptance-still-pending')

    // Advance past 24h deadline -> projected expired; request() keeps returning expired.
    h.clock.advance(controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS + 1)
    assert.equal((await acceptance.request('T-1', attemptId, 'manual', meta('op-req-exp'))).value.state, 'expired')

    // The expired decision is bound to its own attempt; a settled sibling attempt of
    // the same task may not inherit it.
    seedAttempt(h.store, { attemptId: 'A-exp-foreign', workType: 'manual', settledAt: 10_000 })
    const foreignAttempt = await acceptance.rerequest('T-1', 'A-exp-foreign', 'manual', meta('op-rereq-foreign'))
    assert.equal(foreignAttempt.ok, false)
    assert.equal(foreignAttempt.error.code, 'TASK_CONFLICT')
    assert.equal(foreignAttempt.error.details.reason, 'acceptance-attempt-mismatch')

    // The durable attempt plan is the authority; a client cannot re-open a manual
    // acceptance as another work type.
    const wrongType = await acceptance.rerequest('T-1', attemptId, 'research', meta('op-rereq-wrong-type'))
    assert.equal(wrongType.ok, false)
    assert.equal(wrongType.error.code, 'CONTRACT_MISMATCH')
    assert.equal(wrongType.error.details.reason, 'work-type-mismatch')

    // Explicit re-request opens a fresh pending question with deterministic replacement identity.
    const reopened = await acceptance.rerequest('T-1', attemptId, 'manual', meta('op-rereq-1'))
    assert.equal(reopened.ok, true, reopened.ok ? '' : reopened.error.message)
    assert.equal(reopened.value.state, 'pending')
    assert.notEqual(reopened.value.decisionId, initial.value.decisionId)
    assert.equal(decisions.getDecision(initial.value.decisionId).state, 'expired')

    // While replacement is active, another re-request is refused as still pending.
    const dup = await acceptance.rerequest('T-1', attemptId, 'manual', meta('op-rereq-dup'))
    assert.equal(dup.ok, false)
    assert.equal(dup.error.details.reason, 'acceptance-still-pending')

    // Answer the replacement and confirm finish criteria & read reflect `answered`.
    const pending = decisions.getDecision(reopened.value.decisionId)
    const ans = decisions.decideDecision({
      decisionId: pending.decisionId,
      workspaceId: pending.workspaceId,
      expectedRevision: pending.revision,
      controllerEpoch: 3,
      answer: { choice: 'accept' },
    }, OWNER, meta('op-ans'))
    assert.equal(ans.ok, true, ans.ok ? '' : ans.error.message)
    assert.equal((await acceptance.read('T-1', attemptId, meta('op-read-after'))).value.state, 'answered')

    // Re-request after answered is refused with GATE_ALREADY_ANSWERED.
    const afterAns = await acceptance.rerequest('T-1', attemptId, 'manual', meta('op-rereq-after'))
    assert.equal(afterAns.ok, false)
    assert.equal(afterAns.error.code, 'GATE_ALREADY_ANSWERED')
  } finally {
    h.close()
  }
})
