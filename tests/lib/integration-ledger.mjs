/**
 * Shared harness for the T08-E recovery tests.
 *
 * The suites that exercise `resume-integration` need four kinds of state at once:
 * a **real** MyWork store (the integration ledger, the evidence store and the
 * claim-saga schema are durable facts, not fixtures), a **stateful** Git fake
 * whose commits move the target head the way a real landing would, an
 * adapter-shaped task graph (the production adapters move by state and do not
 * run the pure state machine, so the recovery edge is proven by the authority),
 * and the integrator's port fakes. Every fake records what it was asked so a
 * test can assert that nothing was written on a refusal.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { core, evidence, execution, lease, repoRoot, storage } from './fixtures.mjs'

/** Workspace every fixture belongs to. */
export const WORKSPACE = 'ws-1'

/** Task every fixture belongs to. */
export const TASK_ID = 'T-1'

/** Attempt whose result was approved. */
export const ATTEMPT_ID = 'A-1'

/** Base the attempt started from. */
export const BASE_SHA = 'a'.repeat(40)

/** Head the review approved. */
export const APPROVED_HEAD = 'b'.repeat(40)

/** Head the integration commit produced. */
export const LANDED_HEAD = 'c'.repeat(40)

/** A head this integration never produced. */
export const FOREIGN_HEAD = 'd'.repeat(40)

/** Diff hash of the approved patch. */
export const APPROVED_DIFF = 'f'.repeat(64)

/** Diff hash of a foreign commit. */
export const FOREIGN_DIFF = 'e'.repeat(64)

/** The deployment's shared checkout, as the Git fake recognises it. */
export const CHECKOUT = 'shared-checkout'

/** The attempt's worktree, as the Git fake recognises it. */
export const ATTEMPT_PATH = 'attempt-worktree'

/** The settled operation every resume continues. */
export const OLD_OPERATION = 'integrate-old'

/** The controller epoch this leadership holds. */
export const CONTROLLER_EPOCH = 7

/** Version this harness hands the integration migration. */
export const INTEGRATION_VERSION = 100

/**
 * Version this harness hands the `integration-work-types` rebuild.
 *
 * Full T09: the ledger rebuild widens `strategy` and makes the Git binding
 * nullable, so the harness that seeds non-Git rows must apply it. It is a real
 * rebuild on a real SQLite database, exactly as the production allocator applies
 * it after the create migration.
 */
export const INTEGRATION_WORK_TYPES_VERSION = 101

/**
 * The `integration-work-types` migration, imported from its source module.
 *
 * Loaded by path (like the approval carrier below) because the controller's
 * barrel pulls far more of the composition than this harness needs; the module
 * itself imports only the execution literals and the storage rebuild helpers.
 */
export const integrationWorkTypesCarrier = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'integration-strategies-schema.ts')).href
)

/** Schema id of the artifact a resume records. */
export const RESUME_SCHEMA = 'mywork.integration-resume/v1'

/** The approval carrier's own derivation, imported from its source: the single owner. */
export const approvalCarrier = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'integration-approval.ts')).href
)

/** The fresh gate id a resume derives its approval under. */
export function freshGateId(operationId) {
  return approvalCarrier.integrationApprovalDecisionId(operationId)
}

const dirs = []
const stores = []
after(() => {
  for (const store of stores) {
    try {
      store.close()
    } catch {
      // Already closed by the test.
    }
  }
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the database file locked on Windows.
    }
  }
})

/** A fresh temporary directory, removed when the suite ends. */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-resume-'))
  dirs.push(dir)
  return dir
}

/**
 * Open a real store with the base schemas, the evidence store, the claim saga and
 * the integration ledger. The ledger version is handed in, never typed by the
 * composition under test.
 */
export async function openLedgerStore() {
  const store = await storage.openStore({
    path: join(tempDir(), 'state.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
      execution.createIntegrationMigration(INTEGRATION_VERSION),
      integrationWorkTypesCarrier.createIntegrationWorkTypesMigration(INTEGRATION_WORK_TYPES_VERSION),
    ],
  })
  stores.push(store)
  return store
}

/** A clock the test moves by hand. */
export function manualClock(start = 10_000) {
  let now = start
  return {
    now: () => now,
    advance(ms) {
      now += ms
    },
    async sleep() {},
  }
}

/** Operation identity of one resume command. */
export function meta(overrides = {}) {
  return core.defineOperationMeta({
    operationId: 'cmd-resume-1',
    correlationId: 'corr-resume',
    controllerEpoch: CONTROLLER_EPOCH,
    ...overrides,
  })
}

/** A task settled in `needs-attention`, as the graph reports it. */
export function taskView(state = 'needs-attention', revision = 7, overrides = {}) {
  return {
    id: TASK_ID,
    workspaceId: WORKSPACE,
    title: 'Task 1',
    description: 'Do the work',
    state,
    revision,
    dependsOn: [],
    ...overrides,
  }
}

/** The review the integrator re-reads: still approved for the artifact. */
export const APPROVED_REVIEW = Object.freeze({
  id: 'R-1',
  taskId: TASK_ID,
  attemptId: ATTEMPT_ID,
  reviewerId: 'Neo-2',
  state: 'approved',
  revision: 3,
  requestedAt: 1_000,
  artifact: Object.freeze({ headSha: APPROVED_HEAD, diffHash: APPROVED_DIFF }),
})

/** The attempt/subject the integrator reads (the accepted Git path). */
export function subjectView() {
  return {
    taskId: TASK_ID,
    attemptId: ATTEMPT_ID,
    workspaceId: WORKSPACE,
    workType: 'code',
    integration: 'git-merge',
    targetPath: CHECKOUT,
    attemptPath: ATTEMPT_PATH,
    baseSha: BASE_SHA,
    headSha: APPROVED_HEAD,
    diffHash: APPROVED_DIFF,
    targetHeadSha: BASE_SHA,
  }
}

/**
 * The non-Git subject the integrator reads for a publication plan (full T09).
 *
 * It carries the durable plan's work type and integration strategy and **no**
 * checkout/base/head/diff: a non-Git attempt has none, and the native subject
 * shape is what proves the integrator never invents one.
 * @param workType - the durable work type the attempt recorded.
 * @param integration - the plan's integration strategy.
 */
export function publicationSubject(workType = 'document', integration = 'artifact-publish') {
  return {
    taskId: TASK_ID,
    attemptId: ATTEMPT_ID,
    workspaceId: WORKSPACE,
    workType,
    integration,
  }
}

/** A ledger row seeded in the state the recovery starts from. */
export function integrationRow(overrides = {}) {
  return {
    operationId: OLD_OPERATION,
    taskId: TASK_ID,
    attemptId: ATTEMPT_ID,
    workspaceId: WORKSPACE,
    state: 'needs-attention',
    strategy: 'merge-no-ff',
    baseSha: BASE_SHA,
    approvedHeadSha: APPROVED_HEAD,
    approvedDiffHash: APPROVED_DIFF,
    landedHeadSha: null,
    commitSha: null,
    graphRevision: null,
    gates: null,
    refusal: null,
    attentionReason: null,
    attentionMarker: null,
    decisionMarker: 'gate-old-decision',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

/** Insert one ledger row and return it. */
export function seedRow(store, overrides = {}) {
  const record = Object.freeze(integrationRow(overrides))
  store.transaction(tx => execution.insertIntegrationOperation(tx, record))
  return record
}

/** Read one ledger row, or `undefined`. */
export function readRow(store, operationId) {
  return store.transaction(tx => execution.readIntegrationOperation(tx, operationId))
}

/** Number of ledger rows, optionally of one operation. */
export function ledgerCount(store, operationId) {
  return store.transaction(tx => Number(tx.get(
    operationId === undefined
      ? 'SELECT COUNT(*) AS n FROM integration_operation'
      : 'SELECT COUNT(*) AS n FROM integration_operation WHERE operation_id = ?',
    ...(operationId === undefined ? [] : [operationId]),
  ).n))
}

/** Number of stored artifacts. */
export function artifactCount(store) {
  return store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM artifacts').n))
}

/** Number of audit rows. */
export function auditCount(store) {
  return store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM audit_events').n))
}

/**
 * A stateful Git fake with real landing semantics.
 *
 * `land` records the call and stages; `commit` moves the target head to
 * `LANDED_HEAD`; `resolveHead` reads the current heads and `diffHash` answers the
 * approved diff for the heads this integration produced and a foreign diff for
 * the foreign one. Every method is recorded, so "no Git write happened" is an
 * assertion instead of a hope.
 * @param options - the initial heads and the diffs those heads carry.
 */
export function fakeGit(options = {}) {
  const state = {
    targetHead: options.targetHead ?? BASE_SHA,
    attemptHead: options.attemptHead ?? APPROVED_HEAD,
    attemptDiff: options.attemptDiff ?? APPROVED_DIFF,
    foreignDiff: options.foreignDiff ?? FOREIGN_DIFF,
    landedHead: options.landedHead ?? LANDED_HEAD,
  }
  const calls = []
  /** Diff the target carries for one head, as this fake commits it. */
  function targetDiff(head) {
    if (head === state.landedHead) return APPROVED_DIFF
    return state.foreignDiff
  }
  const git = {
    calls,
    state,
    targetHead: () => state.targetHead,
    async resolveHead(cwd, meta) {
      calls.push({ op: 'resolveHead', cwd })
      if (cwd === CHECKOUT) return core.ok(state.targetHead)
      if (cwd === ATTEMPT_PATH) return core.ok(state.attemptHead)
      throw new Error(`fake git: unknown checkout ${cwd}`)
    },
    async diffHash(cwd, base, head, meta) {
      calls.push({ op: 'diffHash', cwd, base, head })
      if (cwd === ATTEMPT_PATH) return core.ok(state.attemptDiff)
      if (cwd === CHECKOUT) return core.ok(targetDiff(head))
      throw new Error(`fake git: unknown checkout ${cwd}`)
    },
    async isClean(cwd, meta) {
      calls.push({ op: 'isClean', cwd })
      return core.ok(true)
    },
    async commit(request, meta) {
      calls.push({ op: 'commit', cwd: request.cwd, message: request.message })
      state.targetHead = state.landedHead
      return core.ok(state.landedHead)
    },
    async land(request, meta) {
      calls.push({ op: 'land', cwd: request.cwd, revision: request.revision, strategy: request.strategy })
      return core.ok({ headSha: state.targetHead, conflicted: false, conflictedPaths: [] })
    },
    async abortLanding(cwd, meta) {
      calls.push({ op: 'abortLanding', cwd })
      return core.ok(state.targetHead)
    },
  }
  return git
}

/** A task graph shaped like the production adapters: it moves by state, never runs the pure machine. */
export function recordingGraph(initial = [taskView()]) {
  const byId = new Map(initial.map(entry => [entry.id, { ...entry }]))
  const graph = {
    transitions: [],
    async get(id) {
      const found = byId.get(id)
      if (found === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${id}`, { details: { taskId: id } })
      return { ...found }
    },
    async ready() {
      return []
    },
    async blocked() {
      return []
    },
    async list() {
      return [...byId.values()].map(entry => ({ ...entry }))
    },
    async transition(command) {
      const current = byId.get(command.id)
      if (current === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${command.id}`, { details: { taskId: command.id } })
      if (command.expectedRevision !== undefined && command.expectedRevision !== current.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task ${command.id} moved on`, {
          details: { expected: command.expectedRevision, actual: current.revision },
        })
      }
      if (!core.canTransitionTask(current.state, command.to)) {
        throw new core.MyWorkError('TASK_CONFLICT', `task ${command.id} cannot move from ${current.state} to ${command.to}`)
      }
      let next
      if (current.state === 'needs-attention' && command.to === 'integrating') {
        // The evidence rides the operation identity (design §3.2 step 10): an
        // adapter that wants to check it can, and one that moves by state ignores
        // it. This fake checks it so the suite proves the authority sent evidence.
        const recovery = command.meta.recovery
        if (recovery === undefined) {
          throw new core.MyWorkError('TASK_CONFLICT', 'recovery-command-required', {
            details: { reason: 'recovery-command-required' },
          })
        }
        const moved = core.resumeIntegrationTask(current, { recovery, at: 1 }, command.meta)
        if (!moved.ok) throw moved.error
        next = moved.value.task
      } else {
        const moved = core.transitionTask(current, { to: command.to, at: 1 }, command.meta)
        if (!moved.ok) throw moved.error
        next = moved.value.task
      }
      // The production projection keeps the task's reserved work-type metadata
      // across a state move; the pure transition rebuilds a `Task` from its known
      // fields and drops the optional tail, so the fake re-attaches exactly what
      // its input carried. Without this, a non-Git task would read as `code` (the
      // documented absent rule) after approved → integrating and the integration
      // admission would refuse it as a plan mismatch — the silent code path this
      // slice exists to prevent).
      const movedTask = {
        ...next,
        ...(current.workType === undefined ? {} : { workType: current.workType }),
        ...(current.workTypeProblem === undefined ? {} : { workTypeProblem: current.workTypeProblem }),
      }
      graph.transitions.push({ id: command.id, to: command.to })
      byId.set(command.id, { ...movedTask })
      return { ...movedTask }
    },
    put(entry) {
      byId.set(entry.id, { ...entry })
    },
  }
  return graph
}

/** The worktree registry the journal reads the attempt checkout through. */
export function fakeWorktrees() {
  const calls = []
  return {
    calls,
    async resolve(attemptId, meta) {
      calls.push({ attemptId })
      return core.ok({
        attemptId,
        workspaceId: WORKSPACE,
        taskId: TASK_ID,
        path: ATTEMPT_PATH,
        branch: `attempt/${attemptId}`,
        baseSha: BASE_SHA,
        headSha: APPROVED_HEAD,
      })
    },
    async prepare() {
      throw new Error('fake worktrees: prepare is not part of recovery')
    },
    async cleanup() {
      throw new Error('fake worktrees: cleanup is not part of recovery')
    },
    async list() {
      return core.ok([])
    },
  }
}

/** The integrator's record port over the fixed attempt. */
export function fakeRecords(options = {}) {
  const calls = []
  return {
    calls,
    async read(attemptId, meta) {
      calls.push({ op: 'read', attemptId })
      return core.ok(options.subject ?? subjectView())
    },
    async reviewOf(attemptId, meta) {
      calls.push({ op: 'reviewOf', attemptId })
      return core.ok(options.review ?? APPROVED_REVIEW)
    },
    async liveAttempts(taskId, meta) {
      calls.push({ op: 'liveAttempts', taskId })
      return core.ok(options.liveAttempts ?? [])
    },
    async openReviews(taskId, meta) {
      calls.push({ op: 'openReviews', taskId })
      return core.ok(options.openReviews ?? [])
    },
  }
}

/** The gate policy: green for the head it is asked about. */
export function fakeGates(git) {
  const calls = []
  return {
    calls,
    async run(request, meta) {
      calls.push({ cwd: request.cwd })
      const headSha = git.targetHead()
      return core.ok({
        headSha,
        results: [{ id: 'tests', headSha, exitCode: 0, verdict: 'pass', artifactRef: { artifactId: 'gate-1', hash: 'f'.repeat(64) } }],
      })
    },
  }
}

/** The escalation sink: recovery success must never reach it. */
export function fakeEscalation() {
  const calls = []
  return {
    calls,
    async raise(request, meta) {
      calls.push({ op: 'raise', request })
      return core.ok('attention-marker')
    },
    async requestDecision(request, meta) {
      calls.push({ op: 'requestDecision', request })
      return core.ok('decision-marker')
    },
  }
}

/**
 * In-memory approval port with the real deterministic ids.
 *
 * The decisions map is exposed so a test can answer the fresh gate or seed the
 * previous gate the resume must not consume.
 */
export function fakeApproval(options = {}) {
  const decisions = new Map(options.decisions ?? [])
  const calls = []
  return {
    decisions,
    calls,
    async request(operation, meta) {
      calls.push({ op: 'request', operationId: operation.operationId })
      const decisionId = freshGateId(operation.operationId)
      const existing = decisions.get(decisionId)
      if (existing === undefined) {
        decisions.set(decisionId, { decisionId, state: 'pending', operationId: operation.operationId })
        return core.ok(decisionId)
      }
      return core.ok(existing.decisionId)
    },
    async read(operation, meta) {
      calls.push({ op: 'read', operationId: operation.operationId })
      const decisionId = operation.decisionMarker === null ? freshGateId(operation.operationId) : operation.decisionMarker
      const found = decisions.get(decisionId)
      if (found === undefined) {
        return core.fail(
          new core.MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the human approval "${decisionId}" is not stored`, {
            details: { reason: 'decision-missing', decisionId },
          }),
          meta,
        )
      }
      return core.ok({ decisionId: found.decisionId, state: found.state })
    },
  }
}

/** Answer a decision in the fake inbox. */
export function answer(approval, decisionId, state = 'approved') {
  const found = approval.decisions.get(decisionId)
  if (found === undefined) throw new Error(`no decision ${decisionId}`)
  approval.decisions.set(decisionId, { ...found, state })
  return decisionId
}

/**
 * In-memory work-acceptance port (full T09, plan 28 §D1).
 *
 * The state is the test's to move: a pending decision keeps the operation open and
 * the task `integrating`, an answered one lets the finalize complete, and an
 * expired one must be refused by the existing finish-criteria gate. Requests are
 * idempotent per attempt like the production carrier (same decision id), and the
 * calls are recorded so a test can prove the integrator asked after the durable
 * publication.
 */
export function fakeAcceptance(options = {}) {
  const calls = []
  let state = options.state ?? 'pending'
  const decisionId = options.decisionId ?? 'accept-test-decision'
  return {
    calls,
    decisionId,
    state: () => state,
    setState(next) {
      state = next
    },
    async request(taskId, attemptId, workType, meta) {
      calls.push({ op: 'request', taskId, attemptId, workType })
      return core.ok({ decisionId, state })
    },
    async read(taskId, attemptId, meta) {
      calls.push({ op: 'read', taskId, attemptId })
      return core.ok({ decisionId, state })
    },
  }
}

/**
 * In-memory artifact-publication port (full T09, plan 28 §D1).
 *
 * Idempotent by operation id, exactly as the production ledger's
 * `operation_id UNIQUE` makes it: a re-publish answers the same record instead of
 * minting a second version. The returned publication is what the integrator treats
 * as the fact (the production port may reuse an operator's content-unique row, so
 * `publicationOf(integrationOperationId)` is deliberately not the assertion).
 *
 * `options.overrideKind` (and `options.overrideTaskId`) let a test answer a record
 * that does **not** name the request — the D-review F3 negative control proving the
 * integrator verifies the returned record instead of trusting `ok`.
 */
export function fakePublication(options = {}) {
  const calls = []
  const publications = new Map()
  let versions = 0
  return {
    calls,
    publications,
    async publishDeliverable(request, meta) {
      calls.push({ op: 'publishDeliverable', ...request })
      const existing = publications.get(request.operationId)
      if (existing !== undefined) return core.ok(existing)
      versions += 1
      const publication = Object.freeze({
        publishId: `publish:${request.operationId}`,
        operationId: request.operationId,
        taskId: options.overrideTaskId ?? request.taskId,
        attemptId: request.attemptId,
        kind: options.overrideKind ?? request.kind,
        artifactId: `artifact-${versions}`,
        hash: 'a'.repeat(64),
        version: versions,
        taskRevision: options.taskRevision ?? 4,
        actor: Object.freeze({ kind: 'owner', id: 'owner' }),
        createdAt: 1_000,
      })
      publications.set(request.operationId, publication)
      return core.ok(publication)
    },
    async publicationOf(operationId, meta) {
      calls.push({ op: 'publicationOf', operationId })
      return core.ok(publications.get(operationId))
    },
  }
}

/**
 * A finish-criteria port that reports the `code` evidence present (T09, ADR028).
 *
 * The port is a required integrator dependency, so every harness composes one; a
 * scenario that wants the completion gate to refuse passes another `present` set
 * or a `refusal` code. The calls are recorded, so a test can prove the finalize
 * asked for the facts before moving the task.
 */
export function fakeFinishCriteria(options = {}) {
  const calls = []
  const facts = Object.freeze({
    present: Object.freeze(options.present ?? ['diff', 'test-report']),
    acceptance: options.acceptance ?? 'none',
  })
  return {
    calls,
    async factsFor(taskId, attemptId, callMeta) {
      calls.push({ taskId, attemptId })
      if (options.refusal !== undefined) {
        return core.fail(
          new core.MyWorkError(options.refusal, 'dsh-mywork: the finish-criteria port refused'),
          callMeta,
        )
      }
      return core.ok(facts, callMeta)
    },
  }
}

/** The integrator over the store and the fakes above. */
export function buildIntegrator(deps) {
  return execution.createIntegrator({
    controllerEpoch: deps.controllerEpoch ?? (() => CONTROLLER_EPOCH),
    store: deps.store,
    git: deps.git,
    graph: deps.graph,
    records: deps.records ?? fakeRecords(),
    gates: deps.gates ?? fakeGates(deps.git),
    escalation: deps.escalation ?? fakeEscalation(),
    approval: deps.approval,
    finishCriteria: deps.finishCriteria ?? fakeFinishCriteria(),
    acceptance: deps.acceptance ?? fakeAcceptance(),
    publication: deps.publication ?? fakePublication(),
    clock: deps.clock,
    integrationSchemaVersion: INTEGRATION_VERSION,
  })
}

/** A resume command against the seeded row. */
export function resumeCommand(overrides = {}) {
  return {
    taskId: TASK_ID,
    previousOperationId: OLD_OPERATION,
    expectedBaseSha: BASE_SHA,
    expectedApprovedHeadSha: APPROVED_HEAD,
    expectedRevision: 7,
    meta: meta(),
    ...overrides,
  }
}
