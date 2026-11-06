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
 * - **B5 runnable capabilities.** Only `code` runs. The other five declared types
 *   are refused by the worker *before* the claim and by the integration admission
 *   *before* any Git read or ledger write — never a silently-executed code path.
 *
 * The boundary is asserted as data, not as prose: `RUNNABLE_WORK_TYPES` is exactly
 * `['code']`, and the non-code rows' evidence kinds are ones this runtime never
 * produces. Full T09 (non-Git integrators, publish/receipt runtime,
 * work-acceptance `HumanDecision` + its migration) remains open.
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

test('only code is runnable; every other declared type has a typed capability refusal', () => {
  assert.deepEqual([...core.RUNNABLE_WORK_TYPES], ['code'])
  assert.equal(core.isRunnableWorkType(undefined), true, 'absent means code')
  assert.equal(core.isRunnableWorkType('code'), true)
  for (const workType of ['research', 'analysis', 'document', 'manual', 'non-git-ops']) {
    assert.equal(core.isRunnableWorkType(workType), false)
    const refusal = core.runnableWorkTypeRefusal(workType)
    assert.equal(refusal.code, 'CAPABILITY_UNSUPPORTED', `${workType} is refused with a typed code`)
    assert.equal(refusal.details.reason, 'work-type-not-runnable')
    assert.equal(refusal.details.workType, workType)
    assert.deepEqual(refusal.details.runnable, ['code'])
    assert.match(refusal.message, /not runnable in this deployment/)
  }
  assert.equal(core.runnableWorkTypeRefusal(undefined), undefined)
  assert.equal(core.runnableWorkTypeRefusal('code'), undefined)
})

// ---------------------------------------------------------------------------
// C. B3/B5: the worker admission — non-code is refused before the claim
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
  const store = await storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
    ],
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

/** A non-code run is refused by the worker itself: no claim, no worktree, no run. */
test('a non-code work type is refused with the typed refusal before the claim is made', async () => {
  for (const workType of ['research', 'analysis', 'document', 'manual', 'non-git-ops']) {
    const fixture = await workerFixture()
    try {
      const refused = await fixture.worker.runAttempt(admission({ workType }))
      assert.equal(refused.ok, false, `${workType} must be refused`)
      assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED', `${workType}: typed capability code`)
      assert.equal(refused.error.details.reason, 'work-type-not-runnable')
      assert.equal(refused.error.details.workType, workType)
      // Nothing was started: the saga never claimed, so no attempt row exists; no
      // worktree was prepared, so no branch was cut; the runtime never ran.
      assert.equal(fixture.store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM attempt').n)), 0, `${workType}: no attempt`)
      assert.equal(fixture.worktrees.prepareCalls, 0, `${workType}: no worktree`)
      assert.equal(fixture.runtime.runs, 0, `${workType}: no session`)
      assert.deepEqual(fixture.graph.transitions, [], `${workType}: no graph transition`)
      assert.equal(fixture.artifacts.find(execution.workerReportArtifactId('attempt-op-1')), undefined, `${workType}: no report`)
    } finally {
      fixture.store.close()
    }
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
  return { store, clock, git, graph, approval, finishCriteria, integrator }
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

test('a non-code work type is refused at the integration admission before any Git effect', async () => {
  const fixture = await integrationFixture({
    taskOverrides: { workType: 'research' },
    finishCriteria: ledger.fakeFinishCriteria({
      present: ['worker-report', 'review-verdict'],
      acceptance: 'answered',
    }),
  })
  try {
    const refused = await fixture.integrator.integrate(integrateCommand())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED', 'the type is not runnable in this deployment')
    assert.equal(refused.error.details.reason, 'work-type-not-runnable')
    assert.equal(refused.error.details.workType, 'research')
    // Nothing happened: the admission refused before landing, so no repository call
    // and no ledger row exists. A silently-executed code path would have both.
    assert.deepEqual(fixture.git.calls, [], 'no Git call for a work type that is not runnable')
    assert.equal(ledger.ledgerCount(fixture.store), 0, 'no integration ledger row')
    assert.deepEqual(fixture.finishCriteria.calls, [], 'the finish-criteria port was never reached')
    assert.equal((await fixture.graph.get(ledger.TASK_ID)).state, 'approved', 'the task still waits')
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

  // (c) a declared non-code type never gets `done`, even with all eight pre-T09
  // checks satisfied — the capability refusal, not the code path.
  const nonCodeFixture = await landedFixture({
    taskOverrides: { workType: 'manual' },
    finishCriteria: ledger.fakeFinishCriteria({ present: ['manual-receipt'], acceptance: 'answered' }),
  })
  try {
    const refused = await nonCodeFixture.integrator.finalize({ expectedRevision: 4, meta: ledger.meta({ operationId: 'cmd-finalize' }) })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.workType, 'manual')
    assert.equal((await nonCodeFixture.graph.get(ledger.TASK_ID)).state, 'integrating')
    assert.equal(nonCodeFixture.graph.transitions.includes(`${ledger.TASK_ID}->done`), false)
    assert.equal(ledger.readRow(nonCodeFixture.store, 'cmd-finalize').state, 'landed')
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
  const wiring = source
    .split(/\r?\n/)
    .filter(line => line.includes('finishCriteria: createEvidenceFinishCriteria'))
  assert.equal(wiring.length, 1, 'app.ts passes the provider to the integration composition exactly once')
  assert.match(wiring[0], /store:\s*\(\)\s*=>\s*controller/)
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
function composedGraph(taskOverrides = {}) {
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
  return {
    task: () => ({ ...task }),
    transitions,
    port: {
      capabilities: async () => ({}),
      ready: async () => (task.state === 'ready' ? [{ id: task.id }] : []),
      blocked: async () => [],
      get: async () => ({ ...task }),
      claim: async () => ({ won: true }),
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
  const graph = composedGraph(options.task ?? {})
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

test('composed admission refuses a non-code task before the claim mints an attempt or cuts a worktree', async () => {
  // The defect (F1 of the T09 review): the only non-code refusal used to be inside
  // `worker.runAttempt`, so the composed path first claimed the task through the
  // §9 saga — inserting an attempt row, cutting a real worktree/branch and moving
  // the task `ready → assigned` — and only then refused.
  const { app, graph, fakes } = await mountedApplication({ task: { workType: 'research' } })

  // The refusal is the typed capability refusal, recorded on the launch surface.
  // The application's startup tick and the explicit kick each see the task still
  // `ready` (a refusal moves nothing, by design), so every record must be the same
  // refusal rather than a claim.
  const refusals = app.attempts.entries().filter(entry => entry.outcome === 'refused')
  assert.ok(refusals.length >= 1, 'the decision was refused by the precheck')
  assert.ok(refusals.every(entry => entry.code === 'CAPABILITY_UNSUPPORTED'), 'every record is the capability refusal')
  assert.match(refusals.at(-1).reason, /not runnable in this deployment/)

  // Nothing was minted: no claim intent, no attempt row, no worktree row, no
  // checkout asked for, no session, no graph transition, no routed decision.
  assert.equal(rawCount(app, 'claim_intent'), 0, 'the §9 saga wrote no intent')
  assert.equal(rawCount(app, 'attempt'), 0, 'no attempt row was inserted')
  assert.equal(rawCount(app, 'attempt_worktree'), 0, 'no worktree binding was written')
  assert.equal(fakes.prepareRequests.length, 0, 'the isolation port was never asked to cut a checkout')
  assert.equal(fakes.runRequests.length, 0, 'no session was handed the task')
  assert.deepEqual(graph.transitions, [], 'the task was never moved')
  assert.equal(graph.task().state, 'ready')
  assert.equal(graph.task().revision, 1)
  assert.equal(app.admissionRouting.entries().length, 0, 'the routing never claimed the decision')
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