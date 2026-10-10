/**
 * Acceptance for the production review path (W-REVIEW, step 7).
 *
 * `ReviewQueue` was complete and reached by tests alone; this suite drives the
 * caller that step 7 added (`packages/controller/src/review-launch.ts`) and pins
 * the three things the frozen contract of the step is built on:
 *
 * - the trigger is the **durable** attempt state, not the outcome a launch
 *   reported (delta A1b): a settled `completed` attempt walks its task
 *   `assigned → executing → awaiting-review` in two hops and queues the review,
 *   while an attempt that settled as anything else — or that is still live — is
 *   answered with a typed `deferred` and moves nothing;
 * - a repeat of the same `(attemptId, headSha)` is the same review and walks no
 *   transition a second time, and `done` is written by no step;
 * - a verdict rules the review *and* the task, and every verdict walks the task
 *   into `reviewing` first: `awaiting-review → reviewing → approved` for an
 *   approval (the integrator reads `approved` off the task), and
 *   `awaiting-review → reviewing → changes-requested` for a rejection, where the
 *   move out of the review is the queue's own and leaves `review.rejected` on the
 *   record. Every step of the suite runs against a graph that enforces the domain's
 *   `TASK_TRANSITIONS`, because `awaiting-review → changes-requested` does not
 *   exist and a path that skipped the entry hop would be refused by such an adapter.
 *
 * Everything is a fake: no model call, no live session, no worktree, no network.
 * The `$DSH_HOME` the suite needs is an isolated directory under the system temp
 * root, and the database is opened with the migrations the composition root
 * registers, at the version the **allocator** handed out (never a literal).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root, derived here so this suite does not depend on every package being built. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** One built package of the workspace. */
const load = async name => import(pathToFileURL(join(repoRoot, 'packages', name, 'lib', 'index.js')).href)

const contracts = await load('contracts')
const core = await load('core')
const storage = await load('storage')
const evidence = await load('evidence')
const execution = await load('execution')

/** The composition layer's own modules are imported from source, as their tests do. */
const allocatorModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'migration-allocator.ts')).href
)
const reviewLaunchModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'review-launch.ts')).href
)
const { createReviewLaunch, REVIEW_EVENT_BY_OUTCOME, REVIEW_LAUNCH_CAPACITY } = reviewLaunchModule

/** The module under test, read as text by the producer-anchor checks. */
const MODULE_PATH = join(repoRoot, 'packages', 'controller', 'src', 'review-launch.ts')

/** Heads and hashes the fixtures use. */
const HEAD_A = 'a'.repeat(40)
const DH_A = 'd'.repeat(64)

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-review-launch-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), 'dsh-mywork-review-launch-')), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** A deterministic clock: the only time source these tests allow. */
function fakeClock(start = 1_000) {
  let now = start
  return {
    get nowMs() {
      return now
    },
    advance(ms) {
      now += ms
      return now
    },
    port: {
      now: () => now,
      sleep: async () => {},
    },
  }
}

/** Operation identity for one call. */
const meta = (operationId = 'op-1') => core.defineOperationMeta({ operationId, correlationId: 'corr-1' })

/** A reviewer grant that passes every independence and read-only check (§13.4, §31). */
const REVIEWER = {
  kind: 'agent',
  grant: { agentId: 'Neo-2', instanceId: 'I-2', permissions: ['workspace.read', 'git.read', 'review.approve'] },
}

/** The checkout an approval re-reads the artifact from (§19). */
const WORKTREE = { worktreeId: 'WT-1', cwd: join(tmpdir(), 'dsh-mywork-review-launch-checkout'), baseSha: 'b'.repeat(40) }

/**
 * A §42 refusal shaped the way an adapter from another bundle throws one.
 *
 * `MyWorkError` is a class, and `instanceof` is false across two copies of it — which
 * is what a workspace adapter carries into the controller's bundle. A refusal the
 * production code must recognise therefore has to be recognised by its `code`, and
 * this is the value that proves the reader does that.
 * @param code - a code of the closed catalogue.
 * @param message - the adapter's own words.
 */
function foreignRefusal(code, message) {
  return Object.assign(new Error(`dsh-mywork: ${message}`), { code, details: Object.freeze({ code }) })
}

/**
 * A deterministic `TaskGraphPort` that records every transition it was asked for,
 * and that can refuse on demand.
 *
 * The fake always enforces the domain's own table (`core.TASK_TRANSITIONS`): the walk
 * into `reviewing` is what makes the queue's own move out of the review a legal edge
 * (`reviewing → approved`, `reviewing → changes-requested`, `reviewing → needs-attention`),
 * while `awaiting-review → changes-requested` does not exist at all
 * (`packages/core/src/task.ts:56-57`). A path that skipped the entry hop is refused
 * here as a graph adapter with `guarded-batch` would refuse it, which is the mutation
 * this guard exists to catch. `control` drives the refusals: `refuseTo` names a target
 * state the adapter refuses, `refusalStyle` says whether that refusal is this
 * bundle's own error class or a foreign copy of the §42 shape, and `getRefusal` makes
 * the read itself refuse.
 */
function fakeGraph({ state = 'assigned', activeAttemptId } = {}) {
  // Only the two states that must hold an attempt may carry one: `awaiting-review`
  // with a bound attempt is refused by `assertTaskInvariants` (`core/task.ts:155-161`),
  // and the fixture must not start from a task the domain would not have.
  const holds = state === 'assigned' || state === 'executing'
  const first = {
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'Task 1',
    description: '',
    state,
    revision: 3,
    dependsOn: [],
    ...(holds && activeAttemptId !== undefined ? { activeAttemptId } : {}),
  }
  const tasks = new Map([['T-1', Object.freeze(first)]])
  const transitions = []
  const control = { refuseTo: undefined, refusalStyle: 'typed', getRefusal: undefined }
  return {
    tasks,
    transitions,
    control,
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        if (control.getRefusal !== undefined) {
          throw foreignRefusal(control.getRefusal, `the read of "${id}" is refused on purpose`)
        }
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return task
      },
      ready: async () => [],
      blocked: async () => [],
      dependencies: async () => [],
      mutatePlan: async () => {
        throw new Error('the review path never mutates a plan')
      },
      claim: async () => {
        throw new Error('the review path never claims a task')
      },
      doctor: async () => [],
      transition: async command => {
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `the graph refuses "${task.state}" -> "${command.to}"`)
        }
        if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
          throw new core.MyWorkError('STALE_REVISION', `task "${command.id}" moved`)
        }
        if (control.refuseTo === command.to) {
          throw control.refusalStyle === 'foreign'
            ? foreignRefusal('STALE_REVISION', `task "${command.id}" moved on`)
            : new core.MyWorkError('TASK_CONFLICT', `the graph refuses "${command.to}" on purpose`)
        }
        transitions.push(command.to)
        const holdsAttempt = command.to === 'assigned' || command.to === 'executing'
        const next = { ...task, state: command.to, revision: task.revision + 1 }
        if (!holdsAttempt) delete next.activeAttemptId
        const frozen = Object.freeze(next)
        tasks.set(command.id, frozen)
        return frozen
      },
    },
  }
}

/**
 * A `GitPort` whose head and diff hash the test drives.
 *
 * `approveReview` re-reads both and refuses when they moved past the claim, so
 * this fake is the artifact authority of the approval path.
 */
function fakeGit({ head = HEAD_A, diffHash = DH_A } = {}) {
  const state = { head, diffHash }
  const result = value => async (...args) => core.ok(value, args.at(-2) ?? meta())
  return {
    state,
    port: {
      resolveHead: async (_cwd, callMeta) => core.ok(state.head, callMeta),
      diffHash: async (_cwd, _base, _head, callMeta) => core.ok(state.diffHash, callMeta),
      isClean: result(true),
      commit: async (_request, callMeta) => core.ok(state.head, callMeta),
      land: async (_request, callMeta) => core.ok({ headSha: state.head, conflicted: false, conflictedPaths: [] }, callMeta),
      abortLanding: async (_cwd, callMeta) => core.ok(state.head, callMeta),
    },
  }
}

/**
 * Open a controller database carrying every schema the review path writes
 * through, with the review and binding migrations at the versions the
 * **allocator** handed out.
 */
async function openDatabase(clock) {
  const path = join(tempDir(), 'controller.sqlite')
  const baseMigrations = [
    ...storage.MYWORK_MIGRATIONS,
    ...evidence.EVIDENCE_MIGRATIONS,
    ...execution.CLAIM_SAGA_MIGRATIONS,
  ]
  const book = await storage.openStore({ path, migrations: baseMigrations, clock: { now: () => clock.nowMs } })
  const allocator = allocatorModule.createMigrationAllocator(book, { now: () => clock.nowMs })
  const version = allocator.allocate({ key: execution.REVIEW_CLAIM_ALLOCATION_KEY })
  // R-81а: the reject path copies the reviewed attempt's `attempt_worktree` row to
  // its successor, so the binding table is part of what this deployment is composed
  // with — under the version the allocator handed out, never a literal.
  const worktreeVersion = allocator.allocate({ key: 'attempt-worktree' })
  book.close()
  const migration = execution.createReviewClaimMigration({ version })
  const store = await storage.openStore({
    path,
    migrations: [...baseMigrations, migration, execution.createAttemptWorktreeMigration(worktreeVersion)],
    clock: { now: () => clock.nowMs },
  })
  return { store, migration, version }
}

/** Store one artifact and answer with its reference. */
function put(store, request, now) {
  return store.transaction(tx => evidence.putArtifact(tx, request, now).ref)
}

/** The artifact references one review's evidence package is built from. */
function evidenceRefs(store, attemptId, now) {
  const common = { workspaceId: 'W-1', correlationId: 'corr-1', taskId: 'T-1', attemptId }
  const text = value => new TextEncoder().encode(value)
  return {
    diff: put(store, { ...common, artifactId: 'diff-1', kind: 'diff', contentType: 'text/x-diff', bytes: text('--- a\n+++ b\n') }, now),
    workerReport: put(store, { ...common, artifactId: 'worker-report-1', kind: 'worker-report', contentType: 'application/json', bytes: text('{"summary":"done"}') }, now),
    contextSnapshot: put(store, { ...common, artifactId: 'context-snapshot-1', kind: 'context-snapshot', contentType: 'application/json', bytes: text('{"revision":1}') }, now),
    checkpoint: put(store, { ...common, artifactId: 'checkpoint-1', kind: 'checkpoint', contentType: 'application/json', bytes: text('{"cursor":7}') }, now),
  }
}

/** Record one passing `gate-result` for an attempt, as E-17's runner does (§19). */
function recordGatePass(store, attemptId, headSha, now) {
  const common = { workspaceId: 'W-1', correlationId: 'corr-1', taskId: 'T-1', attemptId }
  const text = value => new TextEncoder().encode(value)
  return store.transaction(tx => {
    const log = evidence.putArtifact(
      tx,
      { ...common, artifactId: `gate-log-${attemptId}`, kind: 'build-log', contentType: 'text/plain', bytes: text('gate output') },
      now,
    ).ref
    const result = {
      id: 'unit',
      headSha,
      exitCode: 0,
      verdict: 'pass',
      artifactRef: { artifactId: log.artifactId, hash: log.hash },
    }
    return evidence.putArtifact(
      tx,
      {
        ...common,
        artifactId: `gate-result-${attemptId}`,
        kind: 'gate-result',
        contentType: 'application/json',
        bytes: text(JSON.stringify(result)),
      },
      now,
    ).ref
  })
}

/** Insert one attempt through the package's own store helpers, and settle it when asked. */
function insertAttempt(store, { id, state = 'created', settled, agentId = 'Neo-1' }, now) {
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
    })
    // `settleAttempt(executor, attemptId, from, to, at)`: `from` is the state the
    // caller observed and `to` the terminal state the row ends in — the durable
    // fact this suite is about.
    if (settled !== undefined) execution.settleAttempt(tx, id, state, settled, now + 1)
    return fence
  })
}

/**
 * A launch wired to a fresh database, one attempt, and one passing gate.
 *
 * `attemptState` is what the **row** settles as; `evidence: false` builds a
 * deployment without the evidence seam, which is the state every deployment is in
 * until it composes one (R-74).
 */
async function harness(options = {}) {
  const clock = fakeClock()
  const { store, migration, version } = await openDatabase(clock)
  const graph = fakeGraph({
    state: options.taskState ?? 'assigned',
    activeAttemptId: 'A-1',
  })
  const git = fakeGit()
  const queue = execution.createReviewQueue({
    store,
    graph: graph.port,
    clock: clock.port,
    migration,
    git: git.port,
  })
  const attemptId = options.attemptId ?? 'A-1'
  insertAttempt(
    store,
    {
      id: attemptId,
      state: options.attemptState ?? 'running',
      // `settled: false` is the live attempt: the row keeps `settled_at NULL`,
      // which is the state the deferred branch exists for.
      settled: options.settled === false ? undefined : (options.settled ?? 'completed'),
    },
    clock.nowMs,
  )
  const refs = evidenceRefs(store, attemptId, clock.nowMs)
  const gate = options.gate === false ? undefined : recordGatePass(store, attemptId, HEAD_A, clock.nowMs)
  const assembled = []
  const seam = {
    assemble: async request => {
      assembled.push(request)
      return core.ok(
        {
          reviewed: { headSha: HEAD_A, diffHash: DH_A },
          diff: refs.diff,
          gates: gate === undefined ? [] : [gate],
          workerReport: refs.workerReport,
          contextSnapshot: refs.contextSnapshot,
          checkpoint: refs.checkpoint,
        },
        request.meta,
      )
    },
  }
  const launch = createReviewLaunch({
    store: () => store,
    graph: graph.port,
    queue: () => queue,
    evidence: options.evidence === false ? () => undefined : () => seam,
    clock: clock.port,
  })
  return { clock, store, migration, version, graph, git, queue, attemptId, refs, gate, seam, assembled, launch }
}

/**
 * The settle request of one harness.
 *
 * `artifactRefs` is carried from the run that produced them (`R-74`): the
 * harness holds exactly the references a worker reports — the context snapshot,
 * the worker's own report, and the gate verdict when a gate answered — so every
 * scenario below exercises the production shape rather than a request that names
 * no artifacts at all.
 */
const settle = (h, overrides = {}) => ({
  taskId: 'T-1',
  attemptId: h.attemptId,
  workspaceId: 'W-1',
  artifactRefs: [h.refs.contextSnapshot, h.refs.workerReport, ...(h.gate === undefined ? [] : [h.gate])],
  meta: meta(),
  ...overrides,
})

/** How many review claims the database holds. */
const reviewCount = store => store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM review_claim').n))

/** The stored state of one review. */
const reviewState = (store, reviewId) =>
  store.transaction(tx => tx.get('SELECT state, revision, head_sha FROM review_claim WHERE review_id = ?', reviewId))

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/**
 * One hop taken by somebody else — the integrator, in production.
 *
 * The task graph is asked directly, exactly as the integrator asks it
 * (`integrator.ts` walks `approved → integrating → done`), so a test can put the task
 * where the review path will later meet it.
 */
async function graphHop(h, to) {
  const task = h.graph.tasks.get('T-1')
  return h.graph.port.transition({ id: 'T-1', to, meta: meta(`op-${to}`), expectedRevision: task.revision })
}

/** The code text of one file: comments blanked, code and string literals kept. */
function codeTextOf(path) {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
  const code = []
  let inBlock = false
  for (const line of lines) {
    const trimmed = line.trim()
    const documentation = inBlock || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
    code.push(documentation ? '' : line)
    if (trimmed.includes('/*')) inBlock = true
    if (trimmed.includes('*/')) inBlock = false
  }
  return code.join('\n')
}

test('the §16.2 review events are literals in code, one per line, in a frozen table', () => {
  assert.equal(Object.isFrozen(REVIEW_EVENT_BY_OUTCOME), true)
  assert.deepEqual(Object.keys(REVIEW_EVENT_BY_OUTCOME), ['requested', 'rejected'])
  assert.equal(REVIEW_EVENT_BY_OUTCOME.requested, 'review.requested')
  assert.equal(REVIEW_EVENT_BY_OUTCOME.rejected, 'review.rejected')

  // The producer inventory anchors `review.requested`/`review.rejected` to a line
  // of this file that carries the literal **in code**; a documentation line would
  // not satisfy it, so the mapping lines are asserted to be exactly that.
  const code = codeTextOf(MODULE_PATH).split('\n')
  for (const event of ['review.requested', 'review.rejected']) {
    const lines = code
      .map((line, index) => ({ line, index: index + 1 }))
      .filter(entry => entry.line.includes(`'${event}'`))
    assert.equal(lines.length, 1, `${event} is written on exactly one line of code`)
    assert.match(lines[0].line, /:\s*'/, `${event} is the value of a mapping entry`)
  }
  for (const event of ['review.requested', 'review.rejected']) {
    const documented = readFileSync(MODULE_PATH, 'utf8')
      .split(/\r?\n/)
      .filter(line => line.trim().startsWith('*') && line.includes(event)).length
    assert.ok(documented >= 1, `${event} is also discussed in prose, so the code check is not vacuous`)
  }
})

test('no step of the review path can write a terminal task state', () => {
  const code = codeTextOf(MODULE_PATH)
  // The invariant is about *hops*: the module may name a terminal state (it names
  // `done` in the list of states the review line has already left, so a repeat does
  // not ask for a hop back), but no transition it issues may target one. The scan is
  // therefore stated over the two shapes a target is written in.
  for (const terminal of ['done', 'cancelled', 'superseded']) {
    assert.equal(new RegExp(`to:\\s*'${terminal}'`).test(code), false, `no hop targets "${terminal}"`)
    assert.equal(new RegExp(`to\\s*===\\s*'${terminal}'`).test(code), false, `no hop targets "${terminal}"`)
  }
  // The hop the module does issue is right there in the same shape, so the scan is
  // reading the code rather than matching nothing at all.
  assert.equal(/to:\s*'awaiting-review'/.test(code), true, 'the scan sees the hop the walk writes')
  assert.equal(/to:\s*'executing'/.test(code), true, 'the scan sees the hop the walk writes')
  assert.ok(code.includes("'done'"), 'the terminal state is named, which is why the scan is about targets')
})

test('a completed attempt walks assigned → executing → awaiting-review and queues the review', async () => {
  const h = await harness()
  try {
    const record = unwrap(await h.launch.afterSettle(settle(h)))

    assert.equal(record.outcome, 'requested')
    assert.equal(record.event, 'review.requested', 'the transition this call performed is named on the record')
    assert.equal(record.taskId, 'T-1')
    assert.equal(record.attemptId, 'A-1')
    assert.ok(typeof record.reviewId === 'string' && record.reviewId.length > 0)

    // The two hops, in order, and nothing else: no `done`, no `reviewing`.
    assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'])
    assert.equal(h.graph.tasks.get('T-1').state, 'awaiting-review')
    assert.equal(h.graph.tasks.get('T-1').activeAttemptId, undefined, 'awaiting-review holds no attempt')

    const stored = reviewState(h.store, record.reviewId)
    assert.equal(stored.state, 'queued')
    assert.equal(stored.revision, 1)
    assert.equal(stored.head_sha, HEAD_A)
    assert.equal(reviewCount(h.store), 1)

    // The seam was asked about exactly this attempt, and the queue got its package.
    assert.equal(h.assembled.length, 1)
    assert.equal(h.assembled[0].attemptId, 'A-1')
    assert.equal(h.assembled[0].workspaceId, 'W-1')

    const stats = h.launch.stats()
    assert.equal(stats.requested, 1)
    assert.equal(stats.refused + stats.deferred + stats.failed, 0)
    assert.equal(stats.records, 1)
    assert.equal(h.launch.entries().length, 1)
    assert.equal(Object.isFrozen(h.launch.entries()), true)
  } finally {
    h.store.close()
  }
})

test('the trigger is the durable attempt state, never the outcome a launch reported', async () => {
  // Delta A1b: `attempt-launch.ts` answers `launched` for a run that reported
  // `failed` too, so a path that trusted that outcome would queue a review of an
  // attempt with no result — and strand its task in `awaiting-review`.
  for (const settled of ['failed', 'cancelled']) {
    const h = await harness({ settled })
    try {
      const refused = await h.launch.afterSettle(settle(h))
      assert.equal(refused.ok, false, `an attempt settled as "${settled}" is not reviewable`)
      assert.equal(refused.error.code, 'TASK_CONFLICT')

      const [record] = h.launch.entries()
      assert.equal(record.outcome, 'deferred')
      assert.equal(record.code, 'TASK_CONFLICT')
      assert.match(record.reason, new RegExp(`is "${settled}", not "completed"`))

      assert.deepEqual(h.graph.transitions, [], 'nothing was walked')
      assert.equal(h.graph.tasks.get('T-1').state, 'assigned', 'the task was left where it was')
      assert.equal(reviewCount(h.store), 0, 'no review row was written')
      assert.equal(h.assembled.length, 0, 'the evidence seam was not even asked')
      assert.equal(h.launch.stats().deferred, 1)
    } finally {
      h.store.close()
    }
  }

  // And an attempt that is still live: nothing is settled, so nothing is reviewed.
  const live = await harness({ settled: false })
  try {
    const refused = await live.launch.afterSettle(settle(live))
    assert.equal(refused.ok, false)
    const [record] = live.launch.entries()
    assert.equal(record.outcome, 'deferred')
    assert.match(record.reason, /is "running", not "completed"/)
    assert.deepEqual(live.graph.transitions, [])
    assert.equal(reviewCount(live.store), 0)
  } finally {
    live.store.close()
  }
})

test('a repeat of the same attempt and head is the same review, and walks nothing twice', async () => {
  const h = await harness()
  try {
    const first = unwrap(await h.launch.afterSettle(settle(h)))
    assert.equal(first.outcome, 'requested')
    assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'])

    const second = unwrap(await h.launch.afterSettle(settle(h, { meta: meta('op-2') })))
    assert.equal(second.outcome, 'requested')
    assert.equal(second.reviewId, first.reviewId, 'the repeat answers with the review that was queued')
    assert.match(second.reason, /already queued/)
    assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'], 'the graph was not walked a second time')
    assert.equal(reviewCount(h.store), 1, 'one attempt and head produce one review')
    assert.equal(h.assembled.length, 2, 'the repeat still reads the artifact identity it is keyed by')
    assert.equal(h.launch.stats().requested, 2)
  } finally {
    h.store.close()
  }
})

test('without the evidence seam the deployment refuses and moves nothing (R-74)', async () => {
  const h = await harness({ evidence: false })
  try {
    const refused = await h.launch.afterSettle(settle(h))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')

    const [record] = h.launch.entries()
    assert.equal(record.outcome, 'refused')
    assert.equal(record.code, 'ADAPTER_UNAVAILABLE')
    assert.match(record.reason, /no review-evidence seam/)
    assert.deepEqual(h.graph.transitions, [], 'a deployment that cannot assemble evidence walks no task')
    assert.equal(h.graph.tasks.get('T-1').state, 'assigned')
    assert.equal(reviewCount(h.store), 0)
  } finally {
    h.store.close()
  }
})

test("the queue's own gate refusal is carried through, not duplicated", async () => {
  const h = await harness({ gate: false })
  try {
    const refused = await h.launch.afterSettle(settle(h))
    assert.equal(refused.ok, false)
    // §42 has no code for "a gate set is missing", so the queue reports the refusal
    // it owns as `TASK_CONFLICT` with `details.refusal = REVIEW_GATES_MISSING`
    // (`gates-admission.ts:314-325`). The module carries both through rather than
    // inventing a code or deciding the gate verdict itself.
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.equal(refused.error.details.refusal, execution.REVIEW_ADMISSION_REFUSAL)
    const [record] = h.launch.entries()
    assert.equal(record.outcome, 'refused')
    assert.equal(record.code, 'TASK_CONFLICT')
    assert.match(record.reason, /REVIEW_GATES_MISSING/)
    // The walk happened before the queue was asked (the frozen order), so the task
    // is where the refusal left it: `awaiting-review`, with the refusal on the surface.
    assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'])
    assert.equal(h.graph.tasks.get('T-1').state, 'awaiting-review')
    assert.equal(reviewCount(h.store), 0)
  } finally {
    h.store.close()
  }
})

test('an approval rules the review and walks the task to approved', async () => {
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    const queued = unwrap(await h.launch.afterSettle(settle(h)))
    assert.deepEqual(h.graph.transitions, [], 'a task already awaiting review is a no-op walk')
    assert.equal(queued.event, undefined, 'no transition happened here, so no §16.2 transition is claimed')

    const ruled = unwrap(
      await h.launch.rule({
        reviewId: queued.reviewId,
        expectedRevision: 1,
        verdict: 'approve',
        actor: REVIEWER,
        worktree: WORKTREE,
        meta: meta('op-rule'),
      }),
    )
    assert.equal(ruled.outcome, 'ruled')
    assert.equal(ruled.event, undefined, 'the approval produces no §16.2 event of the two the map holds')
    assert.equal(ruled.reviewId, queued.reviewId)

    // `reviewing` before the claim was taken, `approved` after the approval — and
    // `approved` is the state the integrator reads off the task (§19, E-28).
    assert.deepEqual(h.graph.transitions, ['reviewing', 'approved'])
    assert.equal(h.graph.tasks.get('T-1').state, 'approved')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'approved')
    assert.equal(h.launch.stats().ruled, 1)
  } finally {
    h.store.close()
  }
})

test('a rejection enters the review with the task and leaves it through the queue', async () => {
  // The entry hop is the module's — the task walks into `reviewing`, the only
  // predecessor from which `changes-requested` is a legal edge — and both hops out of
  // the review are the queue's: the move to the side state, then the named writer of
  // `changes-requested → ready` that R-81б added for the retry edge.
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    // R-81а: an attempt that ran owns a checkout — §19 writes the binding before the
    // attempt does any work — so the rejection below has a row to copy to its
    // successor. Without it the arm would silently walk the "nothing to continue
    // into" branch, which is not the state this deployment is in.
    h.store.transaction(tx =>
      execution.insertAttemptWorktree(tx, {
        attemptId: 'A-1',
        path: 'H:\\ws\\attempt-A-1',
        branch: 'mywork/T-1-A-1',
        baseSha: 'b'.repeat(40),
        createdAt: h.clock.nowMs,
      }),
    )
    const queued = unwrap(await h.launch.afterSettle(settle(h)))

    const ruled = unwrap(
      await h.launch.rule({
        reviewId: queued.reviewId,
        expectedRevision: 1,
        verdict: 'reject',
        actor: REVIEWER,
        findings: { summary: 'the diff does not implement the acceptance criterion', artifactRef: 'review-findings:R-1' },
        worktree: WORKTREE,
        controllerEpoch: 3,
        leaseMs: 60_000,
        reason: 'the criterion is unimplemented',
        meta: meta('op-reject'),
      }),
    )
    assert.equal(ruled.outcome, 'ruled')
    assert.equal(ruled.event, 'review.rejected', 'the reject flow is what produces review.rejected')

    // `awaiting-review → reviewing → changes-requested → ready`: the entry is the
    // module's, the exit is the queue's, and the reopen is the queue's too — the
    // successor inherits the reviewed attempt's checkout, so the task is handed back
    // for a retry rather than left in the side state.
    assert.deepEqual(h.graph.transitions, ['reviewing', 'changes-requested', 'ready'])
    assert.equal(core.canTransitionTask('awaiting-review', 'changes-requested'), false, 'the skipped hop would be illegal')
    assert.equal(core.canTransitionTask('reviewing', 'changes-requested'), true, 'and the side state is reached from the review')
    assert.equal(h.graph.tasks.get('T-1').state, 'ready', 'the rejection reopens the work through the named writer')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'rejected')
    assert.equal(h.store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM attempt').n)), 2, 'the loop opened a new attempt')
  } finally {
    h.store.close()
  }
})

test('an escalation needs the §28 gate and a reason of the closed catalogue', async () => {
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    const queued = unwrap(await h.launch.afterSettle(settle(h)))
    const base = { reviewId: queued.reviewId, expectedRevision: 1, verdict: 'escalate', actor: REVIEWER, meta: meta('op-esc') }

    // No gate: refused, and nothing moved.
    const noGate = await h.launch.rule(base)
    assert.equal(noGate.ok, false)
    assert.equal(noGate.error.code, 'CONTRACT_MISMATCH')
    assert.match(noGate.error.message, /§28 gates/)
    // A reason outside the catalogue: refused too — the queue throws on one, and a
    // throw is not an answer this surface may produce.
    const badReason = await h.launch.rule({ ...base, gate: 'release', attentionReason: 'not-a-reason' })
    assert.equal(badReason.ok, false)
    assert.equal(badReason.error.code, 'CONTRACT_MISMATCH')
    assert.deepEqual(h.graph.transitions, [], 'a refused verdict moves nothing')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'queued', 'a refused verdict leaves the review where it was')

    const ruled = unwrap(
      await h.launch.rule({ ...base, gate: 'release', attentionReason: 'human-gate-deadline-exceeded', detail: 'the release gate expired' }),
    )
    assert.equal(ruled.outcome, 'ruled')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'escalated')
    // The walk into the review is the module's, the move out of it is the queue's,
    // and the strict guard accepts both: `reviewing → needs-attention` is a legal
    // edge, while `awaiting-review → needs-attention` would pass for the wrong
    // reason and is not what this asserts.
    assert.deepEqual(h.graph.transitions, ['reviewing', 'needs-attention'])
    assert.equal(h.graph.tasks.get('T-1').state, 'needs-attention')
  } finally {
    h.store.close()
  }
})

test('a verdict on a stale revision is refused and changes nothing', async () => {
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    const queued = unwrap(await h.launch.afterSettle(settle(h)))
    const stale = await h.launch.rule({
      reviewId: queued.reviewId,
      expectedRevision: 7,
      verdict: 'approve',
      actor: REVIEWER,
      worktree: WORKTREE,
      meta: meta('op-stale'),
    })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'STALE_REVISION')
    assert.equal(stale.error.details.currentRevision, 1)
    assert.deepEqual(h.graph.transitions, [], 'a stale verdict walks no task')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'queued')

    // An approval without the checkout it re-reads is refused rather than approved
    // against the caller's word (§19) — and the task is still not moved.
    const noWorktree = await h.launch.rule({
      reviewId: queued.reviewId,
      expectedRevision: 1,
      verdict: 'approve',
      actor: REVIEWER,
      meta: meta('op-no-worktree'),
    })
    assert.equal(noWorktree.ok, false)
    assert.equal(noWorktree.error.code, 'CONTRACT_MISMATCH')
    assert.deepEqual(h.graph.transitions, [])
    assert.equal(reviewState(h.store, queued.reviewId).state, 'queued')
  } finally {
    h.store.close()
  }
})

test('a repeated verdict on a settled review is a no-op, and a different one is a conflict', async () => {
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    const queued = unwrap(await h.launch.afterSettle(settle(h)))
    const approve = {
      reviewId: queued.reviewId,
      expectedRevision: 1,
      verdict: 'approve',
      actor: REVIEWER,
      worktree: WORKTREE,
      meta: meta('op-approve'),
    }
    unwrap(await h.launch.rule(approve))

    const again = unwrap(await h.launch.rule({ ...approve, expectedRevision: 4, meta: meta('op-approve-again') }))
    assert.equal(again.outcome, 'ruled')
    assert.match(again.reason, /already "approved"/)
    assert.deepEqual(h.graph.transitions, ['reviewing', 'approved'], 'the repeat walked nothing')

    const contradictory = await h.launch.rule({
      reviewId: queued.reviewId,
      expectedRevision: 4,
      verdict: 'reject',
      actor: REVIEWER,
      findings: { summary: 'no' },
      worktree: WORKTREE,
      controllerEpoch: 3,
      leaseMs: 60_000,
      meta: meta('op-contradict'),
    })
    assert.equal(contradictory.ok, false)
    assert.equal(contradictory.error.code, 'TASK_CONFLICT')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'approved')
  } finally {
    h.store.close()
  }
})

test('a repeat of an approval finishes the task hop the first attempt lost', async () => {
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    const queued = unwrap(await h.launch.afterSettle(settle(h)))
    const approve = {
      reviewId: queued.reviewId,
      expectedRevision: 1,
      verdict: 'approve',
      actor: REVIEWER,
      worktree: WORKTREE,
      meta: meta('op-approve'),
    }

    // An approval writes two aggregates — the claim first, the task second — so a
    // task hop that fails leaves a terminal claim beside a task still in `reviewing`.
    // Nothing else can move that task: `approved` is written by this module alone, and
    // a reject or an escalate of a terminal review is refused.
    h.graph.control.refuseTo = 'approved'
    const first = await h.launch.rule(approve)
    assert.equal(first.ok, false)
    assert.equal(first.error.code, 'TASK_CONFLICT')
    assert.equal(reviewState(h.store, queued.reviewId).state, 'approved', 'the claim is terminal')
    assert.equal(h.graph.tasks.get('T-1').state, 'reviewing', 'the task hop never happened')
    assert.deepEqual(h.graph.transitions, ['reviewing'])

    // A repeat that still cannot finish the hop is a refusal — never a "nothing
    // changed", which would leave the task wedged with no way out.
    const stuck = await h.launch.rule({ ...approve, expectedRevision: 4, meta: meta('op-approve-stuck') })
    assert.equal(stuck.ok, false)
    assert.equal(stuck.error.code, 'TASK_CONFLICT')
    const [stuckRecord] = h.launch.entries().slice(-1)
    assert.equal(stuckRecord.outcome, 'refused')
    assert.equal(h.graph.tasks.get('T-1').state, 'reviewing')
    assert.equal(h.graph.transitions.includes('approved'), false, 'the task never reached approved')

    // With the adapter answering again, the repeat completes what was left undone.
    h.graph.control.refuseTo = undefined
    const finished = unwrap(await h.launch.rule({ ...approve, expectedRevision: 4, meta: meta('op-approve-finish') }))
    assert.equal(finished.outcome, 'ruled')
    assert.match(finished.reason, /brought task "T-1" to "approved"/)
    assert.equal(h.graph.tasks.get('T-1').state, 'approved')
    assert.deepEqual(h.graph.transitions, ['reviewing', 'approved'])

    // And once everything is in place, the repeat is the no-op it claims to be.
    const again = unwrap(await h.launch.rule({ ...approve, expectedRevision: 4, meta: meta('op-approve-again') }))
    assert.match(again.reason, /changed nothing/)
    assert.deepEqual(h.graph.transitions, ['reviewing', 'approved'])
  } finally {
    h.store.close()
  }
})

test('a repeat of an approval whose task already left the review line is a no-op', async () => {
  // `approved` is where this module leaves a task, and `integrating → done` are the
  // integrator's own hops (`core/src/task.ts:58-59`). A repeat that meets the task
  // there has nothing to catch up, so asking the graph to move it back would refuse
  // where there is nothing to do — an answer about a hop nobody asked for.
  for (const beyond of ['approved', 'integrating', 'done']) {
    const h = await harness({ taskState: 'awaiting-review' })
    try {
      const queued = unwrap(await h.launch.afterSettle(settle(h)))
      const approve = {
        reviewId: queued.reviewId,
        expectedRevision: 1,
        verdict: 'approve',
        actor: REVIEWER,
        worktree: WORKTREE,
        meta: meta('op-approve'),
      }
      unwrap(await h.launch.rule(approve))
      if (beyond !== 'approved') await graphHop(h, 'integrating')
      if (beyond === 'done') await graphHop(h, 'done')
      assert.equal(h.graph.tasks.get('T-1').state, beyond, 'the fixture reached the state under test')
      const journal = [...h.graph.transitions]

      const late = unwrap(await h.launch.rule({ ...approve, expectedRevision: 4, meta: meta('op-approve-late') }))
      assert.equal(late.outcome, 'ruled', `a task in "${beyond}" is past the review, not a conflict`)
      assert.match(late.reason, new RegExp(`is already "${beyond}"`))
      assert.equal(h.graph.tasks.get('T-1').state, beyond, 'the repeat moved the task back')
      assert.deepEqual(h.graph.transitions, journal, 'the journal grew: the repeat asked for a hop')

      const [record] = h.launch.entries().slice(-1)
      assert.equal(record.outcome, 'ruled')
      assert.equal(record.code, undefined, 'a no-op is not a refusal')
      assert.equal(reviewState(h.store, queued.reviewId).state, 'approved')
    } finally {
      h.store.close()
    }
  }
})

test('a refusal from an adapter that carries its own error class is read structurally', async () => {
  const h = await harness({ taskState: 'awaiting-review' })
  try {
    const queued = unwrap(await h.launch.afterSettle(settle(h)))

    // The graph refuses the hop with a §42 shape that is NOT an instance of this
    // bundle's `MyWorkError` — exactly what a workspace adapter throws, since it
    // carries its own copy of the class. Read through `instanceof`, this arrived as
    // `failed`/`ADAPTER_UNAVAILABLE`, which tells the caller the adapter is broken
    // rather than that it may re-read and retry.
    h.graph.control.refuseTo = 'approved'
    h.graph.control.refusalStyle = 'foreign'
    const refused = await h.launch.rule({
      reviewId: queued.reviewId,
      expectedRevision: 1,
      verdict: 'approve',
      actor: REVIEWER,
      worktree: WORKTREE,
      meta: meta('op-foreign'),
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'STALE_REVISION', "the adapter's own code travels as itself")
    const [record] = h.launch.entries().slice(-1)
    assert.equal(record.outcome, 'refused', 'a typed refusal is not a broken adapter')
    assert.equal(record.code, 'STALE_REVISION')
    assert.match(record.reason, /could not be moved to "approved"/)
  } finally {
    h.store.close()
  }

  // The same rule for a refused *read*: the walk's first port answers with a foreign
  // `TASK_CONFLICT`, and the surface must not replace it with a vaguer code of ours.
  const read = await harness({ taskState: 'awaiting-review' })
  try {
    read.graph.control.getRefusal = 'TASK_CONFLICT'
    const refused = await read.launch.afterSettle(settle(read))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.match(refused.error.message, /refused to read/)
    const [record] = read.launch.entries()
    assert.equal(record.outcome, 'refused')
    assert.equal(record.code, 'TASK_CONFLICT')
    assert.deepEqual(read.graph.transitions, [], 'nothing was walked')
  } finally {
    read.store.close()
  }
})

test('the surface is bounded and reports what it did, by code', async () => {
  const h = await harness({ evidence: false })
  try {
    for (let index = 0; index < 3; index += 1) {
      await h.launch.afterSettle(settle(h, { attemptId: 'A-1', meta: meta(`op-${index}`) }))
    }
    const stats = h.launch.stats()
    assert.equal(stats.refused, 3)
    assert.equal(stats.records, 3)
    assert.equal(stats.evicted, 0)
    assert.equal(stats.byCode.ADAPTER_UNAVAILABLE, 3)
    assert.equal(Object.isFrozen(stats), true)
    assert.equal(Object.isFrozen(stats.byCode), true)
    assert.equal(h.launch.entries().length, 3)
    assert.equal(REVIEW_LAUNCH_CAPACITY >= 8, true)

    // Everything the surface publishes is frozen, record by record.
    for (const entry of h.launch.entries()) assert.equal(Object.isFrozen(entry), true)
  } finally {
    h.store.close()
  }
})

test('a request without an operation identity is a composition mistake, not a silent step', async () => {
  const h = await harness()
  try {
    await assert.rejects(
      () => h.launch.afterSettle({ taskId: 'T-1', attemptId: 'A-1', workspaceId: 'W-1' }),
      error => error instanceof TypeError && /operation identity/.test(error.message),
    )
    assert.equal(h.launch.entries().length, 0, 'nothing was recorded for a request that cannot be correlated')
    assert.deepEqual(h.graph.transitions, [])
  } finally {
    h.store.close()
  }
})
