/**
 * The reject-flow's loop limit, its evidence authenticity, and its continuation
 * (architecture §18.3, §19, §30, §32; R-82, R-79, R-81а, R-81б, E-24).
 *
 * What is asserted:
 *
 * - **R-82.** The review-loop limit comes from `BudgetLimits.maxReviewLoops`.
 *   `DEFAULT_MAX_REVIEW_LOOPS = 3` is the reserve of a deployment that declared no
 *   limit, not the canon (§17 declares 4 loops and 8 attempts — two different
 *   quantities). `maxAttempts` is not read on this seam. The comparison itself is
 *   unchanged and counts `attempt` rows, so `maxReviewLoops = 4` is exhausted on the
 *   4th attempt — stated in a test rather than blurred.
 * - **R-79.** Every artifact reference of an evidence package is verified against
 *   the store before a review exists: existence, hash, and byte integrity are the
 *   evidence layer's own admission test. A fabricated reference is refused with
 *   `CONTRACT_MISMATCH` and a `details.reason` that says which way it failed, and
 *   an honest reference of the same field still passes — the check is about
 *   authenticity, not about an unreachable path.
 * - **R-81а.** A rejection registers its successor with a **copy** of the reviewed
 *   attempt's `attempt_worktree` row (`path`, `branch`, `baseSha`, and the same
 *   instant), written after `insertAttempt` because the attempt id is a foreign key.
 *   An attempt that holds no row leaves the successor without one — the queue never
 *   invents a directory — and the outcome reports `worktreeBinding: 'absent'`.
 * - **R-81б.** On the non-exhausted branch only, the queue is the named writer of
 *   `changes-requested → ready`: the task is reopened after the settlement
 *   transaction has committed, so a scheduler tick can never see `ready` while the
 *   successor row is still uncommitted. At the loop limit there is no successor and
 *   no hop: the task stays in `needs-attention`, where the human decision `E-24` (ж)
 *   requires it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const load = async name => import(pathToFileURL(join(repoRoot, 'packages', name, 'lib', 'index.js')).href)

const core = await load('core')
const storage = await load('storage')
const evidence = await load('evidence')
const execution = await load('execution')

const allocatorModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'migration-allocator.ts')).href
)

const HEAD_A = 'a'.repeat(40)
const DH_A = 'd'.repeat(64)
const WORKTREE = Object.freeze({ worktreeId: 'WT-1', cwd: 'H:\\ws\\wt', baseSha: 'c'.repeat(40) })

/** A reference nobody ever stored: well-shaped, and backed by no row. */
const UNSTORED = Object.freeze({ artifactId: 'never-stored', hash: 'f'.repeat(64) })

const tempDirs = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-review-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), 'dsh-mywork-review-')), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

function fakeClock(start = 1_000) {
  let now = start
  return {
    get nowMs() {
      return now
    },
    advance: ms => (now += ms),
    port: { now: () => now, sleep: async () => {} },
  }
}

const meta = (operationId = 'op-1') => core.defineOperationMeta({ operationId, correlationId: 'corr-1' })

function fakeGraph(initialState = 'awaiting-review', onTransition, refusal) {
  const tasks = new Map([
    ['T-1', Object.freeze({ id: 'T-1', workspaceId: 'W-1', title: 'Task 1', description: '', state: initialState, revision: 1, dependsOn: [] })],
  ])
  const transitions = []
  return {
    tasks,
    transitions,
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return task
      },
      ready: async () => [],
      blocked: async () => [],
      dependencies: async () => [],
      mutatePlan: async () => {
        throw new Error('unused')
      },
      claim: async () => {
        throw new Error('unused')
      },
      doctor: async () => [],
      transition: async command => {
        // A graph that cannot make the move did not issue the edge, so the refusal is
        // raised **before** the hop is recorded. A fixture that pushed first would make
        // "the `changes-requested → ready` edge was not issued" unobservable, and the
        // R-81б refusal it feeds (`review-queue.ts:2375-2380`) unprovable.
        if (refusal !== undefined && refusal.to === command.to) {
          throw new core.MyWorkError(
            refusal.code ?? 'ADAPTER_UNAVAILABLE',
            `dsh-mywork: the graph refuses to move "${command.id}" to "${command.to}"`,
          )
        }
        transitions.push(command.to)
        if (onTransition !== undefined) await onTransition(command)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
          throw new core.MyWorkError('STALE_REVISION', `task "${command.id}" moved`)
        }
        const next = Object.freeze({ ...task, state: command.to, revision: task.revision + 1 })
        tasks.set(command.id, next)
        return next
      },
    },
  }
}

function fakeGit(head = HEAD_A, diffHash = DH_A) {
  return {
    resolveHead: async (_cwd, callMeta) => core.ok(head, callMeta),
    diffHash: async (_cwd, _base, _head, callMeta) => core.ok(diffHash, callMeta),
    isClean: async (_cwd, callMeta) => core.ok(true, callMeta),
  }
}

async function openQueueDatabase(clock) {
  const path = join(tempDir(), 'controller.sqlite')
  const baseMigrations = [...storage.MYWORK_MIGRATIONS, ...evidence.EVIDENCE_MIGRATIONS, ...execution.CLAIM_SAGA_MIGRATIONS]
  const book = await storage.openStore({ path, migrations: baseMigrations, clock: { now: () => clock.nowMs } })
  const allocator = allocatorModule.createMigrationAllocator(book, { now: () => clock.nowMs })
  const version = allocator.allocate({ key: execution.REVIEW_CLAIM_ALLOCATION_KEY })
  // R-81 writes the successor's `attempt_worktree` row from the reject path, so the
  // binding table is part of what this queue is composed with — under the version the
  // composition root allocates, never a literal.
  const worktreeVersion = allocator.allocate({ key: 'attempt-worktree' })
  // Full T09: the successor inherits the reviewed attempt's durable work-type plan,
  // so the plan column is part of what the reject path writes through.
  const planVersion = allocator.allocate({ key: 'attempt-work-type' })
  book.close()
  const migration = execution.createReviewClaimMigration({ version })
  const store = await storage.openStore({
    path,
    migrations: [
      ...baseMigrations,
      migration,
      execution.createAttemptWorktreeMigration(worktreeVersion),
      execution.createAttemptWorkTypeMigration(planVersion),
    ],
    clock: { now: () => clock.nowMs },
  })
  return { store, migration }
}

const text = value => new TextEncoder().encode(value)

function put(store, request, now) {
  return store.transaction(tx => evidence.putArtifact(tx, request, now).ref)
}

function evidenceRefs(store, attemptId, now) {
  const common = { workspaceId: 'W-1', correlationId: 'corr-1', taskId: 'T-1', attemptId }
  return {
    diff: put(store, { ...common, artifactId: `${attemptId}-diff`, kind: 'diff', contentType: 'text/x-diff', bytes: text('--- a\n+++ b\n') }, now),
    workerReport: put(store, { ...common, artifactId: `${attemptId}-report`, kind: 'worker-report', contentType: 'application/json', bytes: text('{}') }, now),
    contextSnapshot: put(store, { ...common, artifactId: `${attemptId}-context`, kind: 'context-snapshot', contentType: 'application/json', bytes: text('{}') }, now),
    checkpoint: put(store, { ...common, artifactId: `${attemptId}-checkpoint`, kind: 'checkpoint', contentType: 'application/json', bytes: text('{"cursor":7}') }, now),
  }
}

function recordGatePass(store, attemptId, headSha, now) {
  const common = { workspaceId: 'W-1', correlationId: 'corr-1', taskId: 'T-1', attemptId }
  return store.transaction(tx => {
    const log = evidence.putArtifact(tx, { ...common, artifactId: `${attemptId}-gate-log`, kind: 'build-log', contentType: 'text/plain', bytes: text('ok') }, now).ref
    const result = { id: 'unit', headSha, exitCode: 0, verdict: 'pass', artifactRef: { artifactId: log.artifactId, hash: log.hash } }
    return evidence.putArtifact(
      tx,
      { ...common, artifactId: `${attemptId}-gate-result`, kind: 'gate-result', contentType: 'application/json', bytes: text(JSON.stringify(result)) },
      now,
    ).ref
  })
}

function insertAttempt(store, { id, state = 'created', settled = false, agentId = 'Neo-1', workType }, now) {
  return store.transaction(tx => {
    const fence = execution.allocateFence(tx, 'T-1', now)
    execution.insertAttempt(tx, {
      id,
      taskId: 'T-1',
      workspaceId: 'W-1',
      agentId,
      state,
      revision: 1,
      fence,
      controllerEpoch: 3,
      leaseExpiresAt: now + 60_000,
      operationId: `op-${id}`,
      createdAt: now,
      ...(workType === undefined ? {} : { workType }),
    })
    if (settled) execution.settleAttempt(tx, id, state, 'completed', now + 1)
    return fence
  })
}

const READ_ONLY_GRANT = { agentId: 'Neo-2', instanceId: 'I-2', permissions: ['workspace.read', 'git.read', 'review.approve'] }
const REVIEWER = { kind: 'agent', grant: READ_ONLY_GRANT }

/** The checkout the reviewed attempt works in; the successor must inherit exactly it. */
const WRAPPED_WORKTREE = Object.freeze({
  path: 'H:\\ws\\attempt-A-1',
  branch: 'mywork/T-1-A-1',
  baseSha: 'c'.repeat(40),
})

/**
 * A queue wired to a fresh database with one settled attempt.
 *
 * `bound: false` leaves the reviewed attempt without an `attempt_worktree` row — the
 * honest branch R-81а must report rather than paper over. `onTransition` is called
 * from the fake graph before every hop, which is how the ordering of the
 * continuation against the committed successor row is observed. `refusal` makes one
 * named hop fail the way a graph fails it — inside `transition`, before the edge is
 * recorded — which is the only way into the R-81б refusal (`review-queue.ts:2375-2380`).
 */
async function baseHarness(options = {}) {
  const clock = fakeClock()
  const { store, migration } = await openQueueDatabase(clock)
  const graph = fakeGraph('awaiting-review', options.onTransition, options.refusal)
  const queue = execution.createReviewQueue({ store, graph: graph.port, clock: clock.port, migration, git: fakeGit() })
  insertAttempt(
    store,
    { id: 'A-1', state: 'running', settled: true, ...(options.reviewedWorkType === undefined ? {} : { workType: options.reviewedWorkType }) },
    clock.nowMs,
  )
  if (options.bound !== false) {
    store.transaction(tx =>
      execution.insertAttemptWorktree(tx, { attemptId: 'A-1', ...WRAPPED_WORKTREE, createdAt: clock.nowMs }),
    )
  }
  const refs = evidenceRefs(store, 'A-1', clock.nowMs)
  const gate = recordGatePass(store, 'A-1', HEAD_A, clock.nowMs)
  return { store, graph, queue, clock, refs, gate }
}

/** The successor's binding row as SQLite holds it, or `undefined`. */
const successorBinding = (h, attemptId) =>
  h.store.transaction(tx => tx.get('SELECT * FROM attempt_worktree WHERE attempt_id = ?', attemptId))

/** The evidence input of a harness, with any field overridden by the caller. */
function evidenceOf(h, overrides = {}) {
  return {
    reviewed: { headSha: HEAD_A, diffHash: DH_A },
    gates: [h.gate],
    ...h.refs,
    ...overrides,
  }
}

/** Queue a review of one attempt and hand it to a reviewer, in `reviewing`. */
async function startReview(h, attemptId) {
  // Each attempt is admitted on its own evidence and its own passing gate: the
  // queue reads the gate set from the durable rows of the attempt under review,
  // not from the package the caller offers.
  const refs = evidenceRefs(h.store, attemptId, h.clock.nowMs)
  const gate = recordGatePass(h.store, attemptId, HEAD_A, h.clock.nowMs)
  const requested = await h.queue.requestReview({
    attemptId,
    evidence: { reviewed: { headSha: HEAD_A, diffHash: DH_A }, gates: [gate], ...refs },
    meta: meta(`op-review-${attemptId}`),
  })
  assert.equal(requested.ok, true, requested.ok ? '' : requested.error.message)
  const reviewId = requested.value.claim.reviewId
  const claimed = h.queue.claimReview({ reviewId, expectedRevision: 1, actor: REVIEWER, meta: meta(`op-claim-${attemptId}`) })
  assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message)
  const began = h.queue.beginReviewing({ reviewId, expectedRevision: claimed.value.claim.revision, meta: meta(`op-begin-${attemptId}`) })
  assert.equal(began.ok, true, began.ok ? '' : began.error.message)
  return { reviewId, revision: began.value.claim.revision }
}

/** One rejection whose `Result` is handed back exactly as the queue answered it. */
async function rejectOutcome(h, { attemptId, cycle, budget, newAttemptId }) {
  const { reviewId, revision } = await startReview(h, attemptId)
  const result = await h.queue.rejectReview({
    reviewId,
    expectedRevision: revision,
    actor: REVIEWER,
    findings: { summary: `cycle ${cycle} needs changes` },
    worktree: WORKTREE,
    controllerEpoch: 3,
    leaseMs: 60_000,
    ...(budget === undefined ? {} : { budget }),
    ...(newAttemptId === undefined ? {} : { newAttemptId }),
    meta: meta(`op-reject-${cycle}`),
  })
  return { reviewId, result }
}

/**
 * One rejection, with the budget under test.
 *
 * Every case that drives a branch expected to succeed reads the value here; the
 * `continuation-not-moved` case reads {@link rejectOutcome} instead, because a
 * refusal is the outcome it is asserting on.
 */
async function rejectOnce(h, options) {
  const { result } = await rejectOutcome(h, options)
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  return result.value
}

/** Drive the reject-loop `cycles` times, resetting the board between cycles. */
async function runRejectCycles(h, { cycles, budget }) {
  const outcomes = []
  let attemptId = 'A-1'
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const next = await rejectOnce(h, { attemptId, cycle, budget })
    outcomes.push(next)
    if (next.attempt !== undefined) {
      // The card path puts the task back into review and settles the attempt the
      // rejection created; the queue never does either on its own.
      h.graph.tasks.set('T-1', Object.freeze({ ...h.graph.tasks.get('T-1'), state: 'awaiting-review' }))
      h.store.transaction(tx => execution.settleAttempt(tx, next.attempt.id, 'created', 'completed', h.clock.advance(5)))
      attemptId = next.attempt.id
    }
  }
  return outcomes
}

const reviewRows = h => h.store.transaction(tx => tx.get('SELECT COUNT(*) AS n FROM review_claim').n)

// ---------------------------------------------------------------------------
// R-82 — the loop limit is `maxReviewLoops`, and the module default is a reserve.
// ---------------------------------------------------------------------------

test('R-82: the limit is read from maxReviewLoops, and maxAttempts is not read at all', () => {
  assert.equal(execution.DEFAULT_MAX_REVIEW_LOOPS, 3, 'the reserve is named, and it is 3')

  assert.equal(execution.resolveReviewLoopLimit({ maxReviewLoops: 4 }, undefined), 4, 'the declared loop budget is the limit')
  assert.equal(execution.resolveReviewLoopLimit({ maxReviewLoops: 0 }, undefined), 0, 'a declared zero is a limit, not an absence')
  assert.equal(execution.resolveReviewLoopLimit({ maxReviewLoops: 4 }, 7), 4, 'the budget outranks the deployment reserve')

  // M2: restoring `budget.maxAttempts` here turns all three of these red.
  assert.equal(execution.resolveReviewLoopLimit({ maxAttempts: 1 }, undefined), 3, 'a budget of one attempt is not a budget of one loop')
  assert.equal(execution.resolveReviewLoopLimit({ maxAttempts: 1, maxReviewLoops: 4 }, undefined), 4, 'and it does not shadow a declared loop budget')
  assert.equal(execution.resolveReviewLoopLimit(undefined, undefined), 3, 'no budget at all falls to the reserve')
  assert.equal(execution.resolveReviewLoopLimit({}, undefined), 3, 'a budget that declares no loop limit falls to the reserve too')
  assert.equal(execution.resolveReviewLoopLimit(undefined, 7), 7, 'a deployment that stated its own reserve keeps it')
})

test('R-82: a task with maxReviewLoops 4 is still not at its limit on the third attempt', async () => {
  const h = await baseHarness()
  try {
    const outcomes = await runRejectCycles(h, { cycles: 3, budget: { maxReviewLoops: 4 } })
    assert.deepEqual(outcomes.map(outcome => outcome.loopLimit), [4, 4, 4], 'the declared limit is the one in force')
    assert.deepEqual(
      outcomes.map(outcome => outcome.taskState),
      ['ready', 'ready', 'ready'],
      'three attempts are three loops, and four were declared: every one reopened the work',
    )
    assert.equal(outcomes.every(outcome => outcome.attempt !== undefined), true, 'every loop produced its successor')
    assert.equal(h.queue.attemptsOf('T-1').length, 4, 'A-1 and three successors')
    assert.equal(outcomes.at(-1).attention, undefined, 'nobody is asked for a decision yet')
  } finally {
    h.store.close()
  }
})

test('R-82: the comparison counts attempt rows, so a limit of 3 is reached by the third attempt', async () => {
  // X3, stated rather than blurred: `attempts >= loopLimit` is compared against
  // `SELECT attempt_id FROM attempt WHERE task_id = ?`, so `maxReviewLoops = 3`
  // is exhausted **on the third attempt** — three rows, i.e. after two completed
  // loops. That comparison is base behaviour and is deliberately not changed here.
  const h = await baseHarness()
  try {
    const outcomes = await runRejectCycles(h, { cycles: 3, budget: { maxReviewLoops: 3 } })
    assert.deepEqual(
      outcomes.map(outcome => outcome.taskState),
      ['ready', 'ready', 'needs-attention'],
      'the third attempt reaches the limit; the second still reopened the work',
    )
    assert.equal(outcomes.at(-1).attempt, undefined, 'the attempt over the limit is not created')
    assert.equal(outcomes.at(-1).loopLimit, 3)
    assert.equal(outcomes.at(-1).attention.reason, 'retry-budget-exhausted')
    assert.equal(h.queue.attemptsOf('T-1').length, 3, 'three rows: A-1 and two successors')
  } finally {
    h.store.close()
  }
})

// ---------------------------------------------------------------------------
// R-81а/б — the successor inherits the checkout, and the queue reopens the task.
// ---------------------------------------------------------------------------

test('R-81а: the successor owns a copy of the reviewed attempt’s binding, with no head yet', async () => {
  const h = await baseHarness()
  try {
    const at = h.clock.nowMs
    const outcome = await rejectOnce(h, { attemptId: 'A-1', cycle: 1, newAttemptId: 'A-2' })
    assert.equal(outcome.worktreeBinding, 'copied')
    assert.equal(outcome.attempt.id, 'A-2')

    // The successor's operation id is the one the continuation claims and settles
    // under, so the §9 saga derives its audit artifacts from it: `record` composes
    // `${auditId}-artifact` and the longest audit suffix is
    // `-recovered-complete-XXXXXXXX` (28), i.e. `operationId + 37 <= 64`
    // (`evidence/src/metadata.ts:37-40`). The review's own `review-reject:<reviewId>` is
    // 52 characters (`review-reject:` 14 + `R-<uuid>` 38) and died on the saga's very
    // first durable write; twelve characters
    // of the review id keep the key deterministic — the same rejection is the same
    // operation — and keep the `review-reject:` prefix the continuation is found by.
    const operationId = outcome.attempt.operationId
    assert.equal(operationId, `review-reject:${outcome.claim.reviewId.replace(/-/g, '').slice(0, 12)}`)
    assert.equal(operationId.length, 26, 'the 14-character prefix plus 12 characters of the review id')
    assert.ok(operationId.length <= 27, `an operation id of ${operationId.length} characters leaves ${64 - 37 - operationId.length} of the artifact-id budget unspent`)

    const row = successorBinding(h, 'A-2')
    assert.notEqual(row, undefined, 'the successor is registered with a durable binding')
    assert.equal(row.path, WRAPPED_WORKTREE.path, 'the same directory')
    assert.equal(row.branch, WRAPPED_WORKTREE.branch, 'the same branch')
    assert.equal(row.base_sha, WRAPPED_WORKTREE.baseSha, 'the same base commit')
    assert.equal(row.created_at, at, 'written at the instant of the rejection')

    // The binding is a live one: a head is written only when the attempt settles, so
    // the copy must not claim the reviewed attempt's work is its own.
    assert.equal(row.head_sha, null, 'the successor has not finished, so it has no head')
    assert.equal(row.settled_at, null, 'and its binding is not settled')

    // Additive: the reviewed attempt keeps its own row, byte for byte the same facts.
    const wrapped = successorBinding(h, 'A-1')
    assert.equal(wrapped.path, WRAPPED_WORKTREE.path)
    assert.equal(wrapped.branch, WRAPPED_WORKTREE.branch)
    assert.equal(wrapped.base_sha, WRAPPED_WORKTREE.baseSha)
  } finally {
    h.store.close()
  }
})

test('R-81б: the task is reopened only after the successor row has committed', async () => {
  const probes = []
  const h = await baseHarness({
    onTransition: command => {
      // Runs inside the graph hop, which the queue makes with no store transaction
      // open — so this read is a durable statement about what has already committed
      // by the time the task is moved.
      if (command.to !== 'ready') return
      probes.push(h.store.transaction(tx => tx.get('SELECT attempt_id, path FROM attempt_worktree WHERE attempt_id = ?', 'A-2')))
    },
  })
  try {
    const outcome = await rejectOnce(h, { attemptId: 'A-1', cycle: 1, newAttemptId: 'A-2' })
    assert.deepEqual(h.graph.transitions, ['changes-requested', 'ready'], 'two hops, and in this order')
    assert.equal(probes.length, 1, 'the reopen hop happened exactly once')
    assert.notEqual(probes[0], undefined, 'the successor row was committed before the task was reopened')
    assert.equal(probes[0].attempt_id, 'A-2')
    assert.equal(probes[0].path, WRAPPED_WORKTREE.path)
    assert.equal(h.graph.tasks.get('T-1').state, 'ready')
    assert.equal(outcome.taskState, 'ready', 'the outcome reports the state the task ended in')
  } finally {
    h.store.close()
  }
})

test('R-81б: a ready hop the graph refuses is a typed continuation-not-moved, and nothing is launched', async () => {
  // The positive control this branch never had. Its only other entry is a graph that
  // fails the one hop the queue owns (`review-queue.ts:2368`), so the fixture refuses
  // that hop *before* recording it — which is what makes "the edge was not issued" a
  // measurement rather than a reading of the fixture's own bookkeeping.
  const h = await baseHarness({ refusal: { to: 'ready' } })
  try {
    const { reviewId, result } = await rejectOutcome(h, { attemptId: 'A-1', cycle: 1, newAttemptId: 'A-2' })

    // 1. The refusal is typed, and it names the continuation it is about.
    assert.equal(result.ok, false, 'a task that cannot be reopened is reported, never swallowed as a green reject')
    assert.equal(result.error.code, 'ADAPTER_UNAVAILABLE', 'the failure of the hop travels as the seam\'s own code')
    assert.deepEqual(
      { reason: result.error.details.reason, taskId: result.error.details.taskId, reviewId: result.error.details.reviewId },
      { reason: 'continuation-not-moved', taskId: 'T-1', reviewId },
      'the details name the branch, the task and the review — not a generic adapter failure',
    )
    assert.match(result.error.message, /could not be moved back to "ready"/, 'and the message says which hop failed')
    assert.match(result.error.message, /the graph refuses to move "T-1" to "ready"/, 'the graph\'s own reason travels inside it')

    // 2. The rejection itself committed and the successor is registered: the refusal is
    //    about the reopen, never a reclassification of the reject (§2.1, R-81а).
    const stored = h.store.transaction(tx => tx.get('SELECT state FROM review_claim WHERE review_id = ?', reviewId))
    assert.equal(stored.state, 'rejected', 'the review was rejected before the reopen was attempted')
    const successor = successorBinding(h, 'A-2')
    assert.notEqual(successor, undefined, 'the successor owns its copy of the reviewed checkout')
    assert.equal(successor.path, WRAPPED_WORKTREE.path)
    assert.equal(successor.head_sha, null)

    // 3. Nothing was launched: the successor stands `created` (never leased), the task
    //    is exactly where the reject left it, and the `ready` edge was never issued.
    assert.deepEqual(
      h.queue.attemptsOf('T-1').map(attempt => [attempt.id, attempt.state]),
      [['A-1', 'completed'], ['A-2', 'created']],
      'the registered successor was not started by a rejection that could not be continued',
    )
    assert.deepEqual(h.graph.transitions, ['changes-requested'], 'the `changes-requested → ready` edge was not issued')
    assert.equal(h.graph.tasks.get('T-1').state, 'changes-requested', 'and the task stayed where the reject left it')
  } finally {
    h.store.close()
  }
})

test('R-81б: at the loop limit there is no second hop, and the human keeps the task', async () => {
  const h = await baseHarness()
  try {
    const outcome = await rejectOnce(h, { attemptId: 'A-1', cycle: 1, budget: { maxReviewLoops: 1 } })
    assert.equal(outcome.taskState, 'needs-attention')
    assert.equal(outcome.attempt, undefined, 'no successor is registered at the limit')
    assert.equal(outcome.worktreeBinding, 'absent', 'and no binding was written for one')
    assert.deepEqual(h.graph.transitions, ['needs-attention'], 'the branch stops at the human')
    assert.equal(h.graph.transitions.includes('ready'), false, 'the escalation is not withdrawn')
    assert.equal(h.graph.tasks.get('T-1').state, 'needs-attention')
    assert.equal(
      h.store.transaction(tx => tx.get('SELECT COUNT(*) AS n FROM attempt_worktree').n),
      1,
      'only the reviewed attempt holds a binding',
    )
    assert.equal(h.queue.attemptsOf('T-1').length, 1)
    assert.equal(outcome.attention.reason, 'retry-budget-exhausted')
  } finally {
    h.store.close()
  }
})

test('R-81а: an attempt without a binding leaves the successor without one, and nothing is invented', async () => {
  const h = await baseHarness({ bound: false })
  try {
    const outcome = await rejectOnce(h, { attemptId: 'A-1', cycle: 1, newAttemptId: 'A-2' })
    assert.equal(outcome.worktreeBinding, 'absent', 'the queue reports the missing binding instead of inventing a directory')
    assert.equal(outcome.attempt.id, 'A-2', 'the attempt is still registered, exactly as before R-81')
    assert.equal(successorBinding(h, 'A-2'), undefined, 'and it owns no directory')
    assert.equal(h.store.transaction(tx => tx.get('SELECT COUNT(*) AS n FROM attempt_worktree').n), 0)
    assert.deepEqual(h.queue.attemptsOf('T-1').map(attempt => attempt.id), ['A-1', 'A-2'])

    // §2.1: no reopen hop when the successor owns no binding. A worker would refuse
    // it with `NO_WORKTREE`, so handing the task to a scheduler would only fail it.
    assert.deepEqual(h.graph.transitions, ['changes-requested'], 'no hop to ready without a binding')
    assert.equal(outcome.taskState, 'changes-requested', 'the task stays where the reject left it')
    assert.equal(h.graph.tasks.get('T-1').state, 'changes-requested')
  } finally {
    h.store.close()
  }
})

// ---------------------------------------------------------------------------
// R-79 — a reference is admitted only when the store can really hand it over.
// ---------------------------------------------------------------------------

test('R-79: an unbacked reference is refused, and the honest one of the same field passes', async () => {
  const h = await baseHarness()
  try {
    const refused = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h, { diff: UNSTORED }), meta: meta('op-unstored') })
    assert.equal(refused.ok, false, 'a reference nobody stored cannot become evidence')
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
    assert.equal(refused.error.details.field, 'evidence.diff')
    assert.equal(refused.error.details.reason, 'artifact-not-stored')
    assert.match(refused.error.message, new RegExp(UNSTORED.artifactId))
    assert.equal(reviewRows(h), 0, 'the refusal happens before any review row exists')

    // The anti-vacuity control: the very same field, honestly backed, is admitted.
    const honest = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h), meta: meta('op-honest') })
    assert.equal(honest.ok, true, honest.ok ? '' : honest.error.message)
    assert.equal(honest.value.created, true)
    assert.equal(honest.value.claim.state, 'queued')
    assert.equal(reviewRows(h), 1)
  } finally {
    h.store.close()
  }
})

test('R-79: a stored artifact named under another hash is a distinguishable refusal', async () => {
  const h = await baseHarness()
  try {
    const wrongHash = { artifactId: h.refs.diff.artifactId, hash: 'e'.repeat(64) }
    assert.notEqual(wrongHash.hash, h.refs.diff.hash, 'the harness must not accidentally name the stored hash')
    const refused = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h, { diff: wrongHash }), meta: meta('op-mismatch') })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
    assert.equal(refused.error.details.field, 'evidence.diff')
    assert.equal(refused.error.details.reason, 'artifact-hash-mismatch', 'existence and hash are told apart')
    assert.equal(reviewRows(h), 0)
  } finally {
    h.store.close()
  }
})

test('R-79: every reference of the package is checked, and the refusal names the field', async () => {
  const h = await baseHarness()
  try {
    const cases = [
      ['evidence.workerReport', { workerReport: UNSTORED }],
      ['evidence.contextSnapshot', { contextSnapshot: UNSTORED }],
      ['evidence.checkpoint', { checkpoint: UNSTORED }],
      ['evidence.gates[0]', { gates: [UNSTORED] }],
    ]
    for (const [field, override] of cases) {
      const refused = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h, override), meta: meta(`op-${field}`) })
      assert.equal(refused.ok, false, `${field} must be refused`)
      assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
      assert.equal(refused.error.details.field, field)
      assert.equal(refused.error.details.reason, 'artifact-not-stored')
    }
    assert.equal(reviewRows(h), 0, 'none of the four refusals left a review behind')
  } finally {
    h.store.close()
  }
})

test('R-79: on the retry path authenticity is decided before the package fingerprint', async () => {
  const h = await baseHarness()
  try {
    const first = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h), meta: meta('op-first') })
    assert.equal(first.ok, true, first.ok ? '' : first.error.message)

    // A retry of the same (attempt, head) whose offered package names an artifact
    // that is not stored. Before R-79 this was `TASK_CONFLICT` ("another evidence
    // package"), because the shape check passed and only the fingerprint differed.
    const unbacked = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h, { diff: UNSTORED }), meta: meta('op-retry-unbacked') })
    assert.equal(unbacked.ok, false)
    assert.equal(unbacked.error.code, 'CONTRACT_MISMATCH', 'authenticity is decided first')
    assert.equal(unbacked.error.details.reason, 'artifact-not-stored')

    // A retry whose offered package is honestly backed but different is still the
    // immutability conflict it always was (§32): the refusal above is not a
    // reclassification of every retry.
    const otherDiff = put(
      h.store,
      { workspaceId: 'W-1', correlationId: 'corr-1', taskId: 'T-1', attemptId: 'A-1', artifactId: 'A-1-diff-other', kind: 'diff', contentType: 'text/x-diff', bytes: text('other') },
      h.clock.nowMs,
    )
    const conflicting = await h.queue.requestReview({ attemptId: 'A-1', evidence: evidenceOf(h, { diff: otherDiff }), meta: meta('op-retry-other') })
    assert.equal(conflicting.ok, false)
    assert.equal(conflicting.error.code, 'TASK_CONFLICT')
    assert.match(conflicting.error.message, /another evidence package/)
    assert.equal(reviewRows(h), 1, 'and the one honest review is untouched')
  } finally {
    h.store.close()
  }
})

// ---------------------------------------------------------------------------
// Full T09: the successor continues the same work, so it inherits the plan
// (ADR028; plan 28 §B2/B3)
// ---------------------------------------------------------------------------

test('T09: the successor inherits the reviewed attempt’s durable work type, so a non-Git continuation does not mismatch', async () => {
  // The reject path creates the successor attempt itself (`review-queue.ts`), and a
  // non-Git task resumes it through `AttemptLaunch.resume`. If the successor were
  // defaulted to `code` while the admission carries the task's real work type, the
  // worker's durable-vs-admission cross-check would refuse the continuation with
  // `work-type-plan-mismatch`. The successor must therefore inherit the plan.
  const h = await baseHarness({ reviewedWorkType: 'research' })
  try {
    const outcome = await rejectOnce(h, { attemptId: 'A-1', cycle: 1, newAttemptId: 'A-2' })
    assert.ok(outcome.attempt !== undefined, 'the rejection registered a successor')
    const successor = h.store.transaction(tx => execution.readAttempt(tx, outcome.attempt.id))
    assert.equal(successor.workType, 'research', 'the successor continues the reviewed attempt’s plan')
    // The plan revalidation the resume path runs agrees: durable research against a
    // task that still declares research is no mismatch.
    assert.equal(core.workTypePlanMismatch(successor.workType, undefined, 'research', undefined), undefined)
    // And the reviewed attempt itself is unchanged: the copy is the successor's.
    const reviewed = h.store.transaction(tx => execution.readAttempt(tx, 'A-1'))
    assert.equal(reviewed.workType, 'research')
  } finally {
    h.store.close()
  }

  // Legacy rows stay legacy: a reviewed attempt that recorded no plan yields a
  // successor with no plan (absent ⇒ code), not a guessed `code` value.
  const legacy = await baseHarness()
  try {
    const outcome = await rejectOnce(legacy, { attemptId: 'A-1', cycle: 1, newAttemptId: 'A-2' })
    const successor = legacy.store.transaction(tx => execution.readAttempt(tx, outcome.attempt.id))
    assert.equal('workType' in successor, false, 'absent stays absent')
  } finally {
    legacy.store.close()
  }
})
