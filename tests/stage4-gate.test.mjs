/**
 * The stage-4 end-to-end gate (`01-MASTER-PLAN.md:200`): one run of the **real**
 * composition — `createMyWorkApplication` — from a ready card to `done`, on a
 * throwaway repository, with fake sessions and no model call anywhere.
 *
 * The claim of this suite is not "the modules work" — the sibling suites prove that
 * against harnesses they build themselves. The claim is that one deployment,
 * composed exactly as a deployment composes it, carries a decided task along the
 * whole pipeline that step 8 repaired:
 *
 * - the §9 saga projects the claim, and **the binding** is written by its own port
 *   operation (`R-76`): a graph whose `transition` carries no `activeAttemptId` is
 *   walked out of `assigned` because `bindAttempt` recorded what the saga handed it;
 * - the attempt runs in its own worktree, the fake session **commits**, and the
 *   gates pin the head that was read in the moment of the gates (`R-73`) — so no
 *   verdict is a false `GATE_HEAD_MOVED` and the review speaks about that same head;
 * - the frozen context snapshot is materialized by the **production** context port
 *   over a **real** `resolveWorkspaceConfig` resolution, so the `workflow` revision
 *   it records is the applied layer's own (`R-70`), not a fixture's number;
 * - the review package is assembled by the deployment's witness out of the
 *   references **the run produced** (`R-74`), never re-derived from durable state;
 * - the verdict, the integration and the closure are the **application's** verbs
 *   (`R-77`) — `app.reviewPath.rule`, `app.integration.integrate`,
 *   `app.integration.finalize` — and the surfaces refuse with a typed
 *   `ADAPTER_UNAVAILABLE` when their subsystem was never composed;
 * - the reject arm is exercised **to its continuation** (step 9, `R-81`): the walk to
 *   `changes-requested`, `review.rejected`, the findings and the checkpoint in the
 *   handoff, the retry edge `changes-requested -> ready` the queue now writes, a
 *   registered successor that **owns the reviewed attempt's checkout**, and then the
 *   second cycle — the tick redirects the decision to the continuation instead of
 *   claiming it, the same attempt runs in the same directory, a new review is
 *   requested, and approving and integrating it reaches `done`;
 * - the step-5 ownership arms still hold at this composition: a silent live attempt
 *   is escalated by the safety tick and **not** revoked, and an interrupted
 *   controller's lapsed attempt lease is recovered by the **next activation's
 *   epoch**.
 *
 * ## How this file differs from `tests/integration-production.test.mjs`
 *
 * Both suites raise the same composition; the differences are deliberate and each
 * is a step-8 claim the older suite cannot make:
 *
 * 1. **The verbs are the application's.** There the verdict and the integration are
 *    built by the test (`createReviewLaunch` / `createIntegrationComposition` over
 *    the composition's own store); here they are reached through
 *    `app.reviewPath.rule` / `app.integration.integrate` / `.finalize` (`R-77`), and
 *    one test composes an application **without** those subsystems to pin the typed
 *    `surface-not-composed` refusal.
 * 2. **The graph records no binding of its own.** There the fixture synthesizes
 *    `activeAttemptId` in `transition` (`coherentGraph`, the `R-76` knob); here
 *    `transition` writes **no** binding and `bindAttempt` records **only** what it
 *    was handed, with the `expectedRevision` precondition (delta 2г), so the walk
 *    out of `assigned` is the production projection's work.
 * 3. **The context port is the production one.** There `attemptContext` is
 *    `tests/lib/attempt-fakes.mjs`'s fixture snapshot; here it is
 *    `createAttemptContextPort` over a resolution built by `core.resolveWorkspaceConfig`,
 *    so `revisions.workflow` is the applied `workflow` layer's revision (`R-70`).
 * 4. **The witness reads the run's references.** There the evidence seam re-queries
 *    the artifact table by `(kind, attempt_id)`; here it classifies the refs it was
 *    handed and refuses when the run carried none (`R-74`, `D6`).
 * 5. **The session commits, so the pin is a head that moved.** There the fake run
 *    performs no commit, so the attempt's checkout never leaves the pinned base and
 *    the head reader has nothing new to read (that file's docblock still lists the
 *    pin as the base commit, `R-73`'s pre-repair shape). Here the run commits before
 *    it reports, so the mounted `gateHeadReader` has to read the moved head, the
 *    verdicts are about it, and the worktree row records it (`D5`).
 * 6. **The reject arm is not narrow any more.** Step 9 gave the retry its writer and
 *    its checkout, so there a rejection walks out of the review to `ready`, the tick
 *    continues the registered successor, and the second cycle is walked to `done`; the
 *    loop limit is still exercised in its own scenario (`retry-budget-exhausted`), where
 *    **no** continuation happens and the task stays with the human.
 *
 * ## What this suite does not prove
 *
 * No live runtime is composed at all: the `attemptRun` port is a fake and the DSH
 * row that carries the `attemptRuntime` switch (default `'off'`, `index.ts`) is never
 * raised, so no session and no model call exists anywhere in this file. The
 * `kind='diff'` artifact is still written by nobody in `packages/**` — the witness
 * states it, as a deployment does, and this suite does not claim a producer exists.
 * The retry's `ready` hop is the queue's; when the hop itself fails, or when the
 * reviewed attempt holds no binding to copy, the reject is still committed and the
 * task is left in `changes-requested` with a typed `continuation-not-moved` — a state
 * **nothing enumerates**, and this suite does not exercise it.
 * `$DSH_HOME` never leaves `<repo>/.tmp/`; the live profile and the board ledger are
 * not addressed at all.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

scratchDshHome('stage4-gate')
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

if (typeof controller.createAttemptContextPort !== 'function') {
  throw new Error(
    'stage4-gate: packages/controller/lib/index.js does not carry createAttemptContextPort, so the '
      + 'production context seam of `R-70` cannot be mounted; rebuild the controller bundle',
  )
}

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Lease window every application in this suite holds the controller scope with. */
const LEASE_MS = 300_000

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

/** The diff hash the fake git answers for every head it knows. */
const DIFF_HASH = 'd'.repeat(64)

/** The revision of the applied `workflow` configuration layer this deployment resolved. */
const WORKFLOW_LAYER_REVISION = 314_159

/** The fake session identity the run reports; never a real platform session. */
const SESSION_ID = 'session-stage4-1'

/** The decision's operation key (§7): task, revision read from the graph, agent. */
const OPERATION_ID = `scheduler-claim:${TASK_ID}:r1:${AGENT_ID}`

/** The attempt the §9 saga creates under that key (`execution/src/service.ts:513`). */
const ATTEMPT_ID = `attempt-${OPERATION_ID}`

/** The reviewer identity every verdict in this suite is ruled by; never the worker's. */
const REVIEWER_ID = 'Trinity-1'

/** The reviewer grant a deployment rules with: an agent identity and no write permission. */
const REVIEWER = Object.freeze({ kind: 'agent', grant: Object.freeze({ agentId: REVIEWER_ID }) })

/** The operation identity of the one integration this suite performs. */
const INTEGRATION_OPERATION_ID = `integration:${ATTEMPT_ID}`

/** The claim the stall scenario makes by hand, and the attempt id it derives (`service.ts:513`). */
const STALL_OPERATION_ID = 'stage4-stall-claim'
const STALL_ATTEMPT_ID = `attempt-${STALL_OPERATION_ID}`

/** The claim the recovery scenario makes by hand, and the attempt id it derives. */
const RECOVERY_OPERATION_ID = 'stage4-recover-claim'
const RECOVERY_ATTEMPT_ID = `attempt-${RECOVERY_OPERATION_ID}`

/** The §50 window the stall scenario configures, in milliseconds. */
const STALL_AFTER_MS = 1_000

/** An attempt lease that stays current for the whole stall scenario. */
const LONG_ATTEMPT_LEASE_MS = 600_000

/** The attempt lease the recovery scenario writes, and the advance that lapses it. */
const LAPSED_LEASE_MS = 5_000

/**
 * The controller window of the interrupted resident controller.
 *
 * Short on purpose: the failover in that scenario is a clock reading, and the
 * heartbeat interval is derived from this window (`Math.floor(leaseMs / 3)`), so the
 * advance that lapses the attempt lease lapses the controller's window too.
 */
const FIRST_CONTROLLER_LEASE_MS = 4_500

/** Temporary directories this suite created, removed at the end. */
const dirs = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`stage4-gate: could not stop an application: ${error.message}\n`)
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
      process.stderr.write(`stage4-gate: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh directory inside the scratch tree. */
function tempDir(prefix = 'stage4-gate-') {
  const dir = mkdtempSync(join(scratchRoot, prefix))
  dirs.push(dir)
  return dir
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`stage4-gate: timed out waiting for ${what}`)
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
      preset: 'stage4-preset',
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
  const home = tempDir(`stage4-gate-${instanceId}-home-`)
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
        adapterId: 'stage4-graph',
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
          { cwd: request.worktree.path, message: 'stage4: the fake session commits its work' },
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
    id: 'stage4-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'stage4-catalog',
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
 * The deployment's `IntegrationAttentionWriter`: two records and no graph write of
 * its own (the state is the port's, see `integration.ts`).
 */
function attentionWriter() {
  const raised = []
  const decisions = []
  return {
    raised,
    decisions,
    port: {
      async attention(request, meta) {
        raised.push(request)
        return core.ok(`attention-${raised.length}`, meta)
      },
      async decision(request, meta) {
        decisions.push(request)
        return core.ok(`decision-${decisions.length}`, meta)
      },
    },
  }
}

/**
 * The deployment's `IntegrationApprovalPort`: the release gate of the integration
 * (`T05-D2a`).
 *
 * Allow-all on purpose: this suite's claims are about the composition path — the
 * §9 saga, the pinned gates, the review line and the integrator's own walk — and
 * the production gate's pending → answer → land walk belongs to the composed
 * acceptance test (`tests/integration-gate-continuation.test.mjs`). The pair is
 * injected as the pair it is; the production pair is what an undeclared deployment
 * gets (`tests/integration-production.test.mjs` names that fact).
 */
function approvalPort() {
  const requested = []
  return {
    requested,
    port: {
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
    },
  }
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
      layers: [{ layer: 'workflow', revision: WORKFLOW_LAYER_REVISION, values: { workflowId: 'wf-stage4' } }],
      revisions: core.createConfigRevisionRegistry(),
    },
    core.defineOperationMeta({ operationId: 'stage4-config:W-1', correlationId: 'stage4' }),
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
  const attention = attentionWriter()
  const approval = approvalPort()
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
    attention,
    approval,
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
          correlationId: 'stage4-review',
          contentType: 'text/x-diff',
          bytes: new TextEncoder().encode('--- a/work.txt\n+++ b/work.txt\n'),
          taskId: request.taskId,
          attemptId: request.attemptId,
        }).ref
        const checkpoint = artifacts.put({
          artifactId: `checkpoint-${request.attemptId}`,
          kind: 'checkpoint',
          workspaceId: request.workspaceId,
          correlationId: 'stage4-review',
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
    leaseMs: LEASE_MS,
    instanceId: options.instanceId ?? 'stage4',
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
    // T05-D2a: the escalation carrier and the human approval gate are one pair; a
    // scenario states it whole. The production pair is what this application
    // composes when neither half is injected, and that is the acceptance test's
    // subject — here both fakes stand in so the composition path is what is read.
    integrationAttention: pieces.attention.port,
    integrationApproval: pieces.approval.port,
    gatePolicies: Object.freeze([policyOf()]),
    // Stage-4 fixtures name gates `unit`/`lint`, not the ADR028 verification
    // vocabulary (`build`/`test`/`boundary`). The global enforcement default is
    // proven elsewhere; this pipeline suite states its explicit historical
    // opt-out so it keeps testing the integration path, not gate naming.
    enforceVerification: options.enforceVerification === true,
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
  return core.defineOperationMeta({ operationId, correlationId: 'stage4-gate' })
}

/** The §50/§49 liveness roster: a real port, answering about the identities it was given. */
function livenessPort(live) {
  return {
    isLive: agentId => live.includes(agentId),
    liveSessions: () => [...live],
  }
}

test('one decision carries T-1 through the binding, the pinned gates, the review path and the integrator into done', async () => {
  assertScratchHome()
  const { home, pieces, app } = await startScenario('stage4-main')
  assert.equal(home.startsWith(scratchRoot), true, 'the state of this run lives inside the scratch tree')

  // ---- Every subsystem is composed, and the surfaces say so. ----
  assert.equal(app.attempts.composed, true, 'run, isolation and context are all composed')
  assert.deepEqual(app.attempts.missing, [])
  assert.equal(app.reviewPath.composed, true, 'the evidence seam composes the review path')
  assert.deepEqual(app.reviewPath.missing, [])
  assert.equal(app.integration.composed, true, 'the carrier, the approval gate and the isolation compose the integrator')
  assert.deepEqual(app.integration.missing, [])
  assert.equal(app.integration.approval.composed, true, 'T05-D2a: the human gate of the landing is composed')
  assert.equal(app.integrationContinuation.composed(), true, 'and the pass that starts approved reviews is composed')
  assert.equal(typeof app.reviewPath.rule, 'function', '`R-77`: the ruling is a verb of the application')
  assert.equal(typeof app.integration.finalize, 'function', '`R-77`: so is the closure')

  // ---- 1. The tick decided against the declared team, and the claim named the attempt back. ----
  assert.equal(app.admitting, true)
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the startup tick ran')
  const routed = app.admissionRouting.entries().at(-1)
  assert.equal(routed.outcome, 'routed', `the decision reached the claim: ${JSON.stringify(routed)}`)
  assert.equal(routed.operationId, OPERATION_ID)
  assert.equal(routed.attemptId, ATTEMPT_ID, 'the claim derived the attempt from the operation')

  // ---- 2. The binding was written by its own operation, by the production projection. ----
  assert.deepEqual(
    pieces.graph.applied().slice(0, 2),
    ['transition:ready->assigned', `bindAttempt:${ATTEMPT_ID}`],
    '`R-76`/`D2`: the projection binds *immediately after* the move into `assigned`',
  );
  assert.deepEqual(pieces.graph.bindings, [{
    id: TASK_ID,
    attemptId: ATTEMPT_ID,
    expectedRevision: 2,
    observedRevision: 2,
    operationId: OPERATION_ID,
  }], 'the command carried the revision the move returned — never the one the saga started from')
  assert.deepEqual(
    app.saga.stepsOf(OPERATION_ID).map(step => [step.kind, step.state, step.detail ?? null]),
    [
      ['intent', 'applied', null],
      ['claim', 'applied', null],
      ['attempt', 'applied', null],
      ['projection', 'applied', 'binding: applied'],
      ['complete', 'applied', 'settled as completed'],
    ],
    '`D2`: the outcome is a durable detail of the existing `projection` step, not a new step kind',
  )

  // ---- 3. The attempt ran in its own worktree and the fake session committed. ----
  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'launched', `the launch ran the attempt: ${JSON.stringify(launched)}`)
  assert.equal(launched.event, 'agent.idle', 'a completed run is the §16.2 idle transition')
  assert.deepEqual(pieces.run.calls.map(call => [call.attemptId, call.commitSha]), [[ATTEMPT_ID, COMMIT_SHA]],
    'the session committed exactly once, in the attempt\'s own checkout')
  const registration = worktreeOf(pieces, ATTEMPT_ID)
  assert.equal(registration.path.startsWith(pieces.worktreesRoot), true, 'the checkout is this suite\'s own')
  assert.equal(pieces.git.heads.get(registration.path), COMMIT_SHA, 'the checkout really moved off the base')

  const [attempt] = attemptRows(app)
  assert.equal(attempt.attempt_id, ATTEMPT_ID)
  assert.equal(attempt.state, 'completed', 'the worker settled the attempt as completed')
  assert.equal(attempt.agent_id, AGENT_ID)

  // ---- 4. The gates pinned the head that was read, and answered about it. ----
  const [worktree] = worktreeRows(app)
  assert.equal(worktree.attempt_id, ATTEMPT_ID)
  assert.equal(worktree.base_sha, BASE_SHA, 'the branch was cut from the pinned base')
  assert.equal(worktree.head_sha, COMMIT_SHA, '`R-73`/`D5`: the head read before the gates is the one settled')
  assert.notEqual(worktree.settled_at, null, 'and `settled_at` is written in the completion transaction')
  const verdicts = gateVerdicts(app, ATTEMPT_ID)
  assert.equal(verdicts.length, 2, 'two verdicts name the attempt')
  for (const row of verdicts) {
    const stored = artifactJson(app, row)
    assert.equal(stored.headSha, COMMIT_SHA, 'every verdict is about the committed head, not the base')
    assert.equal(stored.verdict, 'pass')
    assert.equal(stored.exitCode, 0)
    assert.equal(stored.reason, undefined, 'no `head-moved` block: the pin and the checkout agree')
  }

  // ---- 5. The walk into `awaiting-review` is the review path's own, and the claim is about that head. ----
  assert.deepEqual(
    pieces.graph.journal(),
    ['ready->assigned', 'assigned->executing', 'executing->awaiting-review'],
    'the saga projected the claim, and the review path walked the two hops the caller layer owns',
  )
  const request = app.reviewPath.entries().at(-1)
  assert.equal(request.outcome, 'requested', `the review path queued the review: ${JSON.stringify(request)}`)
  assert.equal(request.event, 'review.requested')
  const [claim] = reviewRows(app)
  assert.equal(claim.attempt_id, ATTEMPT_ID)
  assert.equal(claim.state, 'queued')
  assert.equal(claim.head_sha, COMMIT_SHA)
  assert.equal(claim.diff_hash, DIFF_HASH)
  assert.equal(claim.reviewer_id, null, 'nobody has claimed the review yet')

  // ---- 6. `R-74`: the witness was handed the run's own references, verbatim. ----
  assert.deepEqual(pieces.evidenceCalls.length, 1, 'one assemble, for the one attempt')
  assert.deepEqual(
    pieces.evidenceCalls[0].kinds,
    ['context-snapshot', 'gate-result', 'gate-result', 'worker-report'],
    'the package is built out of the run\'s own artifacts — snapshot, verdicts, report — and nothing else',
  );
  assert.deepEqual(
    pieces.lastRefs.map(ref => `${ref.artifactId}#${ref.hash}`),
    launched.artifactRefs.map(ref => `${ref.artifactId}#${ref.hash}`),
    'the refs the seam read are the refs the launch record carried: neither filtered nor re-derived',
  )
  assert.equal(pieces.lastEvidence.reviewed.headSha, COMMIT_SHA)
  assert.equal(pieces.lastEvidence.reviewed.diffHash, DIFF_HASH)

  // ---- 7. `R-70`: the snapshot records the applied `workflow` layer's own revision. ----
  const snapshotRow = rawRows(
    app,
    "SELECT artifact_id, hash FROM artifacts WHERE kind = 'context-snapshot' AND attempt_id = ?",
    ATTEMPT_ID,
  )[0]
  const snapshot = artifactJson(app, snapshotRow)
  assert.equal(snapshot.attemptId, ATTEMPT_ID)
  assert.equal(snapshot.revisions.workflow, WORKFLOW_LAYER_REVISION,
    'the number is the resolved configuration layer\'s, built by the canon resolver')
  assert.equal(snapshot.revisions.role, 4, 'the frozen role contract revision')
  assert.equal(snapshot.revisions.blueprint, 17, 'the frozen blueprint revision')
  assert.equal(typeof snapshot.revisions.task, 'number')
  assert.equal(snapshot.modelRoute.provider, 'deepseek', 'the route is the deployment\'s selection')

  // ---- 8. The verdict is the application's verb, and it walks the review line. ----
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
    reason: 'the deployment approves the artifact it re-read from the checkout',
    meta: metaOf(`review-rule:${claim.review_id}`),
  }))
  assert.equal(ruled.outcome, 'ruled', `the verdict was ruled: ${JSON.stringify(ruled)}`)
  assert.equal(ruled.event, undefined, 'an approval is not one of the two events the review map holds')
  assert.equal(ruled.reviewId, claim.review_id)
  const [approvedClaim] = reviewRows(app)
  assert.equal(approvedClaim.state, 'approved')
  // The approval the queue recorded is an artifact of the review (`review-verdict`
  // rows carry `reviewed: {headSha, diffHash}`), and `approveReview` re-read the
  // checkout through the git port before writing it — so reading it back is reading
  // the head the approval is actually bound to.
  const approvalBody = artifactJson(app, {
    artifact_id: JSON.parse(approvedClaim.approval).artifactId,
    hash: JSON.parse(approvedClaim.approval).hash,
  })
  assert.equal(approvalBody.reviewed.headSha, COMMIT_SHA, 'the approval is bound to the head it re-read')
  assert.equal(approvalBody.reviewed.diffHash, DIFF_HASH)
  assert.equal(approvalBody.reviewerId, REVIEWER_ID, 'and to the reviewer that ruled it')
  assert.equal(pieces.graph.task().state, 'approved', 'and the task is in the state the integrator reads')

  // ---- 9. `R-77`: the integration and the closure are the application's verbs too. ----
  const revisionBefore = pieces.graph.task().revision
  const integrated = unwrap(await app.integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: revisionBefore,
    meta: metaOf(INTEGRATION_OPERATION_ID),
  }))
  assert.equal(integrated.state, 'done')
  assert.equal(integrated.taskId, TASK_ID)
  assert.equal(integrated.attemptId, ATTEMPT_ID)
  assert.equal(integrated.commitSha, pieces.git.heads.get(pieces.checkout), 'the commit the integrator created')
  assert.deepEqual(
    integrated.gates.map(gate => [gate.id, gate.verdict, gate.headSha]),
    [['unit', 'pass', integrated.commitSha], ['lint', 'pass', integrated.commitSha]],
    'the integration\'s own gates ran against the landed head',
  )
  assert.equal(pieces.graph.task().state, 'done')
  assert.deepEqual(
    pieces.graph.journal(),
    [
      'ready->assigned',
      'assigned->executing',
      'executing->awaiting-review',
      'awaiting-review->reviewing',
      'reviewing->approved',
      'approved->integrating',
      'integrating->done',
    ],
    'the integrator walked the only edge into done',
  )
  assert.deepEqual(
    integrationRows(app).map(row => [row.operation_id, row.state, row.task_id, row.attempt_id]),
    [[INTEGRATION_OPERATION_ID, 'done', TASK_ID, ATTEMPT_ID]],
  )

  // ---- 10. The closure replays: the same answer, no second commit, no second move. ----
  const commits = pieces.git.commits
  const edges = pieces.graph.journal().length
  const finalized = unwrap(await app.integration.finalize({
    expectedRevision: pieces.graph.task().revision,
    meta: metaOf(INTEGRATION_OPERATION_ID),
  }))
  // `T05-D2a`: a replay reads only the ledger, so its `approval` is `null` by
  // contract — the settled operation owes no gate. Everything else is compared
  // field for field; the null is asserted separately rather than excused, so the
  // replay's shape stays pinned.
  const { approval: finalizedApproval, ...finalizedFields } = finalized
  const { approval: integratedApproval, ...integratedFields } = integrated
  assert.deepEqual(finalizedFields, integratedFields, 'the settled operation replays its recorded outcome')
  assert.equal(finalizedApproval, null, 'a replay reports no approval: the ledger is all it reads')
  assert.equal(integratedApproval?.state, 'approved', 'the call that landed read the approved decision')
  assert.equal(pieces.git.commits, commits, 'no second commit was created')
  assert.equal(pieces.graph.journal().length, edges, 'and the graph was not moved a second time')
  assert.deepEqual(pieces.attention.raised, [], 'a clean integration escalates nothing')
  assert.deepEqual(pieces.attention.decisions, [])

  // ---- 11. The evidence of the whole run, read from durable state. ----
  assert.deepEqual(
    gateVerdicts(app, ATTEMPT_ID).map(row => row.attempt_id),
    [ATTEMPT_ID, ATTEMPT_ID],
    'the attempt\'s verdicts are the composition\'s own rows',
  )
  assert.equal(
    rawRows(app, "SELECT count(*) AS n FROM artifacts WHERE kind = 'worker-report' AND attempt_id = ?", ATTEMPT_ID)[0].n,
    1,
    'one worker report per attempt',
  )

  process.stdout.write(
    `stage4-gate main: edges=${JSON.stringify(pieces.graph.journal())} `
      + `binding=${JSON.stringify(pieces.graph.bindings[0])} head=${COMMIT_SHA.slice(0, 8)} `
      + `review=${claim.review_id}/${approvedClaim.state} workflowRev=${String(snapshot.revisions.workflow)} `
      + `integration=${integrated.state} commits=${pieces.git.commits}\n`,
  )
})

test('the reject arm: changes-requested, review.rejected, and a registered successor carrying the findings', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('stage4-reject')

  const [claim] = reviewRows(app)
  const registration = worktreeOf(pieces, claim.attempt_id)
  const [before] = attemptRows(app)
  const ruled = unwrap(await app.reviewPath.rule({
    reviewId: claim.review_id,
    expectedRevision: claim.revision,
    verdict: 'reject',
    actor: REVIEWER,
    findings: Object.freeze({ summary: 'the diff does not implement the acceptance criterion' }),
    worktree: Object.freeze({
      worktreeId: `wt-${claim.attempt_id}`,
      cwd: registration.path,
      baseSha: registration.baseSha,
    }),
    controllerEpoch: app.lease.info().epoch,
    leaseMs: 60_000,
    reason: 'the criterion is unimplemented',
    meta: metaOf(`review-reject:${claim.review_id}`),
  }))

  assert.equal(ruled.outcome, 'ruled')
  assert.equal(ruled.event, 'review.rejected', 'the reject flow is the producer of the §16.2 rejection')
  assert.equal(ruled.event, controller.REVIEW_EVENT_BY_OUTCOME.rejected)
  assert.deepEqual(
    pieces.graph.journal(),
    [
      'ready->assigned',
      'assigned->executing',
      'executing->awaiting-review',
      'awaiting-review->reviewing',
      'reviewing->changes-requested',
      'changes-requested->ready',
    ],
    'the entry hop is the module\'s, the exit is the queue\'s, and `R-81б` adds the retry edge its writer was missing',
  )
  assert.equal(pieces.graph.task().state, 'ready', '`R-81б`: the rejection leaves the task executable again')
  assert.equal(core.canTransitionTask('changes-requested', 'ready'), true, 'the domain still allows the retry edge')
  assert.equal(core.canTransitionTask('changes-requested', 'done'), false, 'and a rejection is never a closure')

  // ---- The successor the queue registered: identity, fence, epoch — read durably. ----
  const attempts = attemptRows(app)
  assert.equal(attempts.length, 2, 'the queue registered exactly one successor')
  assert.deepEqual(attempts.map(row => row.attempt_id), [ATTEMPT_ID, attempts[1].attempt_id])
  const successor = attempts[1]
  assert.match(successor.attempt_id, /^A-[0-9a-f-]{36}$/, 'the queue minted its own identity, not the saga\'s derivation')
  assert.equal(successor.state, 'created', 'the successor exists and has not run')
  assert.equal(successor.task_id, TASK_ID)
  assert.equal(successor.agent_id, AGENT_ID, 'it reuses the reviewed attempt\'s worker identity')
  assert.equal(
    successor.operation_id,
    `review-reject:${claim.review_id.replace(/-/g, '').slice(0, 12)}`,
    'and it is the reject operation\'s row — shortened, because a 52-character operation id '
      + 'overruns the 64-character artifact-id budget the saga composes its audit ids from',
  )
  assert.equal(successor.controller_epoch, app.lease.info().epoch)
  assert.ok(successor.fence > before.fence, 'the fence strictly advances, so the successor is not superseded work')

  // ---- `R-81`: the successor carries the reviewed attempt's own checkout. ----
  //
  // The rejection no longer *echoes* the reviewed checkout and stops there: the queue
  // copies the reviewed attempt's `attempt_worktree` row into the successor's own row —
  // the same directory, the same branch, the same pinned base, which is what `E-24` (б)
  // requires. `head_sha`/`settled_at` stay NULL: the row describes a checkout that
  // exists, and the successor has not finished in it. This is the half that used to be
  // recorded as a defect with the trigger "the first consumer that needs a second run".
  const worktrees = worktreeRows(app)
  assert.deepEqual(
    worktrees.map(row => [row.attempt_id, row.path, row.branch, row.base_sha, row.head_sha]),
    [
      [ATTEMPT_ID, registration.path, registration.branch, BASE_SHA, COMMIT_SHA],
      [successor.attempt_id, registration.path, registration.branch, BASE_SHA, null],
    ],
    'the successor is bound to the reviewed attempt\'s own checkout, and has no head yet',
  )
  assert.equal(worktrees[1].settled_at, null, 'and the copied binding is unsettled')
  const [rejected] = reviewRows(app)
  assert.equal(rejected.state, 'rejected', 'the claim is terminal')

  // ---- The findings and the checkpoint really travelled: the handoff is durable. ----
  const handoff = JSON.parse(rejected.handoff)
  const candidates = handoff.candidates
  assert.equal(candidates.length, 2, 'the handoff carries the findings and the checkpoint')
  const findings = candidates.find(candidate => candidate.source === 'review-reject' && candidate.kind === 'raw-evidence')
  const checkpoint = candidates.find(candidate => candidate.kind === 'execution-state')
  assert.notEqual(findings, undefined, 'the findings candidate is the reject flow\'s own class (§21.3)')
  assert.match(handoff.bodies[findings.uri], /the diff does not implement the acceptance criterion/)
  assert.notEqual(checkpoint, undefined, 'and the checkpoint the evidence package carried is handed on')
  assert.equal(checkpoint.attributes.artifactId, `checkpoint-${ATTEMPT_ID}`)
  assert.equal(checkpoint.attributes.hash, pieces.lastEvidence.checkpoint.hash)
  assert.deepEqual(
    JSON.parse(rejected.evidence).checkpoint,
    { artifactId: `checkpoint-${ATTEMPT_ID}`, hash: pieces.lastEvidence.checkpoint.hash },
    'the checkpoint reached the claim through the witness\'s package, not through a second write',
  )

  // ---- `R-81`: the rejection has a continuation, and the tick is what drives it. ----
  //
  // The task is back in `ready` and the successor holds the reviewed attempt's checkout,
  // so the next decision the scheduler makes for it is not a claim: the composition
  // redirects it to the registered continuation, which projects the task into `assigned`
  // and runs *the attempt the rejection created*. That is the whole of `R-81в`, and the
  // proof is a row count rather than the journal: a §9 claim would have settled the
  // successor as `stale` and minted its own, leaving three attempt rows. Two rows is the
  // assertion that no second attempt exists.
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => app.attempts.entries().length >= 2, 'the continuation\'s launch record')
  await waitFor(() => reviewRows(app).length >= 2, 'the second review claim')
  assert.deepEqual(
    pieces.graph.journal().slice(-4),
    ['changes-requested->ready', 'ready->assigned', 'assigned->executing', 'executing->awaiting-review'],
    'the retry edge, the projection, and the two hops the review path owns',
  )
  const continued = attemptRows(app)
  assert.equal(continued.length, 2, '`R-81в`: one rejection produced exactly one new attempt, not two')
  assert.equal(continued[1].attempt_id, successor.attempt_id, 'and it is the successor the queue registered')
  assert.equal(continued[1].state, 'completed', 'the continuation ran it to a terminal state')
  assert.equal(
    pieces.run.calls[1].cwd,
    pieces.run.calls[0].cwd,
    '`R-81г`: the second run happens in the reviewed attempt\'s own checkout',
  )
  const [second] = reviewRows(app).slice(1)
  assert.equal(second.attempt_id, successor.attempt_id, 'the new review is about the continued attempt')
  assert.equal(second.state, 'queued', 'and it is waiting for a reviewer, exactly like the first')

  // ---- The second cycle closes: the continued attempt is approved and integrated. ----
  const approvedAgain = unwrap(await app.reviewPath.rule({
    reviewId: second.review_id,
    expectedRevision: second.revision,
    verdict: 'approve',
    actor: REVIEWER,
    worktree: Object.freeze({
      worktreeId: `wt-${successor.attempt_id}`,
      cwd: registration.path,
      baseSha: registration.baseSha,
    }),
    reason: 'the continued run implements the criterion the first run did not',
    meta: metaOf(`review-rule:${second.review_id}`),
  }))
  assert.equal(approvedAgain.outcome, 'ruled', `the second verdict was ruled: ${JSON.stringify(approvedAgain)}`)
  assert.equal(pieces.graph.task().state, 'approved')
  const closed = unwrap(await app.integration.integrate({
    attemptId: successor.attempt_id,
    expectedRevision: pieces.graph.task().revision,
    meta: metaOf(`integration:${successor.attempt_id}`),
  }))
  assert.equal(closed.state, 'done', 'the loop closes: the second cycle reaches done')
  assert.equal(pieces.graph.task().state, 'done')
  assert.deepEqual(pieces.graph.journal().slice(-2), ['approved->integrating', 'integrating->done'])

  process.stdout.write(
    `stage4-gate reject: event=${String(ruled.event)} state=${pieces.graph.task().state} `
      + `successor=${successor.attempt_id} fence=${String(successor.fence)} worktrees=${worktrees.length} `
      + `handoff=${JSON.stringify(candidates.map(candidate => candidate.kind))}\n`,
  )
})

test('the reject arm at the loop limit escalates the task with retry-budget-exhausted instead of registering a successor', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('stage4-reject-limit')

  const [claim] = reviewRows(app)
  const registration = worktreeOf(pieces, claim.attempt_id)
  const ruled = unwrap(await app.reviewPath.rule({
    reviewId: claim.review_id,
    expectedRevision: claim.revision,
    verdict: 'reject',
    actor: REVIEWER,
    findings: Object.freeze({ summary: 'the criterion is unimplemented' }),
    worktree: Object.freeze({
      worktreeId: `wt-${claim.attempt_id}`,
      cwd: registration.path,
      baseSha: registration.baseSha,
    }),
    controllerEpoch: app.lease.info().epoch,
    leaseMs: 60_000,
    // The number that bounds the review loops is `BudgetLimits.maxReviewLoops`:
    // `resolveReviewLoopLimit` reads that field and falls back to
    // `DEFAULT_MAX_REVIEW_LOOPS = 3` otherwise (`R-82`). `maxAttempts` is a §30 limit
    // of its own — the budget of *attempts*, canon 8 — and this seam does not consult
    // it, so passing it here alone would leave the first reject creating a successor
    // instead of escalating. The task has one attempt, so `maxReviewLoops: 1` is
    // `attempts >= loopLimit`.
    budget: Object.freeze({ maxReviewLoops: 1 }),
    meta: metaOf(`review-reject-limit:${claim.review_id}`),
  }))

  assert.equal(ruled.outcome, 'ruled')
  assert.equal(ruled.event, 'review.rejected', 'the limit is reached *by* the rejection, so the event still happens')
  assert.equal(pieces.graph.task().state, 'needs-attention', 'the task leaves the review line for a human')
  assert.deepEqual(
    pieces.graph.journal(),
    [
      'ready->assigned',
      'assigned->executing',
      'executing->awaiting-review',
      'awaiting-review->reviewing',
      'reviewing->needs-attention',
    ],
  )
  assert.equal(core.canTransitionTask('needs-attention', 'done'), false)

  // ---- No successor: the limit is what stops the loop, not a missing writer. ----
  const attempts = attemptRows(app)
  assert.equal(attempts.length, 1, 'the queue registered no successor at the limit')
  assert.equal(attempts[0].attempt_id, ATTEMPT_ID)

  // ---- The escalation is durable, and it names the reason from the closed catalogue. ----
  const [rejected] = reviewRows(app)
  assert.equal(rejected.state, 'rejected')
  const escalation = JSON.parse(rejected.escalation)
  assert.equal(escalation.reason, 'retry-budget-exhausted', 'the reason the human request carries')
  assert.equal(escalation.taskId, TASK_ID)
  assert.match(escalation.detail, /consumed 1 of 1 review loops/)
  assert.equal(typeof escalation.requestedAt, 'number')
  assert.deepEqual(pieces.attention.raised, [], 'this path is the queue\'s own escalation, not the integrator\'s carrier')

  process.stdout.write(
    `stage4-gate reject-limit: state=${pieces.graph.task().state} reason=${escalation.reason} `
      + `attempts=${attempts.length} detail="${escalation.detail}"\n`,
  )
})

test('a deployment that composed no review path and no integrator refuses the verbs with a typed surface-not-composed failure', async () => {
  assertScratchHome()
  // `D9`/delta 1г: the verbs are additive, and their refusal when the subsystem is
  // absent has to be the *typed* one the substrate itself uses — `ADAPTER_UNAVAILABLE`
  // with `details.reason === 'surface-not-composed'` — never a throw and never a
  // silent no-op. This application composes neither seam, so both surfaces say so.
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = tempDir('stage4-gate-bare-home-')
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    leaseMs: LEASE_MS,
    instanceId: 'stage4-bare',
  })
  started.push(app)
  await app.start()

  assert.equal(app.reviewPath.composed, false)
  assert.deepEqual(app.reviewPath.missing, ['evidence', 'isolation'], 'the absent seams are named, not defaulted')
  assert.equal(app.integration.composed, false)
  assert.deepEqual(
    app.integration.missing,
    ['isolation', 'gates'],
    'T05-D2a: attention is no longer missing — the production pair is composed — so the checkout and the gates are what keep the integrator absent',
  )
  assert.equal(app.integration.approval.composed, true, 'the production gate pair is the delivered one even here')
  assert.equal(app.integrationContinuation.composed(), false, 'no integrator, so no continuation starts one')
  assert.deepEqual(app.integrationContinuation.entries(), [], 'and no pass ran')

  const verdict = refusal(await app.reviewPath.rule({
    reviewId: 'R-never-queued',
    expectedRevision: 1,
    verdict: 'approve',
    actor: REVIEWER,
    meta: metaOf('review-rule:bare'),
  }))
  assert.equal(verdict.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(verdict.details.reason, 'surface-not-composed')
  assert.equal(verdict.details.surface, 'reviewPath')
  assert.equal(verdict.details.seam, 'evidence')

  const integration = refusal(await app.integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: 1,
    meta: metaOf('integration:bare'),
  }))
  assert.equal(integration.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(integration.details.reason, 'surface-not-composed')
  assert.equal(integration.details.surface, 'integration')

  const finalized = refusal(await app.integration.finalize({
    expectedRevision: 1,
    meta: metaOf('integration:bare'),
  }))
  assert.equal(finalized.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(finalized.details.reason, 'surface-not-composed')

  // The control that keeps the three refusals from being evidence of nothing: the
  // same application answers its lifecycle surface, and nothing was admitted.
  assert.equal(app.scheduler.snapshot().ticks, 0, 'a deployment with no sources decides nothing')
  assert.deepEqual(app.attempts.entries(), [])
  assert.deepEqual(app.integration.entries(), [])

  process.stdout.write(
    `stage4-gate bare: reviewPath=${JSON.stringify(app.reviewPath.missing)} `
      + `integration=${JSON.stringify(app.integration.missing)} `
      + `refusals=${JSON.stringify([verdict.details, integration.details, finalized.details].map(detail => [detail.surface, detail.reason]))}\n`,
  )
})

test('a silent live attempt is escalated by the safety tick and not revoked', async () => {
  assertScratchHome()
  // Step 5's §50 ownership, re-stated at the composition this step leaves behind: the
  // detector runs on the scheduler's safety tick, notices an attempt that went silent
  // past the configured window, and escalates the task — it neither restarts nor
  // revokes the attempt (noticing is not repairing).
  const clock = new adapterTesting.FakeClock(START_MS)
  const pieces = fixture({ quietReady: true })
  const app = controller.createMyWorkApplication({
    dshHome: tempDir('stage4-gate-stall-home-'),
    clock,
    leaseMs: LEASE_MS,
    instanceId: 'stage4-stall',
    adapters: adapters(pieces.graph),
    attemptIsolation: Object.freeze({
      worktrees: pieces.worktrees.port,
      repository: pieces.checkout,
      git: pieces.git.port,
    }),
    // The agent is alive, so the §49 reaper has no business with this attempt: what
    // happens below is the detector's own doing.
    agentLiveness: livenessPort([AGENT_ID]),
    attemptLeaseMs: LONG_ATTEMPT_LEASE_MS,
    stallAfterMs: STALL_AFTER_MS,
  })
  started.push(app)
  await app.start()
  assert.equal(app.schedulerArming.snapshot().armed, true, 'the fixture deployment arms the safety timer')
  assert.equal(app.stallDetection.runs >= 1, true, 'the startup tick ran a detection pass')

  const claimed = unwrap(await app.saga.claim({
    taskId: TASK_ID,
    workspaceId: WORKSPACE_ID,
    claimant: AGENT_ID,
    agentId: AGENT_ID,
    expectedRevision: 1,
    leaseMs: LONG_ATTEMPT_LEASE_MS,
    meta: core.defineOperationMeta({
      operationId: STALL_OPERATION_ID,
      correlationId: 'stage4-gate',
      controllerEpoch: app.lease.info().epoch,
    }),
  }))
  assert.equal(claimed.attemptId, STALL_ATTEMPT_ID)
  const [live] = attemptRows(app)
  assert.equal(live.settled_at, null, 'the attempt is live when the detector looks')
  const revision = pieces.graph.task().revision

  await clock.advance(INTERVAL_MS)
  await waitFor(() => app.stallDetection.findings === 1, 'the detection pass of the next safety tick')

  const snapshot = { ...app.stallDetection }
  assert.equal(snapshot.escalated, 1, 'the silent attempt was found and escalated')
  assert.equal(snapshot.failures, 0, 'nothing threw')
  assert.equal(pieces.graph.task().state, 'needs-attention')
  assert.equal(pieces.graph.journal().at(-1), 'assigned->needs-attention')

  // §11.3: noticing is neither restarting nor revoking.
  assert.equal(attemptRows(app).length, 1, 'no second attempt was created')
  assert.equal(attemptRows(app)[0].settled_at, null, 'and the live attempt was not revoked')
  assert.equal(pieces.graph.journal().length, 2, 'one claim move and one escalation: nothing else moved')

  process.stdout.write(
    `stage4-gate stall: counters=${JSON.stringify(snapshot)} task=${pieces.graph.task().state} `
      + `edges=${JSON.stringify(pieces.graph.journal())} revision=${String(revision)}\n`,
  )
})

test('an interrupted resident controller\'s lapsed lease is taken over by the next activation at a higher epoch, which recovers the attempt', async () => {
  assertScratchHome()
  // Step 5's §49 ownership, in the shape the master plan's gate names: the *resident*
  // controller is interrupted — it keeps running, loses its window and goes passive,
  // and nothing it holds is released — and the next activation takes the scope over
  // as a **new epoch** and recovers the attempt the dead controller left live. The
  // lease of an attempt is a durable stamp nobody renews, so an activation is the
  // only moment it may be taken away; the pass authorizes that settlement with the
  // epoch it holds, which is why the two epochs are read apart from the attempt's own.
  const clock = new adapterTesting.FakeClock(START_MS)
  const pieces = fixture({ quietReady: true })
  const home = tempDir('stage4-gate-recover-home-')

  const first = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    // A window short enough that the failover is a clock reading, not a wall-clock wait.
    leaseMs: FIRST_CONTROLLER_LEASE_MS,
    instanceId: 'stage4-recover-before',
    adapters: adapters(pieces.graph),
    attemptIsolation: Object.freeze({
      worktrees: pieces.worktrees.port,
      repository: pieces.checkout,
      git: pieces.git.port,
    }),
    attemptLeaseMs: LAPSED_LEASE_MS,
  })
  started.push(first)
  await first.start()
  const firstEpoch = first.lease.info().epoch
  assert.equal(typeof firstEpoch, 'number', 'the first activation holds the scope at an epoch')
  await first.saga.claim({
    taskId: TASK_ID,
    workspaceId: WORKSPACE_ID,
    claimant: AGENT_ID,
    agentId: AGENT_ID,
    expectedRevision: 1,
    leaseMs: LAPSED_LEASE_MS,
    meta: core.defineOperationMeta({
      operationId: RECOVERY_OPERATION_ID,
      correlationId: 'stage4-gate',
      controllerEpoch: firstEpoch,
    }),
  })
  assert.equal(attemptRows(first)[0].settled_at, null, 'the attempt is live while the first controller holds it')

  // The interruption: the controller's own window lapses under it and its heartbeat
  // observes the loss. Nothing is released — that is what makes the successor's
  // takeover an `expired-taken-over` and not a fresh acquisition.
  await clock.advance(LAPSED_LEASE_MS + 1)
  assert.equal(first.lease.info().phase, 'passive', 'the resident controller observed that it lost the scope')
  assert.equal(attemptRows(first)[0].settled_at, null, 'and nothing settled the attempt on the way out')

  const second = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    leaseMs: LEASE_MS,
    instanceId: 'stage4-recover-after',
    adapters: adapters(pieces.graph),
    attemptIsolation: Object.freeze({
      worktrees: pieces.worktrees.port,
      repository: pieces.checkout,
      git: pieces.git.port,
    }),
    // The agent of the lapsed attempt is gone: the pass may reclaim it.
    agentLiveness: livenessPort([]),
  })
  started.push(second)
  await second.start()

  const secondEpoch = second.lease.info().epoch
  assert.equal(secondEpoch, firstEpoch + 1, `the takeover is a new epoch (${firstEpoch} -> ${String(secondEpoch)})`)
  const [leaseRow] = second.registry.read(reader =>
    reader.all('SELECT scope_id, instance_id, epoch FROM controller_lease').map(row => ({ ...row })))
  assert.equal(leaseRow.epoch, secondEpoch, 'the durable row carries the epoch the recovering activation holds')
  assert.equal(leaseRow.instance_id, 'stage4-recover-after', 'and it is that activation\'s row')
  // `app.ts:2040` composes this number as `staleLeasesReclaimed + recovery.leases`:
  // one is the interrupted controller's lapsed **scope**, which is what the epoch
  // bump above is, and the other is the live **attempt** it left behind — the two
  // facts the gate's sentence "recovered by lease/epoch" names, counted apart.
  assert.deepEqual(
    { ...second.lease.reconcileReport },
    { operations: 0, leases: 2 },
    'the activation reclaimed the scope window and the attempt: one lease each',
  )

  const [recovered] = attemptRows(second)
  assert.notEqual(recovered.settled_at, null, '§11.1: `settled_at` is written')
  assert.equal(recovered.state, 'timed-out', 'a lapsed authority window is a timeout, not a failure of the work')
  assert.equal(recovered.controller_epoch, firstEpoch,
    'the attempt belongs to the interrupted controller\'s epoch, while the settlement was authorized at the new one')
  assert.notEqual(secondEpoch, recovered.controller_epoch, 'the two epochs are told apart, not conflated')
  assert.equal(pieces.graph.task().state, 'needs-attention', 'and the task is escalated to a human')
  assert.equal(pieces.graph.journal().at(-1), 'assigned->needs-attention')
  assert.deepEqual(pieces.graph.applied().filter(entry => entry.startsWith('bindAttempt')), [`bindAttempt:${RECOVERY_ATTEMPT_ID}`],
    'the recovery moved the task, and the binding is still the projection\'s one write')

  process.stdout.write(
    `stage4-gate recover: epoch=${String(firstEpoch)}->${String(secondEpoch)} `
      + `report=${JSON.stringify({ ...second.lease.reconcileReport })} attempt=${recovered.state} `
      + `attemptEpoch=${String(recovered.controller_epoch)} task=${pieces.graph.task().state}\n`,
  )
})
