/**
 * Integrator human approval acceptance (T05-D2a; ADR-034, §28, §19).
 *
 * What this suite holds: **no Git effect happens before a durable human decision
 * names the integration operation.** The integrator files the approval itself —
 * the operation row only exists after it admitted the integration, so a caller
 * wrapper could not place the decision marker atomically — and `resume` branches
 * on the answer:
 *
 * - `pending` is a successful, non-terminal outcome: the ledger stays in
 *   `landing`, the task stays `approved`, and neither the graph nor Git is
 *   touched. A retry re-reads the decision instead of filing a second one.
 * - `approved` re-reads the approved substrate (review, attempt head, diff hash),
 *   then lands, gates, and finalizes exactly once.
 * - `rejected` / `expired` / `cancelled` settle the operation as
 *   `needs-attention` with a typed refusal (`GATE_CANCELLED` / `GATE_EXPIRED`).
 *
 * The store is a real SQLite opened with the integration migration; the ports are
 * fakes. The Git port is deliberately in-memory: the property under test is *when*
 * the gate is read relative to Git, not what a repository does, and the landing
 * suites already cover the latter against real repositories.
 *
 * Negative control (run by hand, not kept here): removing the approval check from
 * `resume` makes the first test land without a decision and turn red.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, core, evidence, execution, lease, repoRoot, storage } from './lib/fixtures.mjs'

/** The migration-version allocator of the composition layer (`D08`, `F-63`). */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The migrations the integration ledger is composed after, as the packages own them. */
const BASE_MIGRATIONS = [
  ...storage.MYWORK_MIGRATIONS,
  ...evidence.EVIDENCE_MIGRATIONS,
  ...lease.LEASE_MIGRATIONS,
  ...execution.CLAIM_SAGA_MIGRATIONS,
]

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-integrator-approval-'

/** Temporary directories created by this suite, removed at the end. */
const tempDirs = []

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

/** Target checkout of the fake repository. */
const TARGET_PATH = 'C:/fake/main'

/** Worktree of the fake attempt. */
const ATTEMPT_PATH = 'C:/fake/attempt'

/** Revision the attempt started from. */
const BASE_SHA = 'a'.repeat(40)

/** Head the reviewer approved. */
const HEAD_SHA = 'b'.repeat(40)

/** Head the integrator's commit moves the target to. */
const LANDED_SHA = 'c'.repeat(40)

/** Commit the integrator's commit step reports. */
const COMMIT_SHA = 'd'.repeat(40)

/** Diff hash the reviewer approved. */
const DIFF_HASH = 'e'.repeat(64)

/**
 * A `GitPort` over an in-memory repository.
 *
 * Every method answers from the mutable `state` so a test can move the attempt or
 * its diff *after* the gate was filed, which is exactly the revalidation window
 * the gate opens. Calls are recorded because the property under test is what the
 * integrator did **not** ask Git to do while the gate was open.
 */
function gitPort(options = {}) {
  const calls = []
  const state = {
    calls,
    heads: {
      target: options.targetHead ?? BASE_SHA,
      attempt: options.attemptHead ?? HEAD_SHA,
    },
    attemptDiffHash: options.attemptDiffHash ?? DIFF_HASH,
    landedHead: options.landedHead ?? LANDED_SHA,
    commitSha: options.commitSha ?? COMMIT_SHA,
  }
  return {
    state,
    async resolveHead(cwd, meta) {
      calls.push(`resolveHead:${cwd}`)
      return core.ok(cwd === TARGET_PATH ? state.heads.target : state.heads.attempt, meta)
    },
    async diffHash(cwd, baseSha, headSha, meta) {
      calls.push(`diffHash:${baseSha.slice(0, 7)}..${headSha.slice(0, 7)}`)
      if (cwd === TARGET_PATH) {
        // The fake landing brings exactly the approved patch in: the landed tree
        // carries `DIFF_HASH` against the base the attempt started from.
        const matches = baseSha === BASE_SHA && headSha === state.landedHead
        return core.ok(matches ? DIFF_HASH : 'f'.repeat(64), meta)
      }
      return core.ok(state.attemptDiffHash, meta)
    },
    async isClean(cwd, meta) {
      calls.push('isClean')
      return core.ok(true, meta)
    },
    async land(request, meta) {
      calls.push(`land:${request.strategy}:${request.revision.slice(0, 7)}`)
      return core.ok(
        Object.freeze({ headSha: state.heads.target, conflicted: false, conflictedPaths: Object.freeze([]) }),
        meta,
      )
    },
    async commit(request, meta) {
      calls.push(`commit:${request.cwd}`)
      state.heads.target = state.landedHead
      return core.ok(state.commitSha, meta)
    },
    async abortLanding(cwd, meta) {
      calls.push('abortLanding')
      return core.ok(state.heads.target, meta)
    },
  }
}

/**
 * A deterministic `TaskGraphPort` over one task.
 *
 * It enforces `expectedRevision` the way a guarded backend does, so the suite sees
 * the transitions the integrator asked for instead of trusting its bookkeeping.
 */
function graphPort() {
  const tasks = new Map()
  const calls = []
  return {
    tasks,
    calls,
    addTask(id, state, extra = {}) {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision: 3, dependsOn: [], ...extra })
      return this
    },
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        calls.push(`get:${id}`)
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => [],
      blocked: async () => [],
      claim: async () => {
        throw new core.MyWorkError('TASK_CONFLICT', 'the integrator never claims')
      },
      transition: async command => {
        calls.push(`transition:${command.id}->${command.to}:${String(command.expectedRevision)}`)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
          throw new core.MyWorkError(
            'STALE_REVISION',
            `task "${command.id}" is at revision ${task.revision}, not ${command.expectedRevision}`,
          )
        }
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} -> ${command.to}`)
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
}

/** The four reads the integrator asks of the attempt, its review, and its task. */
function recordsPort(options = {}) {
  const state = {
    subject: options.subject,
    review: options.review ?? null,
    liveAttempts: [],
    openReviews: [],
    calls: [],
  }
  return {
    state,
    async read(attemptId, meta) {
      state.calls.push('read')
      return core.ok(state.subject, meta)
    },
    async reviewOf(attemptId, meta) {
      state.calls.push('reviewOf')
      return core.ok(state.review ?? undefined, meta)
    },
    async liveAttempts(taskId, meta) {
      state.calls.push('liveAttempts')
      return core.ok(state.liveAttempts, meta)
    },
    async openReviews(taskId, meta) {
      state.calls.push('openReviews')
      return core.ok(state.openReviews, meta)
    },
  }
}

/** A gate policy runner that passes every gate for the current target head. */
function gatesPort(git) {
  const calls = []
  return {
    calls,
    async run(request, meta) {
      calls.push(`run:${request.cwd}:strict=${String(request.strict)}`)
      const head = git.state.heads.target
      const results = Object.freeze([
        Object.freeze({
          id: 'gate-1',
          headSha: head,
          exitCode: 0,
          verdict: 'pass',
          artifactRef: Object.freeze({ artifactId: 'gate-log-1', hash: '0'.repeat(64) }),
        }),
      ])
      return core.ok(Object.freeze({ headSha: head, results }), meta)
    },
  }
}

/** A sink for `needs-attention` rows and human decision requests. */
function escalationPort() {
  const raised = []
  const decisions = []
  return {
    raised,
    decisions,
    async raise(request, meta) {
      raised.push(request)
      return core.ok(`attention-${raised.length}`, meta)
    },
    async requestDecision(request, meta) {
      decisions.push(request)
      return core.ok(`decision-${decisions.length}`, meta)
    },
  }
}

/**
 * An `IntegrationApprovalPort` whose answer the test controls.
 *
 * `request` records the operation it was handed — the test asserts the row
 * already exists and is in `landing` — and answers with the deterministic id the
 * production carrier derives. `read` answers `state.state`, which a test moves to
 * play the human's answer or the deadline.
 */
function approvalPort(options = {}) {
  const state = { state: options.state ?? 'approved' }
  const requests = []
  const reads = []
  return {
    state,
    requests,
    reads,
    async request(operation, meta) {
      requests.push(
        Object.freeze({
          operationId: operation.operationId,
          state: operation.state,
          decisionMarker: operation.decisionMarker,
        }),
      )
      return core.ok(`gate-${operation.operationId}`, meta)
    },
    async read(operation, meta) {
      reads.push(operation.operationId)
      return core.ok(
        Object.freeze({
          decisionId: operation.decisionMarker ?? `gate-${operation.operationId}`,
          state: state.state,
        }),
        meta,
      )
    },
  }
}

/** Operation identity for one call. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', ...overrides })
}

/** A fresh store, ledger, and integrator over an approved attempt. */
async function scenario(options = {}) {
  const dir = tempDir()
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: [...BASE_MIGRATIONS] })
  const allocator = controller.createMigrationAllocator(registry)
  const version = allocator.allocate({ key: 'integration-operation' })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: [...BASE_MIGRATIONS, execution.createIntegrationMigration(version)],
  })
  const clock = new adapterTesting.FakeClock(1_000)
  const subject = {
    taskId: 'T-1',
    attemptId: 'A-1',
    workspaceId: 'W-1',
    targetPath: TARGET_PATH,
    attemptPath: ATTEMPT_PATH,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    diffHash: DIFF_HASH,
    targetHeadSha: BASE_SHA,
    ...(options.subject ?? {}),
  }
  const review = options.review === null ? null : {
    id: 'R-1',
    taskId: 'T-1',
    attemptId: 'A-1',
    reviewerId: 'Neo-2',
    state: 'approved',
    revision: 4,
    requestedAt: 500,
    artifact: { headSha: HEAD_SHA, diffHash: DIFF_HASH },
    settledAt: 900,
    ...(options.review ?? {}),
  }
  const git = gitPort(options.gitOptions)
  const graph = graphPort().addTask('T-1', options.taskState ?? 'approved')
  const records = recordsPort({ subject, review })
  const gates = gatesPort(git)
  const escalation = escalationPort()
  const approval = options.approval ?? approvalPort(options.approvalOptions)
  const integrator = execution.createIntegrator({
    store,
    git,
    graph: graph.port,
    records,
    gates,
    escalation,
    approval,
    clock,
    integrationSchemaVersion: version,
  })
  return { dir, subject, review, store, clock, git, graph, records, gates, escalation, approval, integrator, version }
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** Assert a result is a refusal and return it. */
function refusal(result) {
  assert.equal(result.ok, false, 'expected a refusal')
  return result
}

/** The operations the ledger still considers open. */
function openOperations(store) {
  return store.transaction(tx => execution.listOpenIntegrationOperations(tx))
}

/** The Git calls that would have a repository effect. */
function effects(git) {
  return git.state.calls.filter(call => call.startsWith('land:') || call.startsWith('commit:'))
}

test('a pending gate answers with a waiting outcome and touches neither the graph nor Git', async () => {
  // (а) The operation row exists, the decision is filed once, and the answer is
  // "waiting": the outcome is successful, but nothing has landed and the task is
  // still `approved`, so no human-less progress is visible anywhere.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  const outcome = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(outcome.state, 'landing')
  assert.equal(outcome.approval.state, 'pending')
  assert.equal(outcome.approval.decisionId, 'gate-op-1')
  assert.equal(outcome.landedHeadSha, null)
  assert.equal(outcome.commitSha, null)
  assert.equal(outcome.escalation, null)

  assert.equal(fixture.approval.requests.length, 1, 'the decision is filed exactly once')
  assert.equal(fixture.approval.requests[0].operationId, 'op-1')
  assert.equal(fixture.approval.requests[0].state, 'landing', 'the operation row exists before the decision is filed')
  assert.equal(fixture.approval.requests[0].decisionMarker, null)
  assert.deepEqual(fixture.approval.reads, ['op-1'])
  assert.deepEqual(effects(fixture.git), [], 'no landing and no commit while the gate is open')
  assert.deepEqual(fixture.graph.calls.filter(call => call.startsWith('transition:')), [])
  assert.equal(fixture.graph.tasks.get('T-1').state, 'approved')
  assert.equal(fixture.graph.tasks.get('T-1').revision, 3)

  const row = fixture.integrator.operation('op-1')
  assert.equal(row.state, 'landing')
  assert.equal(row.decisionMarker, 'gate-op-1', 'the decision marker is recorded on the operation row')
  assert.deepEqual(
    openOperations(fixture.store).map(entry => entry.operationId),
    ['op-1'],
    'the waiting operation is open for the continuation',
  )
})

test('a retry while the gate is pending re-reads the decision and files no second request', async () => {
  // (б) A repeated reconcile is free: the marker is recorded, so the retry only
  // reads. This is what makes the waiting state survive a restart without a
  // duplicate decision.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  const first = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  const second = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(first.approval.state, 'pending')
  assert.equal(second.approval.state, 'pending')
  assert.equal(second.state, 'landing')
  assert.equal(fixture.approval.requests.length, 1, 'no second decision may be filed')
  assert.deepEqual(fixture.approval.reads, ['op-1', 'op-1'], 'the retry reads the same decision')
  assert.deepEqual(effects(fixture.git), [])
  assert.equal(fixture.graph.tasks.get('T-1').state, 'approved')
})

test('an approve answer lands, gates, and finalizes exactly once, and a replay lands nothing', async () => {
  // (в) The human answers `approve`: the next pass re-reads the substrate, lands,
  // gates, and moves the task to `done`. The retry after that replays the ledger.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  const waiting = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(waiting.approval.state, 'pending')

  fixture.approval.state.state = 'approved'
  const done = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(done.state, 'done')
  assert.equal(done.approval.state, 'approved')
  assert.equal(done.landedHeadSha, LANDED_SHA)
  assert.equal(done.commitSha, COMMIT_SHA)
  assert.equal(done.graphRevision, 5)
  assert.equal(fixture.graph.tasks.get('T-1').state, 'done')
  assert.equal(fixture.integrator.operation('op-1').state, 'done')
  assert.deepEqual(fixture.git.state.calls.filter(call => call.startsWith('land:')), [`land:merge-no-ff:${HEAD_SHA.slice(0, 7)}`])
  assert.deepEqual(fixture.git.state.calls.filter(call => call.startsWith('commit:')), [`commit:${TARGET_PATH}`])
  assert.equal(fixture.gates.calls.length, 1, 'the gate policy runs once for the integrated head')
  assert.deepEqual(
    fixture.graph.calls.filter(call => call.startsWith('transition:')),
    ['transition:T-1->integrating:3', 'transition:T-1->done:4'],
  )
  assert.equal(fixture.approval.requests.length, 1, 'the answer does not file a second decision')

  const replay = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(replay.state, 'done')
  assert.equal(replay.commitSha, done.commitSha)
  assert.equal(replay.landedHeadSha, done.landedHeadSha)
  assert.equal(replay.approval, null, 'a replay reads only the ledger and consults no gate')
  assert.deepEqual(fixture.git.state.calls.filter(call => call.startsWith('land:')).length, 1, 'a replay lands nothing')
  assert.equal(fixture.git.state.calls.filter(call => call.startsWith('commit:')).length, 1)
  assert.equal(fixture.graph.calls.filter(call => call.startsWith('transition:')).length, 2)
  assert.deepEqual(openOperations(fixture.store), [], 'a settled operation is not open')
})

test('a rejected gate settles the task as needs-attention with GATE_CANCELLED and no landing', async () => {
  // (г) The human answers `reject`: a typed refusal, the task needs attention,
  // and the decision is not re-opened by asking again.
  const fixture = await scenario({ approvalOptions: { state: 'rejected' } })
  const rejected = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(rejected.error.code, 'GATE_CANCELLED')
  assert.equal(rejected.error.details.reason, 'approval-rejected')
  assert.equal(rejected.error.details.approvalState, 'rejected')
  assert.equal(rejected.error.details.decisionId, 'gate-op-1')
  assert.equal(rejected.error.details.taskMoved, true)
  assert.deepEqual(effects(fixture.git), [], 'a rejected gate has no Git effect')
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention')
  assert.deepEqual(
    fixture.graph.calls.filter(call => call.startsWith('transition:')),
    ['transition:T-1->integrating:3', 'transition:T-1->needs-attention:4'],
  )
  assert.equal(fixture.escalation.raised.length, 1, 'the board is told the task needs a human')
  assert.equal(fixture.escalation.raised[0].reason, 'reconciliation-divergence')
  assert.match(fixture.escalation.raised[0].detail, /rejected/)
  assert.deepEqual(fixture.escalation.decisions, [], 'the closed decision is not filed again')

  const row = fixture.integrator.operation('op-1')
  assert.equal(row.state, 'needs-attention')
  assert.equal(row.attentionMarker, 'attention-1')
  assert.equal(row.decisionMarker, 'gate-op-1')
  assert.equal(JSON.parse(row.refusal).code, 'GATE_CANCELLED')
  assert.deepEqual(openOperations(fixture.store), [], 'a settled operation is not open')

  const replayed = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(replayed.error.code, 'GATE_CANCELLED')
  assert.equal(fixture.escalation.raised.length, 1, 'a replay does not raise a second attention row')
})

test('an expired gate settles the task with GATE_EXPIRED and the deadline attention reason', async () => {
  // (д) The deadline passed before an answer: ADR-034 §7 names the catalogue
  // reason for it, and the answer is refused rather than applied late.
  const fixture = await scenario({ approvalOptions: { state: 'expired' } })
  const expired = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(expired.error.code, 'GATE_EXPIRED')
  assert.equal(expired.error.details.reason, 'approval-expired')
  assert.equal(expired.error.details.approvalState, 'expired')
  assert.deepEqual(effects(fixture.git), [], 'an expired gate has no Git effect')
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(fixture.escalation.raised.length, 1)
  assert.equal(fixture.escalation.raised[0].reason, 'human-gate-deadline-exceeded')
  assert.match(fixture.escalation.raised[0].detail, /expired/)

  const row = fixture.integrator.operation('op-1')
  assert.equal(row.state, 'needs-attention')
  assert.equal(row.attentionReason, 'human-gate-deadline-exceeded')
  assert.equal(JSON.parse(row.refusal).code, 'GATE_EXPIRED')
})

test('a cancelled gate is refused with GATE_CANCELLED and no landing', async () => {
  // (е) The decision was withdrawn or replaced: the same `GATE_CANCELLED` code as
  // a rejection, with the cancellation in the reason.
  const fixture = await scenario({ approvalOptions: { state: 'cancelled' } })
  const cancelled = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(cancelled.error.code, 'GATE_CANCELLED')
  assert.equal(cancelled.error.details.reason, 'approval-cancelled')
  assert.deepEqual(effects(fixture.git), [])
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(fixture.escalation.raised.length, 1)
  assert.equal(fixture.integrator.operation('op-1').state, 'needs-attention')
})

test('a moved attempt after the answer is refused with STALE_APPROVAL and no landing', async () => {
  // (ж) The approval describes a patch against a base; an attempt that moved
  // while the gate was open no longer carries it. The refusal comes before the
  // graph move and before Git, and the gate stays where it was.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  const waiting = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(waiting.approval.state, 'pending')

  fixture.git.state.heads.attempt = 'f'.repeat(40)
  fixture.approval.state.state = 'approved'
  const stale = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(stale.error.code, execution.staleApprovalCode())
  assert.equal(stale.error.details.reason, 'stale-approval')
  assert.equal(stale.error.details.reviewed, HEAD_SHA)
  assert.equal(stale.error.details.current, 'f'.repeat(40))
  assert.deepEqual(effects(fixture.git), [], 'a moved attempt is not landed')
  assert.equal(fixture.graph.tasks.get('T-1').state, 'approved', 'the graph is not moved before the substrate is revalidated')
  assert.equal(fixture.integrator.operation('op-1').state, 'landing', 'the operation stays resumable')
  assert.equal(fixture.escalation.raised.length, 0)
})

test('a moved diff after the answer is refused with STALE_APPROVAL and no landing', async () => {
  // (з) The attempt's head did not move, but the diff against the recorded base is
  // not the approved one: the same refusal, again before any Git effect.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  fixture.git.state.attemptDiffHash = 'f'.repeat(64)
  fixture.approval.state.state = 'approved'
  const stale = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(stale.error.code, execution.staleApprovalCode())
  assert.equal(stale.error.details.reason, 'stale-approval')
  assert.equal(stale.error.details.reviewed, DIFF_HASH)
  assert.equal(stale.error.details.current, 'f'.repeat(64))
  assert.deepEqual(effects(fixture.git), [])
  assert.equal(fixture.graph.tasks.get('T-1').state, 'approved')
})

test('the open-operation query lists waiting operations oldest first and drops settled ones', async () => {
  // (и) The continuation's durable source: rows that still owe work, in a stable
  // order, and no terminal row. The tie is broken by operation id, so two rows
  // created in the same millisecond still come back in one order.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta({ operationId: 'op-b' }) }))
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta({ operationId: 'op-a' }) }))
  fixture.clock.advance(5)
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta({ operationId: 'op-c' }) }))

  assert.deepEqual(
    openOperations(fixture.store).map(entry => entry.operationId),
    ['op-a', 'op-b', 'op-c'],
    'oldest first, ties by operation id',
  )
  assert.equal(fixture.approval.requests.length, 3)

  const settled = await scenario({ approvalOptions: { state: 'rejected' } })
  refusal(await settled.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.deepEqual(openOperations(settled.store), [], 'a needs-attention operation is settled and not listed')
})
