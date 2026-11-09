/**
 * `resume-integration`: the recovery authority (T08-E, plan 24 §T08 `:410`).
 *
 * The suite states the two properties the card turns on: **refuse everything that
 * is not the exact, freshly approved, journal-reconciled record** — with the graph
 * and the ledger provably untouched — and **finish** exactly the three cases a
 * journal can prove: a landed commit to finalize, a landed commit to adopt, and a
 * landing that is still owed. It runs the real ledger store and a stateful Git
 * fake; only the controller composition is replaced by the factory under test
 * (the composition wiring and the `MyWorkApplication` verb are W5's).
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  APPROVED_HEAD,
  APPROVED_DIFF,
  ATTEMPT_ID,
  BASE_SHA,
  CHECKOUT,
  CONTROLLER_EPOCH,
  FOREIGN_HEAD,
  INTEGRATION_VERSION,
  LANDED_HEAD,
  OLD_OPERATION,
  TASK_ID,
  answer,
  artifactCount,
  auditCount,
  buildIntegrator,
  fakeApproval,
  fakeEscalation,
  fakeGates,
  fakeGit,
  fakeRecords,
  fakeWorktrees,
  freshGateId,
  ledgerCount,
  manualClock,
  meta,
  openLedgerStore,
  readRow,
  recordingGraph,
  resumeCommand,
  seedRow,
  taskView,
} from './lib/integration-ledger.mjs'
import { core, execution, repoRoot } from './lib/fixtures.mjs'

/** The module under test, imported from source: the composition wiring is W5's. */
const resumeModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'integration-resume.ts')).href
)

/** The built controller: the deployment composition the resume surface is wired into. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

/** `meta.operationId` of the resume command every case sends. */
const COMMAND_OPERATION = 'cmd-resume-1'

/** The ledger identity every case derives. */
const RESUME_OPERATION = execution.integrationResumeOperationId(OLD_OPERATION, COMMAND_OPERATION)

/** The fresh gate id every case derives. */
const FRESH_GATE = freshGateId(RESUME_OPERATION)

/** An approval port whose seam is missing: a typed refusal before anything moves. */
function missingApproval() {
  return {
    async request(operation, meta) {
      return core.fail(
        new core.MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the approval seam is not composed', {
          details: { reason: 'approval-seam-missing' },
        }),
        meta,
      )
    },
    async read(operation, meta) {
      return core.fail(
        new core.MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the approval seam is not composed', {
          details: { reason: 'approval-seam-missing' },
        }),
        meta,
      )
    },
  }
}

/**
 * One composed-once harness: a real store, the stateful Git fake, the adapter
 * graph, the integrator over fake ports, and the resume factory under test.
 * @param options - per-case overrides of the state and the seams.
 */
async function harness(options = {}) {
  const store = await openLedgerStore()
  const clock = manualClock()
  const epoch = Object.hasOwn(options, 'epoch') ? options.epoch : CONTROLLER_EPOCH
  const currentEpoch = options.currentEpoch ?? (() => epoch)
  const git = fakeGit(options.git)
  const graph = recordingGraph([
    options.task ?? taskView(options.taskState ?? 'needs-attention', options.taskRevision ?? 7),
  ])
  const records = fakeRecords(options.records)
  const gates = fakeGates(git)
  const escalation = fakeEscalation()
  const approval = fakeApproval(options.approval)
  const integrator = buildIntegrator({ store, git, graph, records, gates, escalation, approval, clock, controllerEpoch: currentEpoch })
  const resumePort = {
    forward: options.crashOnResume === true
      ? async () => {
          throw new Error('simulated crash between the transition and the ledger row')
        }
      : command => integrator.resumeIntegration(command),
    async resumeIntegration(command) {
      return resumePort.forward(command)
    },
  }
  const surface = resumeModule.createIntegrationResume({
    store: () => store,
    graph,
    git: () => (options.gitMissing === true ? undefined : git),
    worktrees: options.worktreesMissing === true ? undefined : fakeWorktrees(),
    checkout: CHECKOUT,
    approval: options.approvalMissing === true ? missingApproval() : approval,
    resume: resumePort,
    clock,
    currentEpoch,
  })
  if (options.seed !== false) seedRow(store, options.seedRow)
  return { store, clock, git, graph, records, gates, escalation, approval, integrator, resumePort, surface }
}

/** Assert nothing about the graph moved: state, revision and transition journal. */
async function assertGraphStill(graph, state, revision) {
  const task = await graph.get(TASK_ID)
  assert.equal(task.state, state, 'the task state must not move on a refusal')
  assert.equal(task.revision, revision, 'the task revision must not move on a refusal')
  assert.deepEqual(graph.transitions, [], 'the graph must not have been asked to transition')
}

for (const boundary of ['journal', 'approval', 'graph']) {
  test(`recovery fences lease loss after ${boundary} before the next effect`, async () => {
    let epoch = CONTROLLER_EPOCH
    const h = await harness({ currentEpoch: () => epoch, approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] } })
    if (boundary === 'journal') {
      const read = h.git.resolveHead.bind(h.git)
      h.git.resolveHead = async (...args) => { const result = await read(...args); epoch = undefined; return result }
    } else if (boundary === 'approval') {
      const read = h.approval.read.bind(h.approval)
      h.approval.read = async (...args) => { const result = await read(...args); epoch = undefined; return result }
    } else {
      const move = h.graph.transition.bind(h.graph)
      h.graph.transition = async (...args) => { const task = await move(...args); epoch = undefined; return task }
    }
    const result = await h.surface.resumeIntegration(resumeCommand())
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'LEASE_LOST')
    assert.equal(readRow(h.store, RESUME_OPERATION), undefined, 'a stale owner creates no recovery row')
    assert.equal(artifactCount(h.store), boundary === 'graph' ? 1 : 0)
    assert.equal(auditCount(h.store), boundary === 'graph' ? 1 : 0)
    if (boundary === 'journal') assert.equal(h.approval.calls.length, 0)
    if (boundary !== 'graph') await assertGraphStill(h.graph, 'needs-attention', 7)
    assert.equal(h.git.calls.some(call => ['land', 'commit', 'abortLanding'].includes(call.op)), false)
  })
}

test('a completed recovery replays its journal without lease or further effects', async () => {
  let epoch = CONTROLLER_EPOCH
  const h = await harness({ currentEpoch: () => epoch, approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] } })
  const first = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(first.ok, true)
  const calls = h.git.calls.length
  epoch = undefined
  const replay = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(replay.ok, true)
  assert.equal(replay.value.status, 'already-completed')
  assert.equal(h.git.calls.length, calls)
  assert.equal(artifactCount(h.store), 1)
})

test('a recovery settled in attention replays its refusal without lease', async () => {
  let epoch = CONTROLLER_EPOCH
  const h = await harness({ currentEpoch: () => epoch, approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] } })
  const land = h.git.land.bind(h.git)
  h.git.land = async (...args) => {
    const result = await land(...args)
    return core.ok({ ...result.value, conflicted: true, conflictedPaths: ['work.txt'] }, args[1])
  }
  const first = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(first.ok, false)
  assert.equal(readRow(h.store, RESUME_OPERATION).state, 'needs-attention')
  const calls = h.git.calls.length
  epoch = undefined
  const replay = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(replay.ok, false)
  assert.equal(replay.error.code, first.error.code)
  assert.deepEqual(replay.error.details, first.error.details)
  assert.equal(h.git.calls.length, calls)
})

test('mutating caller metadata cannot transfer an in-flight recovery to a new epoch', async () => {
  let epoch = CONTROLLER_EPOCH
  const h = await harness({ currentEpoch: () => epoch, approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] } })
  const command = resumeCommand({ meta: { ...meta() } })
  const read = h.approval.read.bind(h.approval)
  h.approval.read = async (...args) => {
    const result = await read(...args)
    epoch += 1
    command.meta.controllerEpoch = epoch
    return result
  }
  const result = await h.surface.resumeIntegration(command)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'LEASE_LOST')
  assert.equal(artifactCount(h.store), 0)
  await assertGraphStill(h.graph, 'needs-attention', 7)
})

test('a resume files a fresh gate and consumes no previous verdict (E-fresh-01)', async () => {
  const h = await harness({
    approval: { decisions: [['gate-old-decision', { decisionId: 'gate-old-decision', state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.status, 'awaiting-approval')
  assert.equal(result.value.operationId, RESUME_OPERATION)
  assert.equal(result.value.decisionId, FRESH_GATE)
  assert.notEqual(FRESH_GATE, 'gate-old-decision', 'the settled verdict is not this resume’s gate')
  assert.equal(result.value.taskRevision, 7)

  // Nothing moved: one ledger row (the settled one), no artifact, no transition.
  assert.equal(ledgerCount(h.store), 1)
  assert.equal(readRow(h.store, RESUME_OPERATION), undefined, 'awaiting approval writes no ledger row')
  assert.equal(artifactCount(h.store), 0, 'awaiting approval writes no provenance')
  assert.equal(auditCount(h.store), 0)
  await assertGraphStill(h.graph, 'needs-attention', 7)

  // The previous verdict is still there and still answered, untouched.
  assert.equal(h.approval.decisions.get('gate-old-decision').state, 'approved')
  assert.equal((await readRow(h.store, OLD_OPERATION)).state, 'needs-attention')
})

test('answering the fresh gate resumes a landed journal by finalizing only (E-journal-01)', async () => {
  const h = await harness({
    seedRow: { landedHeadSha: LANDED_HEAD, commitSha: LANDED_HEAD },
    git: { targetHead: LANDED_HEAD },
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.status, 'resumed')
  assert.equal(result.value.reconciliation, 'commit-landed')
  assert.equal(result.value.integration.operationId, RESUME_OPERATION)

  // No landing: the commit already existed, only the book was owed.
  assert.equal(h.git.calls.filter(call => call.op === 'land').length, 0, 'a landed journal must not land again')
  assert.equal(h.git.calls.filter(call => call.op === 'commit').length, 0)
  assert.equal(h.git.state.targetHead, LANDED_HEAD, 'the repository head is unchanged')

  const task = await h.graph.get(TASK_ID)
  assert.equal(task.state, 'done')
  assert.equal(task.revision, 9, 'needs-attention → integrating → done')
  assert.deepEqual(h.graph.transitions, [
    { id: TASK_ID, to: 'integrating' },
    { id: TASK_ID, to: 'done' },
  ])

  const resumeRow = readRow(h.store, RESUME_OPERATION)
  assert.equal(resumeRow.state, 'done')
  assert.equal(resumeRow.landedHeadSha, LANDED_HEAD)
  assert.equal(resumeRow.commitSha, LANDED_HEAD)
  assert.equal(resumeRow.decisionMarker, FRESH_GATE)
  assert.equal(resumeRow.taskId, TASK_ID)
  assert.equal(resumeRow.attemptId, ATTEMPT_ID)
  assert.equal(resumeRow.baseSha, BASE_SHA)
  assert.equal(resumeRow.approvedHeadSha, APPROVED_HEAD)
  assert.equal(resumeRow.approvedDiffHash, APPROVED_DIFF)
  // The settled row is byte-identical: a recovery never reopens it.
  const previous = readRow(h.store, OLD_OPERATION)
  assert.equal(previous.state, 'needs-attention')
  assert.equal(previous.landedHeadSha, LANDED_HEAD)
  // Provenance: one immutable artifact naming the resume, plus its audit row.
  assert.equal(artifactCount(h.store), 1)
  assert.equal(auditCount(h.store), 1)

  // The fresh approval was the one consumed; the resume row names it.
  assert.equal(h.approval.calls.filter(call => call.op === 'request').length, 1)
})

test('a landed journal finalizes even after the attempt worktree was retained away (E1)', async () => {
  // The worktree retention may remove the attempt's checkout long before a human
  // resumes the integration. Case A is proven by the settled ledger and the target
  // head alone, so it must not depend on the attempt worktree existing.
  const h = await harness({
    worktreesMissing: true,
    seedRow: { landedHeadSha: LANDED_HEAD, commitSha: LANDED_HEAD },
    git: { targetHead: LANDED_HEAD },
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.equal(result.value.status, 'resumed')
  assert.equal(result.value.reconciliation, 'commit-landed')
  assert.equal(h.git.calls.filter(call => call.op === 'land').length, 0, 'a landed journal is finalized, not landed')
  assert.equal(readRow(h.store, RESUME_OPERATION).state, 'done')
  assert.equal((await h.graph.get(TASK_ID)).state, 'done')
})

test('a non-landed journal without the worktree refuses journal-unreadable (E1 limit)', async () => {
  const h = await harness({
    worktreesMissing: true,
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(result.error.details.reason, 'journal-unreadable')
  assert.equal(readRow(h.store, RESUME_OPERATION), undefined, 'nothing landed, nothing is booked')
  assert.equal(artifactCount(h.store), 0)
  await assertGraphStill(h.graph, 'needs-attention', 7)
})

test('a commit the ledger lost is adopted and finalized, never re-landed (E-journal-02)', async () => {
  const h = await harness({
    git: { targetHead: LANDED_HEAD },
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.status, 'resumed')
  assert.equal(result.value.reconciliation, 'commit-adopted-from-journal')
  assert.equal(h.git.calls.filter(call => call.op === 'land').length, 0, 'an adopted commit is not landed')
  assert.equal(h.git.state.targetHead, LANDED_HEAD)

  const resumeRow = readRow(h.store, RESUME_OPERATION)
  assert.equal(resumeRow.state, 'done')
  assert.equal(resumeRow.landedHeadSha, LANDED_HEAD, 'the adopted head is recorded')
  assert.equal(resumeRow.commitSha, LANDED_HEAD)
  assert.equal((await h.graph.get(TASK_ID)).state, 'done')
})

test('a foreign commit carrying the wrong diff is refused and nothing is rewritten (E-journal-04)', async () => {
  const h = await harness({
    git: { targetHead: FOREIGN_HEAD },
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'STALE_REVISION')
  assert.equal(result.error.details.reason, 'target-head-moved')
  assert.equal(result.error.details.targetHeadSha, FOREIGN_HEAD)
  assert.equal(result.error.details.baseSha, BASE_SHA)

  // No merge, no revert, no reset: the repository and the graph are untouched.
  assert.equal(h.git.state.targetHead, FOREIGN_HEAD, 'the repository head is unchanged')
  assert.equal(h.git.calls.filter(call => call.op === 'land' || call.op === 'commit' || call.op === 'abortLanding').length, 0)
  assert.equal(ledgerCount(h.store), 1)
  assert.equal(readRow(h.store, RESUME_OPERATION), undefined)
  assert.equal(artifactCount(h.store), 0)
  await assertGraphStill(h.graph, 'needs-attention', 7)
})

test('nothing landed: the integrator lands once under the fresh approval (E-journal-03)', async () => {
  const h = await harness({
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.status, 'resumed')
  assert.equal(result.value.reconciliation, 'nothing-landed')
  const lands = h.git.calls.filter(call => call.op === 'land')
  assert.equal(lands.length, 1, 'the landing is owed and happens exactly once')
  assert.equal(lands[0].revision, APPROVED_HEAD, 'the approved head is what lands')
  assert.equal(h.git.calls.filter(call => call.op === 'commit').length, 1)

  const resumeRow = readRow(h.store, RESUME_OPERATION)
  assert.equal(resumeRow.state, 'done')
  assert.equal(resumeRow.landedHeadSha, LANDED_HEAD)
  assert.equal((await h.graph.get(TASK_ID)).state, 'done')
})

test('the second call of a completed resume replays instead of writing again', async () => {
  const h = await harness({
    seedRow: { landedHeadSha: LANDED_HEAD, commitSha: LANDED_HEAD },
    git: { targetHead: LANDED_HEAD },
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const first = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(first.ok, true, first.ok ? '' : first.error.message)
  assert.equal(first.value.status, 'resumed')
  const landsAfterFirst = h.git.calls.filter(call => call.op === 'land').length
  const rowsAfterFirst = ledgerCount(h.store)
  const revisionAfterFirst = (await h.graph.get(TASK_ID)).revision

  const second = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(second.ok, true, second.ok ? '' : second.error.message)
  assert.equal(second.value.status, 'already-completed', 'a replayed resume reports the settled book')
  assert.equal(second.value.operationId, RESUME_OPERATION)
  assert.equal(ledgerCount(h.store), rowsAfterFirst, 'no second resume row')
  assert.equal(h.git.calls.filter(call => call.op === 'land').length, landsAfterFirst, 'no second landing')
  assert.equal((await h.graph.get(TASK_ID)).revision, revisionAfterFirst, 'no second transition')

  const stats = h.surface.stats()
  assert.equal(stats.resumed, 1)
  assert.equal(stats.alreadyCompleted, 1)
  assert.equal(stats.retained, 2)
  assert.equal(h.surface.entries().length, 2)
  assert.deepEqual(h.surface.entries().map(entry => entry.outcome), ['resumed', 'already-completed'])
})

test('a previous operation already done reports already-completed and writes nothing (E-done-01)', async () => {
  const h = await harness({
    seedRow: { state: 'done', landedHeadSha: LANDED_HEAD, commitSha: LANDED_HEAD, graphRevision: 9 },
    git: { targetHead: LANDED_HEAD },
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.status, 'already-completed')
  assert.equal(ledgerCount(h.store), 1, 'no resume row is created for a settled operation')
  assert.equal(artifactCount(h.store), 0)
  assert.equal(h.git.calls.length, 0, 'a replay reads no git state')
  await assertGraphStill(h.graph, 'needs-attention', 7)
})

test('a crash between the transition and the ledger is finished by the retry (E-retry-01)', async () => {
  const h = await harness({
    crashOnResume: true,
    approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] },
  })
  await assert.rejects(() => h.surface.resumeIntegration(resumeCommand()), /simulated crash/)

  // The durable state after the crash: the task moved, the provenance exists, the
  // resume ledger row does not.
  assert.equal((await h.graph.get(TASK_ID)).state, 'integrating')
  assert.equal((await h.graph.get(TASK_ID)).revision, 8)
  assert.equal(readRow(h.store, RESUME_OPERATION), undefined)
  assert.equal(ledgerCount(h.store), 1)
  assert.equal(artifactCount(h.store), 1)
  assert.equal(h.surface.stats().failed, 1)

  // The retry: same command id, same fresh decision, the E2 crash window.
  h.resumePort.forward = command => h.integrator.resumeIntegration(command)
  const retry = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(retry.ok, true, retry.ok ? '' : retry.error.message)
  assert.equal(retry.value.status, 'resumed')
  assert.equal(retry.value.operationId, RESUME_OPERATION)
  assert.equal(ledgerCount(h.store), 2, 'exactly one resume row')
  assert.equal(h.git.calls.filter(call => call.op === 'land').length, 1, 'landed exactly once')
  const task = await h.graph.get(TASK_ID)
  assert.equal(task.state, 'done')
  assert.equal(task.revision, 9)
  assert.equal(h.surface.stats().resumed, 1)
})

test('every missing binding refuses typed and moves nothing (E-missing-01…08)', async () => {
  /** One case: build a harness, send the command, and assert the refusal and the untouched world. */
  async function expectRefusal(name, options, overrides, code, reason) {
    const h = await harness(options)
    const before = await h.graph.get(TASK_ID)
    const result = await h.surface.resumeIntegration(resumeCommand(overrides))
    assert.equal(result.ok, false, `${name} must be refused`)
    assert.equal(result.error.code, code, `${name}: the §42 code`)
    if (reason !== undefined) assert.equal(result.error.details.reason, reason, `${name}: the reason detail`)
    assert.equal(ledgerCount(h.store), 1, `${name}: the ledger must not grow`)
    assert.equal(readRow(h.store, RESUME_OPERATION), undefined, `${name}: no resume row`)
    assert.equal(artifactCount(h.store), 0, `${name}: no provenance`)
    await assertGraphStill(h.graph, before.state, before.revision)
  }

  await expectRefusal(
    'E-missing-01 stale revision',
    {},
    { expectedRevision: 6 },
    'STALE_REVISION',
    'revision-stale',
  )
  await expectRefusal(
    'E-missing-02 stale epoch',
    {},
    { meta: meta({ controllerEpoch: CONTROLLER_EPOCH - 1 }) },
    'LEASE_LOST',
    'epoch-stale',
  )
  await expectRefusal(
    'E-missing-03 no lease at all',
    { epoch: undefined },
    {},
    'LEASE_LOST',
    'epoch-stale',
  )
  await expectRefusal(
    'E-missing-04 previous record absent',
    {},
    { previousOperationId: 'integrate-absent' },
    'TASK_CONFLICT',
    'integration-not-found',
  )
  await expectRefusal(
    'E-missing-05 base mismatch',
    {},
    { expectedBaseSha: 'e'.repeat(40) },
    'CONTRACT_MISMATCH',
    'integration-record-mismatch',
  )
  await expectRefusal(
    'E-missing-06 approved head mismatch',
    {},
    { expectedApprovedHeadSha: FOREIGN_HEAD },
    'CONTRACT_MISMATCH',
    'integration-record-mismatch',
  )
  await expectRefusal(
    'E-missing-07 task not needs-attention',
    { taskState: 'ready' },
    {},
    'TASK_CONFLICT',
    'task-not-needs-attention',
  )
  await expectRefusal(
    'E-missing-08 no fresh approval',
    { approvalMissing: true },
    {},
    'ADAPTER_UNAVAILABLE',
    'approval-seam-missing',
  )
})

test('a missing Git or worktree seam refuses before the graph moves', async () => {
  const noGit = await harness({ gitMissing: true, approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] } })
  const noGitResult = await noGit.surface.resumeIntegration(resumeCommand())
  assert.equal(noGitResult.ok, false)
  assert.equal(noGitResult.error.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(noGitResult.error.details.reason, 'git-unavailable')
  await assertGraphStill(noGit.graph, 'needs-attention', 7)

  const noWorktrees = await harness({ worktreesMissing: true, approval: { decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] } })
  const noWorktreesResult = await noWorktrees.surface.resumeIntegration(resumeCommand())
  assert.equal(noWorktreesResult.ok, false)
  assert.equal(noWorktreesResult.error.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(noWorktreesResult.error.details.reason, 'journal-unreadable')
  await assertGraphStill(noWorktrees.graph, 'needs-attention', 7)
})

test('a non-Git settled operation is refused as an unsupported recovery, writing nothing', async () => {
  // Full T09/D-review F4(a): the recovery journal is Git-shaped, so the authority
  // must answer the typed capability refusal for a non-Git ledger row — before the
  // journal, the fresh approval, or the task transition. Without this test the branch
  // could be deleted and the suite would stay green.
  const h = await harness({
    taskState: 'needs-attention',
    seedRow: {
      state: 'needs-attention',
      strategy: 'artifact-publish',
      baseSha: null,
      approvedHeadSha: null,
      approvedDiffHash: null,
      landedHeadSha: null,
      commitSha: null,
      decisionMarker: null,
    },
  })
  const result = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(result.error.details.reason, 'non-git-recovery-unsupported')
  assert.equal(result.error.details.strategy, 'artifact-publish')
  // Nothing was read from Git, no fresh approval was filed, no recovery row exists.
  assert.deepEqual(h.git.calls, [], 'the Git-shaped journal was never read')
  assert.deepEqual(h.approval.calls, [], 'no fresh approval was filed')
  assert.equal(readRow(h.store, RESUME_OPERATION), undefined, 'no recovery row was written')
  assert.equal(ledgerCount(h.store), 1, 'the settled row is untouched')
  await assertGraphStill(h.graph, 'needs-attention', 7)
})

test('the command rejects a malformed shape without touching a port', async () => {
  const h = await harness({})
  const malformed = [
    {},
    { ...resumeCommand(), taskId: '' },
    { ...resumeCommand(), previousOperationId: '   ' },
    { ...resumeCommand(), expectedBaseSha: 'not-a-sha' },
    { ...resumeCommand(), expectedRevision: -1 },
    { ...resumeCommand(), meta: { operationId: 'x', correlationId: 'y' } },
  ]
  for (const command of malformed) {
    const result = await h.surface.resumeIntegration(command)
    assert.equal(result.ok, false, `malformed command ${JSON.stringify(command)} must be refused`)
    assert.equal(result.error.code, 'CONTRACT_MISMATCH')
    assert.equal(result.error.details.reason, 'invalid-command')
  }
  assert.equal(ledgerCount(h.store), 1)
  assert.equal(h.graph.transitions.length, 0)
  assert.equal(h.surface.stats().refused, malformed.length)
})

test('the resume outcome exposes the bounded acceptance records', async () => {
  const h = await harness({
    seedRow: { landedHeadSha: LANDED_HEAD, commitSha: LANDED_HEAD },
    git: { targetHead: LANDED_HEAD },
  })
  const pending = await h.surface.resumeIntegration(resumeCommand())
  assert.equal(pending.ok, true)
  assert.equal(pending.value.status, 'awaiting-approval')
  assert.deepEqual(h.surface.stats(), {
    resumed: 0,
    alreadyCompleted: 0,
    awaitingApproval: 1,
    refused: 0,
    deferred: 0,
    failed: 0,
    retained: 1,
    evicted: 0,
    byCode: {},
  })
  const entry = h.surface.entries()[0]
  assert.equal(entry.operationId, RESUME_OPERATION)
  assert.equal(entry.previousOperationId, OLD_OPERATION)
  assert.equal(entry.taskId, TASK_ID)
  assert.equal(entry.outcome, 'awaiting-approval')
  assert.equal(entry.reason, `waiting for approval "${FRESH_GATE}"`)
})

test('the composed integration surface re-enters a settled operation (deployment composition)', async () => {
  const store = await openLedgerStore()
  const clock = manualClock()
  store.transaction(tx => {
    execution.insertAttempt(tx, {
      id: ATTEMPT_ID,
      taskId: TASK_ID,
      workspaceId: 'ws-1',
      agentId: 'Neo-1',
      state: 'running',
      revision: 6,
      fence: 17,
      controllerEpoch: 1,
      leaseExpiresAt: 10_000,
      operationId: 'claim-1',
      createdAt: 100,
    })
    execution.settleAttempt(tx, ATTEMPT_ID, 'running', 'completed', 900, 6, 17)
  })
  const git = fakeGit({ targetHead: LANDED_HEAD })
  const graph = recordingGraph([taskView('needs-attention', 7)])
  const queue = {
    queueOf(taskId) {
      return taskId !== TASK_ID ? [] : [{
        reviewId: 'R-1',
        attemptId: ATTEMPT_ID,
        taskId: TASK_ID,
        workspaceId: 'ws-1',
        workerAgentId: 'Neo-1',
        headSha: APPROVED_HEAD,
        diffHash: APPROVED_DIFF,
        state: 'approved',
        revision: 3,
        reviewerId: 'Neo-2',
        requestedAt: 1_000,
        updatedAt: 1_000,
      }]
    },
  }
  const gates = {
    async run(request, meta) {
      return core.ok({
        headSha: request.headSha,
        results: [{ id: 'tests', headSha: request.headSha, exitCode: 0, verdict: 'pass', artifactRef: { artifactId: 'gate-1', hash: 'f'.repeat(64) } }],
      })
    },
  }
  const attention = {
    async attention() {
      return core.ok('attention-marker')
    },
    async decision() {
      return core.ok('decision-marker')
    },
  }
  const approval = fakeApproval({ decisions: [[FRESH_GATE, { decisionId: FRESH_GATE, state: 'approved' }]] })
  const composition = controller.createIntegrationComposition({
    controllerEpoch: () => CONTROLLER_EPOCH,
    store: () => store,
    graph,
    queue: () => queue,
    git: () => git,
    gates: () => gates,
    attention,
    approval,
    // T09: the required finish-criteria port; this scenario's `code` facts are
    // satisfied by the reviewed diff and the recorded green gate run.
    finishCriteria: {
      async factsFor(_taskId, _attemptId, callMeta) {
        return core.ok(Object.freeze({ present: Object.freeze(['diff', 'test-report']), acceptance: 'none' }), callMeta)
      },
    },
    // Full T09: the two non-Git ports are required composition dependencies; this
    // recovery scenario is the accepted Git path, so they must never be called.
    acceptance: {
      async request() {
        throw new Error('the Git resume path must not request a work acceptance')
      },
      async read() {
        throw new Error('the Git resume path must not read a work acceptance')
      },
    },
    publication: {
      async publishDeliverable() {
        throw new Error('the Git resume path must not publish a deliverable')
      },
      async publicationOf() {
        throw new Error('the Git resume path must not read a publication')
      },
    },
    clock,
    integrationSchemaVersion: () => INTEGRATION_VERSION,
    checkout: CHECKOUT,
    worktrees: fakeWorktrees(),
  })
  const surface = resumeModule.createIntegrationResume({
    store: () => store,
    graph,
    git: () => git,
    worktrees: fakeWorktrees(),
    checkout: CHECKOUT,
    approval,
    resume: { resumeIntegration: command => composition.resumeIntegration(command) },
    clock,
    currentEpoch: () => CONTROLLER_EPOCH,
  })
  seedRow(store, { landedHeadSha: LANDED_HEAD, commitSha: LANDED_HEAD })

  const result = await surface.resumeIntegration(resumeCommand())
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.equal(result.value.status, 'resumed')
  assert.equal(result.value.reconciliation, 'commit-landed')
  // The integrator the deployment composed wrote the resume row for real.
  assert.equal(composition.operation(RESUME_OPERATION).state, 'done')
  assert.equal((await graph.get(TASK_ID)).state, 'done')
  assert.equal(git.calls.filter(call => call.op === 'land').length, 0, 'a landed journal is finalized, not landed')
})

