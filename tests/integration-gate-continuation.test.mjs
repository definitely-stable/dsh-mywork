/**
 * The T05-D2a composed acceptance suite: an approved review becomes a durable human
 * decision, the decision is answered by an operator, and only then does the
 * integrator land, gate and finalize the work — on the **real** application
 * composition (`createMyWorkApplication`), a real SQLite state under `.tmp`, and
 * fake session, Git, evidence and clock adapters. No model call happens anywhere.
 *
 * ## What this suite claims
 *
 * The design note (`.work/plan-v0.3/evidence/stage5-t05d2a-design-2026-11-04.md:169-183`)
 * states the slice's acceptance, and each scenario below is one line of it:
 *
 * 1. an approved review makes the **continuation** start the integration: exactly one
 *    durable decision request is filed, the task stays `approved`, and Git is not
 *    touched while the decision is pending;
 * 2. repeated reconciliations with no answer file no second decision and land nothing;
 * 3. the operator answers `approve` and the next reconciliation lands exactly once,
 *    gates the landed head, and closes the task; a restart and a replay of the same
 *    operation identity create no second merge and no second decision;
 * 4. the operator answers `reject` and the operation settles as a typed
 *    `GATE_CANCELLED` refusal with `needs-attention`, zero lands;
 * 5. the decision's declared 24h deadline passes on the fake clock: `GATE_EXPIRED`
 *    with the catalogue's `human-gate-deadline-exceeded` attention, zero lands, and a
 *    late answer is refused by the durable store;
 * 6. a decision bound to another head is `STALE_APPROVAL`: the integrator refuses
 *    before any Git effect.
 *
 * The composition's own facts are asserted before any of that runs: with the
 * production seams, `attempts.missing=[]`, `reviewPath.composed`, `integration.missing=[]`
 * (the production attention **and** approval pair is composed), `integration.approval.composed`,
 * and a composed `integrationContinuation`.
 *
 * ## How the harness relates to `tests/stage4-gate.test.mjs`
 *
 * Both suites raise the same deployment: the same graph fixture (`R-76`: the
 * projection binds what it was told), the same committing fake session (`R-73`),
 * the same real gate processes, the same evidence witness, and the same
 * `preparedHome` team declaration. The differences are the slice's own:
 *
 * - **No integration seam is injected.** The application is composed exactly as
 *   `index.ts` delivers it: production `IntegrationAttentionWriter` and
 *   `IntegrationApprovalPort` over the application's own store and the T07-C
 *   decision records, so a pass here is a pass of the delivered composition.
 * - **The integration is not called by the test.** The review is approved through
 *   the application's verb (`app.reviewPath.rule`), and the integration is started
 *   and resumed by `app.integrationContinuation` on the application's own safety
 *   tick, activation and `resumeAdmission` — tracked, never awaited, exactly as
 *   the deployment drives it. The test only advances the fake clock and waits for
 *   durable state.
 * - **The human is the operator surface.** Answers go through
 *   `app.humanDecisions.answer` with the server-established owner actor — the same
 *   command the HTTP route is bound to — never through a store write.
 *
 * ## Negative controls this suite is built to catch (recorded mutation runs)
 *
 * - **M1 — the gate removed.** Force the `ensureApproval` read in
 *   `packages/execution/src/integrator.ts` to answer `approved` regardless of the
 *   decision: scenario 1 must fail because the integration lands with a decision
 *   still pending (the recorded run is in `.tmp/wp4-mutations/`).
 * - **M2 — the start duplicated.** Make
 *   `integrationOperationId(reviewId)` in
 *   `packages/controller/src/integration-continuation.ts` non-deterministic (a
 *   per-pass suffix): scenario 2 must fail because a second operation row and a
 *   second decision appear.
 *
 * Both are exercised as: back up the file under `.tmp/wp4-mutations/`, mutate,
 * rebuild the workspace, run this suite (must exit non-zero), restore, rebuild,
 * run again (must exit zero).
 *
 * ## What this suite does not prove
 *
 * No live runtime or model is composed: the review verdict is the operator's
 * `app.reviewPath.rule` call, not an autonomous reviewer session, and the worker's
 * run is the committing fake. A crash *between* `land()` and `finalize()` is not
 * injectable from the application surface; the restart is therefore exercised after
 * `done`, together with an explicit replay of the settled operation identity. The
 * expired-gate scenario needs a lease longer than the 24h deadline (48h) and a
 * single fake-clock jump, which is a limit of the clock fixture, not of the gate.
 * The configuration-drift arm of `STALE_APPROVAL` is covered by the WP2 unit test;
 * this suite proves the head-binding arm end-to-end.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

scratchDshHome('integration-gate-continuation')
assertScratchHome()

/** Repository root, derived from this file: every artefact below is addressed from here. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The domain: the transition table, the error type, and the workspace config resolver. */
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

/** The adapter registry and its contract negotiation. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

// The acceptance reads the derived identities the continuation and the approval
// carrier publish. A bundle without them is stale, and a stale bundle must fail
// here rather than assert a shape the deployment no longer has.
for (const exported of ['integrationOperationId', 'integrationApprovalDecisionId', 'DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS']) {
  if (controller[exported] === undefined) {
    throw new Error(
      `integration-gate-continuation: packages/controller/lib/index.js does not carry ${exported}, `
        + 'so the T05-D2a composition cannot be observed; rebuild the controller bundle',
    )
  }
}

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Lease window every default application in this suite holds the controller scope with. */
const LEASE_MS = 300_000

/**
 * Lease window of the expired-gate scenario.
 *
 * The gate deadline is 24h and the scenario jumps the fake clock past it; a lease
 * shorter than the jump would lapse on the leap (the heartbeat reads the jumped
 * clock), so this scenario holds a 48h window and the jump still lands inside it.
 */
const EXPIRY_LEASE_MS = 48 * 60 * 60 * 1000

/** Reading the injected clock starts at. */
const START_MS = 1_000

/** Period of the scheduler's safety tick, in milliseconds (§16.2). */
const INTERVAL_MS = 60_000

/** The workspace the fixtures declare, and the one every admission names. */
const WORKSPACE_ID = 'W-1'

/** The one task of every pipeline scenario. */
const TASK_ID = 'T-1'

/** The agent identity the tick draws from, and the attempt's worker. */
const AGENT_ID = 'Neo-1'

/** The base commit the shared checkout is on, and the one the saga pins the attempt to. */
const BASE_SHA = 'a'.repeat(40)

/** The head the fake session's commit leaves the attempt's checkout on. */
const COMMIT_SHA = '0'.repeat(39) + '1'

/** A head no operation of this suite is bound to: the stale-decision scenario's foreign head. */
const FOREIGN_HEAD_SHA = 'f'.repeat(40)

/** The diff hash the fake git answers for every head it knows. */
const DIFF_HASH = 'd'.repeat(64)

/** The revision of the applied `workflow` configuration layer this deployment resolved. */
const WORKFLOW_LAYER_REVISION = 314_159

/** The fake session identity the run reports; never a real platform session. */
const SESSION_ID = 'session-gate-continuation-1'

/** The decision's operation key (§7): task, revision read from the graph, agent. */
const OPERATION_ID = `scheduler-claim:${TASK_ID}:r1:${AGENT_ID}`

/** The attempt the §9 saga creates under that key (`execution/src/service.ts:513`). */
const ATTEMPT_ID = `attempt-${OPERATION_ID}`

/** The reviewer identity every verdict in this suite is ruled by; never the worker's. */
const REVIEWER_ID = 'Trinity-1'

/** The reviewer grant a deployment rules with: an agent identity and no write permission. */
const REVIEWER = Object.freeze({ kind: 'agent', grant: Object.freeze({ agentId: REVIEWER_ID }) })

/** The owner the server establishes for an answer; the HTTP route stamps the same actor. */
const OWNER = Object.freeze({ kind: 'owner', id: 'owner' })

/** The gate deadline the deployment declares, read from the bundle, never typed here. */
const DEADLINE_MS = controller.DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS


/** Temporary directories this suite created, removed at the end. */
const dirs = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`wp4-gate: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of dirs) {
    // Windows keeps a handle on a freshly written SQLite file for a moment, so the
    // removal is retried — and the path is checked first, because the removal below
    // is recursive and the only directories this suite may address are its own.
    assert.ok(dir.startsWith(scratchRoot), `refusing to remove ${dir}, which is not inside ${scratchRoot}`)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    } catch (error) {
      process.stderr.write(`wp4-gate: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh directory inside the scratch tree. */
function tempDir(prefix = 'wp4-gate-') {
  const dir = mkdtempSync(join(scratchRoot, prefix))
  dirs.push(dir)
  return dir
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`wp4-gate: timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Unwrap a successful `Result`, naming the refusal when it is not one. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The refusal of a `Result` this suite expected to fail. */
function refusal(result) {
  assert.equal(result.ok, false, 'expected a refusal')
  return result.error
}

/** One raw `SELECT` against the controller's own SQLite file, through its store. */
function rawRows(app, sql, ...params) {
  return app.store.read(reader => reader.all(sql, ...params).map(row => ({ ...row })))
}

/** The review claims the composition queued, oldest first. */
function reviewRows(app) {
  return rawRows(app, 'SELECT * FROM review_claim ORDER BY requested_at, review_id')
}

/**
 * The durable attempt rows of one task, in insertion order.
 *
 * `rowid` rather than `created_at`: this suite's clock does not move between the
 * two attempts of a rejection, so a timestamp tie would make the order a coin
 * toss — and "the successor is the second row" is exactly what is being read.
 */
function attemptRows(app, taskId = TASK_ID) {
  return rawRows(
    app,
    'SELECT rowid, attempt_id, task_id, agent_id, state, revision, fence, controller_epoch, operation_id, '
      + 'lease_expires_at, settled_at FROM attempt WHERE task_id = ? ORDER BY rowid',
    taskId,
  )
}

/** The worktree bindings of one task's attempts, in insertion order. */
function worktreeRows(app, taskId = TASK_ID) {
  return rawRows(
    app,
    'SELECT worktree.rowid, worktree.attempt_id, worktree.path, worktree.branch, worktree.base_sha, '
      + 'worktree.head_sha, worktree.settled_at FROM attempt_worktree AS worktree '
      + 'JOIN attempt ON attempt.attempt_id = worktree.attempt_id '
      + 'WHERE attempt.task_id = ? ORDER BY worktree.rowid',
    taskId,
  )
}

/** The `gate-result` verdicts of one attempt: the rows that name it. */
function gateVerdicts(app, attemptId) {
  return rawRows(
    app,
    "SELECT artifact_id, hash, attempt_id FROM artifacts WHERE kind = 'gate-result' AND attempt_id = ? "
      + 'ORDER BY artifact_id',
    attemptId,
  )
}

/** One artifact of the composition's own store, decoded as JSON. */
function artifactJson(app, row) {
  const stored = app.evidence.artifacts.get({ artifactId: row.artifact_id, hash: row.hash })
  return JSON.parse(new TextDecoder().decode(stored.bytes))
}

/** The integration ledger of the composition's own database. */
function integrationRows(app) {
  return rawRows(
    app,
    'SELECT operation_id, state, task_id, attempt_id, commit_sha, landed_head_sha FROM integration_operation '
      + 'ORDER BY operation_id',
  )
}

/** The model policy the fixture blueprint prefers; `deepseek` is the mounted provider. */
const MODEL_POLICY = Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] })

/** The durable identity the tick can draw from: one sleeping worker. */
function workerAgent() {
  return {
    identity: {
      id: AGENT_ID,
      name: AGENT_ID,
      roleId: 'backend-developer',
      blueprintId: 'backend-developer-default',
      blueprintRevision: 17,
      status: 'sleeping',
      workspaceOverlays: [],
      sessionRefs: [],
      performanceRefs: [],
      experienceRefs: [],
      learningProvenance: [],
      revision: 3,
    },
    role: {
      id: 'backend-developer',
      contractRevision: 4,
      strategyRevision: 7,
      contract: {
        purpose: 'Implement backend changes',
        requiredCapabilities: ['workspace.read', 'shell'],
        workflowPermissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
        prohibitedActions: ['approve own work'],
        outputContract: 'A diff plus the commands that verify it',
        reviewContract: 'An independent reviewer sees the diff and the evidence',
      },
      strategy: {
        researchApproach: ['read the failing test first'],
        strategyModules: ['small-diff'],
        modelPolicy: MODEL_POLICY,
        skillPolicy: { allowed: ['testing'], denied: [] },
        learningPolicy: { strategyEvolution: true, memoryPromotion: false },
      },
    },
    blueprint: {
      id: 'backend-developer-default',
      revision: 17,
      roleId: 'backend-developer',
      modelPolicy: MODEL_POLICY,
      reasoning: 'high',
      preset: 'wp4-preset',
      permissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
      skills: [],
      pool: 'workers',
    },
  }
}

/** One enabled workspace with room in the worker pool and no budget ceiling. */
function workerWorkspace(root) {
  return {
    workspaceId: WORKSPACE_ID,
    enabled: true,
    root,
    harnessPolicy: 'workspace-write',
    pools: {
      workers: { minActive: 0, maxActive: 6 },
      reviewers: { minActive: 0, maxActive: 2 },
    },
    roles: {},
    limits: { maxWorkers: 4, maxReviewers: 2 },
    budget: {},
    ledgers: [],
  }
}

/**
 * A home prepared by a setup application that is then stopped.
 *
 * The setup application is composed without adapters and without scheduler sources,
 * so it never arms and decides nothing; what it leaves behind is the durable team
 * declaration the tick's projection and the launch's preset lookup both read.
 * @param clock - the injected clock both applications read.
 * @param instanceId - identity the setup application holds the scope under.
 * @param root - the shared checkout the workspace is declared at.
 * @returns the home directory carrying the declarations.
 */
async function preparedHome(clock, instanceId, root) {
  const home = tempDir(`wp4-gate-${instanceId}-home-`)
  const setup = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS, instanceId })
  started.push(setup)
  await setup.start()
  const agent = workerAgent()
  // The workspace is rooted in the checkout its attempts are cut from (§19):
  // the launch claims nothing for a workspace that declares another root.
  const workspace = workerWorkspace(root)
  setup.store.transaction(tx => {
    tx.run(
      `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
      agent.identity.id,
      JSON.stringify(agent.identity),
      JSON.stringify(agent.role),
      JSON.stringify(agent.blueprint),
    )
    tx.run(
      `INSERT INTO ${controller.TEAM_WORKSPACE_TABLE} `
        + '(workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      workspace.workspaceId,
      1,
      null,
      workspace.root,
      workspace.harnessPolicy,
      JSON.stringify(workspace.pools),
      JSON.stringify(workspace.roles),
      JSON.stringify(workspace.limits),
      null,
      JSON.stringify(workspace.budget),
      JSON.stringify(workspace.ledgers),
    )
  })
  await setup.stop()
  return home
}

/**
 * The task graph the tick decides against, with the attempt binding of `R-76`.
 *
 * It is a real state machine rather than a recording stub: every transition is
 * judged against the domain's own table and the revision the caller observed, so a
 * walk the composition performs is a walk the domain allows. Two properties are the
 * ones this gate is about:
 *
 * - **`transition` writes no binding.** The domain holds an attempt for every task in
 *   `assigned` (`core/src/task.ts:147-154`), and no state move carries it — a
 *   *coherent* graph would have to synthesize `attempt-<operationId>` here, which is
 *   exactly what `R-76` forbids a backend to guess;
 * - **`bindAttempt` records only what it was handed**, with the `expectedRevision`
 *   precondition (delta 2г): a late saga that passes a revision the task has moved
 *   past is refused with `STALE_REVISION` instead of silently re-binding a task
 *   somebody else owns.
 *
 * The `applied()` journal interleaves the moves and the binding writes, which is what
 * makes "the projection binds immediately after it moves the task into `assigned`"
 * an observation rather than a promise.
 * @param options - `quietReady: true` makes `ready()` answer with nothing, so a
 *   scenario can claim by hand without a tick racing it.
 */
function graphFixture(options = {}) {
  const tasks = new Map([[
    TASK_ID,
    {
      id: TASK_ID,
      workspaceId: WORKSPACE_ID,
      title: 'Task 1',
      description: 'Do the work',
      state: 'ready',
      revision: 1,
      dependsOn: [],
    },
  ]])
  const edges = []
  const applied = []
  const bindings = []
  return {
    tasks,
    bindings,
    /** Every applied edge and binding write, in the order the graph saw them. */
    applied: () => [...applied],
    task: () => Object.freeze({ ...tasks.get(TASK_ID) }),
    /** The applied edges, as `from->to`, which is the journal every check reads. */
    journal: () => edges.map(edge => `${edge.from}->${edge.to}`),
    port: {
      capabilities: async () => ({
        adapterId: 'wp4-graph',
        contractVersion: 'taskgraph/v1',
        capabilities: {},
        source: 'declared',
      }),
      get: async id => {
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => {
        if (options.quietReady === true) return []
        return tasks.get(TASK_ID).state === 'ready' ? [Object.freeze({ id: TASK_ID })] : []
      },
      blocked: async () => [],
      claim: async () => Object.freeze({ won: true }),
      transition: async command => {
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
          throw new core.MyWorkError(
            'STALE_REVISION',
            `task "${command.id}" is at revision ${task.revision}, not ${command.expectedRevision}`,
          )
        }
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `the graph refuses "${task.state}" -> "${command.to}"`)
        }
        edges.push(Object.freeze({
          id: command.id,
          from: task.state,
          to: command.to,
          operationId: command.meta?.operationId ?? '',
        }))
        applied.push(`transition:${task.state}->${command.to}`)
        const next = { ...task, state: command.to, revision: task.revision + 1 }
        // `R-76`: a state move carries no binding, and the invariants of the states
        // that do not hold an attempt forbid one. Nothing here invents an id.
        if (command.to !== 'assigned' && command.to !== 'executing') delete next.activeAttemptId
        tasks.set(command.id, next)
        return Object.freeze({ ...next })
      },
      bindAttempt: async command => {
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
          throw new core.MyWorkError(
            'STALE_REVISION',
            `task "${command.id}" is at revision ${task.revision}, not ${command.expectedRevision}`,
          )
        }
        const next = { ...task, activeAttemptId: command.attemptId }
        tasks.set(command.id, next)
        bindings.push(Object.freeze({
          id: command.id,
          attemptId: command.attemptId,
          expectedRevision: command.expectedRevision ?? null,
          observedRevision: task.revision,
          operationId: command.meta?.operationId ?? '',
        }))
        applied.push(`bindAttempt:${command.attemptId}`)
        return Object.freeze({ ...next })
      },
      dependencies: async () => [],
      mutatePlan: async () => ({
        mode: 'atomic',
        created: {},
        addedDependencies: [],
        removedDependencies: [],
      }),
      doctor: async () => [],
    },
  }
}

/**
 * The deployment's `GitPort`: a table of heads and patch hashes, never a process.
 *
 * `commit` is the only writer, and it moves the target's head — which is what lets
 * the fake **session** commit (`R-73`'s premise) and what makes the integration's
 * "the head moved" a fact rather than a promise. Every head a commit creates answers
 * the same diff hash, so an approval that re-reads the checkout finds the artifact
 * it approved.
 * @param checkout - the shared checkout of the deployment.
 */
function gitFixture(checkout) {
  const heads = new Map([[checkout, BASE_SHA]])
  const patches = new Map([[BASE_SHA, DIFF_HASH]])
  const calls = []
  let commits = 0
  return {
    heads,
    patches,
    calls,
    get commits() {
      return commits
    },
    port: {
      async resolveHead(cwd, meta) {
        calls.push(`resolveHead:${cwd}`)
        return core.ok(heads.get(cwd) ?? BASE_SHA, meta)
      },
      async diffHash(cwd, baseSha, headSha, meta) {
        calls.push(`diffHash:${cwd}`)
        return core.ok(patches.get(headSha) ?? DIFF_HASH, meta)
      },
      async isClean(cwd, meta) {
        calls.push(`isClean:${cwd}`)
        return core.ok(true, meta)
      },
      async commit(request, meta) {
        calls.push(`commit:${request.cwd}`)
        commits += 1
        const sha = String(commits).padStart(40, '0')
        heads.set(request.cwd, sha)
        patches.set(sha, DIFF_HASH)
        return core.ok(sha, meta)
      },
      async land(request, meta) {
        calls.push(`land:${request.cwd}`)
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
    },
  }
}

/**
 * The worktree registry: one **real** directory per attempt.
 *
 * The directory exists because the gates of the policy run inside it: a gate is a
 * real process with `cwd` set to the attempt's checkout. The checkout starts on the
 * base commit the saga pinned, and the fake session's commit is what moves it.
 * @param root - directory the registrations live under.
 * @param git - the git fake whose head table a registration seeds.
 */
function worktreeFixture(root, git, appOf = () => undefined) {
  const registrations = new Map()
  const calls = []
  /**
   * The durable binding of one attempt, when the in-memory registry does not know it.
   *
   * A deployment's registry is a snapshot that must be **seeded from `attempt_worktree`**
   * (`worktree-adapter/src/index.ts:11`, `adapter.ts:76-84`); nothing in `packages/**`
   * does that seeding, and since `R-81г` the worker never calls `prepare`, so an attempt
   * whose checkout the claim registered is invisible to this map. Reading the row is
   * what a correctly seeded deployment does, and it is what makes the integrator's
   * `resolve` answer about the checkout the attempt really ran in.
   */
  function durable(attemptId) {
    const app = appOf()
    if (app === undefined) return undefined
    const [row] = rawRows(
      app,
      'SELECT path, branch, base_sha FROM attempt_worktree WHERE attempt_id = ?',
      attemptId,
    )
    if (row === undefined) return undefined
    return Object.freeze({
      attemptId,
      workspaceId: WORKSPACE_ID,
      taskId: TASK_ID,
      path: row.path,
      branch: row.branch,
      baseSha: row.base_sha,
    })
  }
  return {
    registrations,
    calls,
    port: {
      async prepare(request, meta) {
        calls.push(`prepare:${request.attemptId}`)
        if (registrations.has(request.attemptId)) {
          return core.fail(
            new core.MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: the worktree of "${request.attemptId}" is already registered`,
              { details: { refusal: 'WORKTREE_ALREADY_REGISTERED', attemptId: request.attemptId } },
            ),
            meta,
          )
        }
        // `:` is legal in an attempt id and not in a Windows path, so the directory
        // is named by a path-safe spelling of the same identity.
        const path = join(root, request.attemptId.replace(/[^A-Za-z0-9._-]/g, '_'))
        mkdirSync(path, { recursive: true })
        git.heads.set(path, request.baseSha)
        const registration = Object.freeze({
          attemptId: request.attemptId,
          taskId: request.taskId,
          workspaceId: request.workspaceId,
          path,
          branch: `mywork/${request.taskId}-${request.attemptId}`,
          baseSha: request.baseSha,
        })
        registrations.set(request.attemptId, registration)
        return core.ok(registration, meta)
      },
      async resolve(attemptId, meta) {
        calls.push(`resolve:${attemptId}`)
        const registration = registrations.get(attemptId) ?? durable(attemptId)
        if (registration === undefined) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" has no worktree`, {
              details: { refusal: 'WORKTREE_MISSING', attemptId },
            }),
            meta,
          )
        }
        return core.ok(registration, meta)
      },
      async cleanup() {
        throw new Error('the pipeline never cleans an attempt worktree up')
      },
      async list() {
        throw new Error('the pipeline never lists worktrees')
      },
    },
  }
}

/**
 * The fake session of one attempt: it **commits** before it reports.
 *
 * The commit is the whole point. `R-73`'s repair reads the attempt's head in the
 * moment of the gates, so an attempt that never moved its checkout would prove
 * nothing about the pin; this port moves it, and the mounted `gateHeadReader` is
 * what makes the gates answer about the moved head instead of the base.
 * @param git - the git fake the commit is written through.
 */
function runFixture(git) {
  const calls = []
  const sessions = new Map()
  return {
    calls,
    port: {
      async run(request, meta) {
        const entry = { attemptId: request.attemptId, runId: request.runId, cwd: request.worktree.path }
        calls.push(entry)
        if (sessions.has(request.runId)) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${request.runId}" was already started`, {
              details: { runId: request.runId, reason: 'run-already-started' },
            }),
            meta,
          )
        }
        // One session per attempt: the platform opens an idle-instance binding for the
        // session a run reports, and a binding is opened once and closed, never reused.
        // A successor reusing the first attempt's session id would be refused —
        // correctly — so the fixture names each run's session after its own attempt.
        const sessionId = request.attemptId === ATTEMPT_ID ? SESSION_ID : `session-${request.attemptId}`
        sessions.set(request.runId, sessionId)
        const committed = await git.port.commit(
          { cwd: request.worktree.path, message: 'wp4: the fake session commits its work' },
          meta,
        )
        if (!committed.ok) return core.fail(committed.error, meta)
        entry.commitSha = committed.value
        return core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId,
            artifactRefs: Object.freeze([]),
          }),
          meta,
        )
      },
      async resume(request, meta) {
        return core.fail(
          new core.MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the stage-4 fixture resumes no session', {
            details: { member: 'runtime.resume', attemptId: request?.attemptId ?? null },
          }),
          meta,
        )
      },
      async status(runId, meta) {
        return core.ok(Object.freeze({ runId, running: false }), meta)
      },
    },
  }
}

/** The adapter registry: one task graph, and the catalog route the decision needs. */
function adapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'wp4-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'wp4-catalog',
    contractVersion: adapterSdk.portContractVersion('model-catalog'),
    capabilities: {},
    create: () => ({
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [],
    }),
  })
  return registry
}

/** One gate spec: an executable, its argv, a bound — and no shell anywhere. */
function nodeGate(id, script) {
  return Object.freeze({ id, command: NODE, args: Object.freeze(['-e', script]), timeoutMs: 30_000 })
}

/**
 * The workspace's gate set, as a deployment states it in `gatePolicies`.
 *
 * Both gates pass everywhere: the attempt's run happens in the attempt's own
 * checkout and the integration's in the shared one, and this suite is about the head
 * the verdicts are about, not about a red gate (which step 7 already pins).
 */
function policyOf() {
  return Object.freeze({
    workspaceId: WORKSPACE_ID,
    gates: Object.freeze([
      nodeGate('unit', "process.stdout.write('unit ok\\n')"),
      nodeGate('lint', "process.stdout.write('lint ok\\n')"),
    ]),
  })
}

/**
 * The §6.3 resolution of the workspace the attempt runs in, built by the canon
 * resolver — never by hand (`R-70`).
 *
 * One applied layer document, and it is the `workflow` layer: the snapshot's
 * `workflow` revision must be **this document's own revision**, which is what makes
 * the assertion in the main test a statement about the source of the number rather
 * than about a number arriving.
 */
function workspaceConfig() {
  const resolved = core.resolveWorkspaceConfig(
    {
      workspaceId: WORKSPACE_ID,
      mode: 'inherit',
      layers: [{ layer: 'workflow', revision: WORKFLOW_LAYER_REVISION, values: { workflowId: 'wf-wp4' } }],
      revisions: core.createConfigRevisionRegistry(),
    },
    core.defineOperationMeta({ operationId: 'wp4-config:W-1', correlationId: 'wp4' }),
  )
  assert.equal(resolved.ok, true, resolved.ok ? '' : `the fixture resolution failed: ${resolved.error.message}`)
  assert.equal(resolved.value.layerRevisions.workflow, WORKFLOW_LAYER_REVISION, 'the layer really was applied')
  return resolved.value
}

/** The §29 provenance of the route the deployment selected for the attempt. */
function routeProvenance() {
  return Object.freeze({
    route: Object.freeze({ provider: 'deepseek', model: 'flash' }),
    role: 'preferred',
    contextWindow: 128_000,
    evaluations: Object.freeze([]),
  })
}

/**
 * Everything one pipeline scenario composes over, except the application itself.
 * @param options - `quietReady` (the graph answers `ready()` with nothing).
 */
function fixture(options = {}) {
  const dir = tempDir()
  const checkout = join(dir, 'checkout')
  const worktreesRoot = join(dir, 'worktrees')
  mkdirSync(checkout, { recursive: true })
  mkdirSync(worktreesRoot, { recursive: true })
  const clock = new adapterTesting.FakeClock(START_MS)
  const git = gitFixture(checkout)
  const worktrees = worktreeFixture(worktreesRoot, git, () => app)
  const graph = graphFixture(options)
  const run = runFixture(git)
  // `R-70`: the **production** context seam, over a resolution the canon resolver
  // built. A fixture snapshot here would make the `workflow` revision a number this
  // suite wrote down instead of the applied layer's.
  const context = controller.createAttemptContextPort({
    route: routeProvenance(),
    workspaceConfig: workspaceConfig(),
    clock,
  })
  const evidenceCalls = []
  let app
  const pieces = {
    dir,
    checkout,
    worktreesRoot,
    clock,
    git,
    worktrees,
    graph,
    run,
    context,
    evidenceCalls,
    /** The last package the evidence seam assembled, for a replay of the admission. */
    lastEvidence: undefined,
    /** The references the run handed the seam, in the order they arrived. */
    lastRefs: undefined,
    app: () => app,
    setApp: value => {
      app = value
    },
    /**
     * The evidence seam of the deployment (`R-74`, `D6`).
     *
     * The refs a review needs are produced by whoever ran the attempt, so the
     * composition injects this seam rather than inventing them. What this one does is
     * exactly what a deployment may do with them, and nothing more:
     *
     * - it **classifies** the references it was handed by reading each artifact's
     *   own metadata kind out of the Artifact Store — the references choose the
     *   artifacts, never a query over durable rows that would let this seam decide
     *   for itself which evidence existed;
     * - it refuses, with a typed failure, a request that carries no snapshot, no
     *   worker report or no gate verdict: an incomplete package is not completed here;
     * - the **reviewed head** is read out of a `gate-result` of this very run, which
     *   is what makes the review speak about the head the gates answered about;
     * - the **diff** and the **checkpoint** are this deployment's own statements —
     *   `kind='diff'` has no producer in `packages/**` (`R-74` names that gap), and
     *   the checkpoint is what the reject arm's handoff has to carry.
     */
    evidence: {
      async assemble(request) {
        const artifacts = app.evidence.artifacts
        const classified = request.artifactRefs.map(ref => Object.freeze({ ref, artifact: artifacts.get(ref) }))
        const kindOf = row => row.artifact.metadata.kind
        const snapshot = classified.find(row => kindOf(row) === 'context-snapshot')
        const report = classified.find(row => kindOf(row) === 'worker-report')
        const gates = classified.filter(row => kindOf(row) === 'gate-result')
        evidenceCalls.push(Object.freeze({
          attemptId: request.attemptId,
          refs: request.artifactRefs.map(ref => `${ref.artifactId}#${ref.hash.slice(0, 8)}`),
          kinds: classified.map(kindOf),
        }))
        pieces.lastRefs = request.artifactRefs
        if (snapshot === undefined || report === undefined || gates.length === 0) {
          return core.fail(
            new core.MyWorkError(
              'ADAPTER_UNAVAILABLE',
              `dsh-mywork: the run of attempt "${request.attemptId}" handed no ${snapshot === undefined ? 'context snapshot' : gates.length === 0 ? 'gate verdict' : 'worker report'}, `
                + 'so there is no package to review and none is invented here',
              { details: { attemptId: request.attemptId, kinds: classified.map(kindOf) } },
            ),
            request.meta,
          )
        }
        const headSha = JSON.parse(
          new TextDecoder().decode(gates[0].artifact.bytes),
        ).headSha
        // The checkout is read from the **durable binding**, not from the fixture's
        // in-memory registry: since `R-81г` the worker adopts the row and never asks the
        // port, so the registry is no longer the truth about where an attempt ran — and
        // for the rejection's successor it never learns at all.
        const [binding] = rawRows(
          app,
          'SELECT path, branch, base_sha FROM attempt_worktree WHERE attempt_id = ?',
          request.attemptId,
        )
        assert.notEqual(binding, undefined, `the store holds no worktree binding for "${request.attemptId}"`)
        const registration = { path: binding.path, branch: binding.branch, baseSha: binding.base_sha }
        const diffHash = unwrap(
          await pieces.git.port.diffHash(registration.path, registration.baseSha, headSha, request.meta),
        )
        const diff = artifacts.put({
          artifactId: `diff-${request.attemptId}`,
          kind: 'diff',
          workspaceId: request.workspaceId,
          correlationId: 'wp4-review',
          contentType: 'text/x-diff',
          bytes: new TextEncoder().encode('--- a/work.txt\n+++ b/work.txt\n'),
          taskId: request.taskId,
          attemptId: request.attemptId,
        }).ref
        const checkpoint = artifacts.put({
          artifactId: `checkpoint-${request.attemptId}`,
          kind: 'checkpoint',
          workspaceId: request.workspaceId,
          correlationId: 'wp4-review',
          contentType: 'application/json',
          bytes: new TextEncoder().encode(JSON.stringify({ attemptId: request.attemptId, note: 'the reviewer checkpoint' })),
          taskId: request.taskId,
          attemptId: request.attemptId,
        }).ref
        const assembled = Object.freeze({
          reviewed: Object.freeze({ headSha, diffHash }),
          diff,
          gates: Object.freeze(gates.map(row => row.ref)),
          workerReport: report.ref,
          contextSnapshot: snapshot.ref,
          checkpoint,
        })
        pieces.lastEvidence = assembled
        return core.ok(assembled, request.meta)
      },
    },
  }
  return pieces
}

/**
 * The application under test, composed exactly as a deployment composes one.
 *
 * Every step-8 mount is here: `gateHeadReader` (into the composed gate port **and**
 * the worker, `R-73`), the real `attemptContext` port over the real resolution
 * (`R-70`), the witness as `reviewEvidence` (`R-74`), and the carrier the integrator
 * escalates through. The `attemptRun` port is the committing fake; the DSH row that
 * carries the `attemptRuntime` switch is never raised by this suite.
 * @param home - the isolated home the controller opens its state under.
 * @param pieces - the scenario's fixture.
 * @param options - the instance identity, and the seams left out for a negative control.
 */
function application(home, pieces, options = {}) {
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: pieces.clock,
    leaseMs: options.leaseMs ?? LEASE_MS,
    instanceId: options.instanceId ?? 'wp4',
    adapters: adapters(pieces.graph),
    // `instances` is the one source this deployment cannot answer: there is no
    // `agentLiveness` port here. Overriding it is what makes `missingSources()`
    // empty — and therefore arms the scheduler — without pretending this root can
    // answer a liveness question it has no registry for.
    schedulerStateSources: { instances: { read: () => [] } },
    attemptRun: pieces.run.port,
    attemptIsolation: Object.freeze({
      worktrees: pieces.worktrees.port,
      repository: pieces.checkout,
      git: pieces.git.port,
    }),
    attemptContext: pieces.context,
    reviewEvidence: pieces.evidence,
    // These fixtures name gates `unit`/`lint`, not the ADR028 verification
    // vocabulary; D-31-5's global default is proven by the work-types E2E and
    // the production provider tests. This pipeline suite keeps its own scope
    // with the explicit historical opt-out.
    enforceVerification: false,
    // T05-D2a: the escalation carrier and the human approval gate are one pair, and
    // the application composes the production pair from its own store and the
    // durable decision records when neither half is injected. That is deliberate:
    // this suite exercises the delivered composition, never a fake half of it.
    gatePolicies: Object.freeze([policyOf()]),
    // `R-73`: the gates and the worker share one reader, so the pin, the verdicts and
    // the approval speak about one head — the one the fake session's commit left.
    gateHeadReader: async cwd => pieces.git.heads.get(cwd) ?? BASE_SHA,
  })
  pieces.setApp(app)
  started.push(app)
  return app
}

/**
 * Compose one pipeline scenario and bring it up.
 *
 * `start()` awaits the startup tick but not the launch the tick tracked, so this
 * waits for the two records the run produces, in the order it produces them: the
 * attempt launch first, then the review-path record.
 * @param name - instance identity, and the prefix a failure names.
 * @param options - the scenario's options, as {@link fixture} reads them.
 */
async function startScenario(name, options = {}) {
  const pieces = fixture(options)
  const home = await preparedHome(pieces.clock, name, pieces.checkout)
  const app = application(home, pieces, { ...options, instanceId: name })
  await app.start()
  await waitFor(() => app.attempts.entries().length >= 1, `the attempt launch record of ${name}`)
  await waitFor(() => app.reviewPath.entries().length >= 1, `the review-path record of ${name}`)
  return { home, pieces, app }
}

/** The checkout one attempt's review is about, as the registry registered it. */
function worktreeOf(pieces, attemptId) {
  const registration = pieces.worktrees.registrations.get(attemptId)
  assert.notEqual(registration, undefined, `the registry holds no worktree for "${attemptId}"`)
  return registration
}

/** The operation identity one verdict or integration call carries. */
function metaOf(operationId) {
  return core.defineOperationMeta({ operationId, correlationId: 'wp4-gate' })
}


/**
 * Scenario and observation helpers of the T05-D2a composed acceptance suite.
 *
 * Driven by `.tmp/wp4-mutations/make-draft.mjs`, which appends this file after the
 * adapted stage4-gate harness. Nothing here calls an internal stage method: every
 * driver is a setup write (`preparedHome`), an operator action
 * (`app.reviewPath.rule`, `app.humanDecisions.*`), the application's own tick
 * (`clock.advance(INTERVAL_MS)`), or an application surface read.
 */

/** The durable decision rows of the controller database, oldest first. */
function decisionRows(app) {
  return rawRows(
    app,
    `SELECT decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at, `
      + `request_operation_id, document FROM ${controller.HUMAN_DECISION_TABLE} ORDER BY created_at, decision_id`,
  )
}

/** The stored JSON document of one decision row. */
function decisionDocument(row) {
  return JSON.parse(row.document)
}

/** The integration ledger rows, with every column the acceptance reads. */
function operationRows(app) {
  return rawRows(
    app,
    'SELECT operation_id, state, task_id, attempt_id, workspace_id, base_sha, approved_head_sha, '
      + 'approved_diff_hash, landed_head_sha, commit_sha, graph_revision, gates, refusal, attention_reason, '
      + 'attention_marker, decision_marker, created_at, updated_at FROM integration_operation '
      + 'ORDER BY created_at, operation_id',
  )
}

/** The marker's artifact, decoded. `attention()` and `decision()` both return an artifact id. */
function artifactJsonById(app, artifactId) {
  const [row] = rawRows(app, 'SELECT artifact_id, hash FROM artifacts WHERE artifact_id = ?', artifactId)
  assert.notEqual(row, undefined, `the store holds no artifact "${artifactId}"`)
  return artifactJson(app, row)
}

/** The pending decisions the operator inbox lists, unwrapped. */
function inbox(app) {
  return unwrap(app.humanDecisions.pending(WORKSPACE_ID, metaOf('wp4-inbox'))).decisions
}

/** Wait for the operator inbox to carry the integration's approval request. */
async function waitForDecision(app) {
  await waitFor(() => {
    try {
      return inbox(app).length >= 1
    } catch {
      return false
    }
  }, 'the integration approval request')
  return inbox(app)
}

/** Answer one pending decision through the operator command surface. */
async function answer(app, decision, reply) {
  return app.humanDecisions.answer({
    decisionId: decision.decisionId,
    workspaceId: decision.workspaceId,
    expectedRevision: decision.revision,
    controllerEpoch: app.lease.info().epoch,
    answer: reply,
  }, OWNER, metaOf(`decision-answer:${decision.decisionId}`))
}

/** The review claim of the one attempt, with the registration its verdict names. */
async function approveReview(app, pieces) {
  const [claim] = reviewRows(app)
  assert.notEqual(claim, undefined, 'the review path queued a review for the attempt')
  const registration = worktreeOf(pieces, claim.attempt_id)
  const ruled = unwrap(await app.reviewPath.rule({
    reviewId: claim.review_id,
    expectedRevision: claim.revision,
    verdict: 'approve',
    actor: REVIEWER,
    worktree: Object.freeze({
      worktreeId: `wt-${claim.attempt_id}`,
      cwd: registration.path,
      baseSha: registration.baseSha,
    }),
    reason: 'the operator approves the artifact the deployment re-read from the checkout',
    meta: metaOf(`review-rule:${claim.review_id}`),
  }))
  assert.equal(ruled.outcome, 'ruled', `the verdict was ruled: ${JSON.stringify(ruled)}`)
  assert.equal(pieces.graph.task().state, 'approved')
  return { claim, registration }
}

/** Every `land` call the fake Git port saw. */
function landCalls(pieces) {
  return pieces.git.calls.filter(call => call.startsWith('land:'))
}

/** The journal tail, for a named assertion message. */
function tail(pieces, count) {
  return pieces.graph.journal().slice(-count)
}

// ---------------------------------------------------------------------------------------------
// 1. An approved review starts exactly one human-gated integration and lands nothing.
// ---------------------------------------------------------------------------------------------
test('an approved review starts one human-gated integration: one decision request, no Git effect, task still approved', async () => {
  assertScratchHome()
  const { home, pieces, app } = await startScenario('wp4-pending')

  // ---- The delivered composition, read before anything it does. ----
  assert.equal(home.startsWith(scratchRoot), true, 'the state of this run lives inside the scratch tree')
  assert.equal(app.attempts.composed, true, 'run, isolation and context are composed')
  assert.deepEqual(app.attempts.missing, [])
  assert.equal(app.reviewPath.composed, true, 'the evidence seam composes the review path')
  assert.deepEqual(app.reviewPath.missing, [])
  assert.equal(app.integration.composed, true, 'the production attention and approval pair composes the integrator')
  assert.deepEqual(app.integration.missing, [], 'the production pair removed the injected attention seam')
  assert.equal(app.integration.approval.composed, true, 'the approval port is part of the delivered composition')
  assert.equal(app.integrationContinuation.composed(), true, 'the continuation is composed where the integration is')
  assert.equal(typeof app.integrationContinuation.entries, 'function')
  assert.equal(typeof app.integrationContinuation.stats, 'function')

  const { claim } = await approveReview(app, pieces)
  const operationId = controller.integrationOperationId(claim.review_id)
  const decisionId = controller.integrationApprovalDecisionId(operationId)
  const commitsBefore = pieces.git.commits
  const landsBefore = landCalls(pieces).length
  assert.equal(landsBefore, 0, 'an approved review alone lands nothing')

  // ---- The safety tick is what starts the continuation's integration. ----
  await pieces.clock.advance(INTERVAL_MS)
  const [pending] = await waitForDecision(app)

  // ---- Exactly one durable decision, bound to the reviewed artifact. ----
  const decisions = decisionRows(app)
  assert.equal(decisions.length, 1, 'exactly one decision was requested')
  assert.equal(decisions[0].decision_id, decisionId, 'the decision id derives from the review identity')
  assert.equal(decisions[0].gate, 'release', 'the §28 category of the integration gate')
  assert.equal(decisions[0].state, 'pending')
  assert.equal(decisions[0].task_id, TASK_ID)
  assert.equal(decisions[0].attempt_id, ATTEMPT_ID)
  assert.equal(decisions[0].deadline_at, pieces.clock.now() + DEADLINE_MS, 'the declared 24h policy from the request moment')
  assert.equal(pending.decisionId, decisionId)
  assert.deepEqual([...pending.choices].sort(), ['approve', 'reject'])
  assert.deepEqual([...pending.reasonRequired], ['reject'], 'a rejection must explain itself')
  const document = decisionDocument(decisions[0])
  assert.equal(document.bindings.headSha, COMMIT_SHA, 'the decision is bound to the reviewed head')
  assert.equal(document.bindings.taskId, TASK_ID)
  assert.equal(document.bindings.attemptId, ATTEMPT_ID)

  // ---- The operation row waits in `landing`; Git has not been touched. ----
  const [operation] = operationRows(app)
  assert.equal(operation.operation_id, operationId)
  assert.equal(operation.state, 'landing', 'waiting is not a Git-visible state')
  assert.equal(operation.task_id, TASK_ID)
  assert.equal(operation.attempt_id, ATTEMPT_ID)
  assert.equal(operation.workspace_id, WORKSPACE_ID)
  assert.equal(operation.approved_head_sha, COMMIT_SHA)
  assert.equal(operation.landed_head_sha, null)
  assert.equal(operation.commit_sha, null)
  assert.equal(operation.decision_marker, decisionId, 'the marker replays instead of re-asking')
  assert.equal(landCalls(pieces).length, landsBefore, 'no landing call was made')
  assert.equal(pieces.git.commits, commitsBefore, 'no integration commit was created')
  assert.equal(pieces.graph.task().state, 'approved', 'a pending gate is not progress')
  assert.deepEqual(tail(pieces, 1), ['reviewing->approved'])

  // ---- The surfaces report the wait, and the counter agrees with the row. ----
  const waiting = app.integration.entries().filter(record => record.outcome === 'waiting')
  assert.equal(waiting.length, 1, 'the integration surface records the waiting call')
  assert.equal(waiting[0].state, 'landing')
  assert.equal(waiting[0].approval.decisionId, decisionId)
  assert.equal(waiting[0].approval.state, 'pending')
  assert.equal(app.integration.stats().waiting, 1)
  assert.equal(app.integrationContinuation.stats().waiting, 1)
  assert.equal(app.integrationContinuation.stats().started, 1)

  process.stdout.write(
    `wp4 pending: decision=${decisionId} operation=${operationId} state=${operation.state} `
      + `commits=${pieces.git.commits} lands=${landCalls(pieces).length} task=${pieces.graph.task().state}\n`,
  )
})

// ---------------------------------------------------------------------------------------------
// 2. Repeated reconciles with no answer file no second decision and land nothing.
// ---------------------------------------------------------------------------------------------
test('repeated reconciles with no answer keep one decision and one operation, and land nothing', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('wp4-repeat')
  const { claim } = await approveReview(app, pieces)
  const operationId = controller.integrationOperationId(claim.review_id)
  const decisionId = controller.integrationApprovalDecisionId(operationId)

  await pieces.clock.advance(INTERVAL_MS)
  await waitForDecision(app)
  const first = {
    decisions: decisionRows(app).map(row => row.decision_id),
    operations: operationRows(app).map(row => row.operation_id),
    commits: pieces.git.commits,
    lands: landCalls(pieces).length,
    edges: pieces.graph.journal().length,
  }
  assert.deepEqual(first.decisions, [decisionId])
  assert.deepEqual(first.operations, [operationId])

  // A second and a third reconciliation pass: each one resumes the open operation.
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(
    () => app.integrationContinuation.stats().waiting >= 2,
    'the second reconciliation pass on the same open operation',
  )
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(
    () => app.integrationContinuation.stats().waiting >= 3,
    'the third reconciliation pass on the same open operation',
  )

  assert.deepEqual(decisionRows(app).map(row => row.decision_id), first.decisions,
    'repeated passes file no second decision')
  assert.deepEqual(operationRows(app).map(row => row.operation_id), first.operations,
    'the deterministic operation id is the start-once guarantee')
  assert.equal(landCalls(pieces).length, first.lands, 'no pass landed anything')
  assert.equal(pieces.git.commits, first.commits, 'no pass created a commit')
  assert.equal(pieces.graph.journal().length, first.edges, 'no pass moved the task')
  assert.equal(pieces.graph.task().state, 'approved')
  const [operation] = operationRows(app)
  assert.equal(operation.state, 'landing')
  assert.equal(operation.decision_marker, decisionId, 'the same marker replays the same question')
  assert.equal(app.integrationContinuation.stats().started, 1, 'exactly one start ever happened')
  assert.equal(app.integrationContinuation.stats().resumed >= 2, true, 'the later passes resumed the open operation')

  process.stdout.write(
    `wp4 repeat: decisions=${decisionRows(app).length} operations=${operationRows(app).length} `
      + `started=${app.integrationContinuation.stats().started} resumed=${app.integrationContinuation.stats().resumed} `
      + `lands=${landCalls(pieces).length}\n`,
  )
})

// ---------------------------------------------------------------------------------------------
// 3. The operator approves: land once, gates, done; restart + replay create nothing.
// ---------------------------------------------------------------------------------------------
test('the operator approval lands once, gates the landed head, closes the task, and a restart/replay creates no second land', async () => {
  assertScratchHome()
  const { home, pieces, app } = await startScenario('wp4-approved')
  const { claim } = await approveReview(app, pieces)
  const operationId = controller.integrationOperationId(claim.review_id)
  const decisionId = controller.integrationApprovalDecisionId(operationId)

  await pieces.clock.advance(INTERVAL_MS)
  const [pending] = await waitForDecision(app)
  assert.equal(pending.decisionId, decisionId)

  // ---- The operator answers through the delivered command surface. ----
  const answered = unwrap(await answer(app, pending, {
    choice: 'approve',
    reason: 'the target branch takes the reviewed patch',
  }))
  assert.equal(answered.state, 'answered')
  assert.equal(answered.answer.choice, 'approve')
  assert.equal(answered.answeredBy.kind, 'owner')
  const decisionAtAnswer = decisionRows(app)
  assert.equal(decisionAtAnswer[0].state, 'answered')
  assert.equal(decisionDocument(decisionAtAnswer[0]).answer.choice, 'approve')
  const commitsBefore = pieces.git.commits
  const landsBefore = landCalls(pieces).length

  // ---- The next reconciliation consumes the answer and closes the task. ----
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => pieces.graph.task().state === 'done', 'the integration to close the task')

  const [operation] = operationRows(app)
  assert.equal(operation.operation_id, operationId)
  assert.equal(operation.state, 'done')
  assert.equal(operation.decision_marker, decisionId)
  assert.equal(operation.graph_revision, pieces.graph.task().revision)
  assert.notEqual(operation.landed_head_sha, null)
  assert.equal(operation.landed_head_sha, pieces.git.heads.get(pieces.checkout), 'the landed head is the checkout head')
  assert.equal(operation.commit_sha, operation.landed_head_sha, 'the integration commit is the landed head')
  assert.equal(operation.landed_head_sha === COMMIT_SHA, false, 'the landing moved the shared checkout')
  const gates = JSON.parse(operation.gates)
  assert.equal(gates.length, 2, 'the integration ran the workspace gate set on the landed head')
  assert.deepEqual(
    gates.map(gate => [gate.id, gate.verdict, gate.headSha]),
    [['unit', 'pass', operation.landed_head_sha], ['lint', 'pass', operation.landed_head_sha]],
    'every verdict is about the landed head',
  )
  assert.equal(landCalls(pieces).length, landsBefore + 1, 'exactly one landing call')
  assert.equal(pieces.git.commits, commitsBefore + 1, 'exactly one integration commit')
  assert.deepEqual(tail(pieces, 2), ['approved->integrating', 'integrating->done'])
  assert.deepEqual(
    pieces.graph.journal().slice(-2),
    ['approved->integrating', 'integrating->done'],
    'the integrator walked the only edge into done',
  )
  const integrated = app.integration.entries().at(-1)
  assert.equal(integrated.outcome, 'integrated')
  assert.equal(integrated.event, 'dependency.closed', 'finalizing a task is the dependency-closed transition')
  assert.equal(app.integrationContinuation.stats().integrated, 1)
  assert.equal(app.integrationContinuation.stats().waiting, 1, 'the one waiting pass is on the record')

  // ---- Restart: a fresh application over the same home replays nothing. ----
  const before = {
    decisions: decisionRows(app),
    operations: operationRows(app),
    commits: pieces.git.commits,
    lands: landCalls(pieces).length,
    edges: pieces.graph.journal().length,
  }
  await app.stop()
  const restarted = application(home, pieces, { instanceId: 'wp4-approved-restart' })
  await restarted.start()
  await pieces.clock.advance(INTERVAL_MS)
  // The restart's own activation/safety reconciliation must not re-integrate what is
  // already `done`; the next application reads the durable result back.
  await restarted.stop()
  const reread = application(home, pieces, { instanceId: 'wp4-approved-readback' })
  await reread.start()
  assert.deepEqual(decisionRows(reread), before.decisions, 'the restart filed no second decision')
  assert.deepEqual(operationRows(reread), before.operations, 'the restart started no second operation')
  assert.equal(pieces.git.commits, before.commits, 'the restart created no commit')
  assert.equal(landCalls(pieces).length, before.lands, 'the restart landed nothing')
  assert.equal(pieces.graph.journal().length, before.edges, 'the restart moved nothing')
  assert.equal(pieces.graph.task().state, 'done')

  // ---- The replay of the settled operation identity: the recorded outcome, no effect. ----
  const replayed = unwrap(await reread.integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: pieces.graph.task().revision,
    meta: metaOf(operationId),
  }))
  assert.equal(replayed.state, 'done')
  assert.equal(replayed.landedHeadSha, operation.landed_head_sha)
  assert.equal(replayed.commitSha, operation.commit_sha)
  assert.equal(pieces.git.commits, before.commits, 'the replay created no commit')
  assert.equal(landCalls(pieces).length, before.lands, 'the replay landed nothing')
  await reread.stop()

  process.stdout.write(
    `wp4 approved: operation=${operation.operation_id}/${operation.state} landed=${operation.landed_head_sha.slice(0, 8)} `
      + `gates=${gates.length} commits=${pieces.git.commits} replay=${replayed.state} `
      + `decisions=${before.decisions.length}\n`,
  )
})

// ---------------------------------------------------------------------------------------------
// 4. A rejected approval: typed GATE_CANCELLED, needs-attention, zero lands.
// ---------------------------------------------------------------------------------------------
test('a rejected approval settles the operation with GATE_CANCELLED, moves the task to needs-attention and lands nothing', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('wp4-rejected')
  const { claim } = await approveReview(app, pieces)
  const decisionId = controller.integrationApprovalDecisionId(controller.integrationOperationId(claim.review_id))
  await pieces.clock.advance(INTERVAL_MS)
  const [pending] = await waitForDecision(app)

  const rejected = unwrap(await answer(app, pending, {
    choice: 'reject',
    reason: 'the target branch must not take this patch yet',
  }))
  assert.equal(rejected.state, 'answered')
  assert.equal(rejected.answer.choice, 'reject')

  const commitsBefore = pieces.git.commits
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => pieces.graph.task().state === 'needs-attention', 'the rejected gate to settle the operation')

  const [operation] = operationRows(app)
  assert.equal(operation.state, 'needs-attention')
  const refusal = JSON.parse(operation.refusal)
  assert.equal(refusal.code, 'GATE_CANCELLED')
  assert.equal(refusal.details.reason, 'approval-rejected')
  assert.equal(refusal.details.approvalState, 'rejected')
  assert.equal(refusal.details.decisionId, decisionId)
  assert.equal(refusal.details.taskMoved, true)
  assert.equal(operation.attention_reason, 'reconciliation-divergence', 'a rejection has no dedicated catalogue reason')
  assert.notEqual(operation.attention_marker, null)
  const attention = artifactJsonById(app, operation.attention_marker)
  assert.equal(attention.operationId, operation.operation_id)
  assert.equal(attention.taskId, TASK_ID)
  assert.equal(attention.attemptId, ATTEMPT_ID)
  assert.equal(attention.reason, 'reconciliation-divergence')
  assert.match(attention.detail, /rejected/)
  const audit = app.evidence.audit.read({}).filter(entry => entry.type === 'task.modified' && entry.taskId === TASK_ID)
  assert.equal(audit.length, 1, 'the attention is one durable audit row naming the task')
  assert.equal(audit[0].artifactId, operation.attention_marker)

  assert.deepEqual(tail(pieces, 2), ['approved->integrating', 'integrating->needs-attention'])
  assert.equal(pieces.graph.task().state, 'needs-attention')
  assert.equal(landCalls(pieces).length, 0, 'nothing was landed')
  assert.equal(pieces.git.commits, commitsBefore, 'no integration commit was created')
  const record = app.integration.entries().at(-1)
  assert.equal(record.outcome, 'refused')
  assert.equal(record.code, 'GATE_CANCELLED')
  assert.equal(app.integrationContinuation.stats().refused, 1)
  assert.equal(decisionRows(app).length, 1, 'the closed decision is not asked again')

  process.stdout.write(
    `wp4 rejected: code=${refusal.code}/${String(refusal.details.reason)} state=${operation.state} `
      + `attention=${operation.attention_reason} lands=${landCalls(pieces).length} task=${pieces.graph.task().state}\n`,
  )
})

// ---------------------------------------------------------------------------------------------
// 5. The gate expires on the fake clock: GATE_EXPIRED, deadline attention, late answer refused.
// ---------------------------------------------------------------------------------------------
test('an expired approval settles with GATE_EXPIRED and human-gate-deadline-exceeded, lands nothing, and refuses the late answer', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('wp4-expired', { leaseMs: EXPIRY_LEASE_MS })
  const { claim } = await approveReview(app, pieces)
  const decisionId = controller.integrationApprovalDecisionId(controller.integrationOperationId(claim.review_id))
  await pieces.clock.advance(INTERVAL_MS)
  const [pending] = await waitForDecision(app)
  assert.equal(pending.decisionId, decisionId)
  const commitsBefore = pieces.git.commits

  // Jump past the declared 24h deadline; the 48h lease survives the leap.
  await pieces.clock.advance(DEADLINE_MS + INTERVAL_MS + 1)
  await waitFor(() => pieces.graph.task().state === 'needs-attention', 'the expired gate to settle the operation')

  const decisions = decisionRows(app)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].state, 'expired', 'the activation/safety sweep wrote the expiry')
  const [operation] = operationRows(app)
  assert.equal(operation.state, 'needs-attention')
  const refusal = JSON.parse(operation.refusal)
  assert.equal(refusal.code, 'GATE_EXPIRED')
  assert.equal(refusal.details.reason, 'approval-expired')
  assert.equal(refusal.details.approvalState, 'expired')
  assert.equal(refusal.details.decisionId, decisionId)
  assert.equal(operation.attention_reason, 'human-gate-deadline-exceeded', 'ADR-034 §7 reason of a deadline')
  const attention = artifactJsonById(app, operation.attention_marker)
  assert.equal(attention.reason, 'human-gate-deadline-exceeded')
  assert.match(attention.detail, /expired/)
  assert.deepEqual(tail(pieces, 2), ['approved->integrating', 'integrating->needs-attention'])
  assert.equal(landCalls(pieces).length, 0, 'nothing was landed')
  assert.equal(pieces.git.commits, commitsBefore)
  const record = app.integration.entries().at(-1)
  assert.equal(record.outcome, 'refused')
  assert.equal(record.code, 'GATE_EXPIRED')
  assert.equal(app.integrationContinuation.stats().refused, 1)

  // ---- A late answer is refused by the durable store, and asks nothing new. ----
  const late = await answer(app, pending, { choice: 'approve', reason: 'too late' })
  assert.equal(late.ok, false, 'an answer after the deadline is refused')
  assert.equal(late.error.code, 'GATE_EXPIRED')
  assert.equal(decisionRows(app).length, 1)
  assert.equal(pieces.graph.task().state, 'needs-attention')

  process.stdout.write(
    `wp4 expired: decision=${String(decisions[0].state)} code=${refusal.code} attention=${operation.attention_reason} `
      + `late=${late.error.code} lands=${landCalls(pieces).length} task=${pieces.graph.task().state}\n`,
  )
})

// ---------------------------------------------------------------------------------------------
// 6. A decision bound to another head: STALE_APPROVAL settles durably, no Git effect.
// ---------------------------------------------------------------------------------------------
test('a decision bound to another head is STALE_APPROVAL settled durably as needs-attention: no Git write, replayable refusal', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('wp4-stale')
  const { claim } = await approveReview(app, pieces)
  const operationId = controller.integrationOperationId(claim.review_id)
  const decisionId = controller.integrationApprovalDecisionId(operationId)

  // The durable question exists before the continuation asks it — the same deterministic
  // identity — and it is bound to a head this operation is not. The port's request is
  // idempotent per operation, so it answers with this decision and lets `read` classify it.
  const filed = unwrap(app.humanDecisions.request({
    decisionId,
    workspaceId: WORKSPACE_ID,
    gate: 'release',
    question: `Ship attempt "${ATTEMPT_ID}" into the target branch?`,
    choices: Object.freeze(['approve', 'reject']),
    reasonRequired: Object.freeze(['reject']),
    deadlineAt: pieces.clock.now() + DEADLINE_MS,
    bindings: Object.freeze({ taskId: TASK_ID, attemptId: ATTEMPT_ID, headSha: FOREIGN_HEAD_SHA }),
  }, metaOf(`wp4-prefile:${decisionId}`)))
  assert.equal(filed.state, 'pending')
  const commitsBefore = pieces.git.commits
  const landsBefore = landCalls(pieces).length
  const edgesBefore = pieces.graph.journal().length

  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(
    () => app.integrationContinuation.entries().some(record => record.code === 'STALE_APPROVAL'),
    'the continuation to consume the head-mismatched decision',
  )

  // ---- A refusal nobody can heal settles durably instead of retrying forever. ----
  const [operation] = operationRows(app)
  assert.equal(operation.operation_id, operationId)
  assert.equal(operation.state, 'needs-attention', 'a stale approval settles into a human queue, not a retry loop')
  assert.equal(operation.decision_marker, decisionId, 'the marker records the question it consumed')
  assert.equal(operation.approved_head_sha, COMMIT_SHA)
  assert.equal(operation.landed_head_sha, null)
  assert.equal(operation.commit_sha, null)
  const settledRefusal = JSON.parse(operation.refusal)
  assert.equal(settledRefusal.code, 'STALE_APPROVAL')
  assert.equal(settledRefusal.details.reason, 'head-mismatch', 'the refusal names the binding that failed')
  assert.equal(settledRefusal.details.decisionId, decisionId)
  assert.equal(settledRefusal.details.taskMoved, true)

  // ---- The attention is durable: catalogue reason, artifact, audit row, graph move. ----
  assert.equal(operation.attention_reason, 'reconciliation-divergence')
  assert.notEqual(operation.attention_marker, null)
  const attention = artifactJsonById(app, operation.attention_marker)
  assert.equal(attention.operationId, operationId)
  assert.equal(attention.taskId, TASK_ID)
  assert.equal(attention.attemptId, ATTEMPT_ID)
  assert.equal(attention.reason, 'reconciliation-divergence')
  assert.match(attention.detail, /no longer covers the approved artifact/)
  assert.match(attention.detail, new RegExp(decisionId))
  const audit = app.evidence.audit.read({}).filter(entry => entry.type === 'task.modified' && entry.taskId === TASK_ID)
  assert.equal(audit.length, 1, 'the settlement wrote one durable attention row')
  assert.equal(audit[0].artifactId, operation.attention_marker)
  assert.equal(landCalls(pieces).length, landsBefore, 'no landing call')
  assert.equal(pieces.git.commits, commitsBefore, 'no commit')
  assert.equal(pieces.graph.task().state, 'needs-attention')
  assert.deepEqual(tail(pieces, 2), ['approved->integrating', 'integrating->needs-attention'])
  assert.equal(pieces.graph.journal().length, edgesBefore + 2, 'the settlement moved the task exactly twice')
  const record = app.integration.entries().find(entry => entry.code === 'STALE_APPROVAL')
  assert.equal(record.outcome, 'refused')
  assert.match(record.reason, /approves head/)
  assert.equal(app.integrationContinuation.entries().at(-1).outcome, 'refused')
  assert.equal(app.integrationContinuation.entries().at(-1).code, 'STALE_APPROVAL')
  assert.equal(app.integrationContinuation.entries().at(-1).operationId, operationId)

  // ---- The decision is left exactly as it was: pending, never consumed, never re-asked. ----
  const decisions = decisionRows(app)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].decision_id, decisionId)
  assert.equal(decisions[0].state, 'pending', 'the stale decision is not consumed by the settlement')

  // ---- A replay returns the recorded refusal and repeats no settlement. ----
  const auditBefore = app.evidence.audit.read({}).length
  const replayed = refusal(await app.integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: pieces.graph.task().revision,
    meta: metaOf(operationId),
  }))
  assert.equal(replayed.code, 'STALE_APPROVAL')
  assert.equal(replayed.details.reason, 'head-mismatch')
  assert.equal(replayed.details.decisionId, decisionId)
  const [afterReplay] = operationRows(app)
  assert.equal(afterReplay.state, 'needs-attention')
  assert.equal(afterReplay.refusal, operation.refusal, 'the recorded refusal replays unchanged')
  assert.equal(afterReplay.attention_marker, operation.attention_marker)
  assert.equal(afterReplay.updated_at, operation.updated_at, 'the replay wrote nothing')
  assert.equal(pieces.graph.journal().length, edgesBefore + 2, 'the replay moved nothing')
  assert.equal(pieces.git.commits, commitsBefore)
  assert.equal(landCalls(pieces).length, landsBefore)
  assert.equal(app.evidence.audit.read({}).length, auditBefore, 'the replay raised no second attention')

  process.stdout.write(
    `wp4 stale: code=${String(settledRefusal.code)} operation=${operation.state} `
      + `attention=${operation.attention_reason} decision=${String(decisions[0].state)} `
      + `replay=${replayed.code} lands=${landCalls(pieces).length} task=${pieces.graph.task().state}\n`,
  )
})
