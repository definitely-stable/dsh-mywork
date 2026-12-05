/**
 * The six-work-type headless E2E matrix (ADR028; full T09, plan 28 §E1).
 *
 * The claim of this suite is the deployment-level one the plan's acceptance states:
 * **every one of the six ADR028 work types is carried by the real composition** —
 * `createMyWorkApplication` over a real SQLite state, a real task graph state
 * machine, real gate processes, a committing fake session and a fake Git — from a
 * `ready` card through the worker's run, the approved review, the plan's
 * integration strategy, the durable work-acceptance question, to `done`. No model
 * is called and `$DSH_HOME` never leaves `<repo>/.tmp/`.
 *
 * What each type must prove durably (one test per type, plus the exhaustiveness
 * test that the matrix is exactly `contracts.WORK_TYPES`):
 *
 * - `attempt.work_type` is the type the task declared — the plan is durable, not
 *   re-derived from mutable metadata;
 * - the evidence store holds the type's **real** artifact kinds (written through
 *   the composition's own store: worker report, context snapshot, review verdict,
 *   and — for `document`/`manual` — the operator-published design document or
 *   manual receipt; for `code` the review's diff and the worker's gate verdicts);
 * - `artifact_publish` carries exactly the publications the strategy requires:
 *   `worker-report` for `research`/`analysis`, the operator-published `design-doc`
 *   for `document`, the operator-published `manual-receipt` for `manual`, and
 *   **none** for `non-git-ops`; version/hash are the stored artifact's own;
 * - a `human_decision` of the `work-acceptance` gate is `answered` for the five
 *   non-`code` types, and `code` keeps its `on-integration` approval instead;
 * - `integration_operation` ends `done` with the plan's strategy (`git-merge`,
 *   `artifact-publish`, `manual-receipt`, `none`), and the graph journal ends with
 *   the single `integrating->done` edge;
 * - the non-Git integration performs **no** Git commit/merge/gate: the fake Git's
 *   call log records nothing after the review was approved.
 *
 * The refusal half of the matrix is asserted as behaviour, not prose: a missing
 * required artifact keeps `done` unreachable with `FINISH_CRITERIA_UNMET`; a
 * pending acceptance is a successful non-terminal outcome and the task is not
 * moved to `done`; an expired acceptance is a typed `FINISH_CRITERIA_UNMET`; a
 * foreign actor answering the acceptance is `SECURITY_DENIED`; a Git landing mode
 * on a non-Git plan is a typed `CAPABILITY_UNSUPPORTED`; and a replay of
 * integrate/finalize publishes nothing twice.
 *
 * ## How this file relates to its two reference suites
 *
 * `tests/stage4-gate.test.mjs` is the composed code-path template: the task graph
 * fixture, the committing fake session, the real gate processes, the evidence
 * witness and the `preparedHome` team declaration are the same shape. The
 * differences are this suite's own:
 *
 * 1. **The card carries a work type.** The task fixture's `workType` is the
 *    Beads-projected `mw.work_type` fact, and every scenario asserts it reached
 *    the durable attempt row.
 * 2. **The evidence package is plan-aware.** `gates` may be empty (a non-Git plan
 *    runs no workspace gates); the reviewed head comes from the gate verdict when
 *    there is one, otherwise from the durable worktree binding the session's
 *    commit left. The review still speaks about a real head and a real diff hash
 *    — the existing review contract is not weakened.
 * 3. **The completion is the plan's.** `code` keeps the Git-merge path and its
 *    existing integration approval; the five non-Git strategies are driven through
 *    the production publication and acceptance seams (`app.publishEvidence` for
 *    the operator's evidence, the `work-acceptance` decision in the operator
 *    inbox for the acceptance) with the operator command surfaces only — no store
 *    writes stand in for a human.
 *
 * ## What this suite does not prove
 *
 * No live session/model is composed anywhere (`attemptRuntime` stays off); the
 * run is the fake session, the gates are real short-lived Node processes. Five
 * types run `isolated-session` with fake-session commits, while `non-git-ops`
 * runs `no-worktree` without Git or worktree allocation. The real `bd` CLI, the
 * HTTP surface, the GUI and live-profile cutover are outside this file, exactly
 * as plan 24/28 state.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

// The composed regression raises the **production application**, so the scratch
// home is established before the controller bundle is imported: the live profile
// of whoever runs the tests is never addressed.
scratchDshHome('work-types-e2e')
assertScratchHome()

/** Repository root, derived from this file: every artefact below is addressed from here. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller: the production composition root under test. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The domain & execution helpers: `contracts`, `core`, and `execution`. */
const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)
const execution = await import(pathToFileURL(join(repoRoot, 'packages/execution/lib/index.js')).href)

/** The adapter registry and its deterministic fakes. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Lease window every application in this suite holds the controller scope with. */
const LEASE_MS = 300_000

/**
 * Lease window of the acceptance-expiry scenario: longer than the declared 24h
 * acceptance deadline, so the single fake-clock jump past the deadline does not
 * also lapse the controller's own lease (the same construction
 * `tests/integration-gate-continuation.test.mjs` uses).
 */
const EXPIRY_LEASE_MS = 48 * 60 * 60 * 1000

/** Reading the injected clock starts at. */
const START_MS = 1_000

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

/** The reviewer identity every verdict in this suite is ruled by; never the worker's. */
const REVIEWER_ID = 'Trinity-1'

/** The reviewer grant a deployment rules with: an agent identity and no write permission. */
const REVIEWER = Object.freeze({ kind: 'agent', grant: Object.freeze({ agentId: REVIEWER_ID }) })

/** The server-established owner actor the operator commands carry, never a body claim. */
const OWNER = Object.freeze({ kind: 'owner', id: 'owner' })

/** Temporary directories this suite created, removed at the end. */
const dirs = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`work-types-e2e: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of dirs) {
    // The removal is recursive; the path is checked first, and only this suite's own
    // directories (inside the scratch tree) are ever addressed.
    assert.ok(dir.startsWith(scratchRoot), `refusing to remove ${dir}, which is not inside ${scratchRoot}`)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    } catch (error) {
      process.stderr.write(`work-types-e2e: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh directory inside the scratch tree. */
function tempDir(prefix = 'work-types-e2e-') {
  const dir = mkdtempSync(join(scratchRoot, prefix))
  dirs.push(dir)
  return dir
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`work-types-e2e: timed out waiting for ${what}`)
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

/** One raw `COUNT(*)` against the application's own SQLite file. */
function rawCount(app, table) {
  return Number(rawRows(app, `SELECT COUNT(*) AS n FROM ${table}`)[0].n)
}

/** The durable attempt rows of the one task, in insertion order. */
function attemptRows(app) {
  return rawRows(
    app,
    'SELECT rowid, attempt_id, task_id, agent_id, state, revision, fence, controller_epoch, operation_id, '
      + 'work_type, settled_at FROM attempt ORDER BY rowid',
  )
}

/** The worktree bindings of the one task's attempts, in insertion order. */
function worktreeRows(app) {
  return rawRows(
    app,
    'SELECT worktree.rowid, worktree.attempt_id, worktree.path, worktree.branch, worktree.base_sha, '
      + 'worktree.head_sha, worktree.settled_at FROM attempt_worktree AS worktree '
      + 'JOIN attempt ON attempt.attempt_id = worktree.attempt_id WHERE attempt.task_id = ? '
      + 'ORDER BY worktree.rowid',
    TASK_ID,
  )
}

/** The review claims the composition queued, oldest first. */
function reviewRows(app) {
  return rawRows(app, 'SELECT * FROM review_claim ORDER BY requested_at, review_id')
}

/** The durable human-decision rows of the controller database, oldest first. */
function decisionRows(app, gate) {
  const sql = 'SELECT decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, '
    + 'created_at, request_operation_id, document FROM human_decision'
  return gate === undefined
    ? rawRows(app, `${sql} ORDER BY created_at, decision_id`)
    : rawRows(app, `${sql} WHERE gate = ? ORDER BY created_at, decision_id`, gate)
}

/** The publication ledger rows, oldest first. */
function publicationRows(app) {
  return rawRows(
    app,
    'SELECT publish_id, operation_id, task_id, attempt_id, kind, artifact_id, content_hash, version, '
      + 'task_revision, actor_kind, actor_id, content_type, size, published_at FROM artifact_publish '
      + 'ORDER BY published_at, publish_id',
  )
}

/** The integration ledger rows, with the columns the completion path writes. */
function integrationRows(app) {
  return rawRows(
    app,
    'SELECT operation_id, state, task_id, attempt_id, workspace_id, strategy, landed_head_sha, commit_sha, '
      + 'graph_revision, refusal FROM integration_operation ORDER BY created_at, operation_id',
  )
}

/** The artifact rows of the evidence store, one kind's rows when a kind is given. */
function artifactRows(app, kind) {
  const sql = 'SELECT artifact_id, hash, kind, task_id, attempt_id, size FROM artifacts'
  return kind === undefined ? rawRows(app, `${sql} ORDER BY created_at, artifact_id`) : rawRows(app, `${sql} WHERE kind = ? ORDER BY created_at, artifact_id`, kind)
}

/** The distinct artifact kinds the store holds. */
function artifactKinds(app) {
  return [...new Set(artifactRows(app).map(row => row.kind))].sort()
}

/** One artifact of the composition's own store, decoded as JSON. */
function artifactJson(app, row) {
  const stored = app.evidence.artifacts.get({ artifactId: row.artifact_id, hash: row.hash })
  return JSON.parse(new TextDecoder().decode(stored.bytes))
}

/** The graph edges the fixture's state machine applied, as `from->to`. */
function journal(pieces) {
  return pieces.graph.journal()
}

/** The edges that entered `done`. */
function doneEdges(pieces) {
  return pieces.graph.journal().filter(edge => edge.endsWith('->done'))
}

/** The operation identity one command carries. */
function metaOf(operationId) {
  return core.defineOperationMeta({ operationId, correlationId: 'work-types-e2e' })
}

/** The integration operation identity of one attempt. */
function integrationOperationId(attemptId) {
  return `integration:${attemptId}`
}

/** The canonical publish operation identity of one scenario's evidence. */
function publishOperationId(workType, attemptId) {
  return `publish:${workType}:${attemptId}`
}

// ---------------------------------------------------------------------------
// The composed application's fixtures
// ---------------------------------------------------------------------------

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
      preset: 'work-types-e2e-preset',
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
  const home = tempDir(`work-types-e2e-${instanceId}-home-`)
  const setup = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS, instanceId })
  started.push(setup)
  await setup.start()
  const agent = workerAgent()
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
 * judged against the domain's own table and the revision the caller observed, and
 * `bindAttempt` records only what it was handed. The task carries the work type
 * the Beads projection writes (`mw.work_type`), which is what makes the plan a
 * fact of the card.
 * @param taskOverrides - work type and any other task fact a scenario states.
 */
function graphFixture(taskOverrides = {}) {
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
      ...taskOverrides,
    },
  ]])
  const edges = []
  const applied = []
  const bindings = []
  return {
    tasks,
    bindings,
    applied: () => [...applied],
    task: () => Object.freeze({ ...tasks.get(TASK_ID) }),
    journal: () => edges.map(edge => `${edge.from}->${edge.to}`),
    port: {
      capabilities: async () => ({
        adapterId: 'work-types-e2e-graph',
        contractVersion: 'taskgraph/v1',
        capabilities: {},
        source: 'declared',
      }),
      get: async id => {
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => (tasks.get(TASK_ID).state === 'ready' ? [Object.freeze({ id: TASK_ID })] : []),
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
        edges.push(Object.freeze({ id: command.id, from: task.state, to: command.to, operationId: command.meta?.operationId ?? '' }))
        applied.push(`transition:${task.state}->${command.to}`)
        const next = { ...task, state: command.to, revision: task.revision + 1 }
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
        bindings.push(Object.freeze({ id: command.id, attemptId: command.attemptId, expectedRevision: command.expectedRevision ?? null }))
        applied.push(`bindAttempt:${command.attemptId}`)
        return Object.freeze({ ...next })
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ mode: 'atomic', created: {}, addedDependencies: [], removedDependencies: [] }),
      doctor: async () => [],
    },
  }
}

/**
 * The deployment's `GitPort`: a table of heads and patch hashes, never a process.
 * `commit` is the only writer; it moves the target's head, which is what lets the
 * fake session commit and makes the review's re-read a fact rather than a promise.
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
          Object.freeze({ headSha: heads.get(request.cwd), conflicted: false, conflictedPaths: Object.freeze([]) }),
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
 * The directory exists because the gates of the `code` policy run inside it: a gate
 * is a real process with `cwd` set to the attempt's checkout. The checkout starts
 * on the base commit the saga pinned, and the fake session's commit is what moves it.
 * @param root - directory the registrations live under.
 * @param git - the git fake whose head table a registration seeds.
 * @param appOf - resolver of the mounted application, for the durable fallback.
 */
function worktreeFixture(root, git, appOf = () => undefined) {
  const registrations = new Map()
  const calls = []
  /** The durable binding of an attempt, when the in-memory registry lost it (a restart). */
  function durable(attemptId) {
    const app = appOf()
    if (app === undefined) return undefined
    const [row] = rawRows(app, 'SELECT path, branch, base_sha FROM attempt_worktree WHERE attempt_id = ?', attemptId)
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
 * All six work types run the one `isolated-session` execution plan this deployment
 * declares, so the attempt's own commit exists for every type; what differs is what
 * the integrator does with the approved work, which each scenario asserts
 * separately. The commit is what makes the review speak about a moved head.
 * @param git - the git fake the commit is written through.
 */
function runFixture(git) {
  const calls = []
  const sessions = new Map()
  return {
    calls,
    port: {
      async run(request, meta) {
        const cwd = request.worktree?.path ?? request.workspacePath
        assert.equal(typeof cwd, 'string', `run "${request.runId}" received neither worktree nor workspacePath`)
        const entry = { attemptId: request.attemptId, runId: request.runId, cwd }
        calls.push(entry)
        if (sessions.has(request.runId)) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${request.runId}" was already started`, {
              details: { runId: request.runId, reason: 'run-already-started' },
            }),
            meta,
          )
        }
        const sessionId = `session-${request.attemptId}`
        sessions.set(request.runId, sessionId)
        if (request.worktree !== undefined) {
          const committed = await git.port.commit(
            { cwd: request.worktree.path, message: 'work-types-e2e: the fake session commits its work' },
            meta,
          )
          if (!committed.ok) return core.fail(committed.error, meta)
          entry.commitSha = committed.value
        }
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
          new core.MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the E2E fixture resumes no session', {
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
    id: 'work-types-e2e-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'work-types-e2e-catalog',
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
 * The `code` plan runs them (the review admission requires a passing gate set for
 * the reviewed head); the non-Git plans do not, which is itself asserted.
 */
function policyOf() {
  return Object.freeze({
    workspaceId: WORKSPACE_ID,
    gates: Object.freeze([
      nodeGate('build', "process.stdout.write('build ok\\n')"),
      nodeGate('test', "process.stdout.write('test ok\\n')"),
      nodeGate('boundary', "process.stdout.write('boundary ok\\n')"),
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
 * The deployment's `IntegrationApprovalPort`: the release gate of the code path
 * (`T05-D2a`).
 *
 * Allow-all on purpose: the `code` scenario is the unchanged regression of the
 * existing integration-approval route, and the five non-Git types must not read
 * it at all (their acceptance is the new `work-acceptance` decision, asserted from
 * the durable rows). The pending → answer → land walk of the approval gate itself
 * is pinned by `tests/integration-gate-continuation.test.mjs`.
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
        return core.ok({ decisionId: operation.decisionMarker ?? `gate-${operation.operationId}`, state: 'approved' }, meta)
      },
    },
  }
}

/**
 * The §6.3 resolution of the workspace the attempt runs in, built by the canon
 * resolver — never by hand (`R-70`).
 */
function workspaceConfig() {
  const resolved = core.resolveWorkspaceConfig(
    {
      workspaceId: WORKSPACE_ID,
      mode: 'inherit',
      layers: [{ layer: 'workflow', revision: WORKFLOW_LAYER_REVISION, values: { workflowId: 'wf-work-types-e2e' } }],
      revisions: core.createConfigRevisionRegistry(),
    },
    core.defineOperationMeta({ operationId: 'work-types-e2e-config:W-1', correlationId: 'work-types-e2e' }),
  )
  assert.equal(resolved.ok, true, resolved.ok ? '' : `the fixture resolution failed: ${resolved.error.message}`)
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

// ---------------------------------------------------------------------------
// One scenario's fixture: the deployment around the application under test
// ---------------------------------------------------------------------------

/**
 * Everything one scenario composes over, except the application itself.
 * @param workType - the plan of the card under test; absent is the legacy `code` card.
 * @param taskOverrides - any other task fact a scenario states (state, revision).
 */
function fixture(workType, taskOverrides = {}) {
  const dir = tempDir()
  const checkout = join(dir, 'checkout')
  const worktreesRoot = join(dir, 'worktrees')
  mkdirSync(checkout, { recursive: true })
  mkdirSync(worktreesRoot, { recursive: true })
  const clock = new adapterTesting.FakeClock(START_MS)
  const git = gitFixture(checkout)
  let app
  const worktrees = worktreeFixture(worktreesRoot, git, () => app)
  const graph = graphFixture({ ...taskOverrides, ...(workType === undefined ? {} : { workType }) })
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
  const pieces = {
    dir,
    checkout,
    worktreesRoot,
    clock,
    git,
    worktrees,
    graph,
    run,
    attention,
    approval,
    context,
    evidenceCalls,
    app: () => app,
    setApp: value => {
      app = value
    },
    /**
     * The evidence seam of the deployment (`R-74`, `D6`).
     *
     * The refs a review needs are produced by whoever ran the attempt, so the
     * composition injects this seam rather than inventing them. It classifies the
     * refs it was handed by reading each artifact's own metadata kind, requires
     * the snapshot and the worker report, and writes the `diff`/`checkpoint` this
     * deployment states about the attempt — `kind='diff'` has no producer in
     * `packages/**` (`R-74` names that gap).
     *
     * **Full T09's one difference:** a non-Git plan runs no workspace gates, so
     * `gates` is legally empty and the reviewed head comes from the durable
     * worktree binding the session's commit left. A `git-merge` plan still takes
     * the head from its gate verdict, exactly as `stage4-gate` does.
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
          kinds: classified.map(kindOf),
        }))
        if (snapshot === undefined || report === undefined) {
          return core.fail(
            new core.MyWorkError(
              'ADAPTER_UNAVAILABLE',
              `dsh-mywork: the run of attempt "${request.attemptId}" handed no ${snapshot === undefined ? 'context snapshot' : 'worker report'}, `
                + 'so there is no package to review and none is invented here',
              { details: { attemptId: request.attemptId, kinds: classified.map(kindOf) } },
            ),
            request.meta,
          )
        }
        const attemptScope = { taskId: request.taskId, attemptId: request.attemptId, workspaceId: request.workspaceId }
        const checkpoint = artifacts.put({
          artifactId: `checkpoint-${request.attemptId}`,
          kind: 'checkpoint',
          workspaceId: request.workspaceId,
          correlationId: 'work-types-e2e-review',
          contentType: 'application/json',
          bytes: new TextEncoder().encode(JSON.stringify({ attemptId: request.attemptId, note: 'the reviewer checkpoint' })),
          ...attemptScope,
        }).ref
        const [attemptRow] = rawRows(
          app,
          'SELECT work_type FROM attempt WHERE attempt_id = ?',
          request.attemptId,
        )
        if (!core.requiresWorktree(attemptRow?.work_type)) {
          const [binding] = rawRows(
            app,
            'SELECT path FROM attempt_worktree WHERE attempt_id = ?',
            request.attemptId,
          )
          assert.equal(binding, undefined, `no-worktree attempt "${request.attemptId}" must hold no attempt_worktree row`)
          const reviewed = execution.nonDiffReviewedArtifact({
            attemptId: request.attemptId,
            workerReport: report.ref,
            contextSnapshot: snapshot.ref,
            checkpoint,
          })
          return core.ok(
            Object.freeze({
              reviewed,
              gates: Object.freeze(gates.map(row => row.ref)),
              workerReport: report.ref,
              contextSnapshot: snapshot.ref,
              checkpoint,
            }),
            request.meta,
          )
        }
        // The checkout is read from the **durable binding**, not from the fixture's
        // in-memory registry: that is the row the composition wrote when the attempt
        // was claimed, and it is what a deployment with a restarted registry reads.
        const [binding] = rawRows(
          app,
          'SELECT path, branch, base_sha, head_sha FROM attempt_worktree WHERE attempt_id = ?',
          request.attemptId,
        )
        assert.notEqual(binding, undefined, `the store holds no worktree binding for "${request.attemptId}"`)
        const headSha = gates.length > 0
          ? JSON.parse(new TextDecoder().decode(gates[0].artifact.bytes)).headSha
          : binding.head_sha ?? pieces.git.heads.get(binding.path) ?? BASE_SHA
        assert.equal(typeof headSha, 'string', 'the reviewed head must be a string')
        const diffHash = unwrap(await pieces.git.port.diffHash(binding.path, binding.base_sha, headSha, request.meta))
        const diff = artifacts.put({
          artifactId: `diff-${request.attemptId}`,
          kind: 'diff',
          workspaceId: request.workspaceId,
          correlationId: 'work-types-e2e-review',
          contentType: 'text/x-diff',
          bytes: new TextEncoder().encode('--- a/work.txt\n+++ b/work.txt\n'),
          ...attemptScope,
        }).ref
        return core.ok(
          Object.freeze({
            reviewed: Object.freeze({ headSha, diffHash }),
            diff,
            gates: Object.freeze(gates.map(row => row.ref)),
            workerReport: report.ref,
            contextSnapshot: snapshot.ref,
            checkpoint,
          }),
          request.meta,
        )
      },
    },
  }
  return pieces
}

/**
 * The application under test, composed exactly as a deployment composes one.
 *
 * Every subsystem of the T09 pipeline is mounted: the committing fake session, the
 * production context port, the evidence witness, real gate processes (the `code`
 * plan's verification), the gate pair of the code path (the `code` scenario is the
 * unchanged regression of the existing integration-approval route, so the fakes
 * stand in for the operator's answer there), and the production finish-criteria /
 * publication / acceptance seams, which `app.ts` supplies without injection.
 * @param home - the isolated home the controller opens its state under.
 * @param pieces - the scenario's fixture.
 * @param options - the instance identity and the lease window.
 */
function application(home, pieces, options = {}) {
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: pieces.clock,
    leaseMs: options.leaseMs ?? LEASE_MS,
    instanceId: options.instanceId ?? 'work-types-e2e',
    adapters: adapters(pieces.graph),
    // `instances` is the one source this deployment cannot answer: there is no
    // `agentLiveness` port here. Overriding it arms the scheduler without
    // pretending this root can answer a liveness question.
    schedulerStateSources: { instances: { read: () => [] } },
    attemptRun: pieces.run.port,
    attemptIsolation: Object.freeze({
      worktrees: pieces.worktrees.port,
      repository: pieces.checkout,
      git: pieces.git.port,
    }),
    attemptContext: pieces.context,
    reviewEvidence: pieces.evidence,
    integrationAttention: pieces.attention.port,
    integrationApproval: pieces.approval.port,
    gatePolicies: Object.freeze([policyOf()]),
    // `R-73`: the gates and the worker share one reader, so the pin, the verdicts
    // and the approval speak about one head — the one the fake session's commit left.
    gateHeadReader: async cwd => pieces.git.heads.get(cwd) ?? BASE_SHA,
  })
  pieces.setApp(app)
  started.push(app)
  return app
}

/** Compose one scenario's fixture and home, mount the application, and start it. */
async function mountScenario(name, workType, taskOverrides = {}, options = {}) {
  const pieces = fixture(workType, taskOverrides)
  const home = await preparedHome(pieces.clock, name, pieces.checkout)
  const app = application(home, pieces, { instanceId: name, ...options })
  await app.start()
  return { home, pieces, app }
}

/**
 * Compose one pipeline scenario and drive it to the queued review.
 * @param name - instance identity, and the prefix a failure names.
 * @param workType - the plan of the card.
 * @param taskOverrides - any other task fact the scenario states.
 * @param options - the application's lease window, when a scenario needs one.
 */
async function startScenario(name, workType, taskOverrides = {}, options = {}) {
  const mounted = await mountScenario(name, workType, taskOverrides, options)
  const { pieces, app } = mounted
  await app.scheduler.kick({ source: 'reconcile' })
  await waitFor(() => app.attempts.entries().length >= 1, `the attempt launch record of ${name}`)
  await waitFor(() => app.reviewPath.entries().length >= 1, `the review-path record of ${name}`)
  const request = app.reviewPath.entries().at(-1)
  assert.equal(request.outcome, 'requested', `the review path queued the review: ${JSON.stringify(request)}`)
  assert.equal(reviewRows(app).length, 1, 'exactly one durable review claim was queued')
  return mounted
}

/** The checkout registration of one attempt, from the fixture's own registry. */
function worktreeOf(pieces, attemptId) {
  const registration = pieces.worktrees.registrations.get(attemptId)
  assert.notEqual(registration, undefined, `the registry holds no worktree for "${attemptId}"`)
  return registration
}

/**
 * Rule the queued review approved through the application's verb, exactly as an
 * independent reviewer would: the approval re-reads the checkout through the git
 * port and is bound to the head and the diff it saw.
 */
async function approveReview(app, pieces) {
  const [claim] = reviewRows(app)
  assert.notEqual(claim, undefined, 'the review path queued a review for the attempt')
  const [attemptRow] = rawRows(app, 'SELECT work_type FROM attempt WHERE attempt_id = ?', claim.attempt_id)
  const registration = core.requiresWorktree(attemptRow?.work_type) ? worktreeOf(pieces, claim.attempt_id) : undefined
  const ruled = unwrap(await app.reviewPath.rule({
    reviewId: claim.review_id,
    expectedRevision: claim.revision,
    verdict: 'approve',
    actor: REVIEWER,
    ...(registration === undefined
      ? {}
      : {
          worktree: Object.freeze({
            worktreeId: `wt-${claim.attempt_id}`,
            cwd: registration.path,
            baseSha: registration.baseSha,
          }),
        }),
    reason: 'the deployment approves the artifact it re-read from the checkout',
    meta: metaOf(`review-rule:${claim.review_id}`),
  }))
  assert.equal(ruled.outcome, 'ruled', `the verdict was ruled: ${JSON.stringify(ruled)}`)
  assert.equal(pieces.graph.task().state, 'approved', 'the task is in the state the integrator reads')
  return { claim, registration }
}

/** The pending decisions the operator inbox lists, unwrapped. */
function inbox(app) {
  return unwrap(app.humanDecisions.pending(WORKSPACE_ID, metaOf('work-types-e2e-inbox'))).decisions
}

/** Wait for the inbox to carry the durable `work-acceptance` question. */
async function waitForAcceptance(app) {
  await waitFor(
    () => {
      try {
        return inbox(app).some(decision => decision.gate === 'work-acceptance')
      } catch {
        return false
      }
    },
    'the work-acceptance decision',
  )
  return inbox(app).find(decision => decision.gate === 'work-acceptance')
}

/** Answer one pending decision through the operator command surface, as the owner. */
async function answer(app, decision, reply) {
  return app.humanDecisions.answer({
    decisionId: decision.decisionId,
    workspaceId: decision.workspaceId,
    expectedRevision: decision.revision,
    controllerEpoch: app.lease.info().epoch,
    answer: reply,
  }, OWNER, metaOf(`decision-answer:${decision.decisionId}`))
}

/**
 * The operator publish of a document/manual deliverable, through the application
 * command and the contract's one carrier rule: the body is
 * `serializePublishEvidenceBody(payload)` and those exact bytes are the stored
 * artifact.
 * @param app - the mounted application.
 * @param pieces - the scenario's fixture (for the clock reading).
 * @param workType - the work type whose evidence is being published.
 * @param attemptId - the attempt the publication is bound to.
 * @param kind - `design-doc` or `manual-receipt`.
 */
async function publishOperatorEvidence(app, pieces, workType, attemptId, kind) {
  const operationId = publishOperationId(workType, attemptId)
  const operation = metaOf(operationId)
  const common = Object.freeze({
    taskId: TASK_ID,
    attemptId,
    operationId,
    actor: OWNER,
    at: pieces.clock.now(),
  })
  const payload = kind === 'design-doc'
    ? Object.freeze({
        schema: contracts.DESIGN_DOC_SCHEMA,
        ...common,
        title: 'Design document of T-1',
        body: '# Design\n\nThe approved design decides the shape of the deliverable.',
      })
    : Object.freeze({
        schema: contracts.MANUAL_RECEIPT_SCHEMA,
        ...common,
        checklist: Object.freeze([
          'the operator ran the documented manual procedure',
          'the observed result matches the acceptance criterion',
        ]),
        note: 'attested by the operator through the application command',
      })
  const command = Object.freeze({
    operationId,
    taskId: TASK_ID,
    attemptId,
    kind,
    contentType: 'application/json',
    body: contracts.serializePublishEvidenceBody(payload),
    expectedTaskRevision: pieces.graph.task().revision,
  })
  assert.equal(
    typeof app.publishEvidence,
    'function',
    'the controller composition exposes the operator publish command (app.publishEvidence)',
  )
  return app.publishEvidence(command, operation)
}

/** The integration operation identity one scenario drives. */
function integrationMeta(attemptId) {
  return metaOf(integrationOperationId(attemptId))
}

/** Integrate the approved attempt through the application's verb. */
async function integrate(app, pieces, attemptId) {
  return app.integration.integrate({
    attemptId,
    expectedRevision: pieces.graph.task().revision,
    meta: integrationMeta(attemptId),
  })
}

/** Finalize/replay the integration through the application's verb. */
async function finalize(app, pieces, attemptId) {
  return app.integration.finalize({
    expectedRevision: pieces.graph.task().revision,
    meta: integrationMeta(attemptId),
  })
}

// ---------------------------------------------------------------------------
// The matrix: one row per ADR028 type, read from the contracts
// ---------------------------------------------------------------------------

/**
 * The matrix: every work type, the plan the composition must execute for it, and
 * the publication strategy that follows from it.
 *
 * The rows are read against the contract by the exhaustiveness test below: the
 * keys are exactly `contracts.WORK_TYPES`, the integration is each type's
 * `FINISH_CRITERIA.integrationStrategy`, and the publication kind is
 * `deliverableKindFor` (or `undefined` when the strategy publishes nothing).
 */
const SCENARIOS = Object.freeze({
  code: Object.freeze({
    integration: 'git-merge',
    acceptance: 'on-integration',
    publicationKind: undefined,
    operatorPublishKind: undefined,
  }),
  research: Object.freeze({
    integration: 'artifact-publish',
    acceptance: 'always',
    publicationKind: 'worker-report',
    operatorPublishKind: undefined,
  }),
  analysis: Object.freeze({
    integration: 'artifact-publish',
    acceptance: 'always',
    publicationKind: 'worker-report',
    operatorPublishKind: undefined,
  }),
  document: Object.freeze({
    integration: 'artifact-publish',
    acceptance: 'always',
    publicationKind: 'design-doc',
    operatorPublishKind: 'design-doc',
  }),
  manual: Object.freeze({
    integration: 'manual-receipt',
    acceptance: 'always',
    publicationKind: 'manual-receipt',
    operatorPublishKind: 'manual-receipt',
  }),
  'non-git-ops': Object.freeze({
    integration: 'none',
    acceptance: 'always',
    publicationKind: undefined,
    operatorPublishKind: undefined,
  }),
})

test('the matrix covers exactly the six ADR028 work types, with each type\'s declared plan', () => {
  assert.deepEqual(Object.keys(SCENARIOS).sort(), [...contracts.WORK_TYPES].sort())
  assert.equal(Object.keys(SCENARIOS).length, 6, 'there is no seventh scenario')
  for (const workType of contracts.WORK_TYPES) {
    const plan = contracts.resolveWorkTypePlan(workType)
    const spec = SCENARIOS[workType]
    assert.equal(spec.integration, contracts.FINISH_CRITERIA[workType].integrationStrategy, `${workType}: ledger strategy is the criteria's`)
    assert.equal(plan.integration, spec.integration, `${workType}: the type's plan is the matrix row`)
    assert.equal(spec.acceptance, plan.acceptance, `${workType}: the acceptance arm is the plan's`)
    // The deliverable the integration publishes is `deliverableKindFor`'s answer —
    // the one mapping — or `none` when the plan publishes nothing.
    const deliverable = core.deliverableKindFor(workType)
    const expectedPublication = deliverable === 'diff' || deliverable === undefined ? undefined : deliverable
    assert.equal(spec.publicationKind, expectedPublication, `${workType}: publication kind is deliverableKindFor's output`)
  }
})

// ---------------------------------------------------------------------------
// The one per-type driver through the composed application
// ---------------------------------------------------------------------------

/**
 * Drive one non-Git work type through the whole composed pipeline:
 * tick → worker run → review request → approve → (operator evidence publish) →
 * integrate (publication + work-acceptance request, non-terminal) → answer →
 * finalize → done, asserting durable state at each step and replaying the
 * finalize at the end.
 * @param name - instance identity of the scenario.
 * @param workType - the matrix row's work type.
 * @returns the fixtures and the durable readings, for the type's own assertions.
 */
async function runAcceptanceScenario(name, workType) {
  const spec = SCENARIOS[workType]
  const { pieces, app } = await startScenario(name, workType)
  const [attempt] = attemptRows(app)
  assert.equal(attempt.work_type, workType, 'the claim fixed the plan on the attempt durably')
  assert.equal(attempt.state, 'completed', 'the isolated-session run completed')
  // The non-Git plan's worker runs no workspace gate: no gate-result evidence may
  // exist for it (and the review admission does not require one).
  assert.deepEqual(artifactRows(app, 'gate-result'), [], 'a non-Git plan runs no workspace gates')
  const { claim } = await approveReview(app, pieces)
  // Approving the review must not fabricate verification evidence after the fact:
  // a non-Git plan's verification is its evidence + acceptance, never a gate-result
  // written by the review path (checked again after the integration below).
  assert.deepEqual(artifactRows(app, 'gate-result'), [], 'the review approval wrote no gate-result evidence')

  // A document/manual deliverable is produced by the operator before the
  // integration, through the application's own publish command.
  let published
  if (spec.operatorPublishKind !== undefined) {
    published = unwrap(await publishOperatorEvidence(app, pieces, workType, claim.attempt_id, spec.operatorPublishKind))
    const [publishedArtifact] = artifactRows(app, spec.operatorPublishKind)
    assert.notEqual(publishedArtifact, undefined, `the operator publish stored a real ${spec.operatorPublishKind} artifact`)
    assert.equal(published.artifact.artifactId, publishedArtifact.artifact_id)
    assert.equal(published.publication?.version, 1, 'the operator publish recorded version 1')
    assert.equal(published.publication?.kind, spec.operatorPublishKind)
    assert.equal(published.artifact.hash, publishedArtifact.hash, 'the publication binds the stored artifact bytes')
  }

  // ---- Integrate: publication, then the work-acceptance question. ----
  const gitCallsBeforeIntegration = [...pieces.git.calls]
  const integrated = unwrap(await integrate(app, pieces, claim.attempt_id))
  assert.notEqual(integrated.state, 'done', 'an unanswered acceptance is not a completion')
  assert.equal(integrated.acceptance?.state, 'pending', 'the plan acceptance is pending')
  assert.equal(pieces.graph.task().state, 'integrating', 'the task waits visibly, not in a foreign state')
  assert.deepEqual(doneEdges(pieces), [], 'nothing reached done while the acceptance is unanswered')
  assert.deepEqual(pieces.git.calls, gitCallsBeforeIntegration, 'the non-Git integration performed no Git operation')
  assert.deepEqual(pieces.approval.requested, [], 'a non-Git plan files no release approval: the acceptance is its human gate')
  // The integration ran no workspace gates either: a non-Git plan's verification is
  // its own evidence and the acceptance, not a fabricated gate verdict.
  assert.deepEqual(artifactRows(app, 'gate-result'), [], 'the non-Git integration ran no workspace gates')

  assert.equal(integrationRows(app).length, 1, 'exactly one integration operation row for the task')
  const [openRow] = integrationRows(app)
  assert.equal(openRow.state, 'landed', 'the ledger row is landed and open, so a continuation resumes it')
  assert.equal(openRow.strategy, spec.integration, 'the ledger records the plan strategy')
  assert.equal(openRow.landed_head_sha, null, 'a non-Git landing records no Git head')
  assert.equal(openRow.commit_sha, null, 'and no commit')
  // The publication the strategy requires, from the durable ledger. `none` writes
  // no publication; the publishing strategies write exactly one.
  const publications = publicationRows(app)
  if (spec.publicationKind === undefined) {
    assert.deepEqual(publications, [], 'the `none` strategy publishes nothing')
  } else {
    assert.equal(publications.length, 1, 'one publication row for the task, not one per retry')
    assert.equal(publications[0].task_id, TASK_ID)
    assert.equal(publications[0].kind, spec.publicationKind)
    assert.equal(publications[0].version, 1, 'the first publication of the (task, kind) pair')
    assert.equal(publications[0].actor_kind, 'owner', 'the publication records the server-established publisher')
    if (spec.operatorPublishKind === undefined) {
      // research/analysis: the integration itself publishes the worker report the
      // run produced, under the integration operation identity. The report is the
      // **attempt-scoped** one the worker wrote (the claim saga also files audit
      // documents under the `worker-report` kind without a task/attempt scope).
      assert.equal(publications[0].operation_id, integrationOperationId(claim.attempt_id))
      assert.equal(publications[0].attempt_id, claim.attempt_id)
      const [report] = artifactRows(app, 'worker-report').filter(row => row.attempt_id === claim.attempt_id)
      assert.notEqual(report, undefined, 'the worker wrote its report into the evidence store')
      assert.equal(publications[0].content_hash, report.hash, 'the publication binds the worker report bytes')
      assert.equal(publications[0].artifact_id, report.artifact_id)
    } else {
      // document/manual: the operator already published the deliverable; the
      // integration's `publishDeliverable` is expected to reuse that immutable
      // record. This matrix proves the **ledger side** honestly: there is exactly
      // one publication row for the task and it binds exactly the deliverable's
      // stored artifact (id + hash). It cannot observe the integrator's internal
      // port invocation without monkeypatching production modules (deliberately
      // not done), so the call itself is proven at the integrator seam by
      // `tests/integration-nongit.test.mjs`'s recording publication port
      // (`publication.calls` asserts one `publishDeliverable` per integration
      // operation, twice on the idempotent finalize retry). Stated as a limitation
      // in the evidence report (§6) rather than claimed as this suite's assertion.
      assert.equal(publications[0].operation_id, publishOperationId(workType, claim.attempt_id))
      assert.equal(publications[0].attempt_id, claim.attempt_id)
      assert.equal(
        publications[0].artifact_id,
        published.artifact.artifactId,
        'the one publication binds the operator-published deliverable artifact',
      )
      assert.equal(
        publications[0].content_hash,
        published.artifact.hash,
        'the one publication binds the operator-published deliverable bytes',
      )
    }
  }

  // ---- The operator answers the durable work-acceptance question. ----
  const pending = await waitForAcceptance(app)
  assert.equal(pending.gate, 'work-acceptance')
  const [pendingRow] = decisionRows(app, 'work-acceptance')
  assert.equal(pendingRow.state, 'pending')
  assert.equal(pendingRow.task_id, TASK_ID)
  assert.equal(pendingRow.attempt_id, claim.attempt_id)
  assert.ok(contracts.HUMAN_GATES.includes('work-acceptance'), 'the gate vocabulary carries the acceptance gate')
  const pendingDocument = JSON.parse(pendingRow.document)
  assert.equal(pendingDocument.bindings.taskId, TASK_ID)
  assert.equal(pendingDocument.bindings.attemptId, claim.attempt_id)
  assert.deepEqual([...pending.choices].sort(), ['accept'], 'accept-only, no rejection state exists')
  const answered = unwrap(await answer(app, pending, { choice: 'accept' }))
  assert.equal(answered.state, 'answered')
  assert.deepEqual(answered.answeredBy, OWNER, 'the answer records the server-established owner actor')
  const answeredDocument = JSON.parse(decisionRows(app, 'work-acceptance')[0].document)
  assert.deepEqual(answeredDocument.answeredBy, OWNER, 'and the durable decision document carries the same actor')

  // ---- D-31-5: the verification names the work type declares are proven by
  // real stored evidence, not by a flag. The worker report alone has no
  // citation, and a non-Git operation has no gate, so the operator evidence the
  // work type names is written here before the completion gate reads it.
  if (workType === 'research') {
    app.evidence.artifacts.put({
      artifactId: `web-citation-${claim.attempt_id}`,
      kind: 'web-citation',
      workspaceId: WORKSPACE_ID,
      correlationId: 'work-types-e2e-research',
      contentType: 'application/json',
      bytes: contracts.serializePublishEvidenceBody({
        schema: contracts.WEB_CITATION_SCHEMA,
        taskId: TASK_ID,
        attemptId: claim.attempt_id,
        operationId: `citation-${claim.attempt_id}`,
        actor: OWNER,
        url: 'https://example.org/source',
        content: 'The cited source supports the report claim.',
        at: pieces.clock.now(),
      }),
      taskId: TASK_ID,
      attemptId: claim.attempt_id,
    })
  }
  if (workType === 'non-git-ops') {
    app.evidence.artifacts.put({
      artifactId: `command-receipt-${claim.attempt_id}`,
      kind: 'command-receipt',
      workspaceId: WORKSPACE_ID,
      correlationId: 'work-types-e2e-non-git-ops',
      contentType: 'application/json',
      bytes: contracts.serializePublishEvidenceBody({
        schema: contracts.COMMAND_RECEIPT_SCHEMA,
        taskId: TASK_ID,
        attemptId: claim.attempt_id,
        operationId: `receipt-${claim.attempt_id}`,
        actor: OWNER,
        command: 'systemctl status mywork.service',
        result: 'active (running)',
        at: pieces.clock.now(),
      }),
      taskId: TASK_ID,
      attemptId: claim.attempt_id,
    })
  }

  // ---- Finalize: the criteria, the acceptance and the transition, in that order. ----
  const finalized = unwrap(await finalize(app, pieces, claim.attempt_id))
  assert.equal(finalized.state, 'done')
  assert.equal(finalized.acceptance?.state, 'answered', 'the finished outcome reports the answered acceptance')
  assert.deepEqual(journal(pieces).at(-1), 'integrating->done', 'the last edge is the only door into done')
  assert.equal(doneEdges(pieces).length, 1, 'exactly one done transition')

  // ---- Replay: the same operation answers the same outcome and publishes nothing twice. ----
  const replay = unwrap(await finalize(app, pieces, claim.attempt_id))
  assert.equal(replay.state, 'done')
  assert.deepEqual(doneEdges(pieces), [journal(pieces).at(-1)], 'the replay moved nothing')
  assert.deepEqual(pieces.git.calls, gitCallsBeforeIntegration, 'the replay performed no Git operation')
  assert.equal(integrationRows(app).length, 1, 'the replay created no second ledger row')
  const publicationsAfterReplay = publicationRows(app)
  assert.equal(publicationsAfterReplay.length, publications.length, 'the replay published nothing twice')
  if (publications.length > 0) {
    assert.equal(publicationsAfterReplay[0].version, publications[0].version, 'the version is stable across replays')
    assert.equal(publicationsAfterReplay[0].content_hash, publications[0].content_hash)
    assert.equal(publicationsAfterReplay[0].publish_id, publications[0].publish_id, 'the replay kept the same publication row')
  }

  // ---- The durable facts every type must show. ----
  assert.equal(integrationRows(app).length, 1, 'one integration ledger row at the end')
  const [finalRow] = integrationRows(app)
  assert.equal(finalRow.state, 'done')
  assert.equal(finalRow.strategy, spec.integration)
  const decisions = decisionRows(app, 'work-acceptance')
  assert.equal(decisions.length, 1, 'one durable acceptance question per task/attempt')
  assert.equal(decisions[0].state, 'answered')
  assert.equal(pieces.graph.task().state, 'done')
  const kinds = artifactKinds(app)
  for (const required of contracts.FINISH_CRITERIA[workType].requiredEvidence) {
    assert.ok(kinds.includes(required), `${workType}: the evidence store holds a real ${required} artifact (has ${kinds.join(', ')})`)
  }
  // The reviewer's verdict is a real stored kind for every type, and the audit
  // trail of the run is in the store, not in a fixture.
  assert.ok(kinds.includes('review-verdict'), `${workType}: the review verdict is stored evidence`)
  assert.ok(kinds.includes('worker-report'), `${workType}: the worker report is stored evidence`)
  assert.ok(kinds.includes('context-snapshot'), `${workType}: the frozen context is stored evidence`)
  assert.equal(kinds.includes('gate-result'), false, `${workType}: no gate verdict was fabricated for a non-Git plan`)
  return { pieces, app, claim, integrated, finalized, replay, pending, publications, kinds }
}

// ---------------------------------------------------------------------------
// E1.1 — code: the unchanged Git-merge regression (stage4-gate's path)
// ---------------------------------------------------------------------------

test('code: the unchanged Git-merge path runs worker → approved review → integrate → done', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('e2e-code', 'code')
  const [attempt] = attemptRows(app)
  assert.equal(attempt.work_type, 'code', 'the durable plan is the card\'s work type')
  assert.equal(attempt.state, 'completed')
  const { claim } = await approveReview(app, pieces)

  // The code plan runs the workspace's real gate processes; the review admission
  // required their passing gate-result evidence for the attempt's exact head. The
  // integration runs the policy again against the landed head, so only the
  // attempt-scoped rows are this attempt's worker verdicts.
  const gates = artifactRows(app, 'gate-result').filter(gate => gate.attempt_id === attempt.attempt_id)
  assert.equal(gates.length, 3, 'all three configured gates stored a verdict for the attempt')
  for (const gate of gates) {
    const body = artifactJson(app, gate)
    assert.equal(body.verdict, 'pass')
    assert.equal(body.headSha, COMMIT_SHA, 'every verdict is about the committed head')
  }
  // The review admission for the code plan is strict: it admitted this head with
  // the passing set (the non-Git relaxation did not leak here). The claim's own
  // evidence package names exactly the three attempt-scoped verdicts the admission
  // consumed, so "admitted with the passing set" is read from durable state rather
  // than inferred from the review having been queued at all.
  assert.equal(reviewRows(app).length, 1)
  const [claimRow] = reviewRows(app)
  const admittedPackage = JSON.parse(claimRow.evidence)
  assert.equal(admittedPackage.gates.length, 3, 'the review package carries all three gate verdicts')
  assert.deepEqual(
    admittedPackage.gates.map(ref => ref.artifactId).sort(),
    gates.map(gate => gate.artifact_id).sort(),
    'the admitted gate refs are exactly the attempt-scoped verdicts',
  )

  const integrated = unwrap(await integrate(app, pieces, claim.attempt_id))
  assert.equal(integrated.state, 'done')
  assert.equal(integrated.strategy, 'merge-no-ff', 'the code path keeps its Git landing strategy')
  assert.equal(integrated.commitSha, pieces.git.heads.get(pieces.checkout), 'the integration commit is the merged head')
  assert.equal(pieces.graph.task().state, 'done')
  assert.deepEqual(journal(pieces).at(-1), 'integrating->done')
  assert.equal(doneEdges(pieces).length, 1)
  assert.equal(integrationRows(app).length, 1, 'exactly one integration operation row')
  const [operation] = integrationRows(app)
  assert.equal(operation.state, 'done')
  assert.equal(operation.strategy, 'merge-no-ff')
  assert.notEqual(operation.commit_sha, null)
  assert.notEqual(operation.landed_head_sha, null)
  // `code`'s acceptance is the existing integration approval; the work-acceptance
  // gate must not grow a second record for it, and nothing is published.
  assert.deepEqual(decisionRows(app, 'work-acceptance'), [], 'on-integration needs no separate acceptance record')
  assert.deepEqual(publicationRows(app), [], 'a Git merge is not a publication')
  // The existing route: the integration-approval port was asked exactly once.
  assert.deepEqual(pieces.approval.requested, [integrationOperationId(claim.attempt_id)])

  // Replay: same outcome, no second commit, no second done edge, no second row.
  const commits = pieces.git.commits
  const replay = unwrap(await finalize(app, pieces, claim.attempt_id))
  assert.equal(replay.state, 'done')
  assert.equal(pieces.git.commits, commits, 'the replay created no second commit')
  assert.equal(doneEdges(pieces).length, 1, 'and moved the graph no second time')
  assert.equal(integrationRows(app).length, 1, 'and created no second ledger row')
  assert.deepEqual(artifactRows(app, 'diff').length, 1, 'the review diff is stored once')
})

// ---------------------------------------------------------------------------
// E1.2–E1.6 — the five non-Git strategies: worker → approved review →
// (operator evidence) → publication → work-acceptance → done
// ---------------------------------------------------------------------------

test('research (artifact-publish): the worker report is published, the acceptance answered, and the task is done', async () => {
  assertScratchHome()
  const result = await runAcceptanceScenario('e2e-research', 'research')
  assert.equal(result.publications[0].kind, 'worker-report', 'research publishes its worker report')
  assert.deepEqual(result.pending.choices, ['accept'])
})

test('analysis (artifact-publish): the same publication path, with analysis\'s own plan row', async () => {
  assertScratchHome()
  const result = await runAcceptanceScenario('e2e-analysis', 'analysis')
  assert.equal(result.publications[0].kind, 'worker-report')
  assert.equal(result.publications[0].content_type, 'application/json', 'the worker report keeps its stored media type')
})

test('document (artifact-publish): the operator-published design document is the delivered publication', async () => {
  assertScratchHome()
  const result = await runAcceptanceScenario('e2e-document', 'document')
  assert.equal(result.publications[0].kind, 'design-doc')
  // The published artifact is the payload the operator attested, decoded from the
  // evidence store — a real design document, not a fixture masquerading as one.
  const [artifact] = artifactRows(result.app, 'design-doc')
  const document = artifactJson(result.app, artifact)
  assert.equal(document.title, 'Design document of T-1')
  assert.match(document.body, /# Design/, 'the document content travelled in the payload')
  assert.equal(document.actor.kind, 'owner', 'the payload carries the server-established actor')
  assert.equal(document.operationId, publishOperationId('document', result.claim.attempt_id))
  // The single publication row binds exactly this stored artifact's ref and hash.
  assert.equal(result.publications[0].artifact_id, artifact.artifact_id)
  assert.equal(result.publications[0].content_hash, artifact.hash)
})

test('manual (manual-receipt): the operator-receipt evidence is the delivered publication', async () => {
  assertScratchHome()
  const result = await runAcceptanceScenario('e2e-manual', 'manual')
  assert.equal(result.publications[0].kind, 'manual-receipt')
  const [artifact] = artifactRows(result.app, 'manual-receipt')
  const receipt = artifactJson(result.app, artifact)
  assert.ok(Array.isArray(receipt.checklist) && receipt.checklist.length > 0, 'the attested checklist is the receipt')
  assert.equal(receipt.actor.kind, 'owner')
  assert.equal(result.publications[0].artifact_id, artifact.artifact_id)
  assert.equal(result.publications[0].content_hash, artifact.hash)
})

test('non-git-ops (none): the integration publishes nothing and the acceptance alone closes the work', async () => {
  assertScratchHome()
  const result = await runAcceptanceScenario('e2e-non-git-ops', 'non-git-ops')
  assert.deepEqual(result.publications, [], 'the `none` strategy records no publication')
  assert.deepEqual(result.kinds.filter(kind => kind === 'design-doc' || kind === 'manual-receipt'), [])
  assert.deepEqual(worktreeRows(result.app), [], 'no-worktree plan allocates no attempt_worktree row')
  assert.deepEqual(result.pieces.worktrees.calls, [], 'no-worktree plan calls neither worktrees.prepare nor worktrees.resolve')
  assert.deepEqual(result.pieces.git.calls, [], 'no-worktree plan performs zero Git operations across the lifecycle')
  assert.equal(result.finalized.state, 'done', 'the evidence + acceptance criteria close the task')
})

// ---------------------------------------------------------------------------
// Refusals: the matrix's negative controls
// ---------------------------------------------------------------------------

test('an unanswered acceptance blocks done: the integration outcome is non-terminal and the task is not moved', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('e2e-acceptance-pending', 'research')
  const { claim } = await approveReview(app, pieces)
  const integrated = unwrap(await integrate(app, pieces, claim.attempt_id))
  assert.equal(integrated.acceptance?.state, 'pending')
  assert.notEqual(integrated.state, 'done')
  assert.equal(pieces.graph.task().state, 'integrating')
  const waitingRevision = pieces.graph.task().revision
  assert.deepEqual(doneEdges(pieces), [])
  // Finalizing while pending re-reads the same question and answers the same
  // non-terminal success: no `done`, no second decision, nothing moved.
  const stillWaiting = unwrap(await finalize(app, pieces, claim.attempt_id))
  assert.notEqual(stillWaiting.state, 'done', 'done is unreachable while the human acceptance is pending')
  assert.equal(stillWaiting.acceptance?.state, 'pending')
  assert.equal(pieces.graph.task().state, 'integrating', 'the task waits in its own state')
  assert.equal(pieces.graph.task().revision, waitingRevision, 'and bumped no revision')
  assert.deepEqual(doneEdges(pieces), [])
  assert.equal(decisionRows(app, 'work-acceptance').length, 1, 'the retried finalize filed no second question')
})

test('an expired acceptance is the typed FINISH_CRITERIA_UNMET refusal, and the late answer is refused', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('e2e-acceptance-expired', 'research', {}, { leaseMs: EXPIRY_LEASE_MS })
  const { claim } = await approveReview(app, pieces)
  unwrap(await integrate(app, pieces, claim.attempt_id))
  const pending = await waitForAcceptance(app)

  // The declared deadline passes on the fake clock: the acceptance is projected
  // expired from the clock, even before an expiry sweep revises the row.
  pieces.clock.advance(controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS + 1)
  const refused = await finalize(app, pieces, claim.attempt_id)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'FINISH_CRITERIA_UNMET')
  assert.equal(refused.error.details.humanAcceptance.observed, 'expired')
  assert.equal(refused.error.details.humanAcceptance.missing, true)
  assert.equal(pieces.graph.task().state, 'integrating', 'an expired acceptance is not done and not a foreign state')
  assert.deepEqual(doneEdges(pieces), [])

  // The durable store refuses the late answer with its own code.
  const late = await answer(app, pending, { choice: 'accept' })
  assert.equal(late.ok, false, 'a late answer is refused by the durable store')
  assert.equal(late.error.code, 'GATE_EXPIRED')
})

test('a foreign or forged answer to the acceptance is refused, and the question stays pending', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('e2e-acceptance-foreign', 'research')
  const { claim } = await approveReview(app, pieces)
  unwrap(await integrate(app, pieces, claim.attempt_id))
  const pending = await waitForAcceptance(app)

  // A forged actor in the command body: the actor is the server's, so the domain
  // refuses the shape before any state is read.
  const forged = await app.humanDecisions.answer({
    decisionId: pending.decisionId,
    workspaceId: pending.workspaceId,
    expectedRevision: pending.revision,
    controllerEpoch: app.lease.info().epoch,
    answer: { choice: 'accept' },
    actor: { kind: 'owner', id: 'forged' },
  }, OWNER, metaOf('decision-answer-forged'))
  assert.equal(forged.ok, false)
  assert.equal(forged.error.code, 'CONTRACT_MISMATCH', 'an answer carries no actor; the server establishes it')

  // A foreign principal: the decision is not in that workspace, so answering it
  // there is the security refusal, not a silent success.
  const foreign = await app.humanDecisions.answer({
    decisionId: pending.decisionId,
    workspaceId: 'W-2',
    expectedRevision: pending.revision,
    controllerEpoch: app.lease.info().epoch,
    answer: { choice: 'accept' },
  }, OWNER, metaOf('decision-answer-foreign'))
  assert.equal(foreign.ok, false)
  assert.equal(foreign.error.code, 'SECURITY_DENIED')
  // Neither refusal answered the question.
  const [row] = decisionRows(app, 'work-acceptance')
  assert.equal(row.state, 'pending')
})

// ---------------------------------------------------------------------------
// Refusals over crafted durable state: the boundary the plan states
// ---------------------------------------------------------------------------

/** File and answer one work-acceptance question through the operator command surface. */
async function seedAnsweredAcceptance(app, { taskId, attemptId, at, answerIt = true }) {
  const decisionId = `accept-seeded-${taskId}`
  const requested = app.humanDecisions.request({
    decisionId,
    workspaceId: WORKSPACE_ID,
    gate: 'work-acceptance',
    question: `Accept the finished work of task "${taskId}"?`,
    choices: ['accept'],
    reasonRequired: [],
    deadlineAt: at + controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS,
    bindings: { taskId, attemptId },
  }, metaOf(`seeded-acceptance-request:${decisionId}`))
  assert.equal(requested.ok, true, requested.ok ? '' : `${requested.error.code}: ${requested.error.message}`)
  if (!answerIt) return
  const pending = inbox(app).find(decision => decision.decisionId === decisionId)
  assert.notEqual(pending, undefined, 'the seeded question is in the operator inbox')
  const answered = unwrap(await answer(app, pending, { choice: 'accept' }))
  assert.equal(answered.state, 'answered')
}

/**
 * A settled attempt row and its approved review claim, written as a deployment's
 * own rows.
 *
 * These are **synthetic post-crash-shaped** rows, not a byte-for-byte snapshot of
 * a crash: the review claim's `evidence`/`verdict`/`approval` JSON columns are
 * NULL (a real claimed-then-approved review carries the queue's JSON documents
 * there), while `state='approved'`, the reviewed head/diff pair, the reviewer and
 * `settled_at` are the values the queue would have written. Nothing in the
 * completion path reads those three JSON columns (the queue's row mapper
 * `rowToClaim` maps only scalars; the completion re-reads the evidence store and
 * the durable decision instead), so the seed is sufficient for the refusal test
 * and the report states the difference explicitly (§6) instead of calling it a
 * crash snapshot.
 */
function seedFinishedAttempt(app, { attemptId, workType, at }) {
  app.store.transaction(tx => {
    tx.run(
      `INSERT INTO attempt
         (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
          lease_expires_at, operation_id, created_at, settled_at, work_type)
       VALUES (?, ?, ?, ?, 'completed', 1, 1, 3, ?, ?, ?, ?, ?)`,
      attemptId, TASK_ID, WORKSPACE_ID, AGENT_ID, at + 60_000, `op-${attemptId}`, at, at, workType,
    )
    tx.run(
      `INSERT INTO review_claim
         (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash, state, revision,
          reviewer_id, evidence, verdict, approval, escalation, handoff, requested_at, settled_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', 2, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      `R-${attemptId}`, attemptId, TASK_ID, WORKSPACE_ID, AGENT_ID, COMMIT_SHA, DIFF_HASH, REVIEWER_ID, at, at, at,
    )
  })
}

/**
 * A landed integration operation row, as a crash between landing and finalize
 * leaves it.
 *
 * `graph_revision` is NULL here because that **is** the real landed shape: the
 * finalize's own done transition is what writes it (and the refusal under test
 * never reaches that transition). The Git columns are NULL for a non-Git strategy,
 * which is likewise the real shape after the `integration-work-types` rebuild. So
 * this row is the durable shape a crash leaves; the review-claim JSON caveat is
 * stated on {@link seedFinishedAttempt}.
 */
function seedLandedOperation(app, { operationId, attemptId, strategy, at, gitBindings = false }) {
  app.store.transaction(tx => {
    tx.run(
      `INSERT INTO integration_operation
         (operation_id, task_id, attempt_id, workspace_id, state, strategy, base_sha, approved_head_sha,
          approved_diff_hash, landed_head_sha, commit_sha, graph_revision, gates, refusal, attention_reason,
          attention_marker, decision_marker, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'landed', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      operationId,
      TASK_ID,
      attemptId,
      WORKSPACE_ID,
      strategy,
      gitBindings ? BASE_SHA : null,
      gitBindings ? COMMIT_SHA : null,
      gitBindings ? DIFF_HASH : null,
      gitBindings ? COMMIT_SHA : null,
      gitBindings ? COMMIT_SHA : null,
      at,
      at,
    )
  })
}

test('a missing required artifact keeps done unreachable with FINISH_CRITERIA_UNMET at finalize', async () => {
  assertScratchHome()
  // A `non-git-ops` operation that landed (the `none` strategy needs no
  // publication) with an answered acceptance but no worker-report evidence: the
  // completion path must refuse and move nothing.
  const { pieces, app } = await mountScenario('e2e-missing-evidence', 'non-git-ops', {
    state: 'integrating',
    revision: 2,
  })
  const attemptId = 'attempt-e2e-missing'
  const operationId = integrationOperationId(attemptId)
  const at = pieces.clock.now()
  seedFinishedAttempt(app, { attemptId, workType: 'non-git-ops', at })
  seedLandedOperation(app, { operationId, attemptId, strategy: 'none', at })
  await seedAnsweredAcceptance(app, { taskId: TASK_ID, attemptId, at })

  const outcome = await app.integration.finalize({
    expectedRevision: pieces.graph.task().revision,
    meta: metaOf(operationId),
  })
  assert.equal(outcome.ok, false, 'the completion must not reach done without the work-type evidence')
  assert.equal(outcome.error.code, 'FINISH_CRITERIA_UNMET')
  assert.deepEqual(outcome.error.details.missingEvidence, ['worker-report'], 'the refusal names the missing kind')
  assert.equal(outcome.error.details.workType, 'non-git-ops')
  assert.equal(pieces.graph.task().state, 'integrating', 'the refusal moved nothing')
  assert.equal(pieces.graph.task().revision, 2)
  assert.deepEqual(doneEdges(pieces), [])
  const [row] = integrationRows(app)
  assert.equal(row.state, 'landed', 'the open row is left for a retry')
  assert.equal(row.refusal, null, 'a criteria refusal is not a ledger settlement')
})

test('a Git landing mode requested for a non-Git plan is a typed CAPABILITY_UNSUPPORTED refusal', async () => {
  assertScratchHome()
  // The integration mode is the plan's, not the caller's: naming a Git landing
  // strategy for a non-Git plan must be refused before any ledger row, publication
  // or Git effect — never silently ignored, and never a Git path for non-Git work.
  const { pieces, app } = await startScenario('e2e-wrong-strategy', 'research')
  const { claim } = await approveReview(app, pieces)
  const gitCallsBefore = [...pieces.git.calls]
  const publishedBefore = publicationRows(app)
  const outcome = await app.integration.integrate({
    attemptId: claim.attempt_id,
    expectedRevision: pieces.graph.task().revision,
    strategy: 'merge-no-ff',
    meta: integrationMeta(claim.attempt_id),
  })
  assert.equal(outcome.ok, false, 'a non-Git plan cannot take the git-merge path')
  assert.equal(outcome.error.code, 'CAPABILITY_UNSUPPORTED', 'the typed capability refusal, not a silent Git path')
  assert.equal(outcome.error.details.reason, 'integration-mode-mismatch')
  assert.equal(outcome.error.details.integration, 'artifact-publish')
  // Nothing was created by the refusal: no ledger row, no publication, no question,
  // and — the point of the "no silent Git path" rule — no Git call at all.
  assert.deepEqual(pieces.git.calls, gitCallsBefore, 'the refusal made no Git operation')
  assert.deepEqual(integrationRows(app), [])
  assert.deepEqual(publicationRows(app), publishedBefore)
  assert.deepEqual(decisionRows(app, 'work-acceptance'), [])
  assert.deepEqual(doneEdges(pieces), [])
  assert.equal(pieces.graph.task().state, 'approved', 'the refusal moved nothing')
})


