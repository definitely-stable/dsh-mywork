/**
 * The head window of an attempt: a settlement that committed while the head write
 * did not, and the recovery pass that finishes it (`R-80`; architecture §19, §49).
 *
 * `R-73` made the worker read the head once and write it *at the settlement*. That
 * closed the pin, and it left this window open on purpose: the settlement and the
 * head write are two transactions in two modules with only an `await` between them
 * (`worker.ts`, `settle`), so a process that stops in that gap leaves an attempt
 * that finished and a binding that still says it is running. The attempt row is
 * the authority — the task's slot is free, the report is written — and
 * `attempt_worktree.head_sha` stays `NULL` forever unless something reads the
 * attempt's own evidence and finishes the statement.
 *
 * What this suite holds, in the order it is proven:
 *
 * 1. **The witness is distinguishable from silence.** The `worker-report` body of a
 *    run that read a head carries `worktree.headShaRead`; the body of a run with no
 *    reader carries no such field. Without that difference "a head was read" and
 *    "nobody read one" are the same document, because the pin of a deployment
 *    without a reader is its base (`worker.ts`, `worktreeRefOf`).
 * 2. **The pass finishes the window, byte-for-byte.** A binding of a settled
 *    attempt with no head is written with the witnessed head **and** the
 *    settlement's own `settled_at` — never the pass's clock — so the repaired row
 *    is indistinguishable from the row the worker would have written in the
 *    moment. A second pass over it is a no-op.
 * 3. **Without a witness the pass writes nothing — and is not silent.** The
 *    binding stays `NULL` and is counted in `headsUnwitnessed` and named in
 *    `entries`. This is the negative control of the step and it lives here, on the
 *    pass: `tests/attempt-head-pin.test.mjs:739-759` keeps its own, sharper
 *    control of the *worker* (no reader, no head written), but that deployment
 *    mounts no reconciler at all, so it cannot redden a pass that writes on
 *    silence.
 * 4. **A head read while the attempt is still running is not a head to write
 *    down.** The population excludes a live attempt (`attempt.settled_at IS NULL`),
 *    which is `attempt-head-pin.test.mjs:796-798` read at the pass's own level: the
 *    window is opened by the *settlement*, not by the reading.
 * 5. **An unreadable witness is counted, not raised.** Evidence ages out of
 *    retention and a reader may not be able to answer; the pass then refuses to
 *    write and says so rather than failing the activation that also owes the
 *    revocations of §49.
 *
 * The last two tests are the other half of the same §19 seam, and they are the
 * measured failure of step 9's second cycle (`R-81г`): the row, not the port, is
 * what names an attempt's checkout.
 *
 * 6. **The run happens in the checkout the durable binding names.** A row copied
 *    onto a successor — what a review rejection leaves — is adopted whole, so the
 *    port is never asked for a second directory derived from the attempt id.
 * 7. **A binding cut from another base is a typed conflict**, not a silent choice
 *    of side, and the attempt is settled as failed rather than left holding the
 *    task's slot.
 *
 * The window is opened **in process**, with no crash child: the worker runs over the
 * real saga and the real store, and only the seam between the two transactions is
 * wrapped — the wrapper calls the real `settle` and then refuses the very next
 * transaction of the worker's store, which is the head write. The durable state
 * that leaves behind is exactly the state a process death in that gap leaves, and
 * the assertions are made against the database, not against the wrapper.
 *
 * Everything else is real where it matters: the real claim saga, the real worker,
 * the real gate port over a real Node process, the real Artifact Store, and the
 * real `settleAttemptWorktree`. No model is called anywhere — the runtime port is a
 * fake that answers with a session id — and no migration version is written here:
 * both are allocated (F-63, §15.3).
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { adapterTesting, core, evidence, execution, gateRunner, lease, planner, storage } from './lib/fixtures.mjs'

/** Repository root, for the one source module this suite reaches (the allocator). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The allocator is the composition layer's module, imported from its source the way
 * `tests/attempt-head-pin.test.mjs` reaches it: a version written in a test would be
 * the hand-typed number the allocator exists to remove (F-63, D08).
 */
const allocatorModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'migration-allocator.ts')).href
)

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-head-window-'

/** The workspace the attempt belongs to. */
const WORKSPACE = 'W-1'

/** A workspace this suite's attempts are never in, for the scope assertion. */
const OTHER_WORKSPACE = 'W-2'

/** The base the claim pins before the checkout exists: `admission.baseSha`. */
const BASE_SHA = 'a'.repeat(40)

/** The head of the attempt's checkout once its work committed. */
const HEAD_SHA = 'b'.repeat(40)

/** A commit neither the admission nor the binding was cut from, for the conflict. */
const OTHER_SHA = 'c'.repeat(40)

/**
 * The name the reviewed attempt's checkout carries in the E2E — the predecessor
 * whose directory a rejection's successor inherits. The spelling is the adapter's
 * (colons of the attempt id become underscores, and a colon would not be a legal
 * path character anyway); what matters is that the directory is one the port would
 * never name for *this* attempt.
 */
const REVIEWED_ATTEMPT = 'attempt-scheduler-claim_T-1_r1_Neo-1'

/** The clock the deployment starts at. */
const START_MS = 1_000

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
 * with the allocated version of the attempt↔worktree binding. The version comes
 * from the allocator over a first open, so the merged set is the gapless canonical
 * sequence the composition root registers.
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
  try {
    const allocator = allocatorModule.createMigrationAllocator(book, { now: () => clock.now() })
    worktreeVersion = allocator.allocate({ key: 'attempt-worktree' })
  } finally {
    book.close()
  }
  const migrations = storage.canonicalMigrations([base, [execution.createAttemptWorktreeMigration(worktreeVersion)]])
  const store = await storage.openStore({ path, migrations, clock: { now: () => clock.now() } })
  return { store, worktreeVersion }
}

/** A deterministic `TaskGraphPort` the real claim saga runs on. */
function graphFixture() {
  const tasks = new Map()
  const port = {
    capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
    get: async id => {
      const task = tasks.get(id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
      return Object.freeze({ ...task })
    },
    ready: async () => [],
    blocked: async () => [],
    claim: async command => {
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (task.assignee !== undefined && task.assignee !== command.claimant) {
        return Object.freeze({ won: false, holder: task.assignee })
      }
      task.assignee = command.claimant
      return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
    },
    transition: async command => {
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
  }
}

/**
 * A `WorktreePort` whose registration points at a directory that really exists.
 *
 * The registration carries six fields and **no head**, exactly as the real adapter
 * registers them: a fixture that pre-filled a head would hide the fact `R-73` is
 * about, and the head this suite writes is the one the worker's reader answered.
 */
function worktreeFixture(root) {
  const registrations = new Map()
  return {
    registrations,
    port: {
      prepare: async (request, callMeta) => {
        if (registrations.has(request.attemptId)) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: the worktree of "${request.attemptId}" is registered`, {
              details: { refusal: 'WORKTREE_ALREADY_REGISTERED', attemptId: request.attemptId },
            }),
            callMeta,
          )
        }
        const path = join(root, 'worktrees', request.attemptId)
        mkdirSync(path, { recursive: true })
        const registration = Object.freeze({
          attemptId: request.attemptId,
          workspaceId: request.workspaceId,
          taskId: request.taskId,
          path,
          branch: `mywork/${request.taskId}-${request.attemptId}`,
          baseSha: request.baseSha,
        })
        registrations.set(request.attemptId, registration)
        return core.ok(registration, callMeta)
      },
      resolve: async (attemptId, callMeta) => {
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
      cleanup: async (attemptId, callMeta) => core.ok(Object.freeze({ outcome: 'kept-orphan' }), callMeta),
      list: async (workspaceId, callMeta) => core.ok(Object.freeze([...registrations.values()]), callMeta),
    },
  }
}

/**
 * The `GitPort` the claim saga pins the base with: it answers the base and refuses
 * everything else, so a head can only enter this suite through the worker's own
 * reader.
 */
function claimGitFixture() {
  return {
    port: {
      async resolveHead(_cwd, callMeta) {
        return core.ok(BASE_SHA, callMeta)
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

/** An `AttemptContextPort` fake: one deterministic snapshot per attempt. */
function contextFixture() {
  return {
    port: {
      materialize: async (request, callMeta) =>
        core.ok(
          Object.freeze({
            revision: 1,
            attemptId: request.attemptId,
            taskId: request.taskId,
            workspaceId: request.workspaceId,
            createdAt: START_MS,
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
}

/** An `AttemptRunPort` fake: one completed session per run, and a status answer. */
function runtimeFixture() {
  const sessions = new Map()
  let sequence = 0
  return {
    port: {
      run: async (request, callMeta) => {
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
        return core.ok(Object.freeze({ runId, running: false, ...(sessionId === undefined ? {} : { sessionId }) }), callMeta)
      },
    },
  }
}

/** A gate spec that runs one Node script under a bound, with no shell anywhere. */
function nodeGate(id, script) {
  return { id, command: NODE, args: ['-e', script], timeoutMs: 15_000 }
}

/** The gate set of a green policy: one real process, so the verdicts are real. */
function greenPolicy() {
  return { workspaceId: WORKSPACE, gates: [nodeGate('unit', 'process.exit(0)')] }
}

/**
 * The worker's store seam, armed to refuse **exactly one** transaction.
 *
 * The refused transaction is not run and answers `false` — the value
 * `settleAttemptWorktree` answers when it wrote nothing — so the worker continues
 * exactly as it would have if the head write had never been reached. Every other
 * call is forwarded to the real store with the real `this`, so the store's own
 * transaction discipline (no nesting, synchronous body) is the real one.
 */
function workerStoreWithWindow(store, state) {
  return new Proxy(store, {
    get(target, property) {
      if (property === 'transaction') {
        return body => {
          if (state.denyNext) {
            state.denyNext = false
            state.denied += 1
            return false
          }
          return target.transaction(body)
        }
      }
      const value = target[property]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * The worker's saga seam, wrapped so the head window can be opened in process.
 *
 * `window`: the real settlement commits, and the wrapper then arms the store seam —
 * the next transaction of the worker's store is the head write, and it is refused.
 * `never-settles`: the settlement never commits, which leaves the head read on an
 * attempt that is still live; nothing durable moves at all.
 *
 * Every other method is the saga's own, because the worker's contract is the saga's
 * contract and a seam that answered differently would test the seam.
 */
function seamSaga(saga, state) {
  return Object.freeze({
    claim: async (...args) => {
      const claimed = await saga.claim(...args)
      // The one hook the durable-binding case needs: the claim has committed the
      // attempt, its row and its checkout, and the launch has not started yet — the
      // same instant at which a review rejection leaves a successor whose row names
      // the *reviewed* attempt's checkout.
      if (state.afterClaim !== undefined && claimed.ok && claimed.value.attemptId !== undefined) {
        await state.afterClaim(claimed.value.attemptId)
      }
      return claimed
    },
    settle: async command => {
      if (state.mode === 'never-settles') throw new Error('the settlement never committed')
      const result = await saga.settle(command)
      if (state.mode === 'window') state.denyNext = true
      return result
    },
    revoke: (...args) => saga.revoke(...args),
    recover: (...args) => saga.recover(...args),
    openIntents: (...args) => saga.openIntents(...args),
    liveAttempts: (...args) => saga.liveAttempts(...args),
  })
}

/**
 * One deployment, with the head window opened as `mode` says.
 * @param options - the reader to mount and the mode of the seam.
 */
async function deployment(options = {}) {
  const clock = new adapterTesting.FakeClock(START_MS)
  const { store } = await openDatabase(clock)
  const graph = graphFixture().addTask('T-1')
  const worktrees = worktreeFixture(tempDir())
  const saga = execution.createClaimSaga({
    store,
    graph: graph.port,
    clock,
    worktrees: worktrees.port,
    repository: 'C:\\ws',
    git: claimGitFixture().port,
  })
  const state = { mode: options.mode ?? 'window', denyNext: false, denied: 0, afterClaim: options.afterClaim }
  const artifacts = evidence.createArtifactStore(store, { now: () => clock.now() })
  const sink = gateRunner.createArtifactGateSink(artifacts)
  const port = gateRunner.createAttemptGatePort({
    policies: gateRunner.defineGatePolicySource([greenPolicy()]),
    clock,
    artifacts: sink,
  })
  // Wrapped only to record the checkout the gates were asked about: that is the
  // directory the attempt's work was verified in, and the durable-binding case
  // asserts it is the row's.
  const gateRequests = []
  const gates = {
    run: (request, callMeta) => {
      gateRequests.push(request)
      return port.run(request, callMeta)
    },
  }
  const worker = execution.createWorker({
    store: workerStoreWithWindow(store, state),
    saga: seamSaga(saga, state),
    worktrees: worktrees.port,
    context: contextFixture().port,
    runtime: runtimeFixture().port,
    gates,
    evidence: artifacts,
    clock,
    // Mounted only when the test asks for it, exactly as `app.ts` mounts an
    // optional seam: absent means no head is read and no witness exists.
    ...(options.readHead === undefined ? {} : { readHead: options.readHead }),
  })
  return { clock, store, saga, state, worktrees, artifacts, gateRequests, worker }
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

/** The binding row of one attempt, or `undefined` when this deployment keeps none. */
function binding(store, attemptId) {
  return store.transaction(tx => execution.readAttemptWorktree(tx, attemptId))
}

/** The durable attempt row's settlement stamp, as SQLite states it. */
function settledAtOf(store, attemptId) {
  return store.transaction(tx => tx.get('SELECT state, settled_at FROM attempt WHERE attempt_id = ?', attemptId))
}

/** How many bindings are still waiting for a head, straight from the table. */
function unsettledCount(store) {
  return Number(
    store.transaction(tx =>
      tx.get('SELECT COUNT(*) AS n FROM attempt_worktree WHERE head_sha IS NULL AND settled_at IS NULL'),
    ).n,
  )
}

/** The body of one stored artifact, decoded, or `undefined` when it is not there. */
function artifactBody(store, artifactId) {
  return store.transaction(tx => {
    const row = tx.get('SELECT artifact_id, hash FROM artifacts WHERE artifact_id = ?', artifactId)
    if (row === undefined) return undefined
    const bytes = evidence.getArtifact(tx, { artifactId: row.artifact_id, hash: row.hash }).bytes
    return JSON.parse(new TextDecoder().decode(bytes))
  })
}

/** The `worker-report` body of one attempt. */
function reportBody(store, attemptId) {
  return artifactBody(store, `${execution.WORKER_REPORT_ARTIFACT_PREFIX}${attemptId}`)
}

/** Whether a value is a git object name, as the layer reads one. */
function isHead(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

/**
 * The witness reader the composition mounts (`R-80`), in the two forms the design
 * admits.
 *
 * **The report body first.** `worker-report-<attemptId>` is written *before* the
 * settlement, so it survives exactly the window this pass repairs, and its
 * `worktree.headShaRead` field is present exactly when a reader answered.
 *
 * **Then the gate results.** They are written before the settlement too, and they
 * are pinned to the head the gates answered about — but a pin equal to the
 * binding's base is **not** a witness: that is precisely what a deployment without
 * a head reader writes, and reading it as a witness would heal the negative control
 * of `R-73` (`tests/attempt-head-pin.test.mjs:739-759`) into a base it never read.
 * A gate result speaks only when it names a head the attempt's durable base is not.
 *
 * A reader that cannot read (a missing artifact, a store that refuses) throws, and
 * that is deliberate here: the pass absorbs it per binding and counts it, which is
 * the behaviour test 5 pins.
 */
function witnessReader(store) {
  return async attemptId => {
    const body = reportBody(store, attemptId)
    const field = body?.worktree?.headShaRead
    if (isHead(field)) return field
    const recorded = execution.readGateResults(store, attemptId)
    if (!recorded.ok) throw new Error(`the gate results of "${attemptId}" could not be read: ${recorded.error.message}`)
    const durable = binding(store, attemptId)
    if (durable === undefined) return undefined
    for (const result of recorded.value) {
      if (result.headSha !== durable.baseSha && isHead(result.headSha)) return result.headSha
    }
    return undefined
  }
}

/** A saga that states what this step's tests need it to state: nothing is live and no saga is open. */
const IDLE_SAGA = Object.freeze({
  openIntents: () => [],
  liveAttempts: () => [],
  revoke: async () => {
    throw new Error('no attempt is live in this fixture')
  },
  recover: async () => {
    throw new Error('no saga is open in this fixture')
  },
  settle: async () => {
    throw new Error('no attempt is live in this fixture')
  },
})

/**
 * One pass over the fixture's workspace.
 * @param store - the store the pass writes through, as the composition resolves it.
 * @param clock - the pass's clock; the tests advance it to prove the stamp is not its own.
 * @param options - saga, reader, and scope.
 */
function passFor(store, clock, options = {}) {
  return execution.createReconciler({
    saga: options.saga ?? IDLE_SAGA,
    clock,
    workspaceId: options.workspaceId ?? WORKSPACE,
    decidedBy: 'reconciler',
    store: () => store,
    ...(options.heads === undefined ? {} : { heads: options.heads }),
  })
}

/** `kind:action:why` — the stable triple the assertions below key off. */
function tags(outcome) {
  return outcome.entries.map(entry => `${entry.kind}:${entry.action}:${entry.why}`)
}

test('a settled attempt whose head write never happened is finished by the next pass', async () => {
  const h = await deployment({ readHead: async () => HEAD_SHA })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    assert.equal(report.outcome, 'completed')
    const attemptId = report.attemptId
    assert.equal(h.state.denied, 1, 'the seam refused exactly the head write, and the settlement itself committed')

    // The window, as the database states it: the attempt finished, and its binding
    // still says it is running. This is what a process death between the two
    // transactions leaves behind.
    const attempt = settledAtOf(h.store, attemptId)
    assert.equal(attempt.state, 'completed')
    assert.notEqual(attempt.settled_at, null)
    const opened = binding(h.store, attemptId)
    assert.equal(opened.headSha, undefined, 'the head write is the transaction the seam refused')
    assert.equal(opened.settledAt, undefined)
    assert.equal(unsettledCount(h.store), 1)

    // The witness: the report was written before the settlement, so it names the
    // head this attempt read — and it is the pin of the verdicts as well.
    const body = reportBody(h.store, attemptId)
    assert.equal(body.worktree.headShaRead, HEAD_SHA, 'the reading is its own field of the report body')
    assert.equal(body.worktree.headSha, HEAD_SHA)

    // The pass runs on a later clock, so a stamp taken from it would be visible.
    h.clock.advance(500_000)
    const outcome = await passFor(h.store, h.clock, { saga: h.saga, heads: witnessReader(h.store) }).reconcile()
    assert.equal(outcome.headsHealed, 1, 'the witnessed binding is the one thing this pass had to finish')
    assert.equal(outcome.headsUnwitnessed, 0)
    assert.equal(outcome.leases, 0)
    assert.ok(tags(outcome).includes('attempt:recovered:head-restored'), tags(outcome).join(', '))

    const healed = binding(h.store, attemptId)
    assert.equal(healed.headSha, HEAD_SHA)
    assert.equal(
      healed.settledAt,
      attempt.settled_at,
      'the stamp is the settlement\'s own reading, never the pass\'s clock — byte-for-byte the row the worker would have written',
    )
    assert.notEqual(healed.settledAt, h.clock.now())
    assert.equal(unsettledCount(h.store), 0)

    // The statement is its own guard: a second pass finds an empty population, and
    // nothing about the row moves.
    const second = await passFor(h.store, h.clock, { saga: h.saga, heads: witnessReader(h.store) }).reconcile()
    assert.equal(second.headsHealed, 0)
    assert.equal(second.headsUnwitnessed, 0)
    assert.deepEqual(tags(second), [], 'the repaired binding is not considered a second time')
    assert.equal(binding(h.store, attemptId).headSha, HEAD_SHA)
    assert.equal(binding(h.store, attemptId).settledAt, attempt.settled_at)

    // The pass is scoped to its workspace: the same state, a pass that is not about
    // it, and nothing moves. The binding is put back into the window to say it.
    h.store.transaction(tx =>
      tx.run('UPDATE attempt_worktree SET head_sha = NULL, settled_at = NULL WHERE attempt_id = ?', attemptId),
    )
    const elsewhere = await passFor(h.store, h.clock, {
      saga: h.saga,
      heads: witnessReader(h.store),
      workspaceId: OTHER_WORKSPACE,
    }).reconcile()
    assert.equal(elsewhere.headsHealed, 0, 'a pass about another workspace may not repair this binding')
    assert.equal(elsewhere.headsUnwitnessed, 0, 'and it may not report it as unwitnessed either: it never looked')
    assert.equal(binding(h.store, attemptId).headSha, undefined)
  } finally {
    h.store.close()
  }
})

test('without a witness the pass writes nothing and counts the binding as unwitnessed', async () => {
  // `plain`: no seam is armed, because this deployment has no head write to refuse.
  // The window here is opened by the missing reader, not by a death in the gap.
  const h = await deployment({ mode: 'plain' })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    const attemptId = report.attemptId
    assert.equal(h.state.denied, 0, 'with no reader there is no head to write, so nothing had to be refused')

    // The same durable shape as the test above, reached without a seam: the
    // deployment read no head, so the worker wrote none. This is the state
    // `tests/attempt-head-pin.test.mjs:739-759` pins for the worker, here handed to
    // the pass.
    const attempt = settledAtOf(h.store, attemptId)
    assert.equal(attempt.state, 'completed')
    assert.notEqual(attempt.settled_at, null)
    assert.equal(binding(h.store, attemptId).headSha, undefined)
    assert.equal(binding(h.store, attemptId).settledAt, undefined)
    assert.equal(unsettledCount(h.store), 1)

    // Silence, made distinguishable: the pin is the base and there is no reading.
    const body = reportBody(h.store, attemptId)
    assert.equal(body.worktree.headSha, BASE_SHA, 'without a reader the pin is the registration, exactly as before R-73')
    assert.equal('headShaRead' in body.worktree, false, 'a head nobody read is not a head in the report either')

    // ... and the gate results are silent too: they are pinned to the base, which is
    // what a deployment with no reader writes, so they are not a witness.
    const recorded = unwrap(execution.readGateResults(h.store, attemptId))
    assert.ok(recorded.length > 0, 'the gates ran and recorded verdicts')
    for (const result of recorded) assert.equal(result.headSha, BASE_SHA)

    // The negative control of the step, on the step: the pass looks, must not write,
    // and must not be silent about it.
    const outcome = await passFor(h.store, h.clock, { saga: h.saga, heads: witnessReader(h.store) }).reconcile()
    assert.equal(outcome.headsHealed, 0, 'no witness says a head was read, so no head may be written')
    assert.equal(outcome.headsUnwitnessed, 1, 'and the pass may not be silent about the binding it left alone')
    assert.deepEqual(tags(outcome), ['attempt:skipped:head-unwitnessed'])
    assert.equal(binding(h.store, attemptId).headSha, undefined)
    assert.equal(binding(h.store, attemptId).settledAt, undefined, 'settled_at is not invented either')
    assert.equal(unsettledCount(h.store), 1)

    // The same state with no reader mounted at all: absence is counted, not hidden.
    const without = await passFor(h.store, h.clock, { saga: h.saga }).reconcile()
    assert.equal(without.headsHealed, 0)
    assert.equal(without.headsUnwitnessed, 1)
    assert.deepEqual(tags(without), ['attempt:skipped:head-unwitnessed'])
    assert.equal(binding(h.store, attemptId).headSha, undefined)
  } finally {
    h.store.close()
  }
})

test('a head read while the attempt is still running is not a head to write down', async () => {
  // The settlement never commits: the attempt stays live and holds its task's slot,
  // and the only durable trace of the reading is the report the worker wrote before
  // it tried to settle. `attempt-head-pin.test.mjs:796-798` states this for the
  // worker; this is the same fact at the pass's own level — the window is opened by
  // the settlement, not by the reading.
  const h = await deployment({ readHead: async () => HEAD_SHA, mode: 'never-settles' })
  try {
    const refused = await h.worker.runAttempt(admission())
    assert.equal(refused.ok, false, 'a settlement that never committed is not a completed attempt')
    const attemptId = 'attempt-op-1'

    const attempt = settledAtOf(h.store, attemptId)
    assert.equal(attempt.settled_at, null, 'the attempt is live: nothing settled it')
    assert.equal(binding(h.store, attemptId).headSha, undefined)
    assert.equal(binding(h.store, attemptId).settledAt, undefined)
    assert.equal(unsettledCount(h.store), 1, 'the binding is unsettled, and looks exactly like a repairable window')

    // The witness exists — and it is not enough, because the attempt has not ended.
    const body = reportBody(h.store, attemptId)
    assert.equal(body.worktree.headShaRead, HEAD_SHA, 'the head was read, and the report says so')

    const outcome = await passFor(h.store, h.clock, { heads: witnessReader(h.store) }).reconcile()
    assert.equal(outcome.headsHealed, 0, 'a live attempt is not in the population')
    assert.equal(outcome.headsUnwitnessed, 0, 'and it is not counted as unwitnessed either: it was never considered')
    assert.deepEqual(tags(outcome), [])
    assert.equal(binding(h.store, attemptId).headSha, undefined)
    assert.equal(binding(h.store, attemptId).settledAt, undefined)
    assert.equal(unsettledCount(h.store), 1)
  } finally {
    h.store.close()
  }
})

test('an unreadable witness is counted, not raised, and a malformed one is no witness', async () => {
  const h = await deployment({ readHead: async () => HEAD_SHA })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    const attemptId = report.attemptId
    assert.equal(h.state.denied, 1)

    // The artifact store can throw (`getArtifact` refuses an artifact that is not
    // there), and this pass also owes the revocations of §49: an evidence read that
    // fails must not take the whole activation down with it.
    const thrown = await passFor(h.store, h.clock, {
      saga: h.saga,
      heads: async () => {
        throw new Error('the report artifact is gone')
      },
    }).reconcile()
    assert.equal(thrown.headsHealed, 0)
    assert.equal(thrown.headsUnwitnessed, 1)
    assert.deepEqual(tags(thrown), ['attempt:skipped:head-witness-unreadable'])
    assert.equal(binding(h.store, attemptId).headSha, undefined, 'a witness nobody could read is not a witness')

    // A reader that answers something which is not a git object name is the same
    // answer, for the same reason: the pass writes only what it can prove is a head.
    const malformed = await passFor(h.store, h.clock, { saga: h.saga, heads: async () => 'HEAD' }).reconcile()
    assert.equal(malformed.headsHealed, 0)
    assert.equal(malformed.headsUnwitnessed, 1)
    assert.equal(binding(h.store, attemptId).headSha, undefined)

    // And the binding was repairable all along: the real reader finishes it.
    const healed = await passFor(h.store, h.clock, { saga: h.saga, heads: witnessReader(h.store) }).reconcile()
    assert.equal(healed.headsHealed, 1)
    assert.equal(binding(h.store, attemptId).headSha, HEAD_SHA)
  } finally {
    h.store.close()
  }
})

test('without a store the pass observes no bindings, and says so by counting nothing', async () => {
  const h = await deployment({ readHead: async () => HEAD_SHA })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    const attemptId = report.attemptId

    // A pass composed without the store seam is the pre-R-80 pass: it has no
    // population to look at, so it counts nothing rather than claiming a repair it
    // did not make. The composition that mounts no store is what this pins — the
    // step itself is exercised by the tests above.
    const storeless = execution.createReconciler({
      saga: IDLE_SAGA,
      clock: h.clock,
      workspaceId: WORKSPACE,
      decidedBy: 'reconciler',
      heads: witnessReader(h.store),
    })
    const outcome = await storeless.reconcile()
    assert.equal(outcome.headsHealed, 0)
    assert.equal(outcome.headsUnwitnessed, 0)
    assert.deepEqual(tags(outcome), [])
    assert.equal(binding(h.store, attemptId).headSha, undefined, 'nothing was written by a pass that cannot read the population')
    assert.equal(unsettledCount(h.store), 1)

    // The same pass with the store mounted repairs it, so the difference above is
    // the missing seam and not an unreachable population.
    const withStore = await passFor(h.store, h.clock, { heads: witnessReader(h.store) }).reconcile()
    assert.equal(withStore.headsHealed, 1)
    assert.equal(binding(h.store, attemptId).headSha, HEAD_SHA)
  } finally {
    h.store.close()
  }
})

test('the run happens in the checkout the durable binding names, not one derived from the attempt id', async () => {
  // The measured failure of step 9's second cycle, reproduced in process. The
  // successor of a review rejection carries a **copy** of the reviewed attempt's
  // binding (`review-queue.ts`), and nothing seeds the deployment's in-process
  // worktree registry for its id — `adapter.ts` composes an empty one and
  // `createWorktreeRegistry(initial)` is never given the durable rows. Under
  // `R-81г` the worker adopts the row, so the run lands in the reviewed checkout; a
  // worker that asked `prepare` again would let the port name a second directory
  // from the attempt id, which is the §19 "two truths about one attempt" the schema
  // exists to forbid.
  const reviewed = join(tempDir(), 'worktrees', REVIEWED_ATTEMPT)
  /** The deployment under test; the claim hook reads it once it exists. */
  let h
  h = await deployment({
    // `plain`: this case is about the directory the run lands in, so the settlement
    // and its head write both go through — no window is opened here.
    mode: 'plain',
    readHead: async () => HEAD_SHA,
    afterClaim: async attemptId => {
      // What the queue's copy amounts to at this seam: the row names the reviewed
      // attempt's directory (which exists, as a real copy would), and the registry
      // holds no registration for this attempt at all — so `prepare` would mint one.
      mkdirSync(reviewed, { recursive: true })
      h.store.transaction(tx =>
        tx.run('UPDATE attempt_worktree SET path = ? WHERE attempt_id = ?', reviewed, attemptId),
      )
      h.worktrees.registrations.delete(attemptId)
    },
  })
  try {
    const report = unwrap(await h.worker.runAttempt(admission()))
    assert.equal(report.outcome, 'completed')
    const attemptId = report.attemptId

    // The property the criterion asks for, on the directory itself: the run, the
    // gates, and the durable head are all the row's.
    assert.equal(report.worktree.path, reviewed, 'the run happens in the checkout the durable binding names')
    assert.equal(h.gateRequests.length, 1)
    assert.equal(h.gateRequests[0].cwd, reviewed, 'the work was verified in that checkout, not in another one')
    assert.equal(binding(h.store, attemptId).path, reviewed)
    assert.equal(binding(h.store, attemptId).headSha, HEAD_SHA)

    // And the port was never asked: the fixture registers the attempt when
    // `prepare` answers, so a registration here would mean a second checkout had
    // been cut for an attempt that already owned one.
    assert.equal(
      h.worktrees.registrations.has(attemptId),
      false,
      'the worker adopts the durable row and never asks the port for a second checkout',
    )
  } finally {
    h.store.close()
  }
})

test('a binding cut from another base is a typed conflict, not a silent choice', async () => {
  // The other half of the adoption: the row is the authority, so an admission that
  // pins a different base describes a different attempt. Neither side may win
  // silently — the run is refused, the refusal names both SHAs, and the attempt is
  // settled as failed rather than left holding the task's slot.
  let h
  h = await deployment({
    readHead: async () => HEAD_SHA,
    afterClaim: async attemptId => {
      h.store.transaction(tx =>
        tx.run('UPDATE attempt_worktree SET base_sha = ? WHERE attempt_id = ?', OTHER_SHA, attemptId),
      )
      // Nothing is registered for this attempt any more: the claim's registration is
      // what a restart (or a successor whose row was copied) does not have, so a
      // registration after the run would mean the worker had cut a second checkout.
      h.worktrees.registrations.delete(attemptId)
    },
  })
  try {
    const refused = await h.worker.runAttempt(admission())
    assert.equal(refused.ok, false, 'a binding from another base is not a checkout to work in')
    assert.equal(refused.error.code, 'TASK_CONFLICT', 'the refusal is typed in the worker\'s own vocabulary')
    assert.equal(refused.error.details.code, 'conflict', 'and it carries the layer\'s conflict code with it')
    assert.equal(refused.error.details.reason, 'worktree-base-mismatch')
    assert.equal(refused.error.details.recorded, OTHER_SHA)
    assert.equal(refused.error.details.admission, BASE_SHA)
    assert.match(refused.error.message, new RegExp(OTHER_SHA))

    const attemptId = 'attempt-op-1'
    assert.equal(settledAtOf(h.store, attemptId).state, 'failed', 'the attempt is settled, not left live')
    assert.notEqual(settledAtOf(h.store, attemptId).settled_at, null)
    assert.equal(binding(h.store, attemptId).headSha, undefined, 'nothing was written to a binding that was refused')
    assert.equal(h.worktrees.registrations.has(attemptId), false, 'and no second checkout was cut for it')
  } finally {
    h.store.close()
  }
})
