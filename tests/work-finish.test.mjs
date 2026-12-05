/**
 * Work types and finish criteria: T09's code milestone (ADR028; plan 26 §B).
 *
 * The plan allows a partial T09 and forbids claiming the rest, so this suite
 * proves exactly the part the plan names and marks the boundary explicitly:
 *
 * - **B1 contracts.** Six closed `WORK_TYPES` in ADR028 order, the `FINISH_CRITERIA`
 *   table as a literal transcription of ADR028 (`requiredEvidence`,
 *   `verification`, `integrationStrategy`, `humanAcceptance`), a total
 *   `resolveFinishCriteria` (absent ⇒ `code`), and the four additive
 *   `ArtifactKind`s with the previous thirteen untouched.
 * - **B2 evaluator.** The pure core function names **every** missing evidence kind
 *   and the missing human acceptance in a typed `FINISH_CRITERIA_UNMET`; no I/O,
 *   no store, no clock. A substituted kind never satisfies a requirement.
 * - **B3 work type in the runtime.** The Beads adapter projects its reserved
 *   metadata key onto the additive optional `Task.workType`, and the worker
 *   admission carries it; absent stays `code`.
 * - **B4 done gating.** The integrator asks a required `FinishCriteriaPort` in
 *   `finalizeRow` immediately before `integrating → done`; a refusal writes
 *   nothing, moves nothing, and leaves the task `integrating` for a retry.
 * - **B5 runnable capabilities (full T09).** All six declared types run the one
 *   `isolated-session` execution plan; what differs between them is the plan's
 *   integration, acceptance and required evidence. The plan is fixed on the
 *   attempt durably (`attempt.work_type`) by the §9 claim that mints it, and a
 *   resumed/launched attempt is revalidated against the task's current plan — a
 *   mismatch or an unreadable work type is a typed `CAPABILITY_UNSUPPORTED`, never
 *   a silently-executed code path.
 *
 * The boundary is asserted as data, not as prose: `RUNNABLE_WORK_TYPES` is all six,
 * and since slice D the integrator dispatches on the recorded plan — the section E
 * fixture proves the publication admission, the pending/answered acceptance and the
 * plan-mismatch refusal at the integrator seam. The composed six-type E2E matrix
 * remains slice E's file (`tests/work-types-e2e.test.mjs`); this suite does not
 * claim it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createAttemptFakes } from './lib/attempt-fakes.mjs'
import { adapterSdk, adapterTesting, beads, contracts, core, evidence, execution, lease, storage } from './lib/fixtures.mjs'
import * as ledger from './lib/integration-ledger.mjs'
import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

// F1 of the T09 review: the composed regression raises the **production
// application** (`createMyWorkApplication`), so the home is a scratch directory
// before the controller bundle is imported — the live profile is never addressed.
scratchDshHome('work-finish')
assertScratchHome()

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller package: the production composition root. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

// ---------------------------------------------------------------------------
// Temp directories
// ---------------------------------------------------------------------------

const tempDirs = []

/** Applications the composed regression started; a failing assertion must not leak one. */
const startedApps = []

/** Scratch DSH homes the composed regression created. */
const tempHomes = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-work-finish-'

/** A fresh temporary directory, removed when the suite ends. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

/** A fresh scratch DSH home for one application. */
function tempHome() {
  const dir = tempDir()
  tempHomes.push(dir)
  return dir
}

after(async () => {
  for (const app of startedApps) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`work-finish: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the database file locked on Windows.
    }
  }
})

// ---------------------------------------------------------------------------
// A. B1: the contract — closed vocabulary, ADR028 table, total resolver
// ---------------------------------------------------------------------------

test('WORK_TYPES is exactly the six ADR028 types, in the ADR order, closed', () => {
  assert.deepEqual([...contracts.WORK_TYPES], ['code', 'research', 'analysis', 'document', 'manual', 'non-git-ops'])
  assert.ok(Object.isFrozen(contracts.WORK_TYPES), 'the work-type vocabulary is closed')
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(contracts.isWorkType(workType), true, `${workType} must be a work type`)
  }
  // There is no seventh type: not a category, not a synonym, not an empty string.
  for (const value of ['test', 'ops', 'coding', 'non_git_ops', 'documentation', 'CODE', '', null, undefined, 0]) {
    assert.equal(contracts.isWorkType(value), false, `${String(value)} must not be a work type`)
  }
})

test('FINISH_CRITERIA transcribes the ADR028 table literally, one frozen row per type', () => {
  assert.deepEqual(Object.keys(contracts.FINISH_CRITERIA), [...contracts.WORK_TYPES], 'one row per type, ADR order')
  assert.ok(Object.isFrozen(contracts.FINISH_CRITERIA))

  const EXPECTED = {
    code: {
      requiredEvidence: ['diff', 'test-report'],
      verification: ['build', 'test', 'boundary'],
      integrationStrategy: 'git-merge',
      humanAcceptance: 'on-integration',
    },
    research: {
      requiredEvidence: ['worker-report', 'review-verdict'],
      verification: ['source-citation', 'claim-support'],
      integrationStrategy: 'artifact-publish',
      humanAcceptance: 'always',
    },
    analysis: {
      requiredEvidence: ['worker-report', 'review-verdict'],
      verification: ['claim-support', 'data-provenance'],
      integrationStrategy: 'artifact-publish',
      humanAcceptance: 'always',
    },
    document: {
      requiredEvidence: ['worker-report', 'design-doc'],
      verification: ['structure', 'terminology', 'link-check'],
      integrationStrategy: 'artifact-publish',
      humanAcceptance: 'always',
    },
    manual: {
      requiredEvidence: ['manual-receipt'],
      verification: ['operator-attested-checklist'],
      integrationStrategy: 'manual-receipt',
      humanAcceptance: 'always',
    },
    'non-git-ops': {
      requiredEvidence: ['worker-report'],
      verification: ['command-receipt'],
      integrationStrategy: 'none',
      humanAcceptance: 'always',
    },
  }
  for (const [workType, expected] of Object.entries(EXPECTED)) {
    const row = contracts.FINISH_CRITERIA[workType]
    assert.deepEqual({ ...row, requiredEvidence: [...row.requiredEvidence], verification: [...row.verification] }, expected, `${workType} row`)
    assert.ok(Object.isFrozen(row), `${workType} row is frozen`)
    assert.ok(Array.isArray(row.requiredEvidence), `${workType} evidence is a list`)
    assert.ok(Object.isFrozen(row.requiredEvidence), `${workType} evidence list frozen`)
    assert.ok(Object.isFrozen(row.verification), `${workType} verification list frozen`)
    // Every field is a member of its closed vocabulary; nothing free-text-shaped.
    for (const kind of row.requiredEvidence) {
      assert.ok(contracts.ARTIFACT_KINDS.includes(kind), `${workType}: ${kind} must be an ArtifactKind`)
    }
    for (const name of row.verification) {
      assert.ok(contracts.VERIFICATION_NAMES.includes(name), `${workType}: ${name} must be a verification name`)
    }
    assert.ok(contracts.INTEGRATION_STRATEGIES.includes(row.integrationStrategy), `${workType}: strategy vocabulary`)
    assert.ok(contracts.HUMAN_ACCEPTANCES.includes(row.humanAcceptance), `${workType}: acceptance vocabulary`)
    // A verification name is a name, never a command/executable surface.
    for (const name of row.verification) {
      assert.match(name, /^[a-z][a-z-]*$/, `${name} is a closed kebab-case name`)
    }
  }
  // Every type resolves a distinct criteria set (the ADR exists because one size
  // does not fit all): the six `verification` lists are pairwise different.
  const signatures = new Set(Object.values(contracts.FINISH_CRITERIA).map(row => row.verification.join(',')))
  assert.equal(signatures.size, 6, 'each work type has its own verification set')

  // The closed vocabularies themselves.
  assert.deepEqual([...contracts.INTEGRATION_STRATEGIES], ['git-merge', 'artifact-publish', 'manual-receipt', 'none'])
  assert.deepEqual([...contracts.HUMAN_ACCEPTANCES], ['on-integration', 'always'])
  assert.ok(Object.isFrozen(contracts.VERIFICATION_NAMES))
  assert.equal(contracts.VERIFICATION_NAMES.length, 11)
  // Nothing executable can travel in a FinishCriteria: the shape is four closed
  // fields and no other.
  assert.deepEqual([...contracts.FINISH_CRITERIA_FIELDS], ['requiredEvidence', 'verification', 'integrationStrategy', 'humanAcceptance'])
  for (const row of Object.values(contracts.FINISH_CRITERIA)) {
    assert.deepEqual(Object.keys(row).sort(), [...contracts.FINISH_CRITERIA_FIELDS].sort())
  }
})

test('resolveFinishCriteria is total: absent or unreadable means code (documented back-compat)', () => {
  assert.equal(contracts.resolveFinishCriteria(undefined), contracts.FINISH_CRITERIA.code, 'absent ⇒ code')
  assert.equal(contracts.resolveFinishCriteria('nonsense'), contracts.FINISH_CRITERIA.code, 'unreadable ⇒ code')
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(contracts.resolveFinishCriteria(workType), contracts.FINISH_CRITERIA[workType], `${workType} resolves its row`)
  }
})

test('the artifact vocabulary carries the four additive T09 kinds after gate-result', () => {
  const kinds = [...contracts.ARTIFACT_KINDS]
  assert.deepEqual(kinds.slice(-5), ['gate-result', 'design-doc', 'manual-receipt', 'command-receipt', 'web-citation'])
  // The 12 kinds §32 listed plus gate-decision keep their exact order: only
  // appends are allowed, never a reinterpretation of a stored value.
  assert.deepEqual(kinds.slice(0, 12), [
    'diff', 'commit', 'build-log', 'test-report', 'screenshot', 'benchmark',
    'worker-report', 'review-verdict', 'planner-dag', 'context-snapshot', 'checkpoint', 'gate-decision',
  ])
  assert.equal(new Set(kinds).size, kinds.length)
  assert.ok(Object.isFrozen(contracts.ARTIFACT_KINDS))
})

test('FINISH_CRITERIA_UNMET is appended to the error vocabulary additively', () => {
  const codes = [...contracts.MYWORK_ERROR_CODES]
  assert.equal(codes.at(-1), 'FINISH_CRITERIA_UNMET')
  assert.equal(codes.filter(code => code === 'FINISH_CRITERIA_UNMET').length, 1)
  assert.equal(codes.at(-2), 'OPERATION_ID_REUSED', 'every accepted code keeps its position')
})

// ---------------------------------------------------------------------------
// B. B2: the pure evaluator
// ---------------------------------------------------------------------------

test('the evaluator accepts code with its two evidence kinds and names every missing kind', () => {
  const M = ledger.meta

  const good = core.evaluateFinishCriteria('code', { present: ['diff', 'test-report'], acceptance: 'none' }, M())
  assert.equal(good.ok, true, good.ok ? '' : good.error.message)
  // `deepEqual`, not `strictEqual`: the built core bundle inlines its own copy of
  // the contracts module, so the criteria object it resolves is structurally — not
  // referentially — the one the contracts entry exports.
  assert.deepEqual(good.value, contracts.FINISH_CRITERIA.code, 'the resolved criteria are the code row')

  const missingOne = core.evaluateFinishCriteria('code', { present: ['diff'], acceptance: 'none' }, M())
  assert.equal(missingOne.ok, false)
  assert.equal(missingOne.error.code, 'FINISH_CRITERIA_UNMET')
  assert.deepEqual(missingOne.error.details.missingEvidence, ['test-report'])
  assert.match(missingOne.error.message, /test-report/)

  const missingBoth = core.evaluateFinishCriteria('code', { present: [], acceptance: 'none' }, M())
  assert.equal(missingBoth.ok, false)
  assert.deepEqual(missingBoth.error.details.missingEvidence, ['diff', 'test-report'], 'every missing kind, in criteria order')
  assert.match(missingBoth.error.message, /diff/)
  assert.match(missingBoth.error.message, /test-report/)
  assert.deepEqual(missingBoth.error.details.requiredEvidence, ['diff', 'test-report'])
  assert.equal(missingBoth.error.details.workType, 'code')
})

test('a substituted artifact kind never satisfies a requirement (missing stays missing)', () => {
  // `build-log` and `screenshot` are real kinds, and a writer could file the wrong
  // one: the criteria check must still see `test-report` absent.
  const substituted = core.evaluateFinishCriteria(
    'code',
    { present: ['diff', 'build-log', 'screenshot', 'gate-result'], acceptance: 'none' },
    ledger.meta(),
  )
  assert.equal(substituted.ok, false)
  assert.deepEqual(substituted.error.details.missingEvidence, ['test-report'], 'other kinds do not substitute')
})

test('the evaluator requires an answered acceptance for an `always` work type', () => {
  const research = {
    present: ['worker-report', 'review-verdict'],
    acceptance: 'none',
  }
  const refused = core.evaluateFinishCriteria('research', research, ledger.meta())
  assert.equal(refused.ok, false, 'the evidence is complete but the acceptance is not')
  assert.deepEqual(refused.error.details.missingEvidence, [], 'no evidence is missing')
  assert.equal(refused.error.details.humanAcceptance.required, 'always')
  assert.equal(refused.error.details.humanAcceptance.observed, 'none')
  assert.equal(refused.error.details.humanAcceptance.missing, true)
  assert.match(refused.error.message, /human acceptance/)

  const answered = core.evaluateFinishCriteria('research', { ...research, acceptance: 'answered' }, ledger.meta())
  assert.equal(answered.ok, true, answered.ok ? '' : answered.error.message)

  // `on-integration` needs no separate record: the integration approval carries it
  // (the finalize re-verifies it), so a code refusal never names the acceptance.
  const code = core.evaluateFinishCriteria('code', { present: ['diff', 'test-report'], acceptance: 'none' }, ledger.meta())
  assert.equal(code.ok, true)
  const codeMissing = core.evaluateFinishCriteria('code', { present: [], acceptance: 'expired' }, ledger.meta())
  assert.equal(codeMissing.error.details.humanAcceptance.missing, false, 'on-integration is not a missing acceptance')
})

test('every work type evaluates its own criteria through the same pure function', () => {
  // A full-evidence row per type: the evaluator accepts exactly when the row's
  // required kinds are present and its acceptance is answered.
  for (const workType of contracts.WORK_TYPES) {
    const criteria = contracts.FINISH_CRITERIA[workType]
    const facts = { present: [...criteria.requiredEvidence], acceptance: 'answered' }
    const accepted = core.evaluateFinishCriteria(workType, facts, ledger.meta())
    assert.equal(accepted.ok, true, `${workType} with full evidence must be accepted`)
    const rejected = core.evaluateFinishCriteria(workType, { present: [], acceptance: 'none' }, ledger.meta())
    assert.equal(rejected.ok, false, `${workType} with nothing must be refused`)
    assert.deepEqual(rejected.error.details.missingEvidence, [...criteria.requiredEvidence])
  }
})

test('all six declared work types are runnable; malformed values are refused by plan revalidation', () => {
  // Full T09 (plan 28 §A5/B3, ADR028:403): five types run under the isolated
  // worktree session, and `non-git-ops` runs without a worktree. What remains
  // refused is a *plan* this deployment cannot execute (a later contract append)
  // and an unreadable value — neither is a declared type, and neither may
  // silently run as `code`.
  assert.deepEqual([...core.RUNNABLE_WORK_TYPES], [...contracts.WORK_TYPES], 'all six ADR028 types, in ADR order')
  assert.deepEqual([...core.RUNNABLE_WORK_TYPE_EXECUTIONS], ['isolated-session', 'no-worktree'])
  assert.equal(core.isRunnableWorkType(undefined), true, 'absent means code')
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(core.isRunnableWorkType(workType), true, `${workType} is runnable`)
    assert.equal(core.workTypePlanRefusal(workType), undefined, `${workType}: its plan runs here`)
  }
  assert.equal(core.isRunnableWorkType('qa'), false, 'malformed is not runnable')
  const unreadable = core.workTypePlanMismatch(
    undefined, undefined, undefined,
    'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types',
  )
  assert.equal(unreadable.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(unreadable.details.reason, 'work-type-unreadable')
  // The plan table adds only the execution axis: integration, acceptance and
  // evidence are still the criteria row's own values.
  for (const workType of contracts.WORK_TYPES) {
    const plan = contracts.resolveWorkTypePlan(workType)
    assert.equal(plan.workType, workType)
    assert.equal(plan.execution, workType === 'non-git-ops' ? 'no-worktree' : 'isolated-session')
    assert.deepEqual([...plan.requiredEvidence], [...contracts.FINISH_CRITERIA[workType].requiredEvidence])
  }
})

// ---------------------------------------------------------------------------
// C. B3/B5: the worker admission — all six types run the isolated-session plan,
//    the plan is recorded durably, and only unreadable/unrunnable plans refuse
// ---------------------------------------------------------------------------

/** What one worker fixture created. */
function workerFakes() {
  const clock = new adapterTesting.FakeClock(1_000)
  const tasks = new Map([
    ['T-1', { id: 'T-1', workspaceId: 'W-1', title: 'T-1', description: '', state: 'ready', revision: 1, dependsOn: [] }],
  ])
  const graph = {
    tasks,
    transitions: [],
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => Object.freeze({ ...tasks.get(id) }),
      ready: async () => [],
      blocked: async () => [],
      claim: async command => {
        const task = tasks.get(command.id)
        task.assignee = command.claimant
        return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
      },
      transition: async command => {
        graph.transitions.push(`${command.id}->${command.to}`)
        const task = tasks.get(command.id)
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} → ${command.to}`)
        }
        task.state = command.to
        task.revision += 1
        return Object.freeze({ ...task })
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ mode: 'atomic', created: {} }),
      doctor: async () => [],
    },
  }
  const registrations = new Map()
  const worktrees = {
    registrations,
    prepareCalls: 0,
    port: {
      prepare: async (request, callMeta) => {
        worktrees.prepareCalls += 1
        const registration = Object.freeze({
          attemptId: request.attemptId,
          workspaceId: request.workspaceId,
          taskId: request.taskId,
          path: join('C:/worktrees', request.attemptId),
          branch: `mywork/${request.taskId}-${request.attemptId}`,
          baseSha: request.baseSha,
        })
        registrations.set(request.attemptId, registration)
        return core.ok(registration, callMeta)
      },
      resolve: async (attemptId, callMeta) => core.ok(registrations.get(attemptId), callMeta),
      cleanup: async (attemptId, callMeta) => core.ok(Object.freeze({ outcome: 'kept-orphan' }), callMeta),
      list: async (workspaceId, callMeta) => core.ok(Object.freeze([...registrations.values()]), callMeta),
    },
  }
  const context = {
    port: {
      materialize: async (request, callMeta) =>
        core.ok(
          Object.freeze({
            revision: 1,
            attemptId: request.attemptId,
            taskId: request.taskId,
            workspaceId: request.workspaceId,
            createdAt: 1_000,
            revisions: { task: 1, role: 4, blueprint: 17, workflow: 1 },
            skillRevisions: {},
            modelRoute: { provider: 'deepseek', model: 'flash' },
            modelRouteRole: 'primary',
            contextWindow: 128_000,
            toolSurface: ['shell'],
            budget: {},
            items: [],
            contentHashes: {},
            tokenEstimates: { prompt: 0, context: 0, total: 0 },
            dropped: [],
            provenance: [],
            fingerprint: `fp-${request.attemptId}`,
          }),
          callMeta,
        ),
    },
  }
  const runtime = {
    runs: 0,
    port: {
      run: async (request, callMeta) => {
        runtime.runs += 1
        return core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId: 'session-fake-1',
            artifactRefs: [],
          }),
          callMeta,
        )
      },
      resume: async () => { throw new Error('this fixture never resumes') },
      status: async (runId, callMeta) => core.ok(Object.freeze({ runId, running: false }), callMeta),
    },
  }
  return { clock, graph, worktrees, context, runtime }
}

/** A worker over fresh fakes and a real store. */
async function workerFixture() {
  const fakes = workerFakes()
  const baseMigrations = [
    ...storage.MYWORK_MIGRATIONS,
    ...evidence.EVIDENCE_MIGRATIONS,
    ...lease.LEASE_MIGRATIONS,
    ...execution.CLAIM_SAGA_MIGRATIONS,
  ]
  // Full T09: the claim records the attempt's durable plan, so the fixture store
  // carries the allocated `attempt-work-type` migration at the allocator's tail.
  const planVersion = Math.max(...baseMigrations.map(migration => migration.version)) + 1
  const store = await storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [...baseMigrations, execution.createAttemptWorkTypeMigration(planVersion)],
    clock: { now: () => fakes.clock.now() },
  })
  const saga = execution.createClaimSaga({ store, graph: fakes.graph.port, clock: fakes.clock })
  const artifacts = evidence.createArtifactStore(store, { now: () => fakes.clock.now() })
  const worker = execution.createWorker({
    store,
    saga,
    worktrees: fakes.worktrees.port,
    context: fakes.context.port,
    runtime: fakes.runtime.port,
    evidence: artifacts,
    clock: fakes.clock,
  })
  return { ...fakes, store, saga, artifacts, worker }
}

/** An admission for the fixture task. */
function admission(overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: 'W-1',
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    baseSha: 'a'.repeat(40),
    scope: { agentPreset: 'worker' },
    frozen: { config: 2, role: 4 },
    instructions: 'Do the work of T-1.',
    meta: ledger.meta(),
    ...overrides,
  }
}

/**
 * Full T09 (plan 28 §B3): a non-`code` type that uses repository isolation runs
 * the same `isolated-session` execution plan as `code` — it is *runnable*, and
 * what differs is the plan's integration/acceptance/evidence, which the
 * completion path consumes. `non-git-ops` is the ADR028:403 exception and is
 * covered by the no-worktree path in `worker-flow.test.mjs`.
 */
test('a non-code work type runs the isolated-session plan, and the plan is recorded on the attempt and the report', async () => {
  for (const workType of ['research', 'analysis', 'document', 'manual']) {
    const fixture = await workerFixture()
    try {
      const report = await fixture.worker.runAttempt(admission({ workType }))
      assert.equal(report.ok, true, report.ok ? '' : `${workType}: ${report.error.code}: ${report.error.message}`)
      assert.equal(report.value.outcome, 'completed', `${workType}: the run completed`)
      // The existing execution path ran once: one claim, one checkout, one session.
      assert.equal(fixture.runtime.runs, 1, `${workType}: the session ran`)
      assert.equal(fixture.worktrees.prepareCalls, 1, `${workType}: the checkout was cut`)
      const attemptId = report.value.attemptId
      const row = fixture.store.transaction(tx => execution.readAttempt(tx, attemptId))
      assert.equal(row.workType, workType, `${workType}: the claim fixed the plan on the attempt durably`)
      assert.equal(row.state, 'completed', `${workType}: the attempt settled as the run reported`)
      // The worker report carries the work type and the plan, read from the durable
      // attempt row — a consumer never has to consult mutable task metadata.
      const artifact = fixture.artifacts.find(execution.workerReportArtifactId(attemptId))
      assert.ok(artifact !== undefined, `${workType}: the report was written`)
      const body = JSON.parse(new TextDecoder().decode(artifact.bytes))
      assert.equal(body.workType, workType, `${workType}: the report names the work type`)
      assert.equal(body.plan.workType, workType)
      assert.equal(body.plan.execution, 'isolated-session')
      assert.equal(body.plan.integration, contracts.FINISH_CRITERIA[workType].integrationStrategy)
      assert.deepEqual([...body.plan.requiredEvidence], [...contracts.FINISH_CRITERIA[workType].requiredEvidence])
    } finally {
      fixture.store.close()
    }
  }
})

/**
 * Full T09 (plan 28 §B3, the durable-plan half): the plan the claim recorded is the
 * authority; the admission's work type is only the launch's observation. They are
 * compared after the claim and before any worktree/session, so a task whose
 * metadata moved between the claim and the launch is refused with the core's typed
 * mismatch instead of being run under a plan the task no longer declares.
 */
test('a plan mismatch between the durable attempt and the admission is refused before the session', async () => {
  const fixture = await workerFixture()
  try {
    // The claim recorded `code` (the pre-T09 attempt plan).
    const claimed = await fixture.saga.claim({
      taskId: 'T-1',
      workspaceId: 'W-1',
      claimant: 'worker-1',
      agentId: 'Neo-1',
      expectedRevision: 1,
      leaseMs: 5_000,
      workType: 'code',
      meta: admission().meta,
    })
    assert.equal(claimed.ok, true, claimed.ok ? '' : `${claimed.error.code}: ${claimed.error.message}`)
    const claimedAttemptId = claimed.value.attemptId
    const transitionsAfterClaim = [...fixture.graph.transitions]

    // The launch observed `research` on the same task — the metadata moved.
    const refused = await fixture.worker.runAttempt(admission({ workType: 'research' }))
    assert.equal(refused.ok, false, 'the worker must not run under a changed plan')
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    assert.equal(refused.error.details.durableWorkType, 'code')
    assert.equal(refused.error.details.observedWorkType, 'research')
    // Nothing started: no checkout, no session, no report, and the attempt was not
    // settled here (a claimed-but-not-run attempt is the §49 reaper's to reclaim).
    assert.equal(fixture.worktrees.prepareCalls, 0, 'no checkout was cut')
    assert.equal(fixture.runtime.runs, 0, 'no session ran')
    assert.equal(fixture.artifacts.find(execution.workerReportArtifactId(claimedAttemptId)), undefined, 'no report')
    const row = fixture.store.transaction(tx => execution.readAttempt(tx, claimedAttemptId))
    assert.equal(row.state, 'leased', 'the attempt keeps its claimed state')
    assert.equal(row.settledAt, undefined, 'the refusal did not settle it')
    assert.deepEqual(fixture.graph.transitions, transitionsAfterClaim, 'the refusal moved nothing')
  } finally {
    fixture.store.close()
  }
})

test('code and an absent work type both run the unchanged code path', async () => {
  for (const workType of ['code', undefined]) {
    const fixture = await workerFixture()
    try {
      const report = await fixture.worker.runAttempt(admission(workType === undefined ? {} : { workType }))
      assert.equal(report.ok, true, report.ok ? '' : `${report.error.code}: ${report.error.message}`)
      assert.equal(report.value.outcome, 'completed')
      assert.equal(fixture.runtime.runs, 1)
      assert.equal(fixture.worktrees.prepareCalls, 1)
      assert.equal(fixture.store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM attempt').n)), 1)
      // The explicit plan is recorded; the absent one stays absent (`code` is its
      // documented reading), so a pre-T09 caller's attempt reads exactly as before.
      const row = fixture.store.transaction(tx => execution.readAttempt(tx, report.value.attemptId))
      assert.equal(row.workType, workType, `${String(workType)}: durable plan`)
    } finally {
      fixture.store.close()
    }
  }
})

test('a work type the contract does not carry is a malformed admission, not a guess', async () => {
  const fixture = await workerFixture()
  try {
    await assert.rejects(
      () => fixture.worker.runAttempt(admission({ workType: 'qa' })),
      error => error.code === 'invalid-input',
      'a value outside the closed six must be refused as malformed input',
    )
    assert.equal(fixture.store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM attempt').n)), 0)
  } finally {
    fixture.store.close()
  }
})

// ---------------------------------------------------------------------------
// D. B3: the Beads projection of the reserved metadata key
// ---------------------------------------------------------------------------

/** Rows a scripted `bd` answers, keyed by the command's first argument. */
function scriptedRunner(answers) {
  const calls = []
  let last
  return {
    calls,
    async run(command) {
      calls.push(command)
      const key = command.args[0]
      const answer = answers[key]
      if (answer !== undefined) last = answer
      if (typeof answer === 'function') return answer(command)
      return answer ?? last ?? { code: 0, stdout: '[]', stderr: '' }
    },
  }
}

/** A `bd context` answer that names a workspace, so the adapter stops refusing. */
const CONTEXT = Object.freeze({
  code: 0,
  stdout: 'Repository:\n  beads dir:    /tmp/w/.beads\n  repo root:    /tmp/w\n',
  stderr: '',
})

/** Read one task through a scripted adapter whose row carries `metadata`. */
async function beadsTaskWithMetadata(metadata, status = 'open') {
  const runner = scriptedRunner({
    context: CONTEXT,
    show: {
      code: 0,
      stdout: JSON.stringify([{ id: 'mw-1', title: 'Task 1', status, revision: '11', metadata }]),
      stderr: '',
    },
    dep: { code: 0, stdout: '[]', stderr: '' },
  })
  const adapter = new beads.BeadsTaskGraphAdapter({ runner, cwd: '/tmp/w' })
  return adapter.get('mw-1')
}

test('the Beads adapter projects its reserved metadata key onto Task.workType', async () => {
  const research = await beadsTaskWithMetadata({ 'mw.work_type': 'research' })
  assert.equal(research.workType, 'research', 'the reserved key is the authority')
  assert.equal('workType' in research, true)

  const code = await beadsTaskWithMetadata({ 'mw.work_type': 'code' })
  assert.equal(code.workType, 'code')

  // Absent, empty, and `null` are all "no work type": the optional field stays
  // absent and `resolveFinishCriteria` makes absence `code` — the documented
  // back-compat.
  for (const metadata of [undefined, {}, { 'mw.work_type': null }, { 'mw.work_type': '' }]) {
    const task = await beadsTaskWithMetadata(metadata)
    assert.equal(task.workType, undefined, `metadata ${JSON.stringify(metadata)} must not invent a work type`)
    assert.equal('workType' in task, false)
  }

  // A malformed value is a per-card marker, never a throw and never a silent
  // `code` fallback (T09 review F2): the card stays readable, carries no
  // `workType`, and the admission paths refuse it with a typed refusal.
  for (const malformed of ['qa', 'research ', 42, { name: 'code' }]) {
    const task = await beadsTaskWithMetadata({ 'mw.work_type': malformed })
    assert.equal(task.workType, undefined, `${JSON.stringify(malformed)}: no work type is invented`)
    assert.equal('workType' in task, false)
    assert.equal(typeof task.workTypeProblem, 'string', `${JSON.stringify(malformed)}: the marker is carried`)
    assert.match(task.workTypeProblem, /mw\.work_type/)
    assert.match(task.workTypeProblem, /not one of the six ADR028 work types/)
  }

  // The blast radius is one card: a malformed row must not make the whole
  // workspace listing unreadable (the defect F2 names).
  const listingRunner = scriptedRunner({
    context: CONTEXT,
    list: {
      code: 0,
      stdout: JSON.stringify([
        { id: 'mw-1', title: 'Bad', status: 'open', revision: '3', metadata: { 'mw.work_type': 'qa' } },
        { id: 'mw-2', title: 'Good', status: 'open', revision: '4', metadata: { 'mw.work_type': 'code' } },
        { id: 'mw-3', title: 'Plain', status: 'open', revision: '5' },
      ]),
      stderr: '',
    },
  })
  const listed = await new beads.BeadsTaskGraphAdapter({ runner: listingRunner, cwd: '/tmp/w' }).list()
  assert.deepEqual(listed.map(task => task.id), ['mw-1', 'mw-2', 'mw-3'], 'the whole workspace is listed')
  assert.equal(listed[0].workTypeProblem !== undefined, true, 'the malformed card carries the marker')
  assert.equal(listed[0].workType, undefined)
  assert.equal(listed[1].workType, 'code', 'a valid sibling is unaffected')
  assert.equal('workTypeProblem' in listed[2], false, 'a card without the key has no marker')

  // The reserved key is additive: other metadata is untouched and the binding key
  // keeps its own meaning (a binding is only reported in a state that runs an
  // attempt, `in_progress` here).
  const both = await beadsTaskWithMetadata(
    { 'mw.work_type': 'document', 'mw.active_attempt': 'attempt-1' },
    'in_progress',
  )
  assert.equal(both.workType, 'document')
  assert.equal(both.activeAttemptId, 'attempt-1')
})

// ---------------------------------------------------------------------------
// E. B4: done gating in the integrator
// ---------------------------------------------------------------------------

/** The controller epoch the ledger harness uses. */
const EPOCH = ledger.CONTROLLER_EPOCH

/** An approved task over the ledger harness, with the integrator composed. */
async function integrationFixture(options = {}) {
  const store = await ledger.openLedgerStore()
  const clock = ledger.manualClock()
  const git = ledger.fakeGit()
  const graph = ledger.recordingGraph([
    ledger.taskView(options.taskState ?? 'approved', options.revision ?? 3, options.taskOverrides ?? {}),
  ])
  const approval = ledger.fakeApproval({
    decisions: [
      [ledger.freshGateId(options.operationId ?? 'op-integrate-1'), { decisionId: ledger.freshGateId(options.operationId ?? 'op-integrate-1'), state: 'approved' }],
      ...(options.extraDecisions ?? []),
    ],
  })
  const finishCriteria = options.finishCriteria ?? ledger.fakeFinishCriteria()
  // Full T09 (slice D): the two non-Git ports are required integrator dependencies.
  // The default fakes are inert on the accepted Git path; a non-Git scenario passes
  // its own state so it can assert the publication record and move the acceptance.
  const records = options.records ?? ledger.fakeRecords()
  const acceptance = options.acceptance ?? ledger.fakeAcceptance()
  const publication = options.publication ?? ledger.fakePublication()
  const integrator = ledger.buildIntegrator({
    store,
    git,
    graph,
    records,
    gates: ledger.fakeGates(git),
    escalation: ledger.fakeEscalation(),
    approval,
    finishCriteria,
    acceptance,
    publication,
    clock,
    controllerEpoch: () => EPOCH,
  })
  return { store, clock, git, graph, approval, finishCriteria, records, acceptance, publication, integrator }
}

/** The integrate command of the fixture. */
function integrateCommand(overrides = {}) {
  return {
    attemptId: ledger.ATTEMPT_ID,
    expectedRevision: 3,
    meta: ledger.meta({ operationId: 'op-integrate-1' }),
    ...overrides,
  }
}

test('code E2E: with diff + test-report present the integration reaches done', async () => {
  const fixture = await integrationFixture()
  try {
    const outcome = await fixture.integrator.integrate(integrateCommand())
    assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.error.code}: ${outcome.error.message}`)
    assert.equal(outcome.value.state, 'done')
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'done')
    assert.ok(fixture.graph.transitions.some(entry => entry.to === 'done'))
    // The port was asked for this task/attempt's facts before the move, not after.
    assert.equal(fixture.finishCriteria.calls.length, 1)
    assert.deepEqual(fixture.finishCriteria.calls[0], { taskId: ledger.TASK_ID, attemptId: ledger.ATTEMPT_ID })
    const row = fixture.integrator.operation('op-integrate-1')
    assert.equal(row.state, 'done')
    assert.equal(row.refusal, null, 'a completed operation records no refusal')
  } finally {
    fixture.store.close()
  }
})

test('done is impossible without the work type evidence: FINISH_CRITERIA_UNMET, task stays integrating', async () => {
  const fixture = await integrationFixture({
    finishCriteria: ledger.fakeFinishCriteria({ present: ['diff'] }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand())
    assert.equal(refused.ok, false, 'the integration must not reach done')
    assert.equal(refused.error.code, 'FINISH_CRITERIA_UNMET')
    assert.deepEqual(refused.error.details.missingEvidence, ['test-report'], 'the refusal names the missing kind')
    assert.equal(refused.error.details.workType, 'code')

    // Nothing moved and nothing was written by the refusal: the task stays
    // `integrating` on the revision the admission moved it to (4 — only
    // approved → integrating ran), no `done` transition exists, and the ledger row
    // still owes the last step (so a retry or a human can act).
    const after = await fixture.graph.get(ledger.TASK_ID)
    assert.equal(after.state, 'integrating')
    assert.equal(after.revision, 4, 'the criteria refusal bumped no revision beyond the admission move')
    assert.deepEqual(
      fixture.graph.transitions.filter(entry => entry.to === 'done'),
      [],
      'no done transition',
    )
    assert.equal(fixture.integrator.operation('op-integrate-1').state, 'landed')
    assert.equal(fixture.integrator.operation('op-integrate-1').refusal, null, 'the refusal wrote no ledger row')
  } finally {
    fixture.store.close()
  }
})

test('a port failure is propagated as its typed refusal and cannot complete the task', async () => {
  const fixture = await integrationFixture({
    finishCriteria: ledger.fakeFinishCriteria({ refusal: 'ADAPTER_UNAVAILABLE' }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE', 'the port refusal is not laundered into a done')
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'integrating')
    assert.equal(fixture.graph.transitions.includes(`${ledger.TASK_ID}->done`), false)
    assert.equal(fixture.integrator.operation('op-integrate-1').state, 'landed')
  } finally {
    fixture.store.close()
  }
})

test('a non-Git work type is admitted on its publication plan: no Git call, publication recorded, acceptance pends', async () => {
  // Full T09 (plan 28 §D1, slice D): the five non-Git plans no longer stop at the
  // admission. The approved result of `research` is published as an immutable
  // `worker-report` deliverable, the ledger records the plan and no Git fields, and
  // the task stays `integrating` until the separate work acceptance is answered.
  const acceptance = ledger.fakeAcceptance({ state: 'pending' })
  const publication = ledger.fakePublication()
  const fixture = await integrationFixture({
    taskOverrides: { workType: 'research' },
    finishCriteria: ledger.fakeFinishCriteria({
      present: ['worker-report', 'review-verdict'],
      acceptance: 'answered',
    }),
    records: ledger.fakeRecords({ subject: ledger.publicationSubject('research', 'artifact-publish') }),
    acceptance,
    publication,
    operationId: 'op-research-1',
  })
  try {
    const command = integrateCommand({
      meta: ledger.meta({ operationId: 'op-research-1' }),
    })
    const first = await fixture.integrator.integrate(command)
    assert.equal(first.ok, true, first.ok ? '' : `${first.error.code}: ${first.error.message}`)
    assert.equal(first.value.state, 'landed', 'the published result is durable, not done: the acceptance is open')
    assert.equal(first.value.acceptance?.state, 'pending')
    assert.equal(first.value.strategy, 'artifact-publish')
    assert.equal(first.value.baseSha, null)
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'integrating',
      'the task stays integrating while the acceptance is pending')
    // No Git call happened at all: no Git subject checkout, no guards, no landing.
    assert.deepEqual(fixture.git.calls, [], 'the non-Git path makes no Git call')
    assert.deepEqual(fixture.approval.calls, [], 'the non-Git path files no release approval')
    const row = fixture.integrator.operation('op-research-1')
    assert.equal(row.strategy, 'artifact-publish')
    assert.equal(row.baseSha, null)
    assert.equal(row.approvedHeadSha, null)
    assert.equal(row.approvedDiffHash, null)
    assert.equal(ledger.ledgerCount(fixture.store), 1)
    assert.equal(publication.calls.length, 1, 'the approved deliverable was published once')
    assert.equal(publication.calls[0].kind, 'worker-report')

    // The answered acceptance lets the same operation finish: the finalize re-reads
    // the publication idempotently and moves the task to `done`.
    acceptance.setState('answered')
    const second = await fixture.integrator.integrate(command)
    assert.equal(second.ok, true, second.ok ? '' : `${second.error.code}: ${second.error.message}`)
    assert.equal(second.value.state, 'done')
    assert.equal(second.value.acceptance?.state, 'answered')
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'done')
    assert.equal(fixture.integrator.operation('op-research-1').state, 'done')
    assert.deepEqual(fixture.git.calls, [], 'the completion still made no Git call')
  } finally {
    fixture.store.close()
  }
})

test('an unsuitable integration mode is a typed refusal before any ledger row or Git call', async () => {
  // Full T09 (plan 28 §D1): a caller that names a Git landing strategy for a plan
  // that publishes is refused with the plan vocabulary — never silently ignored, and
  // never a ledger row that records a mode nobody ran.
  const fixture = await integrationFixture({
    taskOverrides: { workType: 'research' },
    records: ledger.fakeRecords({ subject: ledger.publicationSubject('research', 'artifact-publish') }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand({
      strategy: 'merge-no-ff',
      meta: ledger.meta({ operationId: 'op-wrong-mode' }),
    }))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'integration-mode-mismatch')
    assert.deepEqual(fixture.git.calls, [], 'no Git call for an unsuitable mode')
    assert.equal(ledger.ledgerCount(fixture.store), 0, 'the refusal happens before the ledger row')
    assert.deepEqual(fixture.finishCriteria.calls, [], 'the finish-criteria port was never reached')
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'approved')
  } finally {
    fixture.store.close()
  }
})

test('a malformed work-type marker is refused at the integration admission before any Git effect', async () => {
  // T09 review F2: the per-card marker the Beads projection writes instead of
  // throwing is a typed refusal at every consumption point — never `code`.
  const fixture = await integrationFixture({
    taskOverrides: { workTypeProblem: 'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types' },
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-unreadable')
    assert.match(refused.error.message, /unreadable work type/)
    assert.deepEqual(fixture.git.calls, [], 'no Git call for an unreadable work type')
    assert.equal(ledger.ledgerCount(fixture.store), 0, 'no integration ledger row')
    assert.deepEqual(fixture.finishCriteria.calls, [], 'the finish-criteria port was never reached')
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'approved', 'the task still waits')
  } finally {
    fixture.store.close()
  }
})

test('the evaluator refuses a malformed work type instead of grading it as code', () => {
  // T09 review F8: the evaluator is exported from the core barrel; a value outside
  // the closed six must not be answered with `code`'s criteria under its name.
  const malformed = core.evaluateFinishCriteria('qa', { present: ['diff', 'test-report'], acceptance: 'none' }, ledger.meta())
  assert.equal(malformed.ok, false)
  assert.equal(malformed.error.code, 'CONTRACT_MISMATCH')
  assert.equal(malformed.error.details.reason, 'work-type-malformed')
  assert.equal(malformed.error.details.workType, 'qa')
  assert.deepEqual([...malformed.error.details.allowed], [...contracts.WORK_TYPES])
})

test('finalize refuses a non-code finalize and a missing-evidence finalize, and completes code', async () => {
  // A landed operation, exactly what a crash between the gate run and the finalize
  // leaves behind. The seeded row carries a recorded approved decision and green
  // gates, so the eight pre-T09 checks pass and the *criteria* are the only gate.
  async function landedFixture(options = {}) {
    const store = await ledger.openLedgerStore()
    const clock = ledger.manualClock()
    const git = ledger.fakeGit()
    const graph = ledger.recordingGraph([
      ledger.taskView('integrating', 4, options.taskOverrides ?? {}),
    ])
    ledger.seedRow(store, {
      operationId: 'cmd-finalize',
      state: 'landed',
      decisionMarker: 'gate-op-1',
      landedHeadSha: ledger.LANDED_HEAD,
      commitSha: ledger.LANDED_HEAD,
      gates: JSON.stringify([{
        id: 'tests',
        headSha: ledger.LANDED_HEAD,
        exitCode: 0,
        verdict: 'pass',
        artifactRef: { artifactId: 'gate-1', hash: 'f'.repeat(64) },
      }]),
    })
    const approval = ledger.fakeApproval({
      decisions: [['gate-op-1', { decisionId: 'gate-op-1', state: 'approved' }]],
    })
    const finishCriteria = options.finishCriteria ?? ledger.fakeFinishCriteria()
    const integrator = ledger.buildIntegrator({
      store,
      git,
      graph,
      gates: ledger.fakeGates(git),
      escalation: ledger.fakeEscalation(),
      approval,
      finishCriteria,
      clock,
      controllerEpoch: () => EPOCH,
    })
    return { store, git, graph, approval, finishCriteria, integrator }
  }

  // (a) code with the evidence present completes.
  const okFixture = await landedFixture()
  try {
    const outcome = await okFixture.integrator.finalize({ expectedRevision: 4, meta: ledger.meta({ operationId: 'cmd-finalize' }) })
    assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.error.code}: ${outcome.error.message}`)
    assert.equal((await okFixture.graph.get(ledger.TASK_ID)).state, 'done')
  } finally {
    okFixture.store.close()
  }

  // (b) code with the evidence missing is refused and nothing moves.
  const missingFixture = await landedFixture({ finishCriteria: ledger.fakeFinishCriteria({ present: [] }) })
  try {
    const refused = await missingFixture.integrator.finalize({ expectedRevision: 4, meta: ledger.meta({ operationId: 'cmd-finalize' }) })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'FINISH_CRITERIA_UNMET')
    assert.deepEqual(refused.error.details.missingEvidence, ['diff', 'test-report'])
    const missingTask = await missingFixture.graph.get(ledger.TASK_ID)
    assert.equal(missingTask.state, 'integrating')
    assert.equal(missingTask.revision, 4)
    assert.equal(missingFixture.graph.transitions.includes(`${ledger.TASK_ID}->done`), false)
    assert.equal(ledger.readRow(missingFixture.store, 'cmd-finalize').state, 'landed')
    assert.equal(ledger.readRow(missingFixture.store, 'cmd-finalize').refusal, null)
  } finally {
    missingFixture.store.close()
  }

  // (c) a Git-shape ledger row cannot finish a task whose plan publishes: the
  // recorded strategy is the dispatch (slice D), so the plan mismatch is the typed
  // capability refusal — the pre-D "non-code is not runnable" pin flipped, not
  // weakened.
  const nonCodeFixture = await landedFixture({
    taskOverrides: { workType: 'manual' },
    finishCriteria: ledger.fakeFinishCriteria({ present: ['manual-receipt'], acceptance: 'answered' }),
  })
  try {
    const refused = await nonCodeFixture.integrator.finalize({ expectedRevision: 4, meta: ledger.meta({ operationId: 'cmd-finalize' }) })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    assert.equal(refused.error.details.recordedIntegration, 'merge-no-ff')
    assert.equal(refused.error.details.observedIntegration, 'manual-receipt')
    assert.equal((await nonCodeFixture.graph.get(ledger.TASK_ID)).state, 'integrating')
    assert.equal(nonCodeFixture.graph.transitions.includes(`${ledger.TASK_ID}->done`), false)
    assert.equal(ledger.readRow(nonCodeFixture.store, 'cmd-finalize').state, 'landed')
    assert.deepEqual(nonCodeFixture.git.calls.filter(call => call.op === 'land'), [], 'nothing landed for the mismatched plan')
  } finally {
    nonCodeFixture.store.close()
  }

  // (d) an unreadable work-type marker is refused the same way (review F2): the
  // card cannot finish as `code` and nothing moves.
  const markerFixture = await landedFixture({
    taskOverrides: { workTypeProblem: 'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types' },
  })
  try {
    const refused = await markerFixture.integrator.finalize({ expectedRevision: 4, meta: ledger.meta({ operationId: 'cmd-finalize' }) })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-unreadable')
    assert.equal((await markerFixture.graph.get(ledger.TASK_ID)).state, 'integrating')
    assert.equal(markerFixture.graph.transitions.includes(`${ledger.TASK_ID}->done`), false)
    assert.equal(ledger.readRow(markerFixture.store, 'cmd-finalize').state, 'landed')
  } finally {
    markerFixture.store.close()
  }
})

// ---------------------------------------------------------------------------
// F. the production evidence-backed provider, and its wiring in `app.ts`
// ---------------------------------------------------------------------------

/** Open the store the production provider reads: artifact rows + integration ledger. */
async function productionStore(options = {}) {
  const store = await storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: options.evidenceSchema === false
      ? [...storage.MYWORK_MIGRATIONS]
      : [
          ...storage.MYWORK_MIGRATIONS,
          ...evidence.EVIDENCE_MIGRATIONS,
          ...execution.CLAIM_SAGA_MIGRATIONS,
          execution.createIntegrationMigration(100),
        ],
  })
  return store
}

test('the production provider proves the stored kinds, projects test-report, and states acceptance none', async () => {
  const store = await productionStore()
  try {
    const artifacts = evidence.createArtifactStore(store, { now: () => 4_200 })
    artifacts.put({
      artifactId: 'diff-A-1',
      kind: 'diff',
      workspaceId: 'W-1',
      correlationId: 'corr',
      contentType: 'text/x-diff',
      bytes: new TextEncoder().encode('--- a\n+++ b\n'),
      taskId: ledger.TASK_ID,
      attemptId: ledger.ATTEMPT_ID,
    })
    artifacts.put({
      artifactId: 'report-A-1',
      kind: 'worker-report',
      workspaceId: 'W-1',
      correlationId: 'corr',
      contentType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
      taskId: ledger.TASK_ID,
      attemptId: ledger.ATTEMPT_ID,
    })
    // A task-level artifact that names no attempt counts for the task...
    artifacts.put({
      artifactId: 'doc-task',
      kind: 'design-doc',
      workspaceId: 'W-1',
      correlationId: 'corr',
      contentType: 'text/markdown',
      bytes: new TextEncoder().encode('# design\n'),
      taskId: ledger.TASK_ID,
    })
    // ...and another attempt's artifact does not.
    artifacts.put({
      artifactId: 'receipt-A-2',
      kind: 'manual-receipt',
      workspaceId: 'W-1',
      correlationId: 'corr',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('done'),
      taskId: ledger.TASK_ID,
      attemptId: 'A-2',
    })
    ledger.seedRow(store, {
      operationId: 'op-facts',
      state: 'landed',
      landedHeadSha: ledger.LANDED_HEAD,
      commitSha: ledger.LANDED_HEAD,
      gates: JSON.stringify([{
        id: 'tests',
        headSha: ledger.LANDED_HEAD,
        exitCode: 0,
        verdict: 'pass',
        artifactRef: { artifactId: 'gate-1', hash: 'f'.repeat(64) },
      }]),
    })
    const provider = controller.createEvidenceFinishCriteria({ store: () => store })
    const facts = await provider.factsFor(
      ledger.TASK_ID,
      ledger.ATTEMPT_ID,
      ledger.meta({ operationId: 'op-facts' }),
    )
    assert.equal(facts.ok, true, facts.ok ? '' : `${facts.error.code}: ${facts.error.message}`)
    const present = [...facts.value.present].sort()
    assert.deepEqual(present, ['design-doc', 'diff', 'test-report', 'worker-report'], 'stored kinds + the projected test evidence')
    assert.equal(present.includes('manual-receipt'), false, "another attempt's evidence is not this attempt's")
    assert.equal(facts.value.acceptance, 'none', 'no work-acceptance record exists in this build')
  } finally {
    store.close()
  }
})

test('the production provider projects test-report only from a green recorded gate run', async () => {
  const store = await productionStore()
  try {
    ledger.seedRow(store, {
      operationId: 'op-red',
      state: 'gated',
      landedHeadSha: ledger.LANDED_HEAD,
      gates: JSON.stringify([{
        id: 'tests',
        headSha: ledger.LANDED_HEAD,
        exitCode: 1,
        verdict: 'fail',
        artifactRef: { artifactId: 'gate-red', hash: 'f'.repeat(64) },
      }]),
    })
    const provider = controller.createEvidenceFinishCriteria({ store: () => store })
    const facts = await provider.factsFor(
      ledger.TASK_ID,
      ledger.ATTEMPT_ID,
      ledger.meta({ operationId: 'op-red' }),
    )
    assert.equal(facts.ok, true)
    assert.equal(facts.value.present.includes('test-report'), false, 'a red gate run is not test evidence')
  } finally {
    store.close()
  }
})

test('the production provider fails closed when its store or the evidence schema is absent', async () => {
  // A composition whose store is closed cannot answer, and `done` must not be
  // reached on a guess: the provider answers a typed refusal.
  const closed = controller.createEvidenceFinishCriteria({ store: () => undefined })
  const unavailable = await closed.factsFor(ledger.TASK_ID, ledger.ATTEMPT_ID, ledger.meta({ operationId: 'op-1' }))
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.error.code, 'ADAPTER_UNAVAILABLE')

  const schemaLess = await productionStore({ evidenceSchema: false })
  try {
    const provider = controller.createEvidenceFinishCriteria({ store: () => schemaLess })
    const refused = await provider.factsFor(ledger.TASK_ID, ledger.ATTEMPT_ID, ledger.meta({ operationId: 'op-1' }))
    assert.equal(refused.ok, false, 'no evidence schema means no provable facts, never a silent empty answer')
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
  } finally {
    schemaLess.close()
  }
})

test('the production application always composes the evidence-backed finish-criteria provider', () => {
  // The port is a required dependency; the production root must supply the
  // evidence-backed implementation unconditionally — not behind an optional seam
  // like `attention`/`approval` — or a deployment could integrate without ever
  // being able to honestly finish.
  const source = readFileSync(join(repoRoot, 'packages', 'controller', 'src', 'app.ts'), 'utf8')
  const lines = source.split(/\r?\n/)
  const wiringLines = lines.filter(line => line.includes('finishCriteria: createEvidenceFinishCriteria'))
  assert.equal(wiringLines.length, 1, 'app.ts passes the provider to the integration composition exactly once')
  // Full T09 (slice D) builds the provider over its store resolver **and** the new
  // acceptance decision reader, so the wiring is a small block rather than one
  // line: the assertion checks the block, not the formatting.
  const at = lines.findIndex(line => line.includes('finishCriteria: createEvidenceFinishCriteria'))
  const wiring = lines.slice(at, at + 12).join('\n')
  assert.match(wiring, /store:\s*\(\)\s*=>\s*controller/, 'the provider reads the current controller store per call')
  assert.match(wiring, /decisions:\s*store\s*=>\s*createHumanDecisionStore/, 'the acceptance projection is wired through the decision store')
  assert.match(wiring, /clock,/, 'the provider can project a past-deadline pending acceptance as expired')
  // And the composition itself refuses to be built without it, so an omission is a
  // wiring failure rather than a silent "eight checks are enough" path.
  const compositionSource = readFileSync(join(repoRoot, 'packages', 'controller', 'src', 'integration.ts'), 'utf8')
  assert.match(
    compositionSource,
    /needs a finish-criteria port with factsFor\(\)/,
    'the composition asserts the required port at construction',
  )
})

// ---------------------------------------------------------------------------
// G. F1 of the T09 review: the **composed** admission path refuses a non-code
//    work type before the §9 claim mints an attempt or cuts a worktree
// ---------------------------------------------------------------------------

/** Workspace the composed fixtures declare. */
const COMPOSED_WORKSPACE = 'W-1'

/** Model policy of the worker role and of its blueprint; `deepseek` is mounted. */
const COMPOSED_MODEL_POLICY = Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] })

/** The worker role of the composed identity below. */
function composedWorkerRole() {
  return {
    id: 'backend-developer',
    contractRevision: 4,
    strategyRevision: 7,
    contract: {
      purpose: 'Implement backend changes',
      requiredCapabilities: ['workspace.read', 'shell'],
      workflowPermissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
      prohibitedActions: ['approve own work'],
      outputContract: 'A diff plus the commands that verify it',
      reviewContract: 'An independent reviewer sees the diff and the evidence',
    },
    strategy: {
      researchApproach: ['read the failing test first'],
      strategyModules: ['small-diff'],
      modelPolicy: COMPOSED_MODEL_POLICY,
      skillPolicy: { allowed: ['testing'], denied: [] },
      learningPolicy: { strategyEvolution: true, memoryPromotion: false },
    },
  }
}

/** The worker blueprint: the permissions the tick's §31 gate reads. */
function composedWorkerBlueprint() {
  return {
    id: 'backend-developer-default',
    revision: 17,
    roleId: 'backend-developer',
    modelPolicy: COMPOSED_MODEL_POLICY,
    reasoning: 'high',
    preset: 'code',
    permissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
    skills: [],
    pool: 'workers',
  }
}

/** The one sleeping identity the tick can draw from. */
function composedWorkerAgent() {
  return {
    identity: {
      id: 'Neo-1',
      name: 'Neo-1',
      roleId: 'backend-developer',
      blueprintId: 'backend-developer-default',
      blueprintRevision: 17,
      status: 'sleeping',
      workspaceOverlays: [],
      sessionRefs: [],
      performanceRefs: [],
      experienceRefs: [],
      learningProvenance: [],
      revision: 3,
    },
    role: composedWorkerRole(),
    blueprint: composedWorkerBlueprint(),
  }
}

/** One enabled workspace with room in the worker pool and no budget ceiling. */
function composedWorkspace() {
  return {
    workspaceId: COMPOSED_WORKSPACE,
    enabled: true,
    root: repoRoot,
    harnessPolicy: 'workspace-write',
    pools: {
      workers: { minActive: 0, maxActive: 6 },
      reviewers: { minActive: 0, maxActive: 2 },
    },
    roles: {},
    limits: { maxWorkers: 4, maxReviewers: 2 },
    budget: {},
    ledgers: [],
  }
}

/** The observation a tick needs; `instances` completes it without a liveness port. */
function composedSources() {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
    agents: { read: () => [composedWorkerAgent()] },
    workspaces: { read: () => [composedWorkspace()] },
  }
}

/** A graph with exactly one `ready` card, optionally carrying a work-type fact. */
function composedGraph(taskOverrides = {}, options = {}) {
  let task = {
    id: 'T-1',
    workspaceId: COMPOSED_WORKSPACE,
    title: 'Task 1',
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
    ...taskOverrides,
  }
  const transitions = []
  // Full T09 plan-mismatch regression: the reserved metadata is mutable, so a
  // fixture can make it move **after** the §9 claim (which is exactly the race the
  // durable plan exists to catch). `claim` is the boundary between the routing's
  // read and the launch's, so flipping here models a backend writer that changed
  // the card in that window.
  let claimed = false
  return {
    task: () => ({ ...task }),
    transitions,
    port: {
      capabilities: async () => ({}),
      ready: async () => (task.state === 'ready' ? [{ id: task.id }] : []),
      blocked: async () => [],
      get: async () => ({
        ...task,
        ...(claimed && options.workTypeAfterClaim !== undefined ? { workType: options.workTypeAfterClaim } : {}),
      }),
      claim: async () => {
        claimed = true
        return { won: true }
      },
      transition: async command => {
        transitions.push(`${command.id}->${command.to}`)
        task = { ...task, state: command.to, revision: task.revision + 1 }
        return { ...task }
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ applied: false }),
      doctor: async () => [],
    },
  }
}

/** A mounted `taskgraph` and `model-catalog`, so a tick can really decide. */
function composedAdapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'work-finish-composed-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'work-finish-composed-catalog',
    contractVersion: adapterSdk.portContractVersion('model-catalog'),
    capabilities: {},
    create: () => ({
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [],
    }),
  })
  return registry
}

/** One raw `COUNT(*)` against the application's own SQLite file. */
function rawCount(app, table) {
  return Number(app.store.read(reader => reader.get(`SELECT COUNT(*) AS n FROM ${table}`).n))
}

/** Mount the production application over a scratch home and tick it once. */
async function mountedApplication(options = {}) {
  const clock = new adapterTesting.FakeClock(1_000)
  const home = tempHome()
  const graph = composedGraph(options.task ?? {}, options.graphOptions ?? {})
  const fakes = createAttemptFakes({ worktreeRoot: tempDir() })
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    leaseMs: 3_000,
    instanceId: options.instanceId ?? 'work-finish-composed',
    adapters: composedAdapters(graph),
    schedulerStateSources: composedSources(),
    attemptRun: fakes.run,
    attemptIsolation: Object.freeze({ worktrees: fakes.worktrees, repository: repoRoot, git: fakes.git }),
    attemptContext: fakes.context,
  })
  startedApps.push(app)
  await app.start()
  await app.scheduler.kick({ source: 'reconcile' })
  return { app, graph, fakes }
}

test('composed plan revalidation: a work type that moves after the claim is refused before any session', async () => {
  // Full T09 F1 (plan 28 §B2/B3, the durable-plan half): the plan is decided at the
  // §9 claim and fixed on the attempt row, so the composed path can no longer run an
  // attempt under a plan the task no longer declares. The fixture flips the card's
  // reserved metadata between the routing's read and the launch's read — the exact
  // window the mutable-metadata race lives in.
  const { app, graph, fakes } = await mountedApplication({
    graphOptions: { workTypeAfterClaim: 'research' },
  })

  // The claim happened under the code plan (no work type was readable at claim
  // time); the launch observed `research`. The worker compares the two and refuses.
  const failed = app.attempts.entries().filter(entry => entry.outcome === 'failed')
  assert.equal(failed.length, 1, 'exactly one launch record: the decision was claimed once and refused once')
  assert.equal(failed[0].code, 'CAPABILITY_UNSUPPORTED', 'the mismatch is the typed capability refusal')
  assert.match(failed[0].reason, /does not match the task's current work type/, 'the reason names the plan mismatch')
  assert.match(failed[0].reason, /recorded on the attempt \("code"\)/, 'the durable side was absent ⇒ code, never re-derived as research')

  // The claim did its job — one attempt row, one checkout, the task moved — but the
  // mismatch was caught **before** the session, so nothing ran and nothing settled.
  assert.equal(rawCount(app, 'claim_intent'), 1, 'the §9 claim recorded one intent')
  assert.equal(rawCount(app, 'attempt'), 1, 'the claim minted one attempt')
  assert.equal(rawCount(app, 'attempt_worktree'), 1, 'the claim cut one checkout')
  assert.equal(fakes.runRequests.length, 0, 'no session was started under the changed plan')
  assert.equal(app.attempts.entries().filter(entry => entry.outcome === 'launched').length, 0, 'no run was launched')
  const attempt = app.store.read(reader => reader.get('SELECT state, settled_at FROM attempt'))
  assert.equal(attempt.state, 'leased', 'the refused attempt keeps the state the claim gave it')
  assert.equal(attempt.settled_at, null, 'the refusal did not settle it; the §49 reaper owns the row')
  // The task was moved to `assigned` by the claim's projection and not beyond: the
  // refusal neither settles the attempt nor moves the task again.
  assert.deepEqual(graph.transitions, ['T-1->assigned'])
  assert.equal(graph.task().state, 'assigned')
})

test('composed admission refuses a malformed work-type marker as a typed refusal, not a code fallback', async () => {
  // F2 of the T09 review: a malformed reserved key must reach the admission as a
  // typed refusal (blast radius one card), never as an absent type that resolves
  // to `code` and starts a code run.
  const marker = 'mw.work_type="qa" is not one of the six ADR028 work types'
  const { app, graph, fakes } = await mountedApplication({ task: { workTypeProblem: marker } })

  const refusals = app.attempts.entries().filter(entry => entry.outcome === 'refused')
  assert.ok(refusals.length >= 1, 'the decision was refused by the precheck')
  assert.ok(refusals.every(entry => entry.code === 'CAPABILITY_UNSUPPORTED'), 'every record is the capability refusal')
  assert.match(refusals.at(-1).reason, /work type/)

  assert.equal(rawCount(app, 'claim_intent'), 0)
  assert.equal(rawCount(app, 'attempt'), 0)
  assert.equal(rawCount(app, 'attempt_worktree'), 0)
  assert.equal(fakes.prepareRequests.length, 0)
  assert.equal(fakes.runRequests.length, 0)
  assert.deepEqual(graph.transitions, [])
  assert.equal(graph.task().state, 'ready')
  assert.equal(app.admissionRouting.entries().length, 0)
})