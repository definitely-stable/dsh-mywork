/**
 * The head of an attempt: read once, pinned for the gates, settled with the
 * attempt (`R-73`, D5; architecture §19, §32; MW-023, E-17).
 *
 * The defect this suite closes is a pin taken from the *registration*: a checkout
 * is cut on its base, so `registration.headSha ?? registration.baseSha` is the base
 * until the attempt settles — and an attempt that commits has already left that
 * commit behind. The gates then run against a head nobody asked about, and a
 * deployment that really reads the checkout (`gateHeadReader`) refuses the run as
 * `GATE_HEAD_MOVED`, while a review requested about the base is refused, or later
 * approved as stale.
 *
 * What has to hold instead: the worker reads the head through its own injected,
 * structural reader at the one moment it is knowable — after the session answered
 * and before `gates.run` — and **that** SHA is the pin of the verdicts and the head
 * written to `attempt_worktree` when the attempt settles. The write happens only at
 * the settlement (`settled_at` and `head_sha` are one statement, guarded by
 * `settled_at IS NULL`), and a deployment that mounts no reader keeps exactly the
 * behaviour it had: today's pin, no durable head.
 *
 * Six tests, in this order:
 *
 * 1. an attempt that commits: the pin is the read head (not the base), the verdicts
 *    are about it, review admission admits it, and the approval of that head is
 *    given — while the same evidence about the base admits nothing;
 * 2. an attempt that commits nothing: the read head **is** the base, and the whole
 *    path stays green — the case that must not regress;
 * 3. a head that really moves while the gates run is still refused: the predicate
 *    `GATE_HEAD_MOVED` is alive at the new pin;
 * 4. without a reader: today's pin, and the committed checkout is refused — the
 *    defect, pinned as a negative control, with no head written down;
 * 5. the binding: nothing is written while the attempt runs, the head is written
 *    when it settles, and a second settlement changes nothing;
 * 6. a reader that answers no head is refused before a gate starts.
 *
 * Everything is real where it matters: the real claim saga over a real store, the
 * real worker, the real gate port running Node processes, the real Artifact Store,
 * and the real review queue. No model is called anywhere — the runtime port is a
 * fake that answers with a session id — and no migration version is written here:
 * both are allocated (F-63, §15.3).
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { adapterTesting, core, evidence, execution, gateRunner, lease, planner, storage } from './lib/fixtures.mjs'

/** Repository root, for the one source module this suite reaches (the allocator). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The allocator is the composition layer's module, imported from its source the way
 * `tests/worktree-binding.test.mjs` reaches it: a version written in a test would be
 * the hand-typed number the allocator exists to remove (F-63, D08).
 */
const allocatorModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'migration-allocator.ts')).href
)

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-head-pin-'

/** The workspace the attempt belongs to. */
const WORKSPACE = 'W-1'

/** The base the claim pins before the checkout exists: `admission.baseSha`. */
const BASE_SHA = 'a'.repeat(40)

/** The head of the attempt's checkout once its work committed. */
const HEAD_SHA = 'b'.repeat(40)

/** A head nothing in this suite ran against, for the "not a head of this attempt" cases. */
const OTHER_SHA = 'c'.repeat(40)

/** The digest the fake `GitPort` answers an approval with. */
const DIFF_HASH = 'd'.repeat(64)

/**
 * The `gate-result` artifact id prefix.
 *
 * Written here rather than imported: `execution` exports the gates-admission
 * vocabulary but not this prefix, and the id is pinned by
 * `tests/gates-worker-composition.test.mjs:471` as `gate-result-${attemptId}-${gate}`.
 */
const GATE_RESULT_PREFIX = 'gate-result-'

/** The reviewer of this suite: a second identity that may approve, never the worker. */
const REVIEWER = {
  agentId: 'Neo-2',
  instanceId: 'I-2',
  permissions: ['workspace.read', 'git.read', 'review.approve'],
}

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store a failing test left open keeps the file locked on Windows.
    }
  }
})

/** Operation identity for one call; the epoch is required by a settlement. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', controllerEpoch: 3, ...overrides })
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/**
 * Open a controller database carrying every schema this pipeline writes through,
 * with **both** allocated versions: the attempt↔worktree binding and the review
 * claim. The versions come from the allocator over a first open, so the merged set
 * is the gapless canonical sequence the composition root registers.
 */
async function openDatabase(clock) {
  const path = join(tempDir(), 'controller.sqlite')
  const base = [
    ...storage.MYWORK_MIGRATIONS,
    ...evidence.EVIDENCE_MIGRATIONS,
    ...lease.LEASE_MIGRATIONS,
    ...planner.PLAN_MUTATION_MIGRATIONS,
    ...execution.CLAIM_SAGA_MIGRATIONS,
  ]
  const book = await storage.openStore({ path, migrations: base, clock: { now: () => clock.now() } })
  let worktreeVersion
  let reviewVersion
  try {
    const allocator = allocatorModule.createMigrationAllocator(book, { now: () => clock.now() })
    worktreeVersion = allocator.allocate({ key: 'attempt-worktree' })
    reviewVersion = allocator.allocate({ key: execution.REVIEW_CLAIM_ALLOCATION_KEY })
  } finally {
    book.close()
  }
  const migrations = storage.canonicalMigrations([
    base,
    [
      execution.createAttemptWorktreeMigration(worktreeVersion),
      execution.createReviewClaimMigration({ version: reviewVersion }),
    ],
  ])
  const store = await storage.openStore({ path, migrations, clock: { now: () => clock.now() } })
  return { store, worktreeVersion, reviewVersion }
}

/** A deterministic `TaskGraphPort` the real claim saga and the real review queue run on. */
function graphFixture() {
  const tasks = new Map()
  const calls = []
  const port = {
    capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
    get: async id => {
      calls.push(`get:${id}`)
      const task = tasks.get(id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
      return Object.freeze({ ...task })
    },
    ready: async () => [],
    blocked: async () => [],
    claim: async command => {
      calls.push(`claim:${command.id}:${command.claimant}`)
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (task.assignee !== undefined && task.assignee !== command.claimant) {
        return Object.freeze({ won: false, holder: task.assignee })
      }
      task.assignee = command.claimant
      return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
    },
    transition: async command => {
      calls.push(`transition:${command.id}->${command.to}`)
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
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
  }
  return {
    calls,
    port,
    addTask(id) {
      tasks.set(id, {
        id,
        workspaceId: WORKSPACE,
        title: id,
        description: 'Do the work of T-1.',
        state: 'ready',
        revision: 1,
        dependsOn: [],
      })
      return this
    },
    /** Move the task by hand: the review queue is asked from `awaiting-review`. */
    setState(id, state) {
      const task = tasks.get(id)
      tasks.set(id, { ...task, state, revision: task.revision + 1 })
      return this
    },
  }
}

/**
 * A `WorktreePort` whose registration points at a directory that really exists.
 *
 * A gate is a process run inside the attempt's worktree, so the path has to be a
 * real one. The registration carries six fields and **no head**, exactly as the
 * real adapter registers them (`worktree-adapter/src/adapter.ts:317-326`): that is
 * the fact `R-73` is about, and a fixture that pre-filled a head would hide it.
 */
function worktreeFixture(root) {
  const calls = []
  const registrations = new Map()
  const register = (request, attemptId) => {
    const path = join(root, 'worktrees', attemptId)
    mkdirSync(path, { recursive: true })
    const registration = Object.freeze({
      attemptId,
      workspaceId: request.workspaceId,
      taskId: request.taskId,
      path,
      branch: `mywork/${request.taskId}-${attemptId}`,
      baseSha: request.baseSha,
    })
    registrations.set(attemptId, registration)
    return registration
  }
  return {
    calls,
    registrations,
    port: {
      prepare: async (request, callMeta) => {
        calls.push(`prepare:${request.attemptId}`)
        if (registrations.has(request.attemptId)) {
          // The idempotent answer of a repeated `prepare`: the attempt owns one
          // checkout, and the worker adopts it rather than cutting a second.
          return core.fail(
            new core.MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: the worktree of "${request.attemptId}" is already registered`,
              { details: { refusal: 'WORKTREE_ALREADY_REGISTERED', attemptId: request.attemptId } },
            ),
            callMeta,
          )
        }
        return core.ok(register(request, request.attemptId), callMeta)
      },
      resolve: async (attemptId, callMeta) => {
        calls.push(`resolve:${attemptId}`)
        const registration = registrations.get(attemptId)
        if (registration === undefined) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" has no worktree`, {
              details: { refusal: 'WORKTREE_MISSING', attemptId },
            }),
            callMeta,
          )
        }
        return core.ok(registration, callMeta)
      },
      cleanup: async (attemptId, callMeta) => {
        calls.push(`cleanup:${attemptId}`)
        return core.ok(Object.freeze({ outcome: 'kept-orphan' }), callMeta)
      },
      list: async (workspaceId, callMeta) => {
        calls.push(`list:${workspaceId}`)
        return core.ok(Object.freeze([...registrations.values()]), callMeta)
      },
    },
  }
}

/**
 * The `GitPort` the claim saga pins the base with.
 *
 * It answers the base and **refuses to answer anything else**: the saga reads the
 * shared checkout before the attempt's own exists, and a fake that also served the
 * head would blur the two reads this suite has to keep apart.
 */
function claimGitFixture(baseSha) {
  const calls = []
  return {
    calls,
    port: {
      async resolveHead(cwd, callMeta) {
        calls.push({ kind: 'resolveHead', cwd })
        return core.ok(baseSha, callMeta)
      },
      async diffHash() {
        throw new Error('the claim must not compute a diff hash')
      },
      async isClean() {
        throw new Error('the claim must not read cleanliness')
      },
      async commit() {
        throw new Error('the claim must not commit')
      },
      async land() {
        throw new Error('the claim must not land anything')
      },
      async abortLanding() {
        throw new Error('the claim must not abort a landing')
      },
    },
  }
}

/**
 * The `GitPort` an approval re-reads the checkout with: its state is what the test
 * moves, and it is deliberately a different object from the claim's reader.
 */
function reviewGitFixture() {
  const state = { head: HEAD_SHA, diffHash: DIFF_HASH }
  return {
    state,
    port: {
      resolveHead: async (_cwd, callMeta) => core.ok(state.head, callMeta),
      diffHash: async (_cwd, _base, _head, callMeta) => core.ok(state.diffHash, callMeta),
      isClean: async (_cwd, callMeta) => core.ok(true, callMeta),
    },
  }
}

/** An `AttemptContextPort` fake: one deterministic snapshot per attempt. */
function contextFixture() {
  const requests = []
  return {
    requests,
    port: {
      materialize: async (request, callMeta) => {
        requests.push(request)
        return core.ok(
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
        )
      },
    },
  }
}

/** An `AttemptRunPort` fake: one completed session per run, and a status answer. */
function runtimeFixture() {
  const requests = []
  const sessions = new Map()
  let sequence = 0
  return {
    requests,
    port: {
      run: async (request, callMeta) => {
        requests.push(request)
        sequence += 1
        const sessionId = `session-fake-${sequence}`
        sessions.set(request.runId, sessionId)
        return core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId,
            artifactRefs: [],
          }),
          callMeta,
        )
      },
      resume: async (request, callMeta) =>
        core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId: sessions.get(request.runId),
            artifactRefs: [],
          }),
          callMeta,
        ),
      status: async (runId, callMeta) => {
        const sessionId = sessions.get(runId)
        return core.ok(
          Object.freeze({ runId, running: false, ...(sessionId === undefined ? {} : { sessionId }) }),
          callMeta,
        )
      },
    },
  }
}

/** A gate spec that runs one Node script under a bound, with no shell anywhere. */
function nodeGate(id, script) {
  return { id, command: NODE, args: ['-e', script], timeoutMs: 15_000 }
}

/** A gate spec that proves it ran by leaving a file behind. */
function markerGate(id, marker) {
  return nodeGate(id, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)
}

/** The gate set of a green policy, in policy order. */
function greenPolicy() {
  return {
    workspaceId: WORKSPACE,
    gates: [nodeGate('unit', 'process.exit(0)'), nodeGate('lint', "process.stdout.write('lint ok\\n')")],
  }
}

/** The binding row of one attempt, or `undefined` when this deployment keeps none. */
function binding(store, attemptId) {
  return store.transaction(tx => execution.readAttemptWorktree(tx, attemptId))
}

/** The durable attempt row, as the store states it. */
function attemptRow(store) {
  return store.transaction(tx => tx.get('SELECT state, settled_at FROM attempt ORDER BY created_at LIMIT 1'))
}

/**
 * The pipeline under test: the real claim saga, the real worker, the real gate port
 * over real Node processes, the real Artifact Store, and the real review queue.
 * @param options - the readers to mount and a hook to observe the live attempt.
 */
async function pipeline(options = {}) {
  const clock = new adapterTesting.FakeClock(1_000)
  const { store, reviewVersion } = await openDatabase(clock)
  const graph = graphFixture().addTask('T-1')
  const worktrees = worktreeFixture(tempDir())
  const claimGit = claimGitFixture(BASE_SHA)
  const saga = execution.createClaimSaga({
    store,
    graph: graph.port,
    clock,
    worktrees: worktrees.port,
    repository: 'C:\\ws',
    git: claimGit.port,
  })
  const context = contextFixture()
  const runtime = runtimeFixture()
  const artifacts = evidence.createArtifactStore(store, { now: () => clock.now() })
  const policies = gateRunner.defineGatePolicySource(options.policies ?? [greenPolicy()])
  const sink = gateRunner.createArtifactGateSink(artifacts)
  const port = gateRunner.createAttemptGatePort({
    policies,
    clock,
    artifacts: sink,
    ...(options.gateReader === undefined ? {} : { readHead: options.gateReader }),
  })
  const requests = []
  const gates = {
    run: async (request, callMeta) => {
      requests.push(request)
      if (options.beforeGates !== undefined) await options.beforeGates(request, store)
      return port.run(request, callMeta)
    },
  }
  const worker = execution.createWorker({
    store,
    saga,
    worktrees: worktrees.port,
    context: context.port,
    runtime: runtime.port,
    gates,
    evidence: artifacts,
    clock,
    // Mounted only when the test asks for it, exactly as `app.ts` mounts an
    // optional seam: absent means the pin of the registration, as before `R-73`.
    ...(options.readHead === undefined ? {} : { readHead: options.readHead }),
  })
  const reviewGit = reviewGitFixture()
  const queue = execution.createReviewQueue({
    store,
    graph: graph.port,
    clock,
    migration: execution.createReviewClaimMigration({ version: reviewVersion }),
    git: reviewGit.port,
  })
  return { clock, store, graph, worktrees, claimGit, worker, requests, artifacts, queue, reviewGit }
}

/** An admission for the fixture task, pinned to {@link BASE_SHA}. */
function admission(overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: WORKSPACE,
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    baseSha: BASE_SHA,
    scope: { agentPreset: 'worker' },
    frozen: { config: 2, role: 4, 'agent-blueprint': 17 },
    instructions: 'Do the work of T-1.',
    meta: meta(),
    ...overrides,
  }
}

/** The `diff` artifact a review is requested with: `kind='diff'` still has no producer. */
function storeDiff(store, attemptId) {
  return store.transaction(tx =>
    evidence.putArtifact(
      tx,
      {
        workspaceId: WORKSPACE,
        correlationId: 'corr-1',
        taskId: 'T-1',
        attemptId,
        artifactId: `diff-${attemptId}`,
        kind: 'diff',
        contentType: 'text/x-diff',
        bytes: new TextEncoder().encode('--- a\n+++ b\n'),
      },
      1_000,
    ).ref,
  )
}

/** The evidence of one attempt's review: what the worker wrote, by kind, plus a diff. */
function evidenceOf(h, report) {
  const byPrefix = prefix => {
    const ref = report.artifactRefs.find(candidate => candidate.artifactId.startsWith(prefix))
    assert.notEqual(ref, undefined, `the report of "${report.attemptId}" names no ${prefix} artifact`)
    return ref
  }
  return {
    diff: storeDiff(h.store, report.attemptId),
    gates: Object.freeze(report.artifactRefs.filter(ref => ref.artifactId.startsWith(GATE_RESULT_PREFIX))),
    workerReport: byPrefix(execution.WORKER_REPORT_ARTIFACT_PREFIX),
    contextSnapshot: byPrefix(execution.CONTEXT_SNAPSHOT_ARTIFACT_PREFIX),
  }
}

/** Ask the real review queue for a review of one exact head, with the attempt's own evidence. */
function requestReview(h, report, headSha, operationId) {
  return h.queue.requestReview({
    attemptId: report.attemptId,
    evidence: { reviewed: { headSha, diffHash: DIFF_HASH }, ...evidenceOf(h, report) },
    meta: meta({ operationId }),
  })
}

/** The checkout one attempt's review examines, as the worktree port registered it. */
function reviewWorktree(h, attemptId) {
  const registration = h.worktrees.registrations.get(attemptId)
  assert.notEqual(registration, undefined, `the registry holds no worktree for "${attemptId}"`)
  return { worktreeId: `WT-${attemptId}`, cwd: registration.path, baseSha: registration.baseSha }
}

test('a committed head is the pin of the gates, and the review of that head is approved', async () => {
  const h = await pipeline({ readHead: async () => HEAD_SHA, gateReader: async () => HEAD_SHA })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    assert.equal(report.outcome, 'completed', 'a committed checkout must not be refused as a moved head')
    assert.equal(report.attemptState, 'completed')

    // The pin is what the reader answered, not the base the checkout was cut from.
    assert.equal(h.requests.length, 1)
    const asked = h.requests[0]
    assert.equal(asked.headSha, HEAD_SHA)
    assert.notEqual(asked.headSha, BASE_SHA, 'a committed attempt is no longer on the commit it started from')
    assert.equal(asked.cwd, h.worktrees.registrations.get(report.attemptId).path)
    assert.equal(report.worktree.headSha, HEAD_SHA, 'the report speaks about the head the gates answered about')

    // Every verdict is about that head, and the function review admission calls
    // admits it — while the same evidence about the base admits nothing.
    const recorded = unwrap(execution.readGateResults(h.store, report.attemptId))
    assert.equal(recorded.length, 2)
    for (const result of recorded) assert.equal(result.headSha, HEAD_SHA)
    assert.equal(unwrap(execution.assertGatesSatisfied(report.attemptId, HEAD_SHA, recorded)).headSha, HEAD_SHA)
    const aboutBase = await requestReview(h, report, BASE_SHA, 'op-review-base')
    assert.equal(aboutBase.ok, false, 'the base is not the head this attempt was verified at')
    assert.equal(aboutBase.error.details.refusal, 'REVIEW_GATES_MISSING')

    // The durable head is written at the settlement, with the settlement reading.
    const settled = binding(h.store, report.attemptId)
    assert.equal(settled.headSha, HEAD_SHA)
    assert.notEqual(settled.settledAt, undefined)

    // The queue is asked about the head that was read, and the approval covers it.
    h.graph.setState('T-1', 'awaiting-review')
    const requested = await requestReview(h, report, HEAD_SHA, 'op-review')
    assert.equal(requested.ok, true, requested.ok ? '' : requested.error.message)
    assert.equal(requested.value.claim.headSha, HEAD_SHA)
    const reviewId = requested.value.claim.reviewId
    const claimed = h.queue.claimReview({
      reviewId,
      expectedRevision: 1,
      actor: { kind: 'agent', grant: REVIEWER },
      meta: meta({ operationId: 'op-claim' }),
    })
    assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message)
    const began = h.queue.beginReviewing({
      reviewId,
      expectedRevision: claimed.value.claim.revision,
      meta: meta({ operationId: 'op-begin' }),
    })
    assert.equal(began.ok, true, began.ok ? '' : began.error.message)

    // The checkout stands where the attempt left it: the approval is given, and it
    // is an approval of the head the gates were pinned to.
    const approved = await h.queue.approveReview({
      reviewId,
      expectedRevision: began.value.claim.revision,
      actor: { kind: 'agent', grant: REVIEWER },
      worktree: reviewWorktree(h, report.attemptId),
      meta: meta({ operationId: 'op-approve' }),
    })
    assert.equal(approved.ok, true, approved.ok ? '' : `${approved.error.code}: ${approved.error.message}`)
    assert.equal(approved.value.artifact.headSha, HEAD_SHA)

    // The approval is not vacuous: the same call refuses the moment the checkout
    // moves past the head the review was requested for — which is the `STALE_APPROVAL`
    // an approval recorded about the base would have produced for a committed
    // attempt (`R-73`).
    h.reviewGit.state.head = OTHER_SHA
    const stale = await h.queue.approveReview({
      reviewId,
      expectedRevision: approved.value.claim.revision,
      actor: { kind: 'agent', grant: REVIEWER },
      worktree: reviewWorktree(h, report.attemptId),
      meta: meta({ operationId: 'op-approve-stale' }),
    })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'STALE_APPROVAL')
  } finally {
    h.store.close()
  }
})

test('an attempt that commits nothing stands on its base, and the whole path stays green', async () => {
  const h = await pipeline({ readHead: async () => BASE_SHA, gateReader: async () => BASE_SHA })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    assert.equal(report.outcome, 'completed')
    assert.equal(h.requests[0].headSha, BASE_SHA, 'the head of a checkout that never committed is its base')

    const recorded = unwrap(execution.readGateResults(h.store, report.attemptId))
    assert.equal(recorded.length, 2)
    for (const result of recorded) assert.equal(result.headSha, BASE_SHA)
    assert.equal(unwrap(execution.assertGatesSatisfied(report.attemptId, BASE_SHA, recorded)).headSha, BASE_SHA)
    assert.equal(binding(h.store, report.attemptId).headSha, BASE_SHA)

    // The review of the base is admitted: this is the case that must not regress,
    // and the reading did not change it.
    h.graph.setState('T-1', 'awaiting-review')
    const requested = await requestReview(h, report, BASE_SHA, 'op-review')
    assert.equal(requested.ok, true, requested.ok ? '' : requested.error.message)
    assert.equal(requested.value.claim.headSha, BASE_SHA)
  } finally {
    h.store.close()
  }
})

test('a head that really moves while the gates run is still refused', async () => {
  const secondMarker = join(tempDir(), 'second-gate-ran.txt')
  let reads = 0
  // The port's own reader observes the checkout: it agrees with the pin before the
  // first gate and has moved by the second. The predicate must still fire — at the
  // pin that was read, not at the base it replaced.
  const gateReader = async () => {
    reads += 1
    return reads === 1 ? HEAD_SHA : OTHER_SHA
  }
  const h = await pipeline({
    readHead: async () => HEAD_SHA,
    gateReader,
    policies: [
      {
        workspaceId: WORKSPACE,
        gates: [markerGate('unit', join(tempDir(), 'first-gate-ran.txt')), markerGate('lint', secondMarker)],
      },
    ],
  })
  try {
    const refused = await h.worker.runAttempt(admission())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.details.gateRefusal, 'GATE_HEAD_MOVED')
    assert.equal(refused.error.details.headSha, HEAD_SHA, 'the refusal names the head that was read and pinned')
    assert.equal(reads, 2, 'the head was checked before the first gate and again after it')
    assert.equal(existsSync(secondMarker), false, 'a moved checkout is refused before the second gate starts')

    const row = attemptRow(h.store)
    assert.equal(row.state, 'failed', 'a refused gate set is not reported as completed')
    assert.notEqual(row.settled_at, null)
    // The attempt still finished on a head, and that head is the one that was read.
    const settled = binding(h.store, refused.error.details.attemptId)
    assert.equal(settled.headSha, HEAD_SHA)
    assert.notEqual(settled.settledAt, undefined)
  } finally {
    h.store.close()
  }
})

test('a deployment that mounts no reader keeps the pin of the registration and writes no head', async () => {
  const h = await pipeline()
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    assert.equal(report.outcome, 'completed')
    assert.equal(
      h.requests[0].headSha,
      BASE_SHA,
      'without a reader the pin is registration.headSha ?? registration.baseSha, exactly as before R-73',
    )
    const recorded = unwrap(execution.readGateResults(h.store, report.attemptId))
    for (const result of recorded) assert.equal(result.headSha, BASE_SHA)

    // A head nobody read is not a head to write down: the binding keeps the shape
    // the claim left it in, and settled_at is not invented either.
    const settled = binding(h.store, report.attemptId)
    assert.equal(settled.headSha, undefined)
    assert.equal(settled.settledAt, undefined)
  } finally {
    h.store.close()
  }
})

test('without a reader the same committed checkout is refused: the defect R-73 names', async () => {
  // The negative control of the test above and of the first one: the same pipeline,
  // the same committed checkout, the same gate reader that observes it — but no
  // worker reader to turn the observation into a pin.
  const h = await pipeline({ gateReader: async () => HEAD_SHA })
  try {
    const refused = await h.worker.runAttempt(admission())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.details.gateRefusal, 'GATE_HEAD_MOVED')
    assert.equal(refused.error.details.headSha, BASE_SHA, 'the pin was the base, so a real head reads as a move')
    assert.equal(binding(h.store, refused.error.details.attemptId).headSha, undefined)
  } finally {
    h.store.close()
  }
})

test('the head is written when the attempt settles, and a second settlement changes nothing', async () => {
  const observed = []
  let reads = 0
  const h = await pipeline({
    readHead: async () => {
      reads += 1
      return HEAD_SHA
    },
    gateReader: async () => HEAD_SHA,
    // The gates are asked after the head was read and before the attempt settled:
    // this is the window in which nothing may be durable yet.
    beforeGates: (request, store) => {
      observed.push(store.transaction(tx => execution.readAttemptWorktree(tx, request.attemptId)))
    },
  })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))

    assert.equal(observed.length, 1)
    assert.equal(observed[0].headSha, undefined, 'nothing is written while the attempt runs')
    assert.equal(observed[0].settledAt, undefined, 'a settlement before the settlement would say a live attempt finished')

    assert.equal(reads, 1, 'the head is read once, before the gates')
    const settled = binding(h.store, report.attemptId)
    assert.equal(settled.headSha, HEAD_SHA)
    assert.equal(settled.settledAt, h.clock.now(), 'settled_at is the reading of the completion')

    // The statement is its own guard: a second settlement of the same binding
    // answers `false` and leaves the recorded head alone.
    const second = h.store.transaction(tx =>
      execution.settleAttemptWorktree(tx, report.attemptId, OTHER_SHA, 9_999),
    )
    assert.equal(second, false)
    assert.equal(binding(h.store, report.attemptId).headSha, HEAD_SHA)

    // And a repeated call answers rather than re-running: the head is read once per
    // attempt, not once per call.
    const repeated = unwrap(await h.worker.runAttempt(admission()))
    assert.equal(repeated.reused, true)
    assert.equal(reads, 1)
    assert.equal(binding(h.store, report.attemptId).headSha, HEAD_SHA)
  } finally {
    h.store.close()
  }
})

test('a reader that answers no head is refused before a gate runs, and nothing is written', async () => {
  const notAHead = await pipeline({ readHead: async () => 'HEAD', gateReader: async () => HEAD_SHA })
  try {
    const refused = await notAHead.worker.runAttempt(admission())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.equal(refused.error.details.reason, 'head-not-a-sha')
    assert.equal(notAHead.requests.length, 0, 'no gate is asked about a head that was never read')
    assert.equal(attemptRow(notAHead.store).state, 'failed', 'an unreadable head is not a green run')
    assert.equal(binding(notAHead.store, 'attempt-op-1').headSha, undefined)
  } finally {
    notAHead.store.close()
  }

  // A reader that throws is a refusal too, named for the call that threw: a
  // deployment whose git cannot answer must not fall back to the base as a pin.
  const broken = await pipeline({
    readHead: async () => {
      throw new Error('git is gone')
    },
  })
  try {
    const threw = await broken.worker.runAttempt(admission())
    assert.equal(threw.ok, false)
    assert.equal(threw.error.code, 'TASK_CONFLICT')
    assert.equal(threw.error.details.reason, 'readHead')
    assert.match(String(threw.error.details.thrown), /git is gone/)
    assert.equal(broken.requests.length, 0, 'a port that never answered is never asked to verify')
  } finally {
    broken.store.close()
  }
})

