/**
 * The references a run produced, and the witness that reviews them (R-74, D6).
 *
 * The defect this suite pins was not that the pieces were missing — the worker
 * produced its evidence (`worker.ts:1018`, `:1028`) and the review path had a seam
 * to hand it to (`review-launch.ts`, step 7) — but that nothing carried the
 * references between them: `AttemptLaunchRecord` held an outcome and a reason, and
 * `ReviewSettleRequest` had nowhere to put a reference at all. What is asserted
 * here is that the carrier is now a *carrier* and not a second producer:
 *
 * - the references on the record are the run's own array, by identity and in the
 *   order the run wrote them (`context-snapshot`, `worker-report`, `gate-result[]`),
 *   compared against `report.artifactRefs` rather than against a look-alike;
 * - the witness (the deployment's `ReviewEvidencePort`) is handed that same array,
 *   and the package it assembles is admitted by the **real** review queue: its
 *   `diff`/`workerReport`/`contextSnapshot`/`gates` are re-read out of the very
 *   references the run produced, checked by artifact id **and** hash;
 * - a settle that names no references queues nothing: the refusal is typed
 *   (`CONTRACT_MISMATCH`), the seam is never asked, no hop is taken, and the record
 *   on the surface names the code;
 * - an invented reference is refused by the witness rather than repaired, and the
 *   task is not walked into a state whose only exit is a review;
 * - a repeat — the same settle, and a restarted composition handed the same
 *   references — answers the **same** review, so the references are not lost on the
 *   path this suite drives.
 *
 * What this suite does **not** claim, and states instead of hiding: the references
 * are not durable. The `attempt` row carries no reference columns and the launch
 * record is an in-memory ring, so after a durable restart the caller must supply
 * the run's references again; a caller that supplies none meets the typed refusal
 * above. That boundary is D6's, and it is why the composition carries references
 * rather than reconstructing them.
 *
 * Everything is a fake: no model call, no live session, no worktree, no network.
 * The database is opened with the composition root's own migrations, at the versions
 * the **allocator** handed out (never a literal), and the one artifact no line of
 * `packages/**` produces — the `diff` — is stated by the witness, which is the
 * deployment's own act, or refused by it (design §6.4). Nothing here reads
 * `tests/lib/**`: the fakes are declared in this file.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root, derived here so this suite does not depend on every package being built. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** One built package of the workspace. */
const load = async name => import(pathToFileURL(join(repoRoot, 'packages', name, 'lib', 'index.js')).href)

const core = await load('core')
const storage = await load('storage')
const evidence = await load('evidence')
const lease = await load('lease')
const planner = await load('planner')
const execution = await load('execution')

/** The composition layer's own modules are imported from source, as their tests do. */
const allocatorModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'migration-allocator.ts')).href
)
const attemptLaunchModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'attempt-launch.ts')).href
)
const reviewLaunchModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'review-launch.ts')).href
)
const { createAttemptLaunch } = attemptLaunchModule
const { createReviewLaunch } = reviewLaunchModule

/** The identity every fixture uses. */
const TASK = 'T-1'
const WORKSPACE = 'W-1'
const ATTEMPT = 'A-1'
const AGENT = 'Neo-1'
const BLUEPRINT = 'BP-1'
const SESSION = 'S-1'

/** The head the run's gates answered about, and the base its worktree was cut from. */
const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)

/** The declared identity the admission names, with the revisions a launch freezes. */
const DECLARED_AGENT = Object.freeze({
  identity: Object.freeze({ id: AGENT, workspaceId: WORKSPACE }),
  role: Object.freeze({ contractRevision: 2, strategyRevision: 3 }),
  blueprint: Object.freeze({ id: BLUEPRINT, preset: 'default', revision: 5 }),
})

/** The decision a tick would have made for this attempt. */
const ADMISSION = Object.freeze({
  kind: 'worker',
  workspaceId: WORKSPACE,
  pool: 'default',
  roleId: 'R-1',
  agentId: AGENT,
  blueprintId: BLUEPRINT,
  taskId: TASK,
  rank: 'ready',
  budgetScopes: Object.freeze([]),
})

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-review-witness-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), 'dsh-mywork-review-witness-')), `refusing to remove ${dir}`)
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
    port: { now: () => now, sleep: async () => {} },
  }
}

/** Operation identity for one call. */
const meta = (operationId = 'op-1') => core.defineOperationMeta({ operationId, correlationId: 'corr-1' })

/**
 * A `TaskGraphPort` that enforces the domain's own `TASK_TRANSITIONS` and records
 * every hop it was asked for.
 *
 * The walk this suite drives is `assigned → executing → awaiting-review`, and the
 * entry hop carries the attempt: a graph that accepted a hop the domain does not
 * have would let a broken path look green here.
 */
function fakeGraph() {
  const first = {
    id: TASK,
    workspaceId: WORKSPACE,
    title: 'Task 1',
    description: '',
    state: 'assigned',
    revision: 3,
    dependsOn: [],
    activeAttemptId: ATTEMPT,
  }
  const tasks = new Map([[TASK, Object.freeze(first)]])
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

/** A `GitPort` whose head the test drives; the review queue re-reads it on approval. */
function fakeGit() {
  const state = { head: HEAD, diffHash: 'd'.repeat(64) }
  return {
    state,
    port: {
      resolveHead: async (_cwd, callMeta) => core.ok(state.head, callMeta),
      diffHash: async (_cwd, _base, _head, callMeta) => core.ok(state.diffHash, callMeta),
      isClean: async (_cwd, callMeta) => core.ok(true, callMeta),
      commit: async (_request, callMeta) => core.ok(state.head, callMeta),
      land: async (_request, callMeta) => core.ok({ headSha: state.head, conflicted: false, conflictedPaths: [] }, callMeta),
      abortLanding: async (_cwd, callMeta) => core.ok(state.head, callMeta),
    },
  }
}

/**
 * Open a controller database carrying every schema this path writes through, with
 * both the review-claim and the attempt-worktree migrations at the versions the
 * **allocator** handed out. No number is written in this file.
 *
 * The base set is the composition root's own (`canonicalMigrations` refuses a gap,
 * so the layers whose migrations this suite does not write through are present
 * anyway), and the two allocated versions land after them.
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
  const book = await storage.openStore({ path, migrations: base, clock: { now: () => clock.nowMs } })
  let reviewVersion
  let worktreeVersion
  try {
    const allocator = allocatorModule.createMigrationAllocator(book, { now: () => clock.nowMs })
    reviewVersion = allocator.allocate({ key: execution.REVIEW_CLAIM_ALLOCATION_KEY })
    worktreeVersion = allocator.allocate({ key: 'attempt-worktree' })
  } finally {
    book.close()
  }
  const migrations = storage.canonicalMigrations([
    base,
    [
      execution.createReviewClaimMigration({ version: reviewVersion }),
      execution.createAttemptWorktreeMigration(worktreeVersion),
    ],
  ])
  const store = await storage.openStore({ path, migrations, clock: { now: () => clock.nowMs } })
  return { store, migration: execution.createReviewClaimMigration({ version: reviewVersion }), reviewVersion }
}

/** Insert one live attempt, as the §9 claim saga would have left it. */
function insertAttempt(store, clock) {
  store.transaction(tx => {
    const fence = execution.allocateFence(tx, TASK, clock.nowMs)
    execution.insertAttempt(tx, {
      id: ATTEMPT,
      taskId: TASK,
      workspaceId: WORKSPACE,
      agentId: AGENT,
      state: 'running',
      revision: 1,
      fence,
      controllerEpoch: 3,
      leaseExpiresAt: clock.nowMs + 60_000,
      operationId: `op-${ATTEMPT}`,
      createdAt: clock.nowMs,
    })
  })
}

/** Bind the attempt to the base commit its worktree was cut from (§19 isolation). */
function insertWorktree(store, clock) {
  store.transaction(tx => {
    execution.insertAttemptWorktree(tx, {
      attemptId: ATTEMPT,
      path: join(tempDir(), 'checkout'),
      branch: `attempt/${ATTEMPT}`,
      baseSha: BASE,
      createdAt: clock.nowMs,
    })
  })
}

/** Store one artifact and answer with the reference it is stored under. */
function put(store, clock, request) {
  return store.transaction(tx => evidence.putArtifact(tx, request, clock.nowMs).ref)
}

/**
 * The artifacts one run produced, in the order the worker writes them
 * (`worker.ts:1018`, `:1028`): the frozen snapshot, the worker's own report, and
 * the `gate-result` records the run was judged by.
 *
 * The returned array is frozen and returned **by reference**, so a test can compare
 * what the carrier holds against what the run produced by identity rather than by
 * shape.
 */
function storeRunEvidence(store, clock) {
  const common = { workspaceId: WORKSPACE, correlationId: 'corr-run', taskId: TASK, attemptId: ATTEMPT }
  const text = value => new TextEncoder().encode(value)
  const snapshot = put(store, clock, {
    ...common,
    artifactId: `context-snapshot-${ATTEMPT}`,
    kind: 'context-snapshot',
    contentType: 'application/json',
    bytes: text(JSON.stringify({ task: TASK, role: 2, blueprint: 5, workflow: 7 })),
  })
  const report = put(store, clock, {
    ...common,
    artifactId: `worker-report-${ATTEMPT}`,
    kind: 'worker-report',
    contentType: 'application/json',
    bytes: text(JSON.stringify({ summary: 'the work is done', commands: ['node --test'] })),
  })
  const log = put(store, clock, {
    ...common,
    artifactId: `gate-log-${ATTEMPT}`,
    kind: 'build-log',
    contentType: 'text/plain',
    bytes: text('gate output'),
  })
  const gate = put(store, clock, {
    ...common,
    artifactId: `gate-result-${ATTEMPT}`,
    kind: 'gate-result',
    contentType: 'application/json',
    bytes: text(JSON.stringify({
      id: 'unit',
      headSha: HEAD,
      exitCode: 0,
      verdict: 'pass',
      artifactRef: { artifactId: log.artifactId, hash: log.hash },
    })),
  })
  return Object.freeze([snapshot, report, gate])
}

/**
 * The witness: the deployment's `ReviewEvidencePort`, declared here because a slot
 * that is not the composition declares its fakes locally.
 *
 * It reads each reference it is handed out of the store **by artifact id and
 * hash** (`getArtifact` verifies both), groups the run's evidence by kind, and
 * builds the queue's `ReviewEvidenceInput` from what it found. Two refusals are its
 * own: an identity the store does not hold under that hash is never repaired, and
 * the `diff` — which no line of `packages/**` produces (design §6.4) — is stated by
 * the deployment or refused. `stateDiff: false` is the composition that cannot state
 * it, which is the state every deployment is in until it does.
 */
function witnessOf({ store, clock, options }) {
  const calls = []
  /** Refuse in the shape the composition carries through: a typed `Result`. */
  const refuse = (request, message, reason) =>
    core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: ${message}`, { details: { attemptId: ATTEMPT, reason } }), request.meta)
  return {
    calls,
    port: {
      async assemble(request) {
        calls.push(request)
        const refs = request.artifactRefs
        let rows
        try {
          rows = store.transaction(tx => refs.map(ref => ({ ref, artifact: evidence.getArtifact(tx, ref) })))
        } catch (error) {
          return refuse(
            request,
            `the witness refuses attempt "${ATTEMPT}": a reference it was handed is not stored under that hash `
              + `(ARTIFACT_NOT_STORED): ${String(error?.message ?? error)}`,
            'ARTIFACT_NOT_STORED',
          )
        }
        const ofKind = kind => rows.filter(row => row.artifact.metadata.kind === kind)
        const [snapshot] = ofKind('context-snapshot')
        const [report] = ofKind('worker-report')
        const gates = ofKind('gate-result')
        if (snapshot === undefined || report === undefined || gates.length === 0) {
          return refuse(
            request,
            `the witness refuses attempt "${ATTEMPT}": the run's references name no `
              + `${snapshot === undefined ? 'context-snapshot ' : ''}${report === undefined ? 'worker-report ' : ''}`
              + `${gates.length === 0 ? 'gate-result' : ''}(MISSING_RUN_EVIDENCE), and none is invented here`,
            'MISSING_RUN_EVIDENCE',
          )
        }
        const judged = gates.map(row => JSON.parse(new TextDecoder().decode(row.artifact.bytes)))
        const heads = new Set(judged.map(verdict => verdict.headSha))
        if (heads.size !== 1) {
          return refuse(
            request,
            `the witness refuses attempt "${ATTEMPT}": its gate results answer about ${heads.size} different heads `
              + '(AMBIGUOUS_HEAD), so there is no one artifact to review',
            'AMBIGUOUS_HEAD',
          )
        }
        let diff = ofKind('diff')[0]
        if (diff === undefined) {
          if (options.stateDiff !== true) {
            return refuse(
              request,
              `the witness refuses attempt "${ATTEMPT}": the run produced no diff artifact, and no line of `
                + '`packages/**` writes one (R-74), so this deployment states it or refuses — it does not invent '
                + 'bytes (DIFF_NOT_PRODUCED)',
              'DIFF_NOT_PRODUCED',
            )
          }
          // The deployment's own statement, not a reconstruction: the one artifact
          // the run does not produce is put by the witness that has to answer for it.
          const stated = put(store, clock, {
            workspaceId: WORKSPACE,
            correlationId: 'corr-witness',
            taskId: TASK,
            attemptId: ATTEMPT,
            artifactId: `diff-${ATTEMPT}`,
            kind: 'diff',
            contentType: 'text/x-diff',
            bytes: new TextEncoder().encode('--- a/work.txt\n+++ b/work.txt\n'),
          })
          diff = { ref: stated, artifact: store.transaction(tx => evidence.getArtifact(tx, stated)) }
        }
        const headSha = [...heads][0]
        return core.ok(
          Object.freeze({
            reviewed: Object.freeze({ headSha, diffHash: diff.ref.hash }),
            diff: diff.ref,
            gates: Object.freeze(gates.map(row => row.ref)),
            workerReport: report.ref,
            contextSnapshot: snapshot.ref,
          }),
          request.meta,
        )
      },
    },
  }
}

/**
 * The worker the launch drives.
 *
 * A double, because what this suite is about is the carrier and not the run: it
 * answers with the report of a completed run whose `artifactRefs` are the array the
 * fixture produced, and it settles the attempt row through the package's own
 * settlement, so the durable state the review path triggers on is the state a real
 * run would leave. The admissions it was handed are recorded, so a launch that ran
 * something else is visible.
 */
function workerOf({ store, clock, refs }) {
  const admissions = []
  return {
    admissions,
    worker: {
      async runAttempt(admission) {
        admissions.push(admission)
        store.transaction(tx => execution.settleAttempt(tx, ATTEMPT, 'running', 'completed', clock.nowMs))
        return core.ok(
          Object.freeze({
            runId: `run-${ATTEMPT}`,
            attemptId: ATTEMPT,
            outcome: 'completed',
            attemptState: 'completed',
            sessionId: SESSION,
            frozen: Object.freeze({}),
            artifactRefs: refs,
            reused: false,
          }),
          meta('op-run'),
        )
      },
    },
  }
}

/** How many review claims the database holds. */
const reviewCount = store => store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM review_claim').n))

/** The evidence package one review was admitted on, as it was stored. */
const storedEvidence = (store, reviewId) =>
  JSON.parse(store.transaction(tx => tx.get('SELECT evidence FROM review_claim WHERE review_id = ?', reviewId).evidence))

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/**
 * The whole path, composed as a deployment composes it: one live attempt with a
 * worktree row, one run's evidence, the launch that carries its references, and the
 * review path that hands them to the witness.
 */
async function harness(options = {}) {
  const clock = fakeClock()
  const { store, migration } = await openDatabase(clock)
  const graph = fakeGraph()
  const git = fakeGit()
  const queue = execution.createReviewQueue({
    store,
    graph: graph.port,
    clock: clock.port,
    migration,
    git: git.port,
  })
  insertAttempt(store, clock)
  insertWorktree(store, clock)
  const refs = storeRunEvidence(store, clock)
  const run = workerOf({ store, clock, refs })
  const witness = witnessOf({ store, clock, options })
  const launch = createAttemptLaunch({
    worker: () => run.worker,
    store: () => store,
    graph: graph.port,
    agents: async () => [DECLARED_AGENT],
    admitting: () => true,
    bindings: () => undefined,
    leaseMs: 60_000,
    clock: clock.port,
  })
  const review = createReviewLaunch({
    store: () => store,
    graph: graph.port,
    queue: () => queue,
    evidence: () => witness.port,
    clock: clock.port,
  })
  return { clock, store, graph, git, queue, refs, run, witness, launch, review }
}

/** The launch request of one attempt. */
const launchRequest = () => ({ admission: ADMISSION, attemptId: ATTEMPT, operationId: 'op-launch' })

/** The settle request of one harness, carrying what the run produced. */
const settle = (h, overrides = {}) => ({
  taskId: TASK,
  attemptId: ATTEMPT,
  workspaceId: WORKSPACE,
  meta: meta('op-review'),
  artifactRefs: h.refs,
  ...overrides,
})

test('the references a run produced reach the witness bit-for-bit, and the package built from them is admitted', async () => {
  const h = await harness({ stateDiff: true })
  const launched = await h.launch.launch(launchRequest())

  assert.equal(launched.outcome, 'launched')
  assert.equal(launched.attemptId, ATTEMPT)
  // The record carries the run's own array — not a copy, not a filtered view.
  assert.equal(launched.artifactRefs, h.refs, 'the record holds the run\'s own array by identity')
  assert.deepEqual(launched.artifactRefs, h.refs, 'element for element, in the order the run wrote them')
  assert.deepEqual(
    launched.artifactRefs.map(ref => ref.artifactId),
    [`context-snapshot-${ATTEMPT}`, `worker-report-${ATTEMPT}`, `gate-result-${ATTEMPT}`],
    'the run\'s own evidence, in the worker\'s order',
  )

  const asked = unwrap(await h.review.afterSettle(settle(h)))
  assert.equal(asked.outcome, 'requested')
  assert.equal(h.witness.calls.length, 1, 'the witness was asked exactly once')
  assert.equal(h.witness.calls[0].artifactRefs, h.refs, 'the witness was handed the run\'s own array')
  assert.deepEqual(h.witness.calls[0].artifactRefs, launched.artifactRefs, 'and the same set the record carried')

  // The queue admitted the package, and the package is built from the run's own
  // references: id and hash, read back out of the store — not a look-alike.
  assert.equal(typeof asked.reviewId, 'string')
  const stored = storedEvidence(h.store, asked.reviewId)
  assert.match(stored.fingerprint, /^[0-9a-f]{64}$/, 'the admitted package is fingerprinted')
  assert.deepEqual(stored.contextSnapshot, h.refs[0])
  assert.deepEqual(stored.workerReport, h.refs[1])
  assert.deepEqual(stored.gates, h.refs.slice(2))
  assert.equal(stored.reviewed.headSha, HEAD, 'the head the run\'s gates answered about')
  const fromRun = [stored.contextSnapshot, stored.workerReport, ...stored.gates]
  for (const ref of fromRun) {
    assert.ok(
      h.refs.some(own => own.artifactId === ref.artifactId && own.hash === ref.hash),
      `${ref.artifactId} is one of the references the run produced`,
    )
  }
  assert.equal(
    fromRun.some(ref => ref.artifactId === stored.diff.artifactId),
    false,
    'the diff is not one of the run\'s artifacts: it is the deployment\'s own statement',
  )
  assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'], 'and the task was walked once')
})

test('a settle that names no references queues nothing, and the refusal is typed', async () => {
  const h = await harness({ stateDiff: true })
  await h.launch.launch(launchRequest())

  // The request a caller that carries nothing sends — absent, and explicitly empty.
  const bare = { taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, meta: meta('op-bare') }
  const absent = await h.review.afterSettle(bare)
  assert.equal(absent.ok, false)
  assert.equal(absent.error.code, 'CONTRACT_MISMATCH', 'the refusal is typed')
  assert.equal(absent.error.details.artifactRefs, null, 'and names that nothing was carried')
  assert.match(absent.error.message, /names no artifact references/)

  const empty = await h.review.afterSettle(settle(h, { artifactRefs: Object.freeze([]), meta: meta('op-empty') }))
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'CONTRACT_MISMATCH')
  assert.equal(empty.error.details.artifactRefs, 0, 'an empty set is "no references", and it is counted')

  assert.equal(h.witness.calls.length, 0, 'the seam was never asked')
  assert.deepEqual(h.graph.transitions, [], 'no hop was taken')
  assert.equal(reviewCount(h.store), 0, 'so no review exists')
  const records = h.review.entries()
  assert.equal(records.length, 2)
  for (const entry of records) {
    assert.equal(entry.outcome, 'refused')
    assert.equal(entry.code, 'CONTRACT_MISMATCH', 'the surface names the code an operator reads')
  }
  assert.deepEqual(h.review.stats().byCode, { CONTRACT_MISMATCH: 2 })
})

test('an invented reference is refused by the witness, and no review is queued', async () => {
  const h = await harness({ stateDiff: true })
  await h.launch.launch(launchRequest())

  // The mutation: a reference of the right name and the wrong hash.
  const invented = Object.freeze([{ artifactId: `context-snapshot-${ATTEMPT}`, hash: 'f'.repeat(64) }])
  const refused = await h.review.afterSettle(settle(h, { artifactRefs: invented }))
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE', 'the witness\'s own refusal travels as a typed failure')
  assert.equal(refused.error.details.refusal, 'ADAPTER_UNAVAILABLE')
  assert.match(refused.error.message, /ARTIFACT_NOT_STORED/)
  assert.equal(h.witness.calls[0].artifactRefs, invented, 'the invented set reached the witness unchanged')
  assert.equal(reviewCount(h.store), 0, 'nothing was queued')
  assert.deepEqual(h.graph.transitions, [], 'and the task was not walked into a state whose only exit is a review')
  assert.equal(h.review.entries().at(-1).code, 'ADAPTER_UNAVAILABLE')
})

test('the witness refuses when the run produced no diff, instead of inventing bytes', async () => {
  const h = await harness({ stateDiff: false })
  await h.launch.launch(launchRequest())

  const refused = await h.review.afterSettle(settle(h))
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
  assert.match(refused.error.message, /DIFF_NOT_PRODUCED/)
  assert.equal(h.witness.calls.length, 1, 'the witness was asked, and it refused')
  assert.equal(h.witness.calls[0].artifactRefs, h.refs, 'with the run\'s own references in hand')
  assert.equal(reviewCount(h.store), 0)
  assert.deepEqual(h.graph.transitions, [], 'the task is not moved for a review that cannot exist')
})

test('a repeat holds the same references and answers with the same review, walking nothing twice', async () => {
  const h = await harness({ stateDiff: true })
  await h.launch.launch(launchRequest())

  const first = unwrap(await h.review.afterSettle(settle(h)))
  const second = unwrap(await h.review.afterSettle(settle(h, { meta: meta('op-review-again') })))

  assert.equal(second.reviewId, first.reviewId, 'the repeat is the same review')
  assert.equal(h.witness.calls.length, 2, 'and it was assembled against the same references')
  assert.equal(h.witness.calls[1].artifactRefs, h.refs)
  assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'], 'the walk happened once')
  assert.equal(reviewCount(h.store), 1)
})

test('the references are not durable: a restart re-supplies them, and a caller that supplies none is refused', async () => {
  const h = await harness({ stateDiff: true })
  await h.launch.launch(launchRequest())
  const first = unwrap(await h.review.afterSettle(settle(h)))

  // What a restarted composition can read for this attempt: a row that names no
  // artifact at all. This is D6's boundary, asserted rather than assumed.
  const columns = h.store.transaction(tx => Object.keys(tx.get('SELECT * FROM attempt WHERE attempt_id = ?', ATTEMPT)))
  assert.deepEqual(
    columns.filter(column => /artifact|evidence|ref/.test(column)),
    [],
    'the durable attempt row carries no reference columns',
  )
  const written = h.store.transaction(tx => execution.readAttempt(tx, ATTEMPT))
  assert.equal(
    Object.values(written).some(value => typeof value === 'object' && value !== null && 'artifactId' in value),
    false,
    'and the record the store answers with holds no reference either',
  )

  // A restarted composition handed the same run's references answers the **same**
  // review: the queue's own idempotency covers the second process, so re-supplying
  // the references re-queues nothing.
  const restarted = createReviewLaunch({
    store: () => h.store,
    graph: h.graph.port,
    queue: () => h.queue,
    evidence: () => h.witness.port,
    clock: h.clock.port,
  })
  const again = unwrap(await restarted.afterSettle(settle(h, { meta: meta('op-after-restart') })))
  assert.equal(again.reviewId, first.reviewId, 'the same review, not a second one')
  assert.equal(reviewCount(h.store), 1)
  assert.deepEqual(h.graph.transitions, ['executing', 'awaiting-review'], 'and no hop is taken twice')

  // A restarted caller that re-supplies nothing gets the typed refusal, not a review
  // assembled from a reconstruction of durable state.
  const lost = await restarted.afterSettle({ taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, meta: meta('op-lost') })
  assert.equal(lost.ok, false)
  assert.equal(lost.error.code, 'CONTRACT_MISMATCH')
  assert.equal(reviewCount(h.store), 1)
})
