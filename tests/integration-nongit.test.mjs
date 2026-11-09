/**
 * The non-Git integration path at the integrator/composition seam (full T09, plan
 * 28 slice D; ADR028).
 *
 * Slice D changes the integrator's *behaviour*, not the state machine: one ledger,
 * one replay/CAS discipline, and a dispatch on the recorded plan. This suite proves
 * the five properties that dispatch must hold, without the composed six-type E2E
 * (slice E's `tests/work-types-e2e.test.mjs`):
 *
 * - **No Git path for non-Git plans.** `artifact-publish`, `manual-receipt` and
 *   `none` are admitted, published (or not), and finalized with **zero** Git calls:
 *   no checkout subject, no cleanliness/stale-base guards, no landing, no commit.
 * - **The publication is the durable effect.** For `artifact-publish`/
 *   `manual-receipt` the publication port is called with the work type's deliverable
 *   kind and the returned publication is the fact (the production port may reuse an
 *   operator's content-unique row, so `publicationOf(integrationOperationId)` is
 *   deliberately not the assertion). The real `createArtifactPublication` is
 *   exercised over a real store: the row, its version, its content hash and its
 *   owner actor are asserted.
 * - **The separate human acceptance gates `done`.** Pending ⇒ successful
 *   non-terminal outcome, ledger row open at `landed`, task `integrating`, no `done`
 *   transition. Answered ⇒ `done`. Expired ⇒ the existing `FINISH_CRITERIA_UNMET`,
 *   with no new attention reason and no `needs-attention` move.
 * - **The review-approved invariant is kept.** A non-approved review refuses the
 *   admission before any ledger row, exactly as on the Git path.
 * - **Typed refusals, not silent Git paths.** A Git landing strategy on a
 *   non-Git plan is `CAPABILITY_UNSUPPORTED`/`integration-mode-mismatch`; a
 *   Git-shape ledger row over a publication task is
 *   `CAPABILITY_UNSUPPORTED`/`work-type-plan-mismatch`; a publication refusal is
 *   propagated typed and recorded on the open row.
 *
 * Everything the accepted Git path does — the 13 admission guards, landing, gates,
 * finalize — is pinned by the six `integrator-*` suites and `stage4-gate`, which
 * stay green unchanged.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { core, evidence, execution, repoRoot, storage } from './lib/fixtures.mjs'
import {
  APPROVED_REVIEW,
  ATTEMPT_ID,
  CONTROLLER_EPOCH,
  INTEGRATION_VERSION,
  INTEGRATION_WORK_TYPES_VERSION,
  TASK_ID,
  WORKSPACE,
  buildIntegrator,
  fakeAcceptance,
  fakeApproval,
  fakeEscalation,
  fakeFinishCriteria,
  fakeGates,
  fakeGit,
  fakePublication,
  fakeRecords,
  integrationRow,
  integrationWorkTypesCarrier,
  ledgerCount,
  manualClock,
  meta,
  openLedgerStore,
  publicationSubject,
  readRow,
  recordingGraph,
  seedRow,
  taskView,
  tempDir,
} from './lib/integration-ledger.mjs'

/**
 * The production publication runtime, imported from its source module.
 *
 * Loaded by path (like the approval carrier in the shared harness) so the real
 * `createArtifactPublication` is exercised without dragging the whole composition
 * root into the suite.
 */
const publishCarrier = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'publish.ts')).href
)

/** The real migration factory that owns the `artifact_publish` table. */
const artifactPublishCarrier = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'artifact-publish-schema.ts')).href
)

/** The integrate command of one fake scenario. */
function integrateCommand(operationId, overrides = {}) {
  return {
    attemptId: ATTEMPT_ID,
    expectedRevision: 3,
    meta: meta({ operationId }),
    ...overrides,
  }
}

/**
 * One fake-backed non-Git scenario: a real ledger store, a stateful Git fake that
 * records every call, an adapter-shaped graph, and the integration ports the caller
 * wants. The acceptance/publication defaults are the "answered, publish" pair.
 */
async function nonGitFixture(options = {}) {
  const store = await openLedgerStore()
  const clock = manualClock()
  const git = fakeGit()
  const graph = recordingGraph([
    options.task ?? taskView('approved', 3, { workType: 'research', ...(options.taskOverrides ?? {}) }),
  ])
  const approval = fakeApproval()
  const acceptance = options.acceptance ?? fakeAcceptance({ state: 'answered' })
  const publication = options.publication ?? fakePublication()
  const finishCriteria = options.finishCriteria ?? fakeFinishCriteria({
    present: ['worker-report', 'review-verdict'],
    acceptance: 'answered',
  })
  const subject = options.subject ?? publicationSubject('research', 'artifact-publish')
  const records = fakeRecords({
    subject,
    ...(options.review === undefined ? {} : { review: options.review }),
  })
  const integrator = buildIntegrator({
    store,
    git,
    graph,
    records,
    gates: fakeGates(git),
    escalation: fakeEscalation(),
    approval,
    finishCriteria,
    acceptance,
    publication,
    clock,
    controllerEpoch: () => CONTROLLER_EPOCH,
  })
  return { store, clock, git, graph, approval, acceptance, publication, finishCriteria, records, integrator, subject }
}

// ---------------------------------------------------------------------------
// Per-strategy dispatch: publication for artifact-publish / manual-receipt, none
// ---------------------------------------------------------------------------

for (const plan of [
  { workType: 'research', integration: 'artifact-publish', key: 'worker-report', present: ['worker-report', 'review-verdict'] },
  { workType: 'analysis', integration: 'artifact-publish', key: 'worker-report', present: ['worker-report', 'review-verdict'] },
  { workType: 'document', integration: 'artifact-publish', key: 'design-doc', present: ['worker-report', 'design-doc'] },
  { workType: 'manual', integration: 'manual-receipt', key: 'manual-receipt', present: ['manual-receipt'] },
]) {
  test(`the "${plan.integration}" plan calls publishDeliverable exactly once, completes, and makes no Git call`, async () => {
    const publication = fakePublication()
    const fixture = await nonGitFixture({
      subject: publicationSubject(plan.workType, plan.integration),
      task: taskView('approved', 3, { workType: plan.workType }),
      publication,
      finishCriteria: fakeFinishCriteria({ present: plan.present, acceptance: 'answered' }),
    })
    try {
      const outcome = await fixture.integrator.integrate(integrateCommand(`op-${plan.integration}`))
      assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.error.code}: ${outcome.error.message}`)
      assert.equal(outcome.value.state, 'done')
      assert.equal(outcome.value.strategy, plan.integration)
      assert.equal(outcome.value.acceptance?.state, 'answered')
      // The dispatch never takes the Git path: a non-Git operation has no checkout,
      // no guards and no landing to perform.
      assert.deepEqual(fixture.git.calls, [], 'no Git call for a non-Git plan')
      // E-review F1 compensation: the call itself is observed on the spy. This is the
      // D-level proof the composed E matrix cannot see for document/manual, where the
      // production port answers the operator's content-idempotent row and adds no
      // second publication record.
      assert.equal(publication.calls.length, 1, 'publishDeliverable was called exactly once for this strategy')
      const published = publication.calls[0]
      assert.equal(published.op, 'publishDeliverable')
      assert.equal(published.operationId, `op-${plan.integration}`)
      assert.equal(published.taskId, TASK_ID)
      assert.equal(published.attemptId, ATTEMPT_ID)
      assert.equal(published.workspaceId, WORKSPACE)
      assert.equal(published.kind, plan.key)
      const row = fixture.integrator.operation(`op-${plan.integration}`)
      assert.equal(row.state, 'done')
      assert.equal(row.strategy, plan.integration)
      assert.equal(row.baseSha, null, 'a non-Git ledger row records no Git base')
      assert.equal(row.approvedHeadSha, null)
      assert.equal(row.approvedDiffHash, null)
      assert.equal((await fixture.graph.get(TASK_ID)).state, 'done')
    } finally {
      fixture.store.close()
    }
  })
}

test('the "none" plan publishes nothing and completes on its evidence plus acceptance', async () => {
  const publication = fakePublication()
  const fixture = await nonGitFixture({
    subject: publicationSubject('non-git-ops', 'none'),
    task: taskView('approved', 3, { workType: 'non-git-ops' }),
    publication,
    finishCriteria: fakeFinishCriteria({ present: ['worker-report'], acceptance: 'answered' }),
  })
  try {
    const outcome = await fixture.integrator.integrate(integrateCommand('op-none'))
    assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.error.code}: ${outcome.error.message}`)
    assert.equal(outcome.value.state, 'done')
    assert.equal(outcome.value.strategy, 'none')
    assert.deepEqual(fixture.git.calls, [], 'the none plan makes no Git call')
    // E-review F1 compensation: a spy, not a throwing stub — "none published nothing"
    // is an observed zero call. Together with the loop above this states the per-
    // strategy publication contract at the integrator seam.
    assert.equal(publication.calls.length, 0, 'the "none" plan must not call publishDeliverable')
    assert.equal(fixture.integrator.operation('op-none').strategy, 'none')
    assert.equal(fixture.integrator.operation('op-none').baseSha, null)
  } finally {
    fixture.store.close()
  }
})

// ---------------------------------------------------------------------------
// The separate acceptance gates `done`: pending / answered / expired
// ---------------------------------------------------------------------------

test('a pending acceptance is a non-terminal success: row open, task integrating, no done', async () => {
  const acceptance = fakeAcceptance({ state: 'pending', decisionId: 'accept-op-pending' })
  const publication = fakePublication()
  const fixture = await nonGitFixture({ acceptance, publication })
  try {
    const outcome = await fixture.integrator.integrate(integrateCommand('op-pending'))
    assert.equal(outcome.ok, true, 'a wait for a person is not a refusal')
    assert.equal(outcome.value.state, 'landed', 'the row stays open at the durable step')
    assert.equal(outcome.value.acceptance?.state, 'pending')
    assert.equal(outcome.value.acceptance?.decisionId, 'accept-op-pending')
    const task = await fixture.graph.get(TASK_ID)
    assert.equal(task.state, 'integrating', 'the task waits in integrating, not in approved or needs-attention')
    assert.equal(fixture.graph.transitions.some(entry => entry.to === 'done'), false, 'done is unreachable while pending')
    const row = fixture.integrator.operation('op-pending')
    assert.equal(row.state, 'landed', 'the ledger row is open, so the continuation pass resumes it')
    assert.equal(row.refusal, null)
    assert.deepEqual(fixture.git.calls, [])

    // The answered decision lets the same operation finish; the finalize re-reads the
    // publication idempotently (no second version) and re-reads the same decision.
    acceptance.setState('answered')
    const revision = (await fixture.graph.get(TASK_ID)).revision
    const finalized = await fixture.integrator.finalize({ expectedRevision: revision, meta: meta({ operationId: 'op-pending' }) })
    assert.equal(finalized.ok, true, finalized.ok ? '' : `${finalized.error.code}: ${finalized.error.message}`)
    assert.equal(finalized.value.state, 'done')
    assert.equal(finalized.value.acceptance?.state, 'answered')
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'done')
    assert.equal(publication.calls.length, 2, 'the finalize re-publishes idempotently by operation id')
    assert.equal(fixture.records.calls.filter(call => call.op === 'openReviews').length > 0, true,
      'the accepted open-work checks ran on the publication path')
    assert.deepEqual(fixture.git.calls, [], 'the waiting completion made no Git call')
  } finally {
    fixture.store.close()
  }
})

test('an expired acceptance is refused by the existing FINISH_CRITERIA_UNMET gate, not hidden', async () => {
  const fixture = await nonGitFixture({
    acceptance: fakeAcceptance({ state: 'expired' }),
    finishCriteria: fakeFinishCriteria({ present: ['worker-report', 'review-verdict'], acceptance: 'expired' }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-expired'))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'FINISH_CRITERIA_UNMET', 'the existing completion gate names the expiry')
    assert.equal(refused.error.details.workType, 'research')
    assert.equal(refused.error.details.humanAcceptance.observed, 'expired')
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'integrating', 'expiry does not move the task to needs-attention')
    assert.equal(fixture.graph.transitions.some(entry => entry.to === 'needs-attention'), false,
      'no new attention reason/path is invented for expiry')
    assert.equal(fixture.graph.transitions.some(entry => entry.to === 'done'), false)
    assert.equal(fixture.integrator.operation('op-expired').state, 'landed', 'the row is still open for a person')
    assert.deepEqual(fixture.git.calls, [])
  } finally {
    fixture.store.close()
  }
})

test('a cancelled acceptance is not "still pending": it falls to FINISH_CRITERIA_UNMET, never silent success', async () => {
  // Full T09/D-review F1: a cancelled decision projects to `none` (core's
  // acceptanceFromDecision: `cancelled → none`, and the acceptance port/decision reader
  // both use that mapping — the stop engine cancels a task's pending decisions before
  // its boundary). Only `pending` may wait; `none` must reach the T09 criteria, which
  // refuse an `always` work type. Before the fix, `none` was treated as pending forever:
  // ok, row `landed`, task `integrating`, no done, no refusal.
  const fixture = await nonGitFixture({
    acceptance: fakeAcceptance({ state: 'none' }),
    finishCriteria: fakeFinishCriteria({ present: ['worker-report', 'review-verdict'], acceptance: 'none' }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-cancelled-acceptance'))
    assert.equal(refused.ok, false, 'a cancelled acceptance is not a successful wait')
    assert.equal(refused.error.code, 'FINISH_CRITERIA_UNMET', 'the existing criteria gate names the missing acceptance')
    assert.equal(refused.error.details.workType, 'research')
    assert.equal(refused.error.details.humanAcceptance.observed, 'none', 'the projection of the cancelled decision')
    assert.equal(refused.error.details.humanAcceptance.missing, true)
    assert.equal(fixture.graph.transitions.some(entry => entry.to === 'done'), false)
    assert.equal(fixture.graph.transitions.some(entry => entry.to === 'needs-attention'), false,
      'no new attention reason/path is invented for a cancelled acceptance')
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'integrating')
    assert.equal(fixture.integrator.operation('op-cancelled-acceptance').state, 'landed', 'the row stays open at the durable step')
    assert.deepEqual(fixture.git.calls, [])
  } finally {
    fixture.store.close()
  }
})

test('missing evidence on a non-Git plan is FINISH_CRITERIA_UNMET with the criteria details', async () => {
  const publication = fakePublication()
  const fixture = await nonGitFixture({
    subject: publicationSubject('non-git-ops', 'none'),
    task: taskView('approved', 3, { workType: 'non-git-ops' }),
    publication,
    finishCriteria: fakeFinishCriteria({ present: [], acceptance: 'answered' }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-missing-evidence'))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'FINISH_CRITERIA_UNMET')
    assert.deepEqual(refused.error.details.missingEvidence, ['worker-report'])
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'integrating')
    assert.equal(fixture.graph.transitions.some(entry => entry.to === 'done'), false)
    assert.equal(fixture.integrator.operation('op-missing-evidence').state, 'landed')
    assert.deepEqual(fixture.git.calls, [])
    assert.equal(publication.calls.length, 0, 'the "none" plan publishes nothing even when the criteria refuse')
  } finally {
    fixture.store.close()
  }
})

// ---------------------------------------------------------------------------
// Typed refusals: review approved invariant, unsuitable mode, plan mismatch,
// publication refusal
// ---------------------------------------------------------------------------

test('a non-approved review refuses the non-Git admission before any ledger row or Git call', async () => {
  const fixture = await nonGitFixture({
    review: { ...APPROVED_REVIEW, state: 'changes-requested' },
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-stale'))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.equal(refused.error.details.reason, 'review-not-approved')
    assert.equal(ledgerCount(fixture.store), 0, 'the refusal wrote no ledger row')
    assert.deepEqual(fixture.git.calls, [], 'the refusal read no Git subject')
    assert.deepEqual(fixture.publication.calls, [], 'nothing was published')
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'approved')
  } finally {
    fixture.store.close()
  }
})

test('a Git landing strategy on a non-Git plan is a typed integration-mode refusal before any row', async () => {
  const fixture = await nonGitFixture()
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-wrong-mode', { strategy: 'rebase' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'integration-mode-mismatch')
    assert.equal(refused.error.details.integration, 'artifact-publish')
    assert.equal(refused.error.details.requestedStrategy, 'rebase')
    assert.equal(ledgerCount(fixture.store), 0)
    assert.deepEqual(fixture.git.calls, [])
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'approved')
  } finally {
    fixture.store.close()
  }
})

test('a Git-shape ledger row over a publication task is a typed plan mismatch at finalize', async () => {
  const fixture = await nonGitFixture({
    subject: publicationSubject('document', 'artifact-publish'),
    task: taskView('integrating', 4, { workType: 'document' }),
    finishCriteria: fakeFinishCriteria({ present: ['worker-report', 'design-doc'], acceptance: 'answered' }),
  })
  try {
    seedRow(fixture.store, {
      operationId: 'op-mismatch',
      state: 'landed',
      strategy: 'manual-receipt',
      baseSha: null,
      approvedHeadSha: null,
      approvedDiffHash: null,
      landedHeadSha: null,
      commitSha: null,
    })
    const refused = await fixture.integrator.finalize({ expectedRevision: 4, meta: meta({ operationId: 'op-mismatch' }) })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    assert.equal(refused.error.details.recordedIntegration, 'manual-receipt')
    assert.equal(refused.error.details.observedIntegration, 'artifact-publish')
    assert.equal(readRow(fixture.store, 'op-mismatch').state, 'landed', 'the refusal leaves the row as it was')
    assert.deepEqual(fixture.git.calls, [])
  } finally {
    fixture.store.close()
  }
})

test('a publication refusal is propagated typed and recorded on the open row', async () => {
  const publication = {
    calls: [],
    async publishDeliverable(request, callMeta) {
      this.calls.push(request)
      return core.fail(
        new core.MyWorkError('SECURITY_DENIED', 'dsh-mywork: source artifact belongs to another workspace', {
          details: { reason: 'foreign-workspace' },
        }),
        callMeta,
      )
    },
    async publicationOf(_operationId, callMeta) {
      return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused'), callMeta)
    },
  }
  const fixture = await nonGitFixture({ publication })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-refused-publication'))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'SECURITY_DENIED', 'the port refusal crosses the boundary typed')
    assert.equal(publication.calls.length, 1)
    const row = fixture.integrator.operation('op-refused-publication')
    assert.equal(row.state, 'landing', 'the effect never became durable, so the row is still landing')
    assert.notEqual(row.refusal, null, 'the refusal is recorded for an operator and replayed by the next pass')
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'integrating')
    assert.deepEqual(fixture.git.calls, [])
  } finally {
    fixture.store.close()
  }
})

test('a publication that does not name the approved deliverable is a typed refusal (returned record verified)', async () => {
  // Full T09/D-review F3: the record returned by the idempotent publishDeliverable is
  // the fact, and it is verified against what this operation asked to publish — not
  // merely accepted because `ok` was true. Here the port answers a record of another
  // kind: the integrator must refuse it typed and leave the row open, recording the
  // refusal, exactly as it treats a failed publish.
  const fixture = await nonGitFixture({ publication: fakePublication({ overrideKind: 'web-citation' }) })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand('op-bad-publication'))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
    assert.equal(refused.error.details.reason, 'publication-unverified')
    assert.equal(refused.error.details.expectedKind, 'worker-report')
    assert.deepEqual([...refused.error.details.problems], ['kind:web-citation'])
    const row = fixture.integrator.operation('op-bad-publication')
    assert.equal(row.state, 'landing', 'nothing durable was accepted, so the row is still landing')
    assert.notEqual(row.refusal, null, 'the refusal is recorded for an operator')
    assert.equal((await fixture.graph.get(TASK_ID)).state, 'integrating')
    assert.deepEqual(fixture.git.calls, [])
  } finally {
    fixture.store.close()
  }
})

// ---------------------------------------------------------------------------
// The real publication ledger: row, version, content hash, actor
// ---------------------------------------------------------------------------

/** Open the store the real publication port writes through. */
async function openRealPublicationStore() {
  const store = await storage.openStore({
    path: join(tempDir(), 'publication.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
      execution.createIntegrationMigration(INTEGRATION_VERSION),
      integrationWorkTypesCarrier.createIntegrationWorkTypesMigration(INTEGRATION_WORK_TYPES_VERSION),
      artifactPublishCarrier.createArtifactPublishMigration(INTEGRATION_VERSION + 2),
    ],
  })
  return store
}

/**
 * Seed the settled attempt the real publication port attributes the result to.
 *
 * The production port (C's F4 fix) refuses a publication whose attempt is not a
 * recorded settled attempt: a durable record that names an attempt nobody settled
 * would be a lie, so the fixture states the attempt's history instead of skipping it.
 * @param store - the publication store.
 */
function seedSettledAttempt(store) {
  store.transaction(tx => {
    execution.insertAttempt(tx, {
      id: ATTEMPT_ID,
      taskId: TASK_ID,
      workspaceId: WORKSPACE,
      agentId: 'agent-1',
      state: 'running',
      revision: 1,
      fence: 1,
      controllerEpoch: 1,
      leaseExpiresAt: 100_000,
      operationId: 'claim-1',
      createdAt: 100,
    })
    const settled = execution.settleAttempt(tx, ATTEMPT_ID, 'running', 'completed', 900, 1, 1)
    if (!settled) throw new Error('the fixture attempt could not be settled')
  })
}

test('the artifact-publish plan records a real immutable publication: row, version 1, content hash, owner actor', async () => {
  const store = await openRealPublicationStore()
  try {
    const graph = recordingGraph([taskView('approved', 3, { workType: 'research' })])
    const clock = manualClock(5_000)
    const bytes = new TextEncoder().encode('# research report\n\nthe cited findings')
    store.transaction(tx => evidence.putArtifact(tx, {
      artifactId: 'report-artifact-1',
      kind: 'worker-report',
      workspaceId: WORKSPACE,
      correlationId: 'corr-publish',
      contentType: 'text/markdown',
      bytes,
      taskId: TASK_ID,
      attemptId: ATTEMPT_ID,
    }, 4_500))
    seedSettledAttempt(store)
    const publication = publishCarrier.createArtifactPublication({
      store: () => store,
      graph: () => graph,
      clock,
      currentEpoch: () => CONTROLLER_EPOCH,
      publisher: Object.freeze({ kind: 'owner', id: 'owner' }),
    })
    const git = fakeGit()
    const integrator = buildIntegrator({
      store,
      git,
      graph,
      records: fakeRecords({ subject: publicationSubject('research', 'artifact-publish') }),
      // The release approval is the Git path's gate and must never be asked here; the
      // required port is composed inert so a call would throw.
      approval: fakeApproval(),
      acceptance: fakeAcceptance({ state: 'answered' }),
      publication,
      finishCriteria: fakeFinishCriteria({ present: ['worker-report', 'review-verdict'], acceptance: 'answered' }),
      clock,
      controllerEpoch: () => CONTROLLER_EPOCH,
    })

    const outcome = await integrator.integrate({
      attemptId: ATTEMPT_ID,
      expectedRevision: 3,
      meta: meta({ operationId: 'op-real-publication' }),
    })
    assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.error.code}: ${outcome.error.message}`)
    assert.equal(outcome.value.state, 'done')
    assert.equal(outcome.value.acceptance?.state, 'answered')
    assert.deepEqual(git.calls, [], 'the real publication path made no Git call')

    const rows = store.read(reader => reader.all("SELECT * FROM artifact_publish"))
    assert.equal(rows.length, 1, 'exactly one publication row')
    const row = rows[0]
    assert.equal(row['operation_id'], 'op-real-publication')
    assert.equal(row['task_id'], TASK_ID)
    assert.equal(row['attempt_id'], ATTEMPT_ID)
    assert.equal(row['kind'], 'worker-report')
    assert.equal(row['version'], 1, 'the first version of this task/kind deliverable')
    assert.equal(row['task_revision'], 4, 'the CAS witness is the integrating revision the publish was decided against')
    assert.equal(row['actor_kind'], 'owner')
    assert.equal(row['actor_id'], 'owner')
    const contentHash = row['content_hash']
    assert.equal(typeof contentHash, 'string')
    assert.match(contentHash, /^[0-9a-f]{64}$/)
    assert.equal(row['size'], bytes.byteLength)
    const artifact = store.read(reader => reader.get('SELECT hash, kind, task_id, attempt_id FROM artifacts WHERE artifact_id = ?', row['artifact_id']))
    assert.notEqual(artifact, undefined, 'the publication binds a stored immutable artifact')
    assert.equal(artifact['hash'], contentHash, 'the recorded hash is the hash of the stored bytes')
    assert.equal(artifact['kind'], 'worker-report')

    // The same operation replayed (a retried call after the settled row) answers the
    // recorded outcome; it neither mints a second version nor writes again.
    const replay = await integrator.integrate({
      attemptId: ATTEMPT_ID,
      expectedRevision: 3,
      meta: meta({ operationId: 'op-real-publication' }),
    })
    assert.equal(replay.ok, true)
    assert.equal(replay.value.state, 'done')
    assert.equal(store.read(reader => reader.all("SELECT * FROM artifact_publish")).length, 1, 'replay wrote no second version')
    assert.equal(store.read(reader => reader.all('SELECT * FROM artifacts')).length, 1, 'replay wrote no second artifact')
  } finally {
    store.close()
  }
})

test('the real publication path is idempotent under a crash retry: a partial row republishes to one version', async () => {
  const store = await openRealPublicationStore()
  try {
    const graph = recordingGraph([taskView('approved', 3, { workType: 'manual' })])
    const clock = manualClock(5_000)
    const bytes = new TextEncoder().encode('the operator attested the checklist')
    store.transaction(tx => evidence.putArtifact(tx, {
      artifactId: 'receipt-artifact-1',
      kind: 'manual-receipt',
      workspaceId: WORKSPACE,
      correlationId: 'corr-receipt',
      contentType: 'application/json',
      bytes,
      taskId: TASK_ID,
      attemptId: ATTEMPT_ID,
    }, 4_500))
    seedSettledAttempt(store)
    const publication = publishCarrier.createArtifactPublication({
      store: () => store,
      graph: () => graph,
      clock,
      currentEpoch: () => CONTROLLER_EPOCH,
      publisher: Object.freeze({ kind: 'owner', id: 'owner' }),
    })
    const integrator = (acceptanceState) => buildIntegrator({
      store,
      git: fakeGit(),
      graph,
      records: fakeRecords({ subject: publicationSubject('manual', 'manual-receipt') }),
      approval: fakeApproval(),
      acceptance: fakeAcceptance({ state: acceptanceState }),
      publication,
      finishCriteria: fakeFinishCriteria({ present: ['manual-receipt'], acceptance: 'answered' }),
      clock,
      controllerEpoch: () => CONTROLLER_EPOCH,
    })

    // The first pass publishes the durable effect, then a pending acceptance keeps
    // the operation open: the crash-window the retry must survive (W2).
    const first = await integrator('pending').integrate({
      attemptId: ATTEMPT_ID,
      expectedRevision: 3,
      meta: meta({ operationId: 'op-crash-window' }),
    })
    assert.equal(first.ok, true, first.ok ? '' : `${first.error.code}: ${first.error.message}`)
    assert.equal(first.value.state, 'landed')
    assert.equal(store.read(reader => reader.all('SELECT * FROM artifact_publish')).length, 1)

    // A later continuation pass resumes the open operation and answers with the same
    // publication record (same operation id, same content ⇒ one version), then the
    // answered acceptance closes it.
    const revision = (await graph.get(TASK_ID)).revision
    const resumed = await integrator('answered').finalize({
      expectedRevision: revision,
      meta: meta({ operationId: 'op-crash-window' }),
    })
    assert.equal(resumed.ok, true, resumed.ok ? '' : `${resumed.error.code}: ${resumed.error.message}`)
    assert.equal(resumed.value.state, 'done')
    const rows = store.read(reader => reader.all('SELECT version, content_hash, operation_id FROM artifact_publish'))
    assert.equal(rows.length, 1, 'the retry did not mint a second version or a second operation row')
    assert.equal(rows[0]['operation_id'], 'op-crash-window')
    assert.equal(rows[0]['version'], 1)
    assert.equal(store.read(reader => reader.all('SELECT * FROM artifacts')).length, 1)
  } finally {
    store.close()
  }
})
