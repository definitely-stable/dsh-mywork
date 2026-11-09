/**
 * The deployment's composition of the integrator (step 7, `W-INTEGRATE`; §19, §48).
 *
 * The rule this suite holds: **the integrator's three ports are composed from
 * durable state, and the composition adds no second path into the repository, the
 * graph, or the ledger.** Every assertion below is therefore about a *source*: the
 * target checkout is the deployment's shared one, the attempt's directory and its
 * base commit come from the worktree registry, the artifact under review comes from
 * the review claim, the gate pin comes from the checkout's own head, and the two
 * escalation records come from the writer the deployment injected.
 *
 * There is **no real git and no process** anywhere in this file: the `GitPort` and
 * the `WorktreePort` are fakes that answer from a table, the task graph is a map,
 * the gate runner returns verdicts it was handed, and the store is a real SQLite
 * file so the integrator's own ledger and the §17 attempt rows are the real ones.
 * The fakes record every call they answer, so "nothing else touched a repository"
 * is observable rather than assumed.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, core, execution, repoRoot, storage } from './lib/fixtures.mjs'

/** `@dsh-mywork/controller` as built: the composition root, and this module with it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The migrations the integration ledger is composed after, as the packages own them. */
const BASE_MIGRATIONS = [
  ...storage.MYWORK_MIGRATIONS,
  ...execution.CLAIM_SAGA_MIGRATIONS,
]

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-integration-composition-'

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

/** The shared checkout the target branch lives in; no such directory exists. */
const CHECKOUT = '/deployment/main'

/** The attempt's worktree directory; the registry is the only thing that names it. */
const ATTEMPT_PATH = '/deployment/worktrees/A-1'

/** The base commit the attempt was cut from, as the registry recorded it. */
const BASE_SHA = 'a'.repeat(40)

/** The head the attempt settled on, as the review claim recorded it. */
const HEAD_SHA = 'b'.repeat(40)

/** The diff hash of the approved patch, as the review claim recorded it. */
const DIFF_HASH = 'c'.repeat(64)

/**
 * The `GitPort` of this suite: a table, not a repository.
 *
 * `heads` is what `resolveHead` answers per directory and `patches` is what
 * `diffHash` answers per head, so the fake states the two facts the integrator
 * compares rather than deriving them: that the target branch is where the decision
 * was taken, that the attempt's worktree is at the approved head, and that the
 * commit the integrator creates carries the approved patch. A `commit` moves the
 * target's head and stamps the patch the test asked for — which is how the
 * "landed content does not match the approval" case is produced honestly.
 */
function gitPort(options = {}) {
  const calls = []
  const heads = new Map([[CHECKOUT, BASE_SHA], [ATTEMPT_PATH, HEAD_SHA]])
  const patches = new Map([[HEAD_SHA, DIFF_HASH]])
  let commits = 0
  return {
    calls,
    heads,
    patches,
    get commits() {
      return commits
    },
    async resolveHead(cwd, meta) {
      calls.push(`resolveHead:${cwd}`)
      return core.ok(heads.get(cwd) ?? 'unknown-head', meta)
    },
    async diffHash(cwd, baseSha, headSha, meta) {
      calls.push(`diffHash:${cwd}:${baseSha}->${headSha}`)
      return core.ok(patches.get(headSha) ?? `patch(${baseSha}..${headSha})`, meta)
    },
    async isClean(cwd, meta) {
      calls.push(`isClean:${cwd}`)
      return core.ok(options.dirty !== true, meta)
    },
    async commit(request, meta) {
      calls.push(`commit:${request.cwd}`)
      if (options.inertCommit === true) return core.ok(heads.get(request.cwd), meta)
      commits += 1
      const sha = `commit-${commits}`
      heads.set(request.cwd, sha)
      patches.set(sha, options.patch ?? DIFF_HASH)
      return core.ok(sha, meta)
    },
    async land(request, meta) {
      calls.push(`land:${request.strategy}:${request.revision}:${request.cwd}`)
      if (typeof options.onLand === 'function') options.onLand(request)
      if (options.conflict === true) {
        return core.ok(
          Object.freeze({
            headSha: heads.get(request.cwd),
            conflicted: true,
            conflictedPaths: Object.freeze(['work.txt']),
          }),
          meta,
        )
      }
      return core.ok(
        Object.freeze({
          headSha: heads.get(request.cwd),
          conflicted: false,
          conflictedPaths: Object.freeze([]),
        }),
        meta,
      )
    },
    async abortLanding(cwd, meta) {
      calls.push(`abortLanding:${cwd}`)
      return core.ok(heads.get(cwd), meta)
    },
  }
}

/**
 * The `WorktreePort` of this suite: a registry of one registration.
 *
 * `prepare`, `cleanup`, and `list` throw, because a composition that called one of
 * them would be doing work this step never does — the launch prepares the
 * worktree, and the composition only reads it back.
 */
function worktreesPort(options = {}) {
  const calls = []
  const registration = Object.freeze({
    attemptId: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    path: ATTEMPT_PATH,
    branch: 'mywork/A-1',
    baseSha: BASE_SHA,
    ...(options.registration ?? {}),
  })
  return {
    calls,
    async prepare() {
      throw new Error('the composition never prepares a worktree')
    },
    async resolve(attemptId, meta) {
      calls.push(`resolve:${attemptId}`)
      if (options.refuse === true) {
        return core.fail(new core.MyWorkError('TASK_CONFLICT', `no worktree for "${attemptId}"`), meta)
      }
      return core.ok(registration, meta)
    },
    async cleanup() {
      throw new Error('the composition never cleans up a worktree')
    },
    async list() {
      throw new Error('the composition never lists worktrees')
    },
  }
}

/**
 * The `ReviewQueue` of this suite: the readers, and nothing else.
 *
 * Only `queueOf` should ever be called: it is the queue's own answer to "which
 * reviews does this task have", and it is where the claim's `headSha`/`diffHash`
 * come from. Every call is recorded, so the test can assert that the composition
 * read the claim rather than a second-hand summary of it.
 */
function queuePort(claims) {
  const calls = []
  return {
    calls,
    queueOf(taskId) {
      calls.push(`queueOf:${taskId}`)
      return Object.freeze(claims.filter(claim => claim.taskId === taskId))
    },
    reviewOf(reviewId) {
      calls.push(`reviewOf:${reviewId}`)
      return claims.find(claim => claim.reviewId === reviewId)
    },
    evidenceOf(reviewId) {
      calls.push(`evidenceOf:${reviewId}`)
      return undefined
    },
    approvalOf(reviewId) {
      calls.push(`approvalOf:${reviewId}`)
      return undefined
    },
    liveReviews() {
      calls.push('liveReviews')
      return Object.freeze([])
    },
  }
}

/**
 * One review claim, in the shape the queue stores.
 *
 * An `approved` claim's `headSha`/`diffHash` **are** the artifact the approval
 * covers: `approveReview` refuses unless the checkout still shows exactly those
 * values and then applies the transition with them (`review-queue.ts:2052-2076`).
 */
function claim(overrides = {}) {
  return Object.freeze({
    reviewId: 'R-1',
    attemptId: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    workerAgentId: 'Neo-1',
    headSha: HEAD_SHA,
    diffHash: DIFF_HASH,
    state: 'approved',
    revision: 4,
    reviewerId: 'Neo-2',
    requestedAt: 500,
    settledAt: 900,
    updatedAt: 900,
    ...overrides,
  })
}

/** The `AttemptGatePort` of this suite: verdicts the test handed it, pinned to the request. */
function gatesPort(options = {}) {
  const calls = []
  const requests = []
  const sequence = [...(options.sequence ?? [])]
  return {
    calls,
    requests,
    async run(request, meta) {
      calls.push(`run:${request.workspaceId}:${request.cwd}:${request.headSha}`)
      requests.push(request)
      const verdicts = sequence.length > 0 ? sequence.shift() : (options.verdicts ?? ['pass'])
      const head = options.headShift === true ? 'f'.repeat(40) : request.headSha
      const results = verdicts.map((verdict, index) =>
        Object.freeze({
          id: `gate-${index + 1}`,
          headSha: head,
          exitCode: verdict === 'pass' ? 0 : 1,
          verdict,
          artifactRef: Object.freeze({ artifactId: `gate-log-${index + 1}`, hash: `log-hash-${index + 1}` }),
        }),
      )
      return core.ok(
        Object.freeze({
          headSha: head,
          results: Object.freeze(results),
          ...(options.refusal === undefined ? {} : { refusal: options.refusal }),
        }),
        meta,
      )
    },
  }
}

/**
 * The deployment's `IntegrationAttentionWriter`: the two durable records, and no
 * graph write of its own (the port owns the state; see the module doc of
 * `integration.ts`).
 */
function attentionWriter(options = {}) {
  const raised = []
  const decisions = []
  return {
    raised,
    decisions,
    async attention(request, meta) {
      raised.push(request)
      if (options.refuseAttention === true) {
        return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'no attention carrier is composed'), meta)
      }
      return core.ok(`attention-${raised.length}`, meta)
    },
    async decision(request, meta) {
      decisions.push(request)
      if (options.refuseDecision === true) {
        return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'no decision carrier is composed'), meta)
      }
      return core.ok(`decision-${decisions.length}`, meta)
    },
  }
}

/**
 * The deployment's `IntegrationApprovalPort`: the release gate of the integration
 * (`T05-D2a`).
 *
 * This allow-all fake admits every operation, so the suite keeps claiming what it
 * always claimed — the three composed ports carry an approved attempt end to end,
 * and a missing seam is answered before anything is read. The real carrier and its
 * decision mapping are driven by `tests/integration-approval.test.mjs`; a suite of
 * the **composition** must not re-test it.
 */
function approvalPort() {
  const requested = []
  return {
    requested,
    async request(operation, meta) {
      requested.push(operation.operationId)
      return core.ok(`gate-${operation.operationId}`, meta)
    },
    async read(operation, meta) {
      return core.ok(
        { decisionId: operation.decisionMarker ?? `gate-${operation.operationId}`, state: 'approved' },
        meta,
      )
    },
  }
}

/**
 * A deterministic `TaskGraphPort` over a map, with optional one-shot refusals.
 *
 * It enforces `expectedRevision` and the transition table the way a guarded
 * backend does, and it records every command, so a test can assert which
 * transitions were attempted and what metadata they carried.
 */
function graphPort(options = {}) {
  const tasks = new Map()
  const calls = []
  const commands = []
  const refusals = [...(options.refusals ?? [])].map(entry => ({ ...entry }))
  return {
    tasks,
    calls,
    commands,
    addTask(id, state, revision = 3, extra = {}) {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision, dependsOn: [], ...extra })
      return this
    },
    setState(id, state, revision) {
      const task = tasks.get(id)
      tasks.set(id, { ...task, state, revision })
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
        commands.push(command)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        const index = refusals.findIndex(entry => entry.to === command.to)
        if (index >= 0) {
          const entry = refusals[index]
          if (entry.times !== undefined) entry.times -= 1
          if (entry.times === undefined || entry.times <= 0) refusals.splice(index, 1)
          throw new core.MyWorkError(entry.code, entry.why ?? `refused ${command.to}`)
        }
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

/** Operation identity for one call. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', ...overrides })
}

/** An attempt row as the saga writes it. */
function attemptRecord(overrides = {}) {
  return {
    id: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    agentId: 'Neo-1',
    state: 'running',
    revision: 6,
    fence: 17,
    controllerEpoch: 1,
    leaseExpiresAt: 10_000,
    operationId: 'claim-1',
    createdAt: 100,
    ...overrides,
  }
}

/**
 * One whole scenario: a real store with the allocated integration migration, one
 * settled attempt, and the fakes of every port the composition reads.
 */
async function scenario(options = {}) {
  const dir = tempDir()
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: [...BASE_MIGRATIONS] })
  const allocator = controller.createMigrationAllocator(registry)
  const version = allocator.allocate({ key: 'integration-operation' })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: [...BASE_MIGRATIONS, execution.createIntegrationMigration(version)],
  })
  store.transaction(tx => {
    execution.insertAttempt(tx, attemptRecord())
    const settled = execution.settleAttempt(tx, 'A-1', 'running', 'completed', 900, 6, 17)
    assert.equal(settled, true, 'the fixture attempt has to be settled')
    if (options.liveAttempt === true) {
      execution.insertAttempt(tx, attemptRecord({ id: 'A-2', state: 'running', revision: 1, fence: 18, createdAt: 200 }))
    }
  })

  const clock = new adapterTesting.FakeClock(1_000)
  const git = gitPort(options.git)
  const graph = graphPort(options.graph).addTask('T-1', 'approved', 3)
  if (typeof options.onGraph === 'function') options.onGraph(graph)
  const worktrees = worktreesPort(options.worktrees)
  const queue = queuePort(options.claims ?? [claim()])
  const gates = gatesPort(options.gates)
  const attention = attentionWriter(options.attention)
  const approval = approvalPort()
  // Full T09: the two non-Git ports are required composition dependencies, but
  // this suite proves the accepted Git path, so they must never be called. A throw
  // is the strongest statement that the code path did not leak into them.
  const acceptance = {
    async request() {
      throw new Error('the code composition must not request a work acceptance')
    },
    async read() {
      throw new Error('the code composition must not read a work acceptance')
    },
  }
  const publication = {
    async publishDeliverable() {
      throw new Error('the code composition must not publish a deliverable')
    },
    async publicationOf() {
      throw new Error('the code composition must not read a publication')
    },
  }
  const composition = controller.createIntegrationComposition({
    controllerEpoch: () => 1,
    store: () => store,
    graph: graph.port,
    queue: () => queue,
    git: () => git,
    gates: () => gates,
    attention,
    approval,
    // T09: the required finish-criteria port. This suite proves the composition of
    // the eight pre-T09 checks, so its scenarios state the `code` facts as
    // satisfied; the gating behaviour itself is `tests/work-finish.test.mjs`.
    finishCriteria: {
      async factsFor(_taskId, _attemptId, callMeta) {
        return core.ok(Object.freeze({ present: Object.freeze(['diff', 'test-report']), acceptance: 'none' }), callMeta)
      },
    },
    // Full T09 (plan 28 §D1/D2): the non-Git ports, required and asserted.
    acceptance,
    publication,
    clock,
    integrationSchemaVersion: () => version,
    checkout: CHECKOUT,
    worktrees,
    ...(options.deps ?? {}),
  })
  return {
    dir, store, version, allocator, clock, git, graph, worktrees, queue, gates,
    attention, approval, acceptance, publication, composition,
  }
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The reason a refusal carries, as the integrator's catalogue names it. */
function reasonOf(result) {
  assert.equal(result.ok, false, 'expected a refusal')
  return result.error.details.reason
}

test('the §16.2 event table is frozen and its literal sits on the line a producer anchor names', () => {
  assert.deepEqual(controller.INTEGRATION_EVENT_BY_STATE, { finalized: 'dependency.closed' })
  assert.equal(Object.isFrozen(controller.INTEGRATION_EVENT_BY_STATE), true, 'a reader may not rewrite the table')

  const source = readFileSync(join(repoRoot, 'packages', 'controller', 'src', 'integration.ts'), 'utf8')
  const carrying = source.split(/\r?\n/).filter(line => line.includes("'dependency.closed'"))
  assert.equal(carrying.length, 1, 'the literal appears exactly once, in code')
  assert.match(
    carrying[0],
    /finalized:\s*'dependency\.closed'/,
    'and it is the value line of the table, which is the line the producer inventory anchors to',
  )
})

test('an approved attempt is integrated end to end through the three composed ports', async () => {
  const { composition, git, graph, queue, gates, worktrees, store } = await scenario()

  const outcome = unwrap(await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  assert.equal(outcome.state, 'done')
  assert.equal(outcome.taskId, 'T-1')
  assert.equal(outcome.attemptId, 'A-1')
  assert.equal(outcome.workspaceId, 'W-1')
  assert.equal(outcome.commitSha, 'commit-1')
  assert.equal(outcome.landedHeadSha, 'commit-1')
  assert.equal(outcome.baseSha, BASE_SHA)
  assert.equal(outcome.approvedHeadSha, HEAD_SHA)
  assert.equal(outcome.approvedDiffHash, DIFF_HASH)
  assert.equal(outcome.graphRevision, 5, 'approved(3) → integrating(4) → done(5)')
  assert.equal(graph.tasks.get('T-1').state, 'done')

  // The ledger is the operation's own book, and the composition reads it back.
  const row = composition.operation('op-1')
  assert.equal(row.state, 'done')
  assert.equal(row.attemptId, 'A-1')
  assert.equal(row.commitSha, 'commit-1')

  // Every path the integrator used was one of the fakes, and the fields it used
  // came from the source each one exists for (§19, A6).
  assert.ok(git.calls.includes(`resolveHead:${CHECKOUT}`), 'the target head was read from the shared checkout')
  assert.ok(git.calls.includes(`resolveHead:${ATTEMPT_PATH}`), 'the attempt head was read from its worktree')
  assert.ok(
    git.calls.includes(`diffHash:${ATTEMPT_PATH}:${BASE_SHA}->${HEAD_SHA}`),
    'the artifact under review was re-hashed in the attempt worktree against the registry base',
  )
  assert.ok(git.calls.includes(`diffHash:${CHECKOUT}:${BASE_SHA}->commit-1`), 'the landed patch was re-hashed')
  assert.ok(git.calls.includes(`land:merge-no-ff:${HEAD_SHA}:${CHECKOUT}`), 'the approved revision landed in the target')
  assert.deepEqual(git.calls.filter(call => call.startsWith('commit:')), [`commit:${CHECKOUT}`], 'exactly one commit')
  assert.equal(git.commits, 1)
  // The integrator reads the subject once to admit the work and once again when it
  // resumes the operation (`integrator.ts:1140`) — the same read, for the caller
  // that enters through a crash rather than through the admission.
  assert.equal(worktrees.calls.filter(call => call === 'resolve:A-1').length, 2)

  // The queue is read for the claim of the task, never for a second-hand summary of
  // it: every read is `queueOf` — asked once per question the integrator asks
  // (admission, finalize, and the two open-work checks) — and the queue's own
  // summary readers are never touched.
  assert.ok(queue.calls.length >= 4, `the integrator asks several questions, got ${queue.calls.length}`)
  assert.deepEqual([...new Set(queue.calls)], ['queueOf:T-1'])

  // The gate bridge pins the *integrated* head and names the attempt from the
  // ledger row of the operation the integrator is running — and invents nothing:
  // `IntegrationGateRequest.strict` has no field in `AttemptGateRequest`.
  assert.equal(gates.requests.length, 1)
  const request = gates.requests[0]
  assert.deepEqual(Object.keys(request).sort(), ['attemptId', 'cwd', 'headSha', 'taskId', 'workspaceId'])
  assert.equal(request.attemptId, 'A-1')
  assert.equal(request.taskId, 'T-1')
  assert.equal(request.workspaceId, 'W-1')
  assert.equal(request.cwd, CHECKOUT)
  assert.equal(request.headSha, 'commit-1', 'the pin is the head the gates ran against')
  assert.equal('strict' in request, false, 'the flag is not forwarded into a field that does not exist')

  // One record, and the §16.2 event belongs to the transition this call performed.
  const entries = composition.entries()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].outcome, 'integrated')
  assert.equal(entries[0].state, 'done')
  assert.equal(entries[0].event, 'dependency.closed')
  assert.equal(entries[0].operationId, 'op-1')
  assert.equal(composition.stats().integrated, 1)
  assert.equal(composition.stats().failed, 0)

  // The store is the only durable surface this composition was given: the ledger
  // row is readable through it and nowhere else.
  assert.equal(store.transaction(tx => execution.readIntegrationOperation(tx, 'op-1').state), 'done')
})

test('a repeat of one operationId replays the recorded outcome: no second commit, no second transition', async () => {
  const { composition, git, graph, gates, attention } = await scenario()

  const first = unwrap(await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  const afterFirst = { commits: git.calls.filter(call => call.startsWith('commit:')).length, graph: graph.calls.length, gates: gates.requests.length }

  const second = unwrap(await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))

  // The same recorded outcome, not a re-derivation of it: the ledger's own stamps.
  assert.equal(second.commitSha, first.commitSha)
  assert.equal(second.graphRevision, first.graphRevision)
  assert.equal(second.landedHeadSha, first.landedHeadSha)
  assert.equal(second.at, first.at)
  assert.equal(second.state, 'done')

  assert.equal(git.commits, 1, 'the repeat created no second commit')
  assert.deepEqual(git.calls.filter(call => call.startsWith('commit:')).length, afterFirst.commits)
  assert.equal(graph.calls.length, afterFirst.graph, 'the repeat touched no graph state')
  assert.equal(gates.requests.length, afterFirst.gates, 'the repeat ran no gates')
  assert.equal(attention.raised.length, 0)

  const entries = composition.entries()
  assert.equal(entries.length, 2)
  assert.equal(entries[1].outcome, 'integrated')
  assert.equal(entries[1].event, undefined, 'a replay moves nothing, so it produces no §16.2 event')

  // `finalize` of the same settled operation is the same replay.
  const finalized = unwrap(await composition.finalize({ expectedRevision: 5, meta: meta() }))
  assert.equal(finalized.state, 'done')
  assert.equal(finalized.commitSha, 'commit-1')
  assert.equal(composition.entries()[2].outcome, 'finalized')
  assert.equal(composition.entries()[2].event, undefined)
  assert.equal(git.commits, 1, 'finalize landed nothing a second time')
  assert.equal(composition.stats().integrated, 2)
  assert.equal(composition.stats().finalized, 1)
})

test('finalize finishes an operation whose done-transition was refused after the landing', async () => {
  // The crash window §9 describes: the commit is in the checkout and the gates are
  // green, and the graph move is the one step that did not happen.
  const { composition, git, graph } = await scenario({
    graph: { refusals: [{ to: 'done', code: 'STALE_REVISION', why: 'a concurrent writer moved the task' }] },
  })

  const refused = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'STALE_REVISION')
  assert.equal(git.commits, 1, 'the landing happened before the refusal')

  const landed = composition.operation('op-1')
  assert.equal(landed.state, 'landed', 'the operation is unfinished, not settled')
  assert.equal(graph.tasks.get('T-1').state, 'integrating')
  assert.equal(composition.entries()[0].outcome, 'refused')
  assert.equal(composition.entries()[0].state, 'landed')

  const finished = unwrap(await composition.finalize({ expectedRevision: 4, meta: meta() }))
  assert.equal(finished.state, 'done')
  assert.equal(finished.graphRevision, 5)
  assert.equal(composition.operation('op-1').state, 'done')
  assert.equal(git.commits, 1, 'finalize landed nothing: the landing was already recorded')

  // The §16.2 event belongs to the call that performed the transition, not to the
  // one that started the operation. The step is attempted twice — refused, then
  // accepted — which is what "finish the operation the crash left behind" means.
  const entries = composition.entries()
  assert.equal(entries[1].outcome, 'finalized')
  assert.equal(entries[1].event, 'dependency.closed')
  assert.equal(graph.calls.filter(call => call === 'transition:T-1->done:4').length, 2, 'one refusal, one acceptance')
  assert.equal(graph.tasks.get('T-1').revision, 5, 'and the task moved exactly one step')
})

test('a merge conflict escalates once: the integrator moves the task, the port deduplicates, the repeat replays', async () => {
  const { composition, graph, git, attention, clock } = await scenario({ git: { conflict: true } })

  const refused = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.equal(reasonOf(refused), 'merge-conflict')
  assert.equal(refused.error.details.taskMoved, true)
  assert.deepEqual(refused.error.details.conflictedPaths, ['work.txt'])

  // The integrator moved the task itself, and the port's own read saw it there:
  // exactly one transition into the state, not two.
  assert.equal(graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(graph.calls.filter(call => call === 'transition:T-1->needs-attention:4').length, 1)
  assert.ok(git.calls.includes(`abortLanding:${CHECKOUT}`), 'the conflicted landing was aborted')

  // Both durable records, through the deployment's own writer, with the closed
  // catalogue reason and the line for the operator.
  assert.equal(attention.raised.length, 1)
  assert.equal(attention.raised[0].taskId, 'T-1')
  assert.equal(attention.raised[0].attemptId, 'A-1')
  assert.equal(attention.raised[0].reason, 'reconciliation-divergence')
  assert.match(attention.raised[0].detail, /conflicts/)
  assert.equal(attention.raised[0].at, clock.now())
  assert.equal(attention.decisions.length, 1)
  assert.equal(attention.decisions[0].taskId, 'T-1')
  assert.deepEqual(
    attention.decisions[0].options,
    execution.INTEGRATION_DECISION_OPTIONS,
    'the integrator\'s own answers reached the writer verbatim',
  )
  assert.match(attention.decisions[0].question, /cannot be integrated automatically/)

  const row = composition.operation('op-1')
  assert.equal(row.state, 'needs-attention')
  assert.equal(row.attentionReason, 'reconciliation-divergence')
  assert.equal(row.attentionMarker, 'attention-1')
  assert.equal(row.decisionMarker, 'decision-1')

  // A repeat replays the recorded refusal and writes nothing: not a second
  // escalation, not a second audit row, not another git question.
  const graphCalls = graph.calls.length
  const gitCalls = git.calls.length
  const again = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(again.ok, false)
  assert.equal(again.error.message, refused.error.message)
  assert.deepEqual(again.error.details, refused.error.details)
  assert.equal(graph.calls.length, graphCalls)
  assert.equal(git.calls.length, gitCalls)
  assert.equal(attention.raised.length, 1)
  assert.equal(attention.decisions.length, 1)
  assert.equal(composition.entries()[1].state, 'needs-attention')
  assert.equal(composition.entries()[1].event, undefined)
})

test('the escalation port moves needs-attention itself when the integrator\'s own move failed', async () => {
  // A concurrent writer moved the task between the integrator's read and its
  // transition. The integrator records `taskMoved: false`; the port is what makes
  // the state true anyway, with its own fresh read and revision guard.
  const { composition, graph, attention } = await scenario({
    git: { conflict: true },
    graph: { refusals: [{ to: 'needs-attention', code: 'STALE_REVISION', why: 'a concurrent writer moved the task' }] },
  })

  const refused = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(reasonOf(refused), 'merge-conflict')
  assert.equal(refused.error.details.taskMoved, false)
  assert.equal(refused.error.details.taskMoveFailure, 'STALE_REVISION')

  assert.equal(graph.tasks.get('T-1').state, 'needs-attention', 'the port wrote the state the integrator could not')
  assert.equal(graph.tasks.get('T-1').revision, 5)
  assert.equal(graph.calls.filter(call => call.startsWith('transition:T-1->needs-attention')).length, 2)

  // The write carries the reason, the attempt, and the line for a human, so the
  // transition is readable after the fact (the shape `createStallEscalator` writes).
  const written = graph.commands.filter(command => command.to === 'needs-attention')[1]
  assert.equal(written.expectedRevision, 4)
  assert.equal(written.meta.operationId, 'integration-attention:op-1')
  assert.equal(written.meta.reason, 'reconciliation-divergence')
  assert.equal(written.meta.attemptId, 'A-1')
  assert.match(written.meta.detail, /conflicts/)

  // The marker is not lost: the record was written and the ledger carries it.
  assert.equal(attention.raised.length, 1)
  assert.equal(composition.operation('op-1').attentionMarker, 'attention-1')
  assert.equal(composition.operation('op-1').decisionMarker, 'decision-1')
})

test('a landed head that does not carry the approved patch escalates with the mismatch recorded', async () => {
  const { composition, graph, attention, git } = await scenario({ git: { patch: 'a-different-patch-hash' } })

  const refused = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(reasonOf(refused), 'landed-content-mismatch')
  assert.equal(refused.error.details.landedDiffHash, 'a-different-patch-hash')
  assert.equal(refused.error.details.approvedDiffHash, DIFF_HASH)
  assert.equal(refused.error.details.landedHeadSha, 'commit-1')

  assert.equal(graph.tasks.get('T-1').state, 'needs-attention')
  assert.equal(attention.raised.length, 1)
  assert.equal(attention.raised[0].reason, 'reconciliation-divergence')
  assert.equal(composition.operation('op-1').state, 'needs-attention')
  assert.equal(git.commits, 1)
})

test('the attention record survives a task that reached done under the landing', async () => {
  // The task was completed by another path while this integration was landing, so
  // `done → needs-attention` is not an edge (`core/src/task.ts:64`). The state
  // cannot move; the record of why still has to exist.
  const box = {}
  const state = await scenario({
    git: { conflict: true, onLand: () => box.graph.setState('T-1', 'done', 5) },
    onGraph: graph => {
      box.graph = graph
    },
  })

  const refused = await state.composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(reasonOf(refused), 'merge-conflict')
  assert.equal(state.graph.tasks.get('T-1').state, 'done', 'the port did not force an illegal edge')
  assert.equal(state.graph.tasks.get('T-1').revision, 5, 'and it did not touch the task it could not move')
  assert.equal(state.attention.raised.length, 1, 'the record of why was still written')
  assert.equal(state.composition.operation('op-1').attentionMarker, 'attention-1')
  assert.equal(refused.error.details.taskMoved, false)
  // The single attempt to move the task was the integrator's; the port asked for no
  // edge the task does not have.
  assert.equal(
    state.graph.calls.filter(call => call === 'transition:T-1->needs-attention:5').length,
    1,
    'the port respected the missing edge instead of forcing the move',
  )
})

test('a deployment that did not compose a seam answers deferred before anything is read or written', async () => {
  const seams = [
    ['store', { store: () => undefined }],
    ['integration-schema-version', { integrationSchemaVersion: () => undefined }],
    ['review-queue', { queue: () => undefined }],
    ['git', { git: () => undefined }],
    ['worktrees', { worktrees: undefined }],
    ['gates', { gates: () => undefined }],
  ]
  for (const [seam, deps] of seams) {
    const { composition, git, graph, gates, worktrees, queue } = await scenario({ deps })
    const result = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
    assert.equal(result.ok, false, `${seam}: expected a refusal`)
    assert.equal(result.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(result.error.details.integrationSeam, seam)
    assert.equal(result.error.details.reason, 'integration-seam-missing')

    const entry = composition.entries()[0]
    assert.equal(entry.outcome, 'deferred', `${seam}: the call was not attempted`)
    assert.equal(entry.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(composition.stats().deferred, 1)
    assert.equal(composition.operation('op-1'), undefined, `${seam}: nothing was written`)

    // Nothing was read either. The gate seam is the one that matters most: the
    // integrator lands before it asks for gates, so without the precheck a commit
    // would already be in the checkout.
    assert.deepEqual(git.calls, [], `${seam}: git was not asked`)
    assert.deepEqual(graph.calls, [], `${seam}: the graph was not asked`)
    assert.deepEqual(gates.requests, [], `${seam}: no gate run was attempted`)
    assert.deepEqual(worktrees.calls, [], `${seam}: the registry was not asked`)
    assert.deepEqual(queue.calls, [], `${seam}: the queue was not asked`)
  }
})

test('an attempt with no review claim is refused before the repository is touched', async () => {
  const { composition, git, graph } = await scenario({ claims: [] })

  const refused = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.equal(refused.error.details.reason, 'no-review-claim')
  assert.equal(refused.error.details.attemptId, 'A-1')

  assert.equal(composition.operation('op-1'), undefined, 'a refusal at admission writes no ledger row')
  assert.equal(git.commits, 0)
  assert.deepEqual(git.calls.filter(call => call.startsWith('land:')), [])
  assert.equal(graph.tasks.get('T-1').state, 'approved', 'the graph did not move')
  assert.equal(composition.entries()[0].outcome, 'refused')
})

test('the approved claim is the one integrated, and a queued review is refused by its own state', async () => {
  // Two claims of one attempt: the older one was rejected, the newer one approved.
  // The composition must integrate the approval, not the first row it finds.
  const { composition, graph } = await scenario({
    claims: [
      claim({ reviewId: 'R-0', state: 'rejected', requestedAt: 400 }),
      claim({ reviewId: 'R-1', state: 'approved', requestedAt: 600 }),
    ],
  })
  const outcome = unwrap(await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() }))
  assert.equal(outcome.state, 'done')
  assert.equal(graph.tasks.get('T-1').state, 'done')

  // And a claim nobody has decided is refused with the state it actually holds.
  const queued = await scenario({ claims: [claim({ state: 'queued', settledAt: undefined })] })
  const refused = await queued.composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(reasonOf(refused), 'review-not-approved')
  assert.equal(refused.error.details.state, 'queued')
  assert.equal(refused.error.details.reviewId, 'R-1')
  assert.equal(queued.git.commits, 0)
})

test('a live attempt and an open review of the task each refuse the finalize', async () => {
  const live = await scenario({ liveAttempt: true })
  const refusedLive = await live.composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refusedLive.ok, false)
  assert.equal(reasonOf(refusedLive), 'live-attempt')
  assert.deepEqual(refusedLive.error.details.attempts, ['A-2'])
  assert.equal(live.composition.operation('op-1').state, 'landed')

  const open = await scenario({
    claims: [claim(), claim({ reviewId: 'R-2', attemptId: 'A-2', state: 'reviewing', settledAt: undefined })],
  })
  const refusedOpen = await open.composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refusedOpen.ok, false)
  assert.equal(reasonOf(refusedOpen), 'open-review')
  assert.deepEqual(refusedOpen.error.details.reviews, ['R-2'])
  assert.equal(open.composition.operation('op-1').state, 'landed')
})

test('a refused worktree registry is passed through as the typed refusal it is', async () => {
  const { composition, git } = await scenario({ worktrees: { refuse: true } })
  const refused = await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.equal(refused.error.details.integrationSeam, undefined, 'a refusal is not a missing seam')
  assert.equal(composition.entries()[0].outcome, 'refused')
  assert.equal(git.commits, 0)
})

test('the retained window is bounded, frozen, and counted', async () => {
  const { composition } = await scenario({ deps: { store: () => undefined } })
  const capacity = controller.INTEGRATION_CAPACITY
  for (let index = 0; index < capacity + 2; index += 1) {
    await composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta({ operationId: `op-${String(index)}` }) })
  }
  const stats = composition.stats()
  assert.equal(composition.entries().length, capacity)
  assert.equal(stats.retained, capacity)
  assert.equal(stats.evicted, 2)
  assert.equal(stats.deferred, capacity + 2)
  assert.equal(stats.byCode.ADAPTER_UNAVAILABLE, capacity + 2)
  assert.equal(Object.isFrozen(composition.entries()), true)
  assert.equal(composition.operation(''), undefined)
  assert.equal(composition.operation('never-admitted'), undefined)
})

test('a composition mistake fails where it was wired, not as an integration', () => {
  const base = () => ({
    controllerEpoch: () => 1,
    store: () => undefined,
    graph: graphPort({}).port,
    queue: () => undefined,
    git: () => undefined,
    gates: () => undefined,
    attention: attentionWriter(),
    approval: approvalPort(),
    finishCriteria: {
      async factsFor(_taskId, _attemptId, callMeta) {
        return core.ok(Object.freeze({ present: Object.freeze(['diff', 'test-report']), acceptance: 'none' }), callMeta)
      },
    },
    // Full T09: the two non-Git ports are required composition dependencies.
    acceptance: {
      async request() {
        return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused in this suite'))
      },
      async read() {
        return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused in this suite'))
      },
    },
    publication: {
      async publishDeliverable(_request, callMeta) {
        return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused in this suite'), callMeta)
      },
      async publicationOf(_operationId, callMeta) {
        return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'unused in this suite'), callMeta)
      },
    },
    clock: new adapterTesting.FakeClock(1_000),
    integrationSchemaVersion: () => undefined,
    checkout: CHECKOUT,
  })
  assert.ok(controller.createIntegrationComposition(base()), 'a complete set of seams composes')

  assert.throws(() => controller.createIntegrationComposition({}), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), clock: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), graph: {} }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), attention: {} }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), attention: { attention: () => {} } }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), approval: {} }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), approval: { request: () => {} } }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), approval: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), finishCriteria: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), finishCriteria: {} }), TypeError)
  // Full T09 (plan 28 §D1): the two non-Git ports are required for the same reason
  // the finish-criteria port is — a composition that cannot publish or accept must
  // fail where it is wired, not at a `done` it cannot justify.
  assert.throws(() => controller.createIntegrationComposition({ ...base(), acceptance: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), acceptance: {} }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), acceptance: { request: () => {} } }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), publication: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), publication: {} }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), publication: { publishDeliverable: () => {} } }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), checkout: '' }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), checkout: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), store: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), queue: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), git: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), gates: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), integrationSchemaVersion: undefined }), TypeError)
  assert.throws(() => controller.createIntegrationComposition({ ...base(), controllerEpoch: undefined }), TypeError)
})

test('composition fences gate launch after its asynchronous head read', async () => {
  let epoch = 1
  const h = await scenario({ deps: { controllerEpoch: () => epoch } })
  const read = h.git.resolveHead.bind(h.git)
  h.git.resolveHead = async (...args) => {
    const result = await read(...args)
    if (h.composition.operation('op-1')?.state === 'landed') epoch = undefined
    return result
  }
  const result = await h.composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'LEASE_LOST')
  assert.equal(h.gates.calls.length, 0)
  assert.equal(h.composition.operation('op-1').state, 'landed')
  assert.equal(h.composition.operation('op-1').refusal, null)
})

test('composition fences attention writes after a failed move and asynchronous reread', async () => {
  let epoch = 1
  const h = await scenario({
    deps: { controllerEpoch: () => epoch },
    git: { conflict: true },
    graph: { refusals: [{ to: 'needs-attention', code: 'STALE_REVISION', why: 'concurrent movement' }] },
  })
  const read = h.graph.port.get.bind(h.graph.port)
  h.graph.port.get = async (...args) => {
    const task = await read(...args)
    if (h.graph.commands.some(command => command.to === 'needs-attention')) epoch = undefined
    return task
  }
  const result = await h.composition.integrate({ attemptId: 'A-1', expectedRevision: 3, meta: meta() })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'LEASE_LOST')
  assert.equal(h.graph.commands.filter(command => command.to === 'needs-attention').length, 1)
  assert.equal(h.attention.raised.length, 0)
  assert.equal(h.attention.decisions.length, 0)
  assert.equal(h.composition.operation('op-1').state, 'landing')
})

test('the suite drives the composition through injected fakes: no process, no repository', () => {
  const source = readFileSync(new URL(import.meta.url), 'utf8')
  const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1])
  assert.deepEqual(
    imports.filter(specifier => specifier.startsWith('node:')).sort(),
    ['node:assert/strict', 'node:fs', 'node:os', 'node:path', 'node:test', 'node:url'],
    'no child process and no git client may be imported by this suite',
  )
  assert.equal(imports.some(specifier => specifier.includes('child_process')), false)
})
