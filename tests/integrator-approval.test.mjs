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
 * - an answered `approve` whose artifact drifted afterwards (attempt head, diff,
 *   or configuration) settles the operation as `needs-attention` too: the
 *   decision will never be re-filed, so a bare `STALE_APPROVAL` on every pass
 *   would leave the task `approved` with nobody looking.
 * - `finalize` requires the recorded human decision to exist and say `approve`;
 *   a terminal operation still replays from the ledger before any gate is read.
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
 * play the human's answer or the deadline; `state.readError` makes it fail like
 * the production carrier does for a transient store failure or a stale binding.
 */
function approvalPort(options = {}) {
  const state = { state: options.state ?? 'approved', readError: options.readError ?? null }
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
      if (state.readError !== null) {
        return core.fail(new core.MyWorkError(state.readError.code, state.readError.message), meta)
      }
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

/**
 * T09: the finish-criteria facts this suite's scenarios prove for `code` — the
 * reviewed diff and the workspace gate run this build files as test evidence.
 */
function finishCriteriaPort() {
  return Object.freeze({
    async factsFor(_taskId, _attemptId, callMeta) {
      return core.ok(Object.freeze({ present: Object.freeze(['diff', 'test-report']), acceptance: 'none' }), callMeta)
    },
  })
}

/**
 * The work-acceptance port of the accepted code path: it must never be asked.
 *
 * The Git path's human gate is the integration approval; a `code` task has no
 * separate acceptance (`humanAcceptance: 'on-integration'`), so a call here would
 * be the non-Git path leaking into the accepted one. The fake throws instead of
 * answering, so the integration suites stay green only if nothing reaches it.
 */
function unavailableAcceptance() {
  return Object.freeze({
    async request() {
      throw new Error('the code path must not request a work acceptance')
    },
    async read() {
      throw new Error('the code path must not read a work acceptance')
    },
  })
}

/** The publication port of the accepted code path: it must never be called. */
function unavailablePublication() {
  return Object.freeze({
    async publishDeliverable() {
      throw new Error('the code path must not publish a deliverable')
    },
    async publicationOf() {
      throw new Error('the code path must not read a publication')
    },
  })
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
    workType: 'code',
    integration: 'git-merge',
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
    controllerEpoch: options.controllerEpoch ?? (() => 1),
    store,
    git,
    graph: graph.port,
    records,
    gates,
    escalation,
    approval,
    finishCriteria: finishCriteriaPort(),
    acceptance: unavailableAcceptance(),
    publication: unavailablePublication(),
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

test('leadership: a pending operation writes nothing after takeover, and the current owner resumes it', async () => {
  let epoch = 1
  const f = await scenario({ controllerEpoch: () => epoch, approvalOptions: { state: 'pending' } })
  try {
    unwrap(await f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
    const before = f.integrator.operation('op-1')
    epoch = undefined
    f.approval.state.state = 'approved'
    const denied = await f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'LEASE_LOST')
    assert.deepEqual(f.integrator.operation('op-1'), before)
    assert.deepEqual(effects(f.git), [])
    assert.equal(f.graph.tasks.get('T-1').state, 'approved')
    epoch = 2
    assert.equal(unwrap(await f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })).state, 'done')
    epoch = undefined
    const count = f.git.state.calls.length
    assert.equal(unwrap(await f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })).state, 'done')
    assert.equal(unwrap(await f.integrator.finalize({ expectedRevision: 3, meta: meta() })).state, 'done')
    assert.equal(f.git.state.calls.length, count, 'terminal replay does not need new writer authority')
  } finally { f.store.close() }
})

for (const boundary of ['diff', 'land', 'commit']) {
  test(`leadership: loss during ${boundary} prevents every subsequent mutation including abort and journal writes`, async () => {
    let epoch = 1
    const f = await scenario({ controllerEpoch: () => epoch })
    try {
      const method = boundary === 'diff' ? 'diffHash' : boundary
      const original = f.git[method]
      f.git[method] = async (...args) => {
        const result = await original(...args)
        epoch = undefined
        return result
      }
      const result = await f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'LEASE_LOST')
      assert.equal(f.graph.tasks.get('T-1').state, boundary === 'diff' ? 'approved' : 'integrating')
      const writes = effects(f.git)
      assert.equal(writes.filter(call => call.startsWith('land:')).length, boundary === 'diff' ? 0 : 1)
      assert.equal(writes.filter(call => call.startsWith('commit:')).length, boundary === 'commit' ? 1 : 0)
      assert.equal(f.git.state.calls.includes('abortLanding'), false, 'a former owner must not compensate another owner’s repository')
      const row = f.integrator.operation('op-1')
      if (boundary === 'diff') assert.equal(row, undefined, 'no journal insert after the asynchronous admission lost its epoch')
      else {
        assert.equal(row.state, 'landing')
        assert.equal(row.refusal, null, 'even diagnostics must not update the old owner’s journal')
      }
    } finally { f.store.close() }
  })
}

test('leadership: concurrent calls on one integrator keep their captured epochs independent', async () => {
  let epoch = 1
  const f = await scenario({ controllerEpoch: () => epoch, approvalOptions: { state: 'pending' } })
  let release
  let entered
  const waiting = new Promise(resolve => { entered = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  const read = f.records.read
  f.records.read = async (...args) => {
    if (args[1].operationId === 'old-call') { entered(); await barrier }
    return read(...args)
  }
  try {
    const old = f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta({ operationId: 'old-call' }) })
    await waiting
    epoch = 2
    unwrap(await f.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta({ operationId: 'new-call' }) }))
    release()
    const denied = await old
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'LEASE_LOST')
    assert.equal(f.integrator.operation('old-call'), undefined)
    assert.equal(f.integrator.operation('new-call').state, 'landing')
  } finally { release(); f.store.close() }
})

/**
 * Insert a `landed` operation row directly, as a crash after a landing leaves it.
 *
 * The row is what `finalize` exists for: the commit is in the target checkout and
 * the gates are green, but the graph move is still owed. Tests that need a landed
 * row with a chosen decision marker use this instead of landing through the gate,
 * because the marker is exactly what the finalize gate is about.
 */
function insertLandedOperation(fixture, overrides = {}) {
  const at = fixture.clock.now()
  const gates = JSON.stringify([
    {
      id: 'gate-1',
      headSha: LANDED_SHA,
      exitCode: 0,
      verdict: 'pass',
      artifactRef: { artifactId: 'gate-log-1', hash: '0'.repeat(64) },
    },
  ])
  const record = Object.freeze({
    operationId: 'op-1',
    taskId: 'T-1',
    attemptId: 'A-1',
    workspaceId: 'W-1',
    state: 'landed',
    strategy: 'merge-no-ff',
    baseSha: BASE_SHA,
    approvedHeadSha: HEAD_SHA,
    approvedDiffHash: DIFF_HASH,
    landedHeadSha: LANDED_SHA,
    commitSha: COMMIT_SHA,
    graphRevision: null,
    gates,
    refusal: null,
    attentionReason: null,
    attentionMarker: null,
    decisionMarker: 'gate-op-1',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  })
  fixture.store.transaction(tx => execution.insertIntegrationOperation(tx, record))
  return record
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

test('a moved attempt after the answer settles the operation with STALE_APPROVAL and durable attention', async () => {
  // (ж) The approval describes a patch against a base; an attempt that moved
  // while the gate was open no longer carries it. The answered decision is never
  // re-filed, so the operation must settle durably instead of failing forever:
  // no land, task needs-attention, an attention row, a replayable refusal.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  const waiting = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(waiting.approval.state, 'pending')

  fixture.git.state.heads.attempt = 'f'.repeat(40)
  fixture.approval.state.state = 'approved'
  const stale = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(stale.error.code, execution.staleApprovalCode())
  assert.equal(stale.error.details.reason, 'stale-approval')
  assert.equal(stale.error.details.decisionId, 'gate-op-1')
  assert.equal(stale.error.details.reviewed, HEAD_SHA)
  assert.equal(stale.error.details.current, 'f'.repeat(40))
  assert.deepEqual(effects(fixture.git), [], 'a moved attempt is not landed')
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention', 'the drift is settled, not retried forever')
  assert.deepEqual(
    fixture.graph.calls.filter(call => call.startsWith('transition:')),
    ['transition:T-1->integrating:3', 'transition:T-1->needs-attention:4'],
  )
  assert.equal(fixture.escalation.raised.length, 1, 'the board is told the artifact moved under the answer')
  assert.equal(fixture.escalation.raised[0].reason, 'reconciliation-divergence')
  assert.match(fixture.escalation.raised[0].detail, /gate-op-1/)
  assert.match(fixture.escalation.raised[0].detail, /moved/)

  const row = fixture.integrator.operation('op-1')
  assert.equal(row.state, 'needs-attention')
  assert.equal(row.attentionReason, 'reconciliation-divergence')
  assert.equal(row.attentionMarker, 'attention-1')
  assert.equal(JSON.parse(row.refusal).code, execution.staleApprovalCode())
  assert.deepEqual(openOperations(fixture.store), [], 'a settled operation is not open')

  const replayed = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(replayed.error.code, execution.staleApprovalCode())
  assert.equal(replayed.error.details.decisionId, 'gate-op-1')
  assert.equal(fixture.escalation.raised.length, 1, 'a replay replays the recorded refusal, not the settlement')
})

test('a moved diff after the answer settles the operation with STALE_APPROVAL and no landing', async () => {
  // (з) The attempt's head did not move, but the diff against the recorded base is
  // not the approved one: the same durable settlement, again before any Git effect.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  fixture.git.state.attemptDiffHash = 'f'.repeat(64)
  fixture.approval.state.state = 'approved'
  const stale = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(stale.error.code, execution.staleApprovalCode())
  assert.equal(stale.error.details.reason, 'stale-approval')
  assert.equal(stale.error.details.decisionId, 'gate-op-1')
  assert.equal(stale.error.details.reviewed, DIFF_HASH)
  assert.equal(stale.error.details.current, 'f'.repeat(64))
  assert.deepEqual(effects(fixture.git), [])
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(fixture.escalation.raised.length, 1)
  assert.match(fixture.escalation.raised[0].detail, /gate-op-1/)
  assert.match(fixture.escalation.raised[0].detail, /diff/)
  assert.equal(fixture.integrator.operation('op-1').state, 'needs-attention')
})

test('a config drift after the answer settles the operation with STALE_APPROVAL and durable attention', async () => {
  // (и) The production carrier refuses a decision whose config binding drifted;
  // the integrator sees a typed STALE_APPROVAL from `read` and must settle it the
  // same way — the decision is answered, so no future pass can make it current.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  fixture.approval.state.state = 'approved'
  fixture.approval.state.readError = {
    code: 'STALE_APPROVAL',
    message: 'the config revision changed from 3 to 4 while the approval was pending',
  }
  const stale = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(stale.error.code, execution.staleApprovalCode())
  assert.equal(stale.error.details.reason, 'stale-approval')
  assert.equal(stale.error.details.decisionId, 'gate-op-1')
  assert.deepEqual(effects(fixture.git), [], 'a config drift is not landed')
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(fixture.escalation.raised.length, 1)
  assert.equal(fixture.escalation.raised[0].reason, 'reconciliation-divergence')
  assert.match(fixture.escalation.raised[0].detail, /gate-op-1/)
  assert.match(fixture.escalation.raised[0].detail, /config revision/)

  const row = fixture.integrator.operation('op-1')
  assert.equal(row.state, 'needs-attention')
  assert.equal(row.attentionMarker, 'attention-1')
  assert.equal(JSON.parse(row.refusal).code, execution.staleApprovalCode())

  const replayed = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(replayed.error.code, execution.staleApprovalCode())
  assert.equal(fixture.escalation.raised.length, 1, 'the replay does not settle a second time')
})

test('a first-pass stale approval read settles with the decision id the request recorded', async () => {
  // (и²) The pre-filed decision is already bound to another head, so `read` fails
  // STALE_APPROVAL on the very first pass — the same pass that records the marker.
  // The settlement must name that decision: the in-memory record predates the
  // marker write, and a nameless settlement breaks the attention detail.
  const fixture = await scenario({
    approvalOptions: {
      readError: {
        code: 'STALE_APPROVAL',
        message: 'the decision approves head "foreign" instead of the approved head',
      },
    },
  })
  const stale = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(stale.error.code, execution.staleApprovalCode())
  assert.equal(stale.error.details.reason, 'stale-approval')
  assert.equal(stale.error.details.decisionId, 'gate-op-1', 'the settlement names the decision the request recorded')
  assert.deepEqual(effects(fixture.git), [])
  assert.equal(fixture.graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(fixture.escalation.raised.length, 1)
  assert.match(fixture.escalation.raised[0].detail, /gate-op-1/, 'the attention detail names the decision')

  const row = fixture.integrator.operation('op-1')
  assert.equal(row.state, 'needs-attention')
  assert.equal(row.decisionMarker, 'gate-op-1', 'the marker the request recorded is kept on the row')
  assert.equal(JSON.parse(row.refusal).code, execution.staleApprovalCode())

  const replayed = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(replayed.error.code, execution.staleApprovalCode())
  assert.equal(replayed.error.details.decisionId, 'gate-op-1', 'the replay carries the id too')
  assert.equal(fixture.escalation.raised.length, 1, 'the replay does not settle a second time')
})

test('a transient approval-port failure after approve stays retryable and raises no attention', async () => {
  // (к) `ADAPTER_UNAVAILABLE` is not drift: nothing has changed under the answer,
  // so the operation stays `landing` and the next pass retries and succeeds.
  const fixture = await scenario({ approvalOptions: { state: 'pending' } })
  unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  fixture.approval.state.state = 'approved'
  fixture.approval.state.readError = { code: 'ADAPTER_UNAVAILABLE', message: 'the decision store is closed' }
  const failed = refusal(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(failed.error.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(fixture.graph.tasks.get('T-1').state, 'approved', 'a transient failure moves nothing')
  assert.equal(fixture.integrator.operation('op-1').state, 'landing', 'the operation stays resumable')
  assert.equal(fixture.escalation.raised.length, 0, 'a transient failure is not a human matter')
  assert.deepEqual(effects(fixture.git), [])

  fixture.approval.state.readError = null
  const done = unwrap(await fixture.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(done.state, 'done', 'the retry after the transient failure completes')
  assert.equal(fixture.escalation.raised.length, 0)
  assert.equal(fixture.git.state.calls.filter(call => call.startsWith('land:')).length, 1)
})

test('the integrator refuses to be built without a usable approval port', async () => {
  // The gate is used only after the operation row was inserted, so a missing port
  // must fail at construction rather than as a TypeError on the first `integrate`.
  const fixture = await scenario()
  const deps = {
    controllerEpoch: () => 1,
    store: fixture.store,
    git: fixture.git,
    graph: fixture.graph.port,
    records: fixture.records,
    gates: fixture.gates,
    escalation: fixture.escalation,
    finishCriteria: finishCriteriaPort(),
    acceptance: unavailableAcceptance(),
    publication: unavailablePublication(),
    clock: fixture.clock,
    integrationSchemaVersion: fixture.version,
  }
  const unusable = [undefined, null, {}, { request: async () => {} }, { request: 42, read: async () => {} }]
  for (const approval of unusable) {
    assert.throws(
      () => execution.createIntegrator({ ...deps, approval }),
      error => error.code === 'invalid-input',
      `approval ${JSON.stringify(approval)} must be refused at construction`,
    )
  }
  // T09: the finish-criteria port is required for the same reason the approval is —
  // no `done` may be written without the work type's own completion gate.
  for (const finishCriteria of [undefined, null, {}, { factsFor: 42 }]) {
    assert.throws(
      () => execution.createIntegrator({ ...deps, approval: fixture.approval, finishCriteria }),
      error => error.code === 'invalid-input',
      `finishCriteria ${JSON.stringify(finishCriteria)} must be refused at construction`,
    )
  }
  const valid = execution.createIntegrator({ ...deps, approval: fixture.approval })
  assert.equal(typeof valid.integrate, 'function')
  assert.throws(() => execution.createIntegrator({ ...deps, approval: fixture.approval, controllerEpoch: undefined }), error => error.code === 'invalid-input')
})

test('finalize requires a recorded approved decision, and replays settled rows unchanged', async () => {
  // `done` is the last place the human decision is checked: a landed operation
  // without the gate's marker must not be completed, because that would launder a
  // Git effect that no decision covers into the terminal state.
  const missing = await scenario({ taskState: 'integrating' })
  insertLandedOperation(missing, { decisionMarker: null })
  const required = refusal(await missing.integrator.finalize({ expectedRevision: 3, meta: meta() }))
  assert.equal(required.error.code, 'TASK_CONFLICT')
  assert.equal(required.error.details.reason, 'approval-required')
  assert.equal(missing.graph.tasks.get('T-1').state, 'integrating', 'the graph is not moved')
  assert.equal(missing.integrator.operation('op-1').state, 'landed', 'the operation stays resumable')
  assert.equal(missing.escalation.raised.length, 0)

  const withdrawn = await scenario({ taskState: 'integrating', approvalOptions: { state: 'rejected' } })
  insertLandedOperation(withdrawn)
  const refused = refusal(await withdrawn.integrator.finalize({ expectedRevision: 3, meta: meta() }))
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.equal(refused.error.details.reason, 'approval-required')
  assert.equal(refused.error.details.decisionId, 'gate-op-1')
  assert.equal(refused.error.details.approvalState, 'rejected')
  assert.equal(withdrawn.integrator.operation('op-1').state, 'landed')

  const transient = await scenario({
    taskState: 'integrating',
    approvalOptions: { readError: { code: 'ADAPTER_UNAVAILABLE', message: 'the decision store is closed' } },
  })
  insertLandedOperation(transient)
  const failed = refusal(await transient.integrator.finalize({ expectedRevision: 3, meta: meta() }))
  assert.equal(failed.error.code, 'ADAPTER_UNAVAILABLE', 'a transient read failure stays retryable')
  assert.equal(transient.integrator.operation('op-1').state, 'landed')
  assert.equal(transient.escalation.raised.length, 0)

  // A terminal operation replays from the ledger before any gate is consulted.
  const replay = await scenario()
  unwrap(await replay.integrator.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  const readsBefore = replay.approval.reads.length
  const again = unwrap(await replay.integrator.finalize({ expectedRevision: 5, meta: meta() }))
  assert.equal(again.state, 'done')
  assert.equal(replay.approval.reads.length, readsBefore, 'a replay reads only the ledger')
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
