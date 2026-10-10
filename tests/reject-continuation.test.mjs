/**
 * The continuation of a rejected review, at its own level (`R-81`; architecture §9,
 * §18.3, `E-24`).
 *
 * The property this suite exists for is a *redirect*: a task that holds a registered
 * successor must be taken over by the continuation, and the routing must never be
 * asked to claim it — because §9's claim would find the successor **live**, supersede
 * it as `stale`, and mint an attempt of its own. One rejection, two attempts, and the
 * checkout §19 bound to the successor abandoned (`F12` of the design). So the suite
 * drives the sink the way `app.ts` mounts it, with a claim recorder beside it: the
 * recorder staying empty is the assertion that no second attempt is minted.
 *
 * Everything is a port double and nothing here opens a database, a worktree, or a
 * session. Three of the doubles are worth naming, because they carry the evidence:
 *
 * - **The store double models exactly the statements the module may issue** and
 *   refuses any other, so a module that stopped asking the durable question — "the
 *   live attempt of this task" (`settled_at IS NULL`), "the worktree row of this
 *   attempt" — fails here with the statement it asked instead. The three read shapes
 *   it models are the ones `readAttempt`/`readLiveAttempt`/`readAttemptWorktree`
 *   build (`execution/src/store.ts:389-398`, `worktree-store.ts:144-147`).
 * - **The shared journal records every port verb in order**, so the boundary the
 *   continuation still owns is asserted as a sequence: the launch is asked for the
 *   registered attempt, the review follows the run, and **no graph verb of the
 *   continuation's own appears at all** — the projection `ready → assigned` and the
 *   attempt binding belong to §9's saga, which the worker's own claim drives. The
 *   stage-4 end-to-end gate is why: a continuation that projected first lost the
 *   saga's `intent.baseRevision` guard and refused `TASK_CONFLICT`, leaving the
 *   successor `created` and the second review unrequested.
 * - **The launch double is the real `createAttemptLaunch`** whose worker double
 *   captures the admission, so the admission under assertion is the product of
 *   production code. That is what makes the two mutations of this slot observable:
 *
 *   - `M-C`: remove the `kind !== 'worker'` guard → case (б) reddens (a review
 *     decision is intercepted, which step 4's criterion 7 forbids);
 *   - `M-D`: build the admission with a new operation key instead of the attempt's
 *     own → case (в) reddens on the shape of the admission, and the run would settle
 *     under a key no claim saga names.
 *
 * What this suite deliberately does **not** claim: that a real SQLite database
 * answers those three reads (the doubles model them), and that the review queue
 * writes the successor the way this module recognizes it — that half is
 * `tests/review-reject-continuation.test.mjs`, on the queue's side, and the two are
 * pinned together by the literal `review-reject:` this suite names as well.
 */

import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

// The module is reached through the package bundle, and `tsdown` bundles only what
// `src/index.ts` reaches: until the barrel exports the factory, the module is not in
// `lib/index.js` at all. That export is the composition root's edit, not this slot's,
// so the failure says whose it is instead of surfacing as a `TypeError` per test.
if (typeof controller.createRejectContinuation !== 'function') {
  throw new Error(
    'packages/controller/lib/index.js does not carry createRejectContinuation: export it from '
    + 'packages/controller/src/index.ts (the Lead owns that barrel) and rebuild the controller.',
  )
}

/** A clock that never answers twice the same way, so every record's `at` is distinct. */
function clock() {
  let at = 1_000
  return { now: () => (at += 1) }
}

/** The operation key the review queue writes on the attempt a reject registers. */
const REJECT_OPERATION = 'review-reject:R-1'

/** The workspace this suite's tasks and attempts live in. */
const WORKSPACE = 'W-1'

/** The base commit the successor's checkout was cut from. */
const BASE_SHA = 'a'.repeat(40)

/**
 * One `attempt` row as SQLite returns it (`execution/src/schema.ts`, `toAttempt`).
 *
 * Everything the module can branch on is here, and the two defaults that matter are
 * the ones a superseded attempt would change: a live attempt (`settled_at: null`)
 * that a reject registered (`operation_id`).
 */
function attemptRow(overrides = {}) {
  return {
    attempt_id: 'A-1',
    task_id: 'T-1',
    workspace_id: WORKSPACE,
    agent_id: 'Neo-1',
    state: 'claimed',
    revision: 1,
    fence: 1,
    controller_epoch: 3,
    lease_expires_at: 999_999,
    operation_id: REJECT_OPERATION,
    created_at: 900,
    settled_at: null,
    ...overrides,
  }
}

/** One `attempt_worktree` row as SQLite returns it (`toRecord`). */
function worktreeRow(overrides = {}) {
  return {
    attempt_id: 'A-1',
    path: 'C:/work/A-1',
    branch: 'mywork/T-1-A-1',
    base_sha: BASE_SHA,
    head_sha: null,
    created_at: 900,
    settled_at: null,
    ...overrides,
  }
}

/** A task as the graph answers it; `revision` is what the projection is guarded by. */
function taskFixture(overrides = {}) {
  return {
    id: 'T-1',
    workspaceId: WORKSPACE,
    title: 'the task',
    description: 'its description',
    state: 'ready',
    revision: 7,
    dependsOn: [],
    ...overrides,
  }
}

/**
 * A store double that models the three statements this pipeline may issue.
 *
 * Anything else is refused loudly: the point of the double is that the *question* the
 * module asks is part of the assertion, not a detail of the fixture.
 */
function storeFixture({ attempts = [], worktrees = [] } = {}) {
  const statements = []
  const executor = {
    get(sql, ...params) {
      const text = String(sql).replace(/\s+/g, ' ').trim()
      statements.push(text)
      if (text === 'SELECT * FROM attempt WHERE task_id = ? AND settled_at IS NULL') {
        return attempts.find(row => row.task_id === params[0] && row.settled_at === null)
      }
      if (text === 'SELECT * FROM attempt WHERE attempt_id = ?') {
        return attempts.find(row => row.attempt_id === params[0])
      }
      if (text === 'SELECT * FROM attempt_worktree WHERE attempt_id = ?') {
        return worktrees.find(row => row.attempt_id === params[0])
      }
      throw new Error(`the store double does not model this statement: ${text}`)
    },
  }
  return {
    statements,
    handle: {
      transaction(body) {
        return body(executor)
      },
    },
  }
}

/**
 * A declared identity the launch surface can resolve.
 *
 * The revisions are distinguishable on purpose: the continuation must freeze the
 * revisions of the **attempt's** identity, and a fixture whose identities shared them
 * would hide a launch that picked the wrong one.
 */
function agentFixture(overrides = {}) {
  return {
    identity: { id: 'Neo-1' },
    role: { id: 'worker', contractRevision: 11, strategyRevision: 12 },
    blueprint: { id: 'BP-1', revision: 13, preset: 'mywork-worker', roleId: 'worker' },
    ...overrides,
  }
}

/** The identity a decision names, deliberately *not* the one the attempt records. */
function decisionAgent() {
  return agentFixture({
    identity: { id: 'Trinity-1' },
    role: { id: 'reviewer', contractRevision: 91, strategyRevision: 92 },
    blueprint: { id: 'BP-2', revision: 93, preset: 'mywork-reviewer', roleId: 'reviewer' },
  })
}

/**
 * A graph double that records the verbs in the order they are called.
 *
 * It exists to be *silent*: the continuation performs no graph verb of its own, so the
 * journal and the two command lists must stay empty, while the launch that runs under
 * the continuation reads what it needs. `claim` refuses loudly, because a continuation
 * that reached §9's saga directly would be the second attempt this module exists to
 * prevent.
 */
function graphFixture({ task = taskFixture(), journal = [] } = {}) {
  const commands = { transition: [], bind: [] }
  let current = { ...task }
  const port = {
    async get(id) {
      journal.push(`get:${id}`)
      return Object.freeze({ ...current })
    },
    async transition(command) {
      journal.push(`transition:${command.id}->${command.to}`)
      commands.transition.push(command)
      current = { ...current, state: command.to, revision: current.revision + 1 }
      return Object.freeze({ ...current })
    },
    async claim(command) {
      throw new Error(`the continuation must not claim through the saga: ${command.taskId}`)
    },
    async bindAttempt(command) {
      journal.push(`bind:${command.id}:${command.attemptId}`)
      commands.bind.push(command)
      return Object.freeze({ ...current })
    },
  }
  return { port, journal, commands, task: () => current }
}

/** A worker double: it records the admission, journals the run, and answers one report. */
function workerFixture({ journal = [], overrides = {} } = {}) {
  const admissions = []
  return {
    admissions,
    worker: {
      async runAttempt(admission) {
        admissions.push(admission)
        journal.push(`resume:${admission.attemptId}`)
        return {
          ok: true,
          value: {
            operationId: admission.meta.operationId,
            taskId: admission.taskId,
            attemptId: admission.attemptId,
            runId: `run-${admission.attemptId}`,
            outcome: 'completed',
            attemptState: 'completed',
            frozen: admission.frozen,
            artifactRefs: [{ artifactId: 'gate-result-1', hash: 'b'.repeat(64) }],
            reused: false,
            ...overrides,
          },
        }
      },
    },
  }
}

/**
 * The real launch surface over doubles.
 *
 * `resume` is the production verb: the admission it composes is the one the worker
 * would receive, which is why the mutations of this slot are observable here and not
 * through a hand-written admission.
 */
function launchHarness({
  attempts = [attemptRow()],
  worktrees = [worktreeRow()],
  agents = [agentFixture(), decisionAgent()],
  graph,
  admitting = () => true,
  journal = [],
  worker,
} = {}) {
  const store = storeFixture({ attempts, worktrees })
  const ran = workerFixture({ journal })
  const launch = controller.createAttemptLaunch({
    worker: () => worker ?? ran.worker,
    store: () => store.handle,
    graph: graph ?? graphFixture().port,
    agents: async () => agents,
    admitting,
    bindings: () => undefined,
    leaseMs: 60_000,
    clock: clock(),
  })
  return { launch, admissions: ran.admissions, store }
}

/** A narrow `AttemptLaunch` double: the continuation may call `resume` and nothing else. */
function launchPortDouble(answer) {
  const calls = []
  return {
    calls,
    port: {
      async resume(request) {
        calls.push(request)
        return typeof answer === 'function' ? answer(request) : answer
      },
    },
  }
}

/** A review-path double that journals and records the settles it is asked for. */
function reviewFixture({ journal = [], answer = { ok: true, value: { reviewId: 'R-2' } } } = {}) {
  const calls = []
  return {
    calls,
    port: {
      async afterSettle(request) {
        calls.push(request)
        journal.push(`afterSettle:${request.taskId}:${request.attemptId}`)
        return typeof answer === 'function' ? answer(request) : answer
      },
    },
  }
}

/** A decision shaped as the scheduler hands it over; only the fields read here are stated. */
function decision(overrides = {}) {
  return {
    kind: 'worker',
    workspaceId: WORKSPACE,
    pool: 'workers',
    roleId: 'worker',
    agentId: 'Trinity-1',
    blueprintId: 'BP-2',
    taskId: 'T-1',
    rank: { priority: 0, agingMs: 0, agingBonus: 0, score: 0 },
    budgetScopes: [],
    ...overrides,
  }
}

/**
 * The admission sink as `app.ts` mounts it, with a claim recorder beside it.
 *
 * This is the frozen snippet of `D2в` plus the Lead's gate guard: the pre-check, the
 * continuation, and — only when the continuation answered `undefined` — the routing,
 * which is a §9 claim in everything but name. The recorder standing in for that claim
 * is this step's acceptance criterion: for every decision the continuation takes
 * over, it must stay empty.
 */
function sinkFixture({ continuation, admittingNow = () => true, precheck = async () => ({ ok: true }) } = {}) {
  const claims = []
  const deferrals = []
  return {
    claims,
    deferrals,
    async admit(admission) {
      const verdict = await precheck(admission)
      if (!verdict.ok) return
      if (continuation !== undefined && admittingNow()) {
        const continued = await continuation.admit(admission)
        if (continued !== undefined) return
      }
      // The routing: `admissionRouting.admit` → §9's claim, which is what mints an
      // attempt. The recorder says whether it was ever reached.
      if (!admittingNow()) {
        deferrals.push(admission)
        return
      }
      claims.push(admission)
    },
  }
}

/**
 * A continuation over doubles, with every seam its behaviour is read through.
 * @param launch - a launch **harness** (the real surface plus its captured admissions),
 *   when the case needs one configured differently from the default.
 */
function continuationFixture({
  attempts = [attemptRow()],
  worktrees = [worktreeRow()],
  task = taskFixture(),
  graph,
  launch,
  attemptsPort,
  review,
  diagnostics = false,
} = {}) {
  const journal = []
  const graphDouble = graph ?? graphFixture({ task, journal })
  const harness = launch ?? launchHarness({ attempts, worktrees, graph: graphDouble.port, journal })
  const reviewDouble = review ?? reviewFixture({ journal })
  const store = storeFixture({ attempts, worktrees })
  const continuation = controller.createRejectContinuation({
    store: () => store.handle,
    graph: graphDouble.port,
    attempts: () => attemptsPort ?? harness.launch,
    review: () => reviewDouble.port,
    clock: clock(),
    diagnostics,
  })
  return { continuation, graph: graphDouble, review: reviewDouble, launch: harness, store, journal }
}

test('the continuation refuses to be composed without the resolvers it calls', () => {
  assert.throws(() => controller.createRejectContinuation({}), TypeError)
  assert.throws(
    () => controller.createRejectContinuation({ store: () => undefined }),
    TypeError,
    'a surface with no launch and no review path could only decline everything, which is a composition mistake',
  )
  assert.throws(
    () => controller.createRejectContinuation({ store: () => undefined, attempts: () => undefined }),
    TypeError,
  )
  // The graph is deliberately **not** checked: this surface never calls it, because
  // the projection and the binding are §9's. A deployment whose graph is unreadable
  // is a problem of the launch, not of this redirect.
  assert.doesNotThrow(() =>
    controller.createRejectContinuation({
      store: () => undefined,
      graph: {},
      attempts: () => undefined,
      review: () => undefined,
      clock: clock(),
    }),
  )
})

test('(а) a task that holds no registered successor is not this surface’s business', async () => {
  const { continuation, graph, store } = continuationFixture({ attempts: [] })
  const answer = await continuation.admit(decision())

  assert.equal(answer, undefined, 'the routing owns the decision, exactly as before this module existed')
  assert.deepEqual(graph.journal, [], 'nothing was read and nothing was moved')
  assert.deepEqual(continuation.entries(), [], 'a decision that is not ours is not recorded as ours')
  assert.deepEqual(
    store.statements,
    ['SELECT * FROM attempt WHERE task_id = ? AND settled_at IS NULL'],
    'the durable question is the live attempt of the task, and the double refuses any other',
  )

  // And the neighbouring negative: a **live** attempt that no reject registered — the
  // ordinary in-flight attempt of a task — is equally not ours, which is what keeps
  // this redirect from stealing the routing's own work.
  const ordinary = continuationFixture({
    attempts: [attemptRow({ operation_id: 'scheduler-claim:T-1:r7:Neo-1' })],
  })
  assert.equal(await ordinary.continuation.admit(decision()), undefined)
  assert.deepEqual(ordinary.graph.journal, [])
})

test('(б) a review decision is never intercepted, even when the task holds a successor', async () => {
  const { continuation, graph, store } = continuationFixture()
  const answer = await continuation.admit(decision({ kind: 'review' }))

  assert.equal(
    answer,
    undefined,
    'the review path owns review decisions: step 4 froze that (criterion 7), and a continuation is not a review',
  )
  assert.deepEqual(graph.journal, [], 'recognizing a successor moved nothing')
  assert.deepEqual(continuation.entries(), [], 'a decision the guard declined leaves no record of ours')
  assert.ok(
    store.statements.length > 0,
    'the recognition did read the durable state — the guard is what declined, not the absence of a successor',
  )
})

test('(в) a recognized successor is launched as itself and reviewed, in that order', async () => {
  const { continuation, graph, review, launch, journal } = continuationFixture()
  const sink = sinkFixture({ continuation })

  await sink.admit(decision())
  const [record] = continuation.entries()

  assert.equal(record.outcome, 'continued', record.reason)
  assert.equal(record.attemptId, 'A-1')
  assert.equal(record.taskId, 'T-1')
  assert.deepEqual(
    journal,
    ['get:T-1', 'resume:A-1', 'afterSettle:T-1:A-1'],
    'the launch is asked for the registered attempt, and the review follows the run; the one read is the launch’s own',
  )
  assert.equal(sink.claims.length, 0, 'the routing was never reached: this is the redirect, and no second attempt is minted')

  // **The boundary this surface still owns** — and the one it no longer touches. The
  // projection `ready → assigned` and the attempt binding are §9's: the saga performs
  // both on the way to adopting the registered attempt, and a continuation that wrote
  // them first was the second writer the stage-4 gate caught (`TASK_CONFLICT`, the
  // successor left `created`). So the assertion is that this surface asked for no
  // graph verb at all: `graph.journal` here holds only what the launch read for itself.
  assert.deepEqual(graph.commands.transition, [], 'the continuation projects nothing: §9 owns the projection (R-76)')
  assert.deepEqual(graph.commands.bind, [], 'and the binding (ADR-035) — the saga is its single writer')

  // The review request is the sink's own formula, so a repeat is the same operation.
  const settle = review.calls[0]
  assert.equal(settle.taskId, 'T-1')
  assert.equal(settle.attemptId, 'A-1')
  assert.equal(settle.workspaceId, WORKSPACE)
  assert.equal(settle.meta.operationId, 'review-request:T-1:A-1')
  assert.deepEqual(
    settle.artifactRefs,
    [{ artifactId: 'gate-result-1', hash: 'b'.repeat(64) }],
    'the references the run produced travel verbatim into the evidence seam (R-74)',
  )

  // The admission is the product of the real `resume`. `M-D` reddens exactly here, and
  // so does every assertion below it: the decision names `Trinity-1`/`BP-2`, and none
  // of that may reach the session the successor runs under.
  assert.equal(launch.admissions.length, 1, 'exactly one attempt ran')
  const [admission] = launch.admissions
  assert.equal(admission.attemptId, 'A-1', 'the worker adopts this attempt instead of minting one (K2)')
  assert.equal(
    admission.meta.operationId,
    REJECT_OPERATION,
    'the admission carries the attempt’s own key, not a new one: the settlement finds a saga only under it',
  )
  assert.equal(
    admission.meta.expectedRevision,
    7,
    'the task was not moved by this surface, so the launch reads the revision it is actually at (§2.8)',
  )
  assert.equal(admission.baseSha, BASE_SHA, 'the base comes from the attempt’s own worktree row')
  assert.equal(admission.agentId, 'Neo-1', 'the identity is the attempt’s own agent (§2.8)')
  assert.equal(admission.claimant, 'Neo-1')
  assert.equal(
    admission.scope.agentPreset,
    'mywork-worker',
    'the preset is the attempt’s identity’s, never the blueprint the decision named',
  )
  assert.equal(admission.instructions, 'the task\nits description')
  assert.deepEqual(
    admission.frozen,
    { role: 11, 'role-strategy': 12, 'agent-blueprint': 13 },
    'the revisions are the attempt’s identity’s, not the decision’s',
  )
})

test('(г) a successor without a worktree row is refused, and nothing is moved', async () => {
  const { continuation, graph } = continuationFixture({ worktrees: [] })
  const sink = sinkFixture({ continuation })

  await sink.admit(decision())
  const [record] = continuation.entries()

  assert.equal(record.outcome, 'refused')
  assert.equal(record.code, 'NO_WORKTREE')
  assert.equal(record.attemptId, 'A-1')
  assert.match(record.reason, /no worktree row/)
  assert.deepEqual(graph.journal, [], 'the task is not moved and no attempt is launched')
  assert.equal(sink.claims.length, 0, 'and the routing is refused the task too: the successor is live')
})

test('(в′) the continuation writes nothing to the graph: every write it needs is §9’s', async () => {
  // The stage-4 gate's correction, pinned at the boundary that is left. With the launch
  // replaced by a double, the graph is never even read: the projection, the binding and
  // the claim behind them belong to the saga the worker drives, so a continuation that
  // touched the graph here would be the second writer that failed the end-to-end run.
  const attemptsPort = launchPortDouble({ outcome: 'launched', reason: 'ran', artifactRefs: [] })
  const { continuation, graph } = continuationFixture({ attemptsPort: attemptsPort.port })

  await continuation.admit(decision())

  // The journal is shared with the other doubles, so the graph's share of it is what
  // this reads: an `afterSettle:` line is the review path's and a `resume:` line is the
  // launch's, and neither is a graph verb.
  const graphVerbs = graph.journal.filter(entry => !entry.startsWith('afterSettle:') && !entry.startsWith('resume:'))
  assert.deepEqual(graphVerbs, [], 'not one graph verb: no read, no move, no binding')
  assert.deepEqual(graph.commands.transition, [])
  assert.deepEqual(graph.commands.bind, [])
  assert.equal(attemptsPort.calls.length, 1)
  assert.equal(
    attemptsPort.calls[0].attemptId,
    'A-1',
    'and the launch was asked for the registered attempt, not for a decision of the tick',
  )
})

test('(д) a refused launch leaves the task where it was, and the record says so', async () => {
  // The real `resume` with the gate closed. Nothing has moved the task — the projection
  // is §9's and the §9 claim never ran — so the task stays `ready` with its live
  // successor and the next decision asks again. That is the whole correction: the
  // hazard the projection used to create (a task stranded in `assigned`) is gone.
  const journal = []
  const graph = graphFixture({ journal })
  const launch = launchHarness({ graph: graph.port, admitting: () => false, journal })
  const { continuation, review } = continuationFixture({ graph, launch })
  const sink = sinkFixture({ continuation })

  await sink.admit(decision())
  const [record] = continuation.entries()

  assert.equal(record.outcome, 'failed')
  assert.equal(record.code, 'ADMISSION_CLOSED')
  assert.equal(record.attemptId, 'A-1')
  assert.equal(graph.task().state, 'ready', 'nothing moved the task: this surface never projects it')
  assert.deepEqual(graph.journal, [], 'the gate was read before the launch touched the graph at all')
  assert.match(record.reason, /"ready"/)
  assert.match(record.reason, /next decision asks again/)
  assert.doesNotMatch(record.reason, /stuck/, 'the stranded-task wording went with the projection that stranded it')
  assert.equal(review.calls.length, 0, 'a successor that never ran has no review to queue')
  assert.equal(sink.claims.length, 0, 'the routing is still refused the task: the successor is live')
})

test('(д′) a launch port that answers anything but "launched" is a failure carrying its code', async () => {
  const refused = launchPortDouble({ outcome: 'refused', code: 'NO_WORKTREE', reason: 'the attempt holds no worktree row' })
  const { continuation, graph, review } = continuationFixture({ attemptsPort: refused.port })

  await continuation.admit(decision())
  const [record] = continuation.entries()

  assert.equal(record.outcome, 'failed')
  assert.equal(record.code, 'NO_WORKTREE', 'the code of the refusal travels verbatim')
  assert.equal(refused.calls.length, 1)
  assert.equal(refused.calls[0].attemptId, 'A-1')
  assert.equal(refused.calls[0].operationId, undefined, 'a resume carries no operation key: the attempt carries its own')
  assert.equal(graph.task().state, 'ready', 'the task stands where it was: this surface moved nothing')
  assert.equal(review.calls.length, 0)
})

test('(е) a repeat of the same task is skipped, and the successor is launched once', async () => {
  const attemptsPort = launchPortDouble({
    outcome: 'launched',
    reason: 'the attempt ran and settled as "completed" (completed)',
    artifactRefs: [],
  })
  const { continuation } = continuationFixture({ attemptsPort: attemptsPort.port })

  const first = await continuation.admit(decision())
  const second = await continuation.admit(decision())
  const [, secondRecord] = continuation.entries()

  assert.equal(first.outcome, 'continued')
  assert.equal(second.outcome, 'skipped')
  assert.equal(secondRecord.code, 'ALREADY_CONTINUED')
  assert.equal(attemptsPort.calls.length, 1, 'the second decision launched nothing: one successor, one decision owns it')
  assert.equal(continuation.stats().skipped, 1)
})

test('(е′) a repeat after a refused launch is a retry, not a skip', async () => {
  // The other half of the correction: because a refusal moves nothing, the task keeps
  // its successor and its place in `ready`, so the memory must not answer `skipped` for
  // a continuation that never happened — the next decision asks again.
  const attemptsPort = launchPortDouble({ outcome: 'reused', code: 'ATTEMPT_TERMINAL', reason: 'already settled' })
  const { continuation } = continuationFixture({ attemptsPort: attemptsPort.port })

  const first = await continuation.admit(decision())
  const second = await continuation.admit(decision())

  assert.equal(first.outcome, 'failed')
  assert.equal(first.code, 'ATTEMPT_TERMINAL')
  assert.equal(second.outcome, 'failed', 'a launch that never ran is not a task this process owns')
  assert.equal(attemptsPort.calls.length, 2, 'the second decision asked again, as the record promised')
  assert.equal(continuation.stats().skipped, 0)
  assert.equal(continuation.stats().failed, 2)
})

test('(ж) a successor whose agent has no declared identity is refused as AGENT_IDENTITY_UNKNOWN', async () => {
  // The real `resume`: the identity is resolved by the **attempt's** agent, so a
  // deployment that declares no such identity must not compose a session from the
  // blueprint of the decision that happened to notice the task.
  const journal = []
  const graph = graphFixture({ journal })
  const launch = launchHarness({ graph: graph.port, agents: [decisionAgent()], journal })
  const { continuation, review } = continuationFixture({ graph, launch })

  await continuation.admit(decision())
  const [record] = continuation.entries()

  assert.equal(record.outcome, 'failed')
  assert.equal(record.code, 'AGENT_IDENTITY_UNKNOWN')
  assert.equal(record.attemptId, 'A-1')
  assert.match(record.reason, /Neo-1/)
  assert.equal(review.calls.length, 0)
  assert.equal(launch.admissions.length, 0, 'no session was composed under a guessed preset')
})

test('a closed gate on the mount keeps the task in "ready" and defers it to the routing', async () => {
  // The Lead's ruling, pinned: the continuation is called only while the gate is open,
  // so a hold cannot move a task into "assigned" and strand it there. The decision
  // falls through to the routing, which defers it for the same reason, and the next
  // tick after the gate reopens continues the task.
  const { continuation, graph } = continuationFixture()
  const sink = sinkFixture({ continuation, admittingNow: () => false })

  await sink.admit(decision())

  assert.deepEqual(graph.journal, [], 'nothing was read and nothing was moved while the gate is closed')
  assert.deepEqual(continuation.entries(), [], 'the continuation was not even asked')
  assert.equal(sink.deferrals.length, 1, 'the routing deferred it, as it does for every decision behind a closed gate')
  assert.equal(sink.claims.length, 0)
})

test('a pre-check refusal stops the continuation exactly as it stops the routing', async () => {
  const { continuation, graph } = continuationFixture()
  const sink = sinkFixture({
    continuation,
    precheck: async () => ({ ok: false, code: 'AGENT_PRESET_UNKNOWN', reason: 'no identity names the blueprint' }),
  })

  await sink.admit(decision())

  assert.deepEqual(graph.journal, [])
  assert.deepEqual(continuation.entries(), [])
  assert.equal(sink.claims.length, 0)
})

test('a store that cannot observe leaves the decision to the routing rather than guessing', async () => {
  const continuation = controller.createRejectContinuation({
    store: () => undefined,
    graph: graphFixture().port,
    attempts: () => undefined,
    review: () => undefined,
    clock: clock(),
  })
  const sink = sinkFixture({ continuation })
  await sink.admit(decision())

  assert.deepEqual(continuation.entries(), [], 'without a store there is no observation, and no record to make of one')
  assert.equal(sink.deferrals.length, 0)
  assert.equal(
    sink.claims.length,
    1,
    'the routing owns the decision: a §9 saga that could not read the same database could not claim either',
  )
})

test('a review path that refuses leaves the cycle unclosed and says so', async () => {
  const review = reviewFixture({
    answer: { ok: false, error: { code: 'CONTRACT_MISMATCH', message: 'the attempt named no references' } },
  })
  const { continuation } = continuationFixture({ review })

  const answer = await continuation.admit(decision())
  assert.equal(answer.outcome, 'failed')
  assert.equal(answer.code, 'CONTRACT_MISMATCH')
  assert.match(answer.reason, /no review was queued/)
  assert.match(answer.reason, /assigned/)
})

test('a review path that is not composed is named, not passed over', async () => {
  const continuation = controller.createRejectContinuation({
    store: () => storeFixture({ attempts: [attemptRow()], worktrees: [worktreeRow()] }).handle,
    graph: graphFixture().port,
    attempts: () => launchHarness().launch,
    review: () => undefined,
    clock: clock(),
  })

  const answer = await continuation.admit(decision())
  assert.equal(answer.outcome, 'failed')
  assert.equal(answer.code, 'REVIEW_PATH_UNAVAILABLE')
  assert.match(answer.reason, /does not close/)
})

test('the surface counts what it did and evicts the oldest record, visibly', async () => {
  const attemptsPort = launchPortDouble({ outcome: 'launched', reason: 'ran', artifactRefs: [] })
  const { continuation } = continuationFixture({ attemptsPort: attemptsPort.port })
  const capacity = controller.REJECT_CONTINUATION_CAPACITY

  // One continuation followed by repeats: every call is counted, and the ring keeps its
  // bound while the eviction stays a number an operator can read.
  for (let index = 0; index <= capacity; index += 1) {
    await continuation.admit(decision())
  }

  const stats = continuation.stats()
  assert.equal(stats.capacity, capacity)
  assert.equal(stats.continued, 1)
  assert.equal(stats.skipped, capacity, 'the repeats are counted, evicted ones included')
  assert.equal(stats.retained, capacity, 'the ring holds its bound')
  assert.equal(stats.evicted, 1)
  assert.equal(stats.byCode['ALREADY_CONTINUED'], capacity)
  assert.equal(Object.isFrozen(stats), true)
  assert.equal(Object.isFrozen(stats.byCode), true)
  assert.equal(continuation.entries().length, capacity)
  assert.equal(Object.isFrozen(continuation.entries()), true)
  assert.equal(Object.isFrozen(continuation.entries()[0]), true, 'every retained record is frozen, not only the array')
})

test('the prefixes this module names are pinned, because two layers spell them out', () => {
  assert.equal(controller.REJECT_OPERATION_PREFIX, 'review-reject:')
  assert.equal(controller.CONTINUATION_OPERATION_PREFIX, 'review-continue:')
  assert.equal(controller.REJECT_CONTINUATION_CORRELATION_ID, 'review-continuation')
  assert.equal(controller.REJECT_CONTINUATION_CAPACITY, 64)
  assert.equal(Object.isFrozen(controller.REJECT_CONTINUATION_CODES), true)
  assert.ok(controller.REJECT_CONTINUATION_CODES.includes('NO_WORKTREE'))
})
