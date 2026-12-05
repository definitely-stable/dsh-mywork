/**
 * The T05-D2b composed acceptance suite: one **real** review pipeline on the
 * application composition (`createMyWorkApplication`), real SQLite under `.tmp`,
 * real gate processes, and a real reviewer verdict tool — only the model session
 * and Git are fakes. No model call happens anywhere.
 *
 * ## What this suite claims
 *
 * The design note (`.work/plan-v0.3/evidence/stage5-t05d2b-design-2026-11-05.md:166-197`)
 * states the slice's acceptance; each scenario below is one line of it:
 *
 * A. **One composed chain** (acceptance 7): the worker attempt runs and commits →
 *    the review is queued (`awaiting-review`) → the scheduler admits it → the
 *    autonomous reviewer session (a real `ReviewRunBook` over the app store, a
 *    fake `AttemptRunPort` that binds its session and calls the real
 *    `createReviewVerdictTool` tool) states `reject` with findings → the reject
 *    continuation runs the successor attempt → its review states `approve` →
 *    `review_approve` → task `approved` → T05-D2a integration continuation files
 *    its human approval decision → the operator approves through
 *    `app.humanDecisions.answer` → tick → land once → gates → finalize → `done`,
 *    with diff/gate evidence. A restart between the answer and completion replays
 *    nothing: no second merge, no second decision, no second reviewer session.
 * B. **Failed reviewer arm** (acceptance 1/7): a reviewer session that binds and
 *    then dies without a verdict → terminal `review_run=failed` → task
 *    `needs-attention` with `review-failed`, review claim `escalated`, one durable
 *    attention artifact + audit row, no `HumanDecision`, no integration operation
 *    and no land; a restart plus repeated ticks add no second attention record.
 * C. **Escalate arm** (acceptance 2/7): the reviewer calls the verdict tool with
 *    `{verdict:'escalate', gate:'release'}` → task `needs-attention` with
 *    `review-escalated`, review `escalated`, exactly one pending `HumanDecision`
 *    with gate `release`, choices `proceed|rework`, bindings task/attempt/reviewed
 *    head, and no integration operation; a replay/restart adds no second decision;
 *    the answer is recorded durably by `app.humanDecisions.answer` (its resolution
 *    is T08, so the task is not asserted to move after the answer).
 * D. **Negative/control assertions**: the chain is not vacuous — the reviewer
 *    session really ran (the `review_run` rows carry the bound sessions and the
 *    ruled verdicts; the runner counters/records show two rulings), the land count
 *    is exactly one, and a restarted application over the same home does not prompt
 *    a terminal review again.
 *
 * ## How this harness relates to `tests/integration-gate-continuation.test.mjs`
 *
 * Both suites raise the same deployment: the same graph fixture (`R-76`), the same
 * committing fake worker session (`R-73`), the same real gate processes, the same
 * evidence witness and the same `preparedHome` team declaration. The differences
 * are this slice's own:
 *
 * - **The reviewer is the production one.** The application is composed with
 *   `reviewRun`: a `ReviewRunBook` over the application's own store, a fake
 *   reviewer `AttemptRunPort` (the model session substitute), and the real
 *   `createReviewVerdictTool` tool — the same three a deployment provides, so the
 *   runner, the queue, the review path and the ruling are all the delivered code.
 * - **No stage is called by the test.** The worker launch, review admission and
 *   ruling, reject continuation, second worker attempt, integration start and
 *   land are all driven by the application's own scheduler/activation passes. The
 *   test writes setup declarations, advances the fake clock, answers a human
 *   decision through the operator command, and reads durable state.
 *
 * ## Negative controls this suite is built to catch (recorded mutation runs)
 *
 * The chain is asserted through durable state that a broken chain cannot produce:
 * two ruled `review_run` rows with bound sessions and opposite verdicts, two worker
 * attempts joined by the reject successor, exactly one integration operation and
 * exactly one `land` call, one answered approval decision, and an attention record
 * pair in the failed/escalated arms. Exact counts and exact identities are what
 * make a partial pipeline (no ruling, no continuation, a duplicated start, a
 * duplicated sweep) fail rather than quietly leave fewer rows.
 *
 * ## What this suite does not prove
 *
 * No live runtime or model is composed: the worker's run is the committing fake
 * and the reviewer's session is a fake run port that states its verdict through the
 * real tool. The escalation answer is **recorded** here and consumed by T08; this
 * suite asserts nothing about task movement after an escalated decision is
 * answered. The board projection of the new attention reasons is T08-A/T10, so the
 * tests read the durable claim/artifact/audit rows rather than a board card.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

scratchDshHome('review-pipeline-composed')
assertScratchHome()

/** Repository root, derived from this file: every artefact below is addressed from here. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The domain: the transition table, the error type, and the workspace config resolver. */
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

/** The closed catalogue of needs-attention reasons (the new members are appended at the end). */
const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)

/** The adapter registry and its contract negotiation. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

// The acceptance reads the reviewer's own book and the derived identities the
// continuation and the carriers publish. A bundle without them is stale, and a
// stale bundle must fail here rather than assert a shape the deployment no longer
// has.
for (const exported of [
  'createReviewRunBook',
  'createReviewVerdictTool',
  'REVIEW_RUN_TABLE',
  'REVIEW_VERDICT_TOOL',
  'integrationOperationId',
  'integrationApprovalDecisionId',
  'DEFAULT_REVIEW_ESCALATION_DEADLINE_MS',
  'reviewAttentionArtifactId',
  'reviewAttentionAuditId',
  'reviewEscalationDecisionId',
  'reviewEscalationOperationId',
]) {
  if (controller[exported] === undefined) {
    throw new Error(
      `review-pipeline-composed: packages/controller/lib/index.js does not carry ${exported}, `
        + 'so the composed review pipeline cannot be observed; rebuild the controller bundle',
    )
  }
}

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Lease window every default application in this suite holds the controller scope with. */
const LEASE_MS = 300_000

/** Reading the injected clock starts at. */
const START_MS = 1_000

/** Period of the scheduler's safety tick, in milliseconds (§16.2). */
const INTERVAL_MS = 60_000

/** The workspace the fixtures declare, and the one every admission names. */
const WORKSPACE_ID = 'W-1'

/** The one task of every pipeline scenario. */
const TASK_ID = 'T-1'

/** The worker identity the tick draws from, and the attempt's worker. */
const AGENT_ID = 'Neo-1'

/** The reviewer identity every verdict in this suite is ruled by; never the worker's. */
const REVIEWER_ID = 'Trinity-1'

/** What §31 gives a reviewer by default: read-only verification plus the approval right. */
const REVIEWER_PERMISSIONS = Object.freeze(['workspace.read', 'git.read', 'tests', 'review.approve'])

/** The base commit the shared checkout is on, and the one the saga pins the attempt to. */
const BASE_SHA = 'a'.repeat(40)

/** The head the fake worker session's first commit leaves the attempt's checkout on. */
const COMMIT_SHA = '0'.repeat(39) + '1'

/** The head the fake worker session's second commit (the reject successor) leaves it on. */
const SECOND_COMMIT_SHA = '0'.repeat(39) + '2'

/** The diff hash the fake git answers for every head it knows. */
const DIFF_HASH = 'd'.repeat(64)

/** The revision of the applied `workflow` configuration layer this deployment resolved. */
const WORKFLOW_LAYER_REVISION = 314_159

/** The fake session identity the first worker run reports; never a real platform session. */
const SESSION_ID = 'session-gate-continuation-1'

/** The decision's operation key (§7): task, revision read from the graph, agent. */
const OPERATION_ID = `scheduler-claim:${TASK_ID}:r1:${AGENT_ID}`

/** The attempt the §9 saga creates under that key (`execution/src/service.ts:513`). */
const ATTEMPT_ID = `attempt-${OPERATION_ID}`

/** The owner the server establishes for an answer; the HTTP route stamps the same actor. */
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
      process.stderr.write(`review-pipeline: could not stop an application: ${error.message}\n`)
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
      process.stderr.write(`review-pipeline: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh directory inside the scratch tree. */
function tempDir(prefix = 'review-pipeline-') {
  const dir = mkdtempSync(join(scratchRoot, prefix))
  dirs.push(dir)
  return dir
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`review-pipeline: timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Unwrap a successful `Result`, naming the refusal when it is not one. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** One raw `SELECT` against the controller's own SQLite file, through its store. */
function rawRows(app, sql, ...params) {
  return app.store.read(reader => reader.all(sql, ...params).map(row => ({ ...row })))
}

/** The review claims the composition queued, oldest first. */
function reviewRows(app) {
  return rawRows(app, 'SELECT * FROM review_claim ORDER BY requested_at, review_id')
}

/** The durable review runs the autonomous reviewer opened, oldest first. */
function reviewRunRows(app) {
  return rawRows(
    app,
    'SELECT rowid, review_id, run_id, task_id, attempt_id, workspace_id, reviewer_id, blueprint_id, preset, '
      + 'session_id, state, verdict, code, reason, started_at, updated_at, '
      + `escalated_at, escalation_attempted_at FROM ${controller.REVIEW_RUN_TABLE} ORDER BY rowid`,
  )
}

/**
 * The durable attempt rows of one task, in insertion order.
 *
 * `rowid` rather than `created_at`: this suite's clock does not move between the
 * two attempts of a rejection, so a timestamp tie would make the order a coin toss
 * — and "the successor is the second row" is exactly what is being read.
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

/** One artifact of the composition's own store, decoded as JSON. */
function artifactJson(app, row) {
  const stored = app.evidence.artifacts.get({ artifactId: row.artifact_id, hash: row.hash })
  return JSON.parse(new TextDecoder().decode(stored.bytes))
}

/** The artifact rows of one kind for the suite's task, in insertion order. */
function artifactRows(app, kind, taskId = TASK_ID) {
  return rawRows(
    app,
    'SELECT rowid, artifact_id, hash, kind, task_id, attempt_id FROM artifacts WHERE kind = ? AND task_id = ? ORDER BY rowid',
    kind,
    taskId,
  )
}

/** The content-addressed review-attention artifacts of the suite's task. */
function attentionArtifactRows(app) {
  return rawRows(
    app,
    "SELECT rowid, artifact_id, hash, kind, task_id, attempt_id FROM artifacts "
      + "WHERE kind = 'gate-decision' AND task_id = ? AND artifact_id LIKE 'review-attention-%' ORDER BY rowid",
    TASK_ID,
  )
}

/** The `task.modified` audit rows of the suite's task: the carrier's durable trace. */
function attentionAuditRows(app) {
  return app.evidence.audit.read({}).filter(entry => entry.type === 'task.modified' && entry.taskId === TASK_ID)
}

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

/** Every `land` call the fake Git port saw. */
function landCalls(pieces) {
  return pieces.git.calls.filter(call => call.startsWith('land:'))
}

/** The operation identity one verdict or integration call carries. */
function metaOf(operationId) {
  return core.defineOperationMeta({ operationId, correlationId: 'review-pipeline' })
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

/**
 * The independent reviewer the scheduler chooses: a declared identity whose
 * blueprint lives in the reviewer pool and holds only read-only permissions plus
 * the approval right (§13.2, §31). Its preset is what the review run records.
 */
function reviewerAgent() {
  return {
    identity: {
      id: REVIEWER_ID,
      name: REVIEWER_ID,
      roleId: 'reviewer',
      blueprintId: 'reviewer-default',
      blueprintRevision: 1,
      status: 'sleeping',
      workspaceOverlays: [],
      sessionRefs: [],
      performanceRefs: [],
      experienceRefs: [],
      learningProvenance: [],
      revision: 1,
    },
    role: {
      id: 'reviewer',
      contractRevision: 1,
      strategyRevision: 1,
      contract: {
        purpose: 'Review changes independently of their author',
        requiredCapabilities: ['workspace.read'],
        workflowPermissions: [...REVIEWER_PERMISSIONS],
        prohibitedActions: ['write the implementation under review'],
        outputContract: 'A structured verdict stated through the review tool',
        reviewContract: 'An independent reviewer reads the diff and the evidence',
      },
      strategy: {
        researchApproach: ['read the task before the diff'],
        strategyModules: ['careful-review'],
        modelPolicy: MODEL_POLICY,
        skillPolicy: { allowed: [], denied: [] },
        learningPolicy: { strategyEvolution: false, memoryPromotion: false },
      },
    },
    blueprint: {
      id: 'reviewer-default',
      revision: 1,
      roleId: 'reviewer',
      modelPolicy: MODEL_POLICY,
      reasoning: 'high',
      preset: 'reviewer-preset',
      permissions: [...REVIEWER_PERMISSIONS],
      skills: [],
      pool: 'reviewers',
    },
  }
}

/** One enabled workspace with room in the worker and reviewer pools and no budget ceiling. */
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
 * declaration the tick's projection, the launch's preset lookup and the reviewer's
 * grant all read. Both identities are declared here: the worker the scheduler gives
 * the attempt to, and the independent reviewer it gives the review to.
 * @param clock - the injected clock both applications read.
 * @param instanceId - identity the setup application holds the scope under.
 * @param root - the shared checkout the workspace is declared at.
 * @returns the home directory carrying the declarations.
 */
async function preparedHome(clock, instanceId, root) {
  const home = tempDir(`review-pipeline-${instanceId}-home-`)
  const setup = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS, instanceId })
  started.push(setup)
  await setup.start()
  const agent = workerAgent()
  const reviewer = reviewerAgent()
  // The workspace is rooted in the checkout its attempts are cut from (§19):
  // the launch claims nothing for a workspace that declares another root.
  const workspace = workerWorkspace(root)
  setup.store.transaction(tx => {
    for (const declaration of [agent, reviewer]) {
      tx.run(
        `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
        declaration.identity.id,
        JSON.stringify(declaration.identity),
        JSON.stringify(declaration.role),
        JSON.stringify(declaration.blueprint),
      )
    }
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
        adapterId: 'review-pipeline-graph',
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
 * the fake **worker session** commit (`R-73`'s premise) and what makes the
 * integration's "the head moved" a fact rather than a promise. Every head a commit
 * creates answers the same diff hash, so an approval that re-reads the checkout
 * finds the artifact it approved.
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
 * base commit the saga pinned, and the fake session's commit is what moves it. A
 * rejection's successor receives a copy of the reviewed attempt's row (the queue's
 * own continuation write), so the second attempt runs in the same directory.
 * @param root - directory the registrations live under.
 * @param git - the git fake whose head table a registration seeds.
 * @param appOf - resolver of the current application, for the durable fallback.
 */
function worktreeFixture(root, git, appOf = () => undefined) {
  const registrations = new Map()
  const calls = []
  /**
   * The durable binding of one attempt, when the in-memory registry does not know it.
   *
   * A deployment's registry is a snapshot that must be **seeded from `attempt_worktree`**
   * (`worktree-adapter/src/index.ts:11`, `adapter.ts:76-84`); nothing in
   * `packages/**` does that seeding, and since `R-81г` the worker never calls
   * `prepare`, so an attempt whose checkout the claim registered is invisible to this
   * map. Reading the row is what a correctly seeded deployment does, and it is what
   * makes the integrator's `resolve` answer about the checkout the attempt ran in.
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
 * The fake worker session of one attempt: it **commits** before it reports.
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
          { cwd: request.worktree.path, message: 'review-pipeline: the fake worker commits its work' },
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
          new core.MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the worker fixture resumes no session', {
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

/**
 * The fake **reviewer** session of one review: it binds the reviewer session to the
 * run and then plays the scripted verdict through the **real** verdict tool.
 *
 * This is the model substitute and nothing more. It is the deployment's
 * `ReviewRunnerDeps.runs` port: the runner calls `run(request)` once per admitted
 * review, the binding must happen **before** the prompt (the real tool only accepts
 * a call from the bound session while the run is `running`), and the verdict travels
 * through `createReviewVerdictTool` — never through the book directly — so a suite
 * that passes here proves the tool path the deployment delivers.
 *
 * One script step per review, in admission order:
 * - `{ verdict }` — the session states the given verdict through the tool and the
 *   run reports `completed`;
 * - `{ outcome: 'failed', reason }` — the session binds and dies **without** a
 *   verdict, which is a terminal `NO_VERDICT` run for the runner's own accounting.
 * @param script - the verdicts/failures to play, one per review session.
 */
function reviewerFixture(script = []) {
  const calls = []
  const registered = []
  const pending = [...script]
  let tool
  const port = sessions => ({
    async run(request, meta) {
      const step = pending.shift()
      if (step === undefined) {
        throw new Error(
          `review-pipeline: the pipeline asked for a reviewer session the script did not plan (run "${request.runId}"); `
            + 'an unplanned review is a duplicated review',
        )
      }
      const sessionId = `review-session-${calls.length + 1}`
      const call = { request, step, sessionId, concluded: 0 }
      calls.push(call)
      // The binding is the runner's own session book: it writes the run row's
      // `session_id` and charges the reviewer session in the request book (§30).
      await sessions.register(sessionId, request.attemptId)
      if (step.verdict !== undefined) {
        assert.equal(typeof tool, 'object', 'the real reviewer verdict tool is composed before a session asks it')
        const exec = {
          agent: { session: { header: { id: sessionId } } },
          concludeTurn() {
            call.concluded += 1
          },
        }
        await tool.execute(step.verdict, exec)
      }
      return core.ok(
        Object.freeze({
          runId: request.runId,
          attemptId: request.attemptId,
          outcome: step.outcome ?? 'completed',
          sessionId,
          ...(step.reason === undefined ? {} : { reason: step.reason }),
          artifactRefs: Object.freeze([]),
        }),
        meta,
      )
    },
    async resume() {
      throw new Error('review-pipeline: the composed pipeline never adopts a reviewer session in this suite')
    },
  })
  return {
    calls,
    registered,
    port,
    /** Point the fixture at the current application's real verdict tool. */
    setTool(value) {
      tool = value
    },
  }
}

/** The adapter registry: one task graph, and the catalog route the decisions need. */
function adapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'review-pipeline-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'review-pipeline-catalog',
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
 * checkout and the integration's in the shared one, and this suite is about the
 * pipeline the verdicts flow through, not about a red gate.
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
      layers: [{ layer: 'workflow', revision: WORKFLOW_LAYER_REVISION, values: { workflowId: 'wf-review-pipeline' } }],
      revisions: core.createConfigRevisionRegistry(),
    },
    core.defineOperationMeta({ operationId: 'review-pipeline-config:W-1', correlationId: 'review-pipeline' }),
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
 * @param options - `quietReady` (the graph answers `ready()` with nothing) and the
 *   reviewer script played per admitted review.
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
  const reviewer = reviewerFixture(options.reviewerScript ?? [])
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
    reviewer,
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
          correlationId: 'review-pipeline',
          contentType: 'text/x-diff',
          bytes: new TextEncoder().encode('--- a/work.txt\n+++ b/work.txt\n'),
          taskId: request.taskId,
          attemptId: request.attemptId,
        }).ref
        const checkpoint = artifacts.put({
          artifactId: `checkpoint-${request.attemptId}`,
          kind: 'checkpoint',
          workspaceId: request.workspaceId,
          correlationId: 'review-pipeline',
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
 * (`R-70`), the witness as `reviewEvidence` (`R-74`), and — this slice's difference —
 * the **real autonomous reviewer**: a `ReviewRunBook` over this application's own
 * store, the fake reviewer run port (the model substitute), and the real
 * `createReviewVerdictTool` tool the fake session calls. The production T05-D2a
 * gate pair and the production T05-D2b escalation carrier are composed internally
 * because neither half is injected: that is the delivered composition.
 * @param home - the isolated home the controller opens its state under.
 * @param pieces - the scenario's fixture.
 * @param options - the instance identity, and the seams left out for a negative control.
 */
function application(home, pieces, options = {}) {
  let app
  // The book resolves the store per call: it exists only after `start()` opened this
  // leadership's database, and a later leadership rebuilds it. The verdict tool is
  // the one a reviewer session of this deployment calls — the same instance the run
  // fixture is pointed at below, never a second copy.
  const book = controller.createReviewRunBook(() => app?.store, pieces.clock)
  const reviewVerdictTool = controller.createReviewVerdictTool(() => book)
  pieces.reviewer.setTool(reviewVerdictTool)
  app = controller.createMyWorkApplication({
    dshHome: home,
    clock: pieces.clock,
    leaseMs: options.leaseMs ?? LEASE_MS,
    instanceId: options.instanceId ?? 'review-pipeline',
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
    // The pipeline fixture's gates are `unit`/`lint`; the global enforcement
    // default is covered by the work-types E2E, so this suite states its scope.
    enforceVerification: false,
    // T05-D1: the autonomous reviewer. The deployment supplies the durable book, the
    // run port that opens the reviewer session, and the §30 request book the session
    // is charged in; the runner, the verdict tool's storage and the ruling are the
    // delivered controller's.
    reviewRun: Object.freeze({
      book,
      runs: pieces.reviewer.port,
      requests: Object.freeze({
        registerReview: (sessionId, runId) => pieces.reviewer.registered.push(Object.freeze([sessionId, runId])),
      }),
    }),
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
 * waits for the durable outcome of that tracked chain: the worker attempt settles and
 * the review path queues its review (the task stands in `awaiting-review`).
 * @param name - instance identity, and the prefix a failure names.
 * @param options - the scenario's options, as {@link fixture} reads them.
 */
async function startPipeline(name, options = {}) {
  const pieces = fixture(options)
  const home = await preparedHome(pieces.clock, name, pieces.checkout)
  const app = application(home, pieces, { ...options, instanceId: name })
  await app.start()
  await waitFor(() => pieces.graph.task().state === 'awaiting-review', `the worker attempt of ${name} to settle and request its review`)
  await waitFor(() => reviewRows(app).length >= 1, `the first review claim of ${name}`)
  return { home, pieces, app }
}

/** The pending decisions the operator inbox lists, unwrapped. */
function inbox(app) {
  return unwrap(app.humanDecisions.pending(WORKSPACE_ID, metaOf('review-pipeline-inbox'))).decisions
}

/** Wait for the operator inbox to carry exactly one pending decision. */
async function waitForDecision(app, what = 'the human decision') {
  await waitFor(() => {
    try {
      return inbox(app).length === 1
    } catch {
      return false
    }
  }, what)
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

/** The last `count` edges of the graph journal, for a named assertion message. */
function tail(pieces, count) {
  return pieces.graph.journal().slice(-count)
}

/** The review run row of one review, or a failed assertion naming the missing row. */
function runRowOf(app, reviewId) {
  const row = reviewRunRows(app).find(candidate => candidate.review_id === reviewId)
  assert.notEqual(row, undefined, `the review-run book holds no run for review "${reviewId}"`)
  return row
}

// ---------------------------------------------------------------------------------------------
// A. One composed chain: reject -> successor -> approve -> human gate -> one land -> done.
// ---------------------------------------------------------------------------------------------
test('the composed pipeline runs reject -> successor -> approve -> human gate -> one land -> done, and a restart replays nothing', async () => {
  assertScratchHome()
  const rejection = {
    verdict: {
      verdict: 'reject',
      summary: 'the change does not cover the acceptance case yet',
      findings: ['work.txt leaves the acceptance case untested'],
    },
  }
  const approval = {
    verdict: { verdict: 'approve', summary: 'the successor attempt covers the acceptance case' },
  }
  const { home, pieces, app } = await startPipeline('pipeline-happy', {
    reviewerScript: [rejection, approval],
  })

  // ---- The delivered composition, read before anything it does. ----
  assert.equal(home.startsWith(scratchRoot), true, 'the state of this run lives inside the scratch tree')
  assert.equal(app.attempts.composed, true, 'run, isolation and context are composed')
  assert.deepEqual(app.attempts.missing, [])
  assert.equal(app.reviewPath.composed, true, 'the evidence seam composes the review path')
  assert.deepEqual(app.reviewPath.missing, [])
  assert.equal(app.reviewRunner.composed(), true, 'the autonomous reviewer is composed in this leadership')
  assert.notEqual(app.reviewRunner.stats(), undefined)
  assert.equal(app.integration.composed, true, 'the production attention and approval pair composes the integrator')
  assert.deepEqual(app.integration.missing, [], 'the production pair removed the injected attention seam')
  assert.equal(app.integration.approval.composed, true, 'the approval port is part of the delivered composition')
  assert.equal(app.integrationContinuation.composed(), true, 'the continuation is composed where the integration is')

  // ---- Stage 1: the worker attempt committed and its review is queued. ----
  assert.equal(pieces.graph.task().state, 'awaiting-review', 'the settled attempt left the task awaiting review')
  const firstAttempt = attemptRows(app)[0]
  assert.equal(attemptRows(app).length, 1, 'one worker attempt exists before any review runs')
  assert.equal(firstAttempt.attempt_id, ATTEMPT_ID)
  assert.equal(firstAttempt.agent_id, AGENT_ID)
  assert.equal(firstAttempt.state, 'completed', 'the fake session completed and the attempt settled')
  assert.equal(worktreeRows(app).length, 1)
  assert.equal(worktreeRows(app)[0].base_sha, BASE_SHA, 'the saga pinned the base commit (§19)')
  assert.equal(pieces.run.calls.length, 1, 'the worker session ran once')
  assert.equal(pieces.run.calls[0].commitSha, COMMIT_SHA, 'the fake session committed its work')
  const [firstReview] = reviewRows(app)
  assert.equal(firstReview.attempt_id, ATTEMPT_ID)
  assert.equal(firstReview.worker_agent_id, AGENT_ID)
  assert.equal(firstReview.state, 'queued', 'the review path queued the review of the settled attempt')
  assert.equal(pieces.reviewer.calls.length, 0, 'no reviewer session ran before the scheduler admitted the review')
  assert.equal(reviewRunRows(app).length, 0, 'no review run exists before its admission')

  // ---- Stage 2: the tick admits the review; the reviewer session states reject. ----
  await pieces.clock.advance(INTERVAL_MS)
  // Both halves of the ruling are durable before anything is read: the claim leaves
  // `reviewing` inside the review path, and the run settles as ruled after it. The
  // predicate waits for the pair, never for the first one to appear.
  await waitFor(() => {
    const claim = reviewRows(app)[0]
    const row = reviewRunRows(app)[0]
    return claim?.state === 'rejected' && row?.state === 'ruled'
  }, 'the first review to be rejected and its run ruled')
  assert.equal(pieces.reviewer.calls.length, 1, 'the autonomous reviewer opened exactly one session')
  const rejectedRuns = reviewRunRows(app)
  assert.equal(rejectedRuns.length, 1)
  assert.equal(rejectedRuns[0].review_id, firstReview.review_id)
  assert.equal(rejectedRuns[0].reviewer_id, REVIEWER_ID, 'the scheduler chose the declared independent reviewer')
  assert.equal(rejectedRuns[0].preset, 'reviewer-preset', "the reviewer runs under its blueprint's preset")
  assert.equal(rejectedRuns[0].state, 'ruled', 'the runner ruled the verdict through the review path')
  assert.equal(rejectedRuns[0].session_id, pieces.reviewer.calls[0].sessionId, 'the run is bound to the session that stated the verdict')
  assert.equal(JSON.parse(rejectedRuns[0].verdict).verdict, 'reject')
  assert.equal(pieces.reviewer.calls[0].concluded, 1, 'the verdict tool ended the reviewer turn after one accepted call')
  // The reviewer session itself is the delivered one: read-only scope, the task's
  // prompt, and the structured verdict tool named in it.
  assert.deepEqual(pieces.reviewer.calls[0].request.scope.permission, 'read-only', 'the reviewer session runs read-only (§31)')
  assert.equal(pieces.reviewer.calls[0].request.scope.agentPreset, 'reviewer-preset')
  assert.match(pieces.reviewer.calls[0].request.prompt, new RegExp(controller.REVIEW_VERDICT_TOOL))
  assert.match(pieces.reviewer.calls[0].request.prompt, /Task 1/)
  const [rejectedClaim] = reviewRows(app)
  assert.equal(rejectedClaim.state, 'rejected')
  assert.equal(pieces.graph.task().state, 'ready', 'the rejection registered a successor and handed the task back')
  assert.deepEqual(
    tail(pieces, 3),
    ['awaiting-review->reviewing', 'reviewing->changes-requested', 'changes-requested->ready'],
    'the rejection walked the review line and reopened the task exactly once',
  )
  const attemptsAfterReject = attemptRows(app)
  assert.equal(attemptsAfterReject.length, 2, 'the queue registered exactly one successor attempt')
  assert.match(String(attemptsAfterReject[1].operation_id), /^review-reject:/, 'the successor carries the continuation operation key')
  assert.equal(attemptsAfterReject[1].state, 'created', 'the successor has not run yet')
  assert.equal(pieces.run.calls.length, 1, 'no worker session ran for the successor before the next tick')
  assert.equal(worktreeRows(app).length, 2)
  assert.equal(worktreeRows(app)[1].base_sha, BASE_SHA)
  assert.equal(worktreeRows(app)[1].path, worktreeRows(app)[0].path, 'the successor reuses the reviewed checkout (R-81а)')

  // ---- Stage 3: the continuation runs the successor; its review is queued. ----
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => reviewRows(app).length === 2 && pieces.run.calls.length === 2, 'the successor attempt and its review')
  await waitFor(() => pieces.graph.task().state === 'awaiting-review', 'the successor attempt to settle and request its review')
  const successorAttempt = attemptRows(app)[1]
  assert.equal(successorAttempt.state, 'completed', 'the successor worker session completed and settled')
  assert.equal(pieces.run.calls[1].attemptId, successorAttempt.attempt_id)
  const secondReview = reviewRows(app)[1]
  assert.equal(secondReview.attempt_id, successorAttempt.attempt_id)
  assert.equal(secondReview.state, 'queued')
  assert.equal(pieces.reviewer.calls.length, 1, 'the second reviewer session starts only after the second admission')
  assert.equal(attemptRows(app).length, 2, 'the continuation ran the registered successor; it minted no third attempt')
  await waitFor(() => app.rejectContinuation.stats()?.continued >= 1, 'the reject continuation record')
  assert.equal(app.rejectContinuation.composed(), true)
  assert.equal(app.rejectContinuation.stats().continued, 1, 'the reject continuation — not the test — ran the registered successor')

  // ---- Stage 4: the second admission; the reviewer session states approve. ----
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => {
    const claim = reviewRows(app)[1]
    const row = reviewRunRows(app).find(candidate => candidate.review_id === claim?.review_id)
    return claim?.state === 'approved' && row?.state === 'ruled' && pieces.reviewer.calls.length === 2
  }, 'the second review to be approved and its run ruled')
  assert.equal(pieces.reviewer.calls.length, 2, 'exactly two reviewer sessions ran: one per review')
  assert.deepEqual(
    pieces.reviewer.calls.map(call => call.request.attemptId),
    [firstAttempt.attempt_id, successorAttempt.attempt_id],
    'the reviewer examined each attempt exactly once, in pipeline order',
  )
  const approvedRun = runRowOf(app, secondReview.review_id)
  assert.equal(approvedRun.state, 'ruled')
  assert.equal(approvedRun.session_id, pieces.reviewer.calls[1].sessionId)
  assert.equal(JSON.parse(approvedRun.verdict).verdict, 'approve')
  assert.equal(pieces.reviewer.calls[1].concluded, 1)
  assert.equal(pieces.graph.task().state, 'approved', 'an approval is the state the integrator reads')
  assert.deepEqual(tail(pieces, 2), ['awaiting-review->reviewing', 'reviewing->approved'])
  // The chain is not vacuous: the runner ruled two verdicts, one per review.
  assert.deepEqual(app.reviewRunner.entries().map(entry => entry.outcome), ['ruled', 'ruled'])
  assert.deepEqual(app.reviewRunner.entries().map(entry => entry.verdict), ['reject', 'approve'])
  assert.equal(app.reviewRunner.stats().ruled, 2)
  assert.equal(app.reviewRunner.stats().failed, 0)
  assert.deepEqual(pieces.reviewer.registered, [
    [pieces.reviewer.calls[0].sessionId, `review-run:${firstReview.review_id}`],
    [pieces.reviewer.calls[1].sessionId, `review-run:${secondReview.review_id}`],
  ], 'both reviewer sessions are charged in the request book under their review run')

  // ---- Stage 5: T05-D2a files the human approval; nothing lands yet. ----
  const operationId = controller.integrationOperationId(secondReview.review_id)
  const decisionId = controller.integrationApprovalDecisionId(operationId)
  await pieces.clock.advance(INTERVAL_MS)
  const [pending] = await waitForDecision(app, 'the integration approval request')
  await waitFor(() => app.integrationContinuation.stats().waiting >= 1, 'the continuation to record its waiting pass')
  assert.equal(pending.decisionId, decisionId)
  const decisions = decisionRows(app)
  assert.equal(decisions.length, 1, 'exactly one integration decision was requested')
  assert.equal(decisions[0].gate, 'release')
  assert.equal(decisions[0].state, 'pending')
  assert.equal(decisions[0].attempt_id, successorAttempt.attempt_id)
  const approvalDocument = decisionDocument(decisions[0])
  assert.equal(approvalDocument.bindings.headSha, SECOND_COMMIT_SHA, 'the decision is bound to the reviewed head of the successor')
  assert.equal(approvalDocument.bindings.taskId, TASK_ID)
  assert.equal(approvalDocument.bindings.attemptId, successorAttempt.attempt_id)
  assert.equal(landCalls(pieces).length, 0, 'a pending human gate lands nothing')

  // ---- Stage 6: the operator approves; the restart between answer and completion finishes once. ----
  const answered = unwrap(await answer(app, pending, {
    choice: 'approve',
    reason: 'the target branch takes the reviewed patch',
  }))
  assert.equal(answered.state, 'answered')
  assert.equal(answered.answer.choice, 'approve')
  assert.equal(answered.answeredBy.kind, 'owner')
  const decisionsAtStop = decisionRows(app)
  assert.equal(decisionsAtStop[0].state, 'answered')
  // The two review runs are sealed before the restart; their bound sessions and
  // timestamps are the evidence a replay must not touch.
  const reviewRunsAtStop = reviewRunRows(app)
  assert.equal(reviewRunsAtStop.length, 2)
  assert.equal(reviewRunsAtStop.every(row => typeof row.session_id === 'string' && row.session_id !== ''), true)

  // The first application observed the waiting pass; the restart performs the merge.
  assert.equal(app.integrationContinuation.stats().waiting, 1)
  await app.stop()
  const restarted = application(home, pieces, { instanceId: 'pipeline-happy-restart' })
  await restarted.start()
  // The restart's own startup tick runs the §16.2 safety pass, whose continuation
  // resumes the open integration; waiting on durable state (never a fixed delay) is
  // what makes the restart-between-answer-and-completion deterministic.
  await waitFor(
    () => pieces.graph.task().state === 'done',
    'the restarted application to land and finalize the task',
    20_000,
  )
  // The integrator moves the graph before it records its own call; both durable
  // statements are waited for, so a count is never read from a half-finished pass.
  await waitFor(
    () => restarted.integration.entries().some(entry => entry.event === 'dependency.closed'),
    'the finalize record of the integration',
  )
  await waitFor(
    () => restarted.integrationContinuation.stats().integrated >= 1,
    'the continuation to record the integrated pass',
  )

  // ---- Stage 7: exactly one land, one operation, one finalize and one decision. ----
  const operations = operationRows(restarted)
  assert.equal(operations.length, 1, 'exactly one integration operation exists')
  const [operation] = operations
  assert.equal(operation.operation_id, operationId)
  assert.equal(operation.state, 'done')
  assert.equal(operation.task_id, TASK_ID)
  assert.equal(operation.approved_head_sha, SECOND_COMMIT_SHA, 'the integration is about the reviewed successor head')
  assert.notEqual(operation.landed_head_sha, null)
  assert.equal(operation.landed_head_sha, pieces.git.heads.get(pieces.checkout), 'the landed head is the checkout head')
  assert.equal(operation.commit_sha, operation.landed_head_sha)
  assert.equal(operation.decision_marker, decisionId)
  const gates = JSON.parse(operation.gates)
  assert.equal(gates.length, 2, 'the integration ran the workspace gate set on the landed head')
  assert.deepEqual(
    gates.map(gate => [gate.id, gate.verdict, gate.headSha]),
    [['unit', 'pass', operation.landed_head_sha], ['lint', 'pass', operation.landed_head_sha]],
    'every integration verdict is about the landed head',
  )
  assert.equal(landCalls(pieces).length, 1, 'exactly one landing call ever happened')
  assert.equal(pieces.git.commits, 3, 'two worker commits and exactly one integration commit')
  assert.equal(decisionRows(restarted).length, 1, 'the restart filed no second decision')
  assert.deepEqual(decisionRows(restarted), decisionsAtStop, 'the answered decision replays unchanged')
  assert.deepEqual(tail(pieces, 2), ['approved->integrating', 'integrating->done'])
  const finalized = restarted.integration.entries().filter(entry => entry.event === 'dependency.closed')
  assert.equal(finalized.length, 1, 'exactly one finalize moved the task to done')
  assert.equal(restarted.integration.stats().integrated, 1)
  assert.equal(restarted.integrationContinuation.stats().integrated, 1)
  assert.deepEqual(restarted.reviewRunner.entries(), [], 'a restart over a terminal pipeline runs no new reviewer step')
  assert.equal(restarted.reviewRunner.stats().escalated, 0, 'the restart escalated nothing: both runs were terminal and ruled')
  assert.equal(pieces.reviewer.calls.length, 2, 'the restarted application never prompted the reviewer again')
  assert.equal(
    pieces.reviewer.calls.filter(call => typeof call.request.prompt === 'string' && call.request.prompt.length > 0).length,
    2,
    'exactly two reviewer prompts were ever admitted: one per review attempt',
  )
  // The sealed review runs are byte-identical across the restart: same sessions,
  // verdicts and updated_at, so no run was reopened, re-prompted or re-settled.
  const sealed = rows => rows.map(row => [row.review_id, row.state, row.session_id, row.verdict, row.updated_at])
  assert.deepEqual(sealed(reviewRunRows(restarted)), sealed(reviewRunsAtStop),
    'the sealed review-run rows keep their original session ids, verdicts and timestamps')

  // ---- Stage 8: the diff and gate evidence are present for both reviews. ----
  const diffs = artifactRows(restarted, 'diff')
  assert.deepEqual(diffs.map(row => row.attempt_id), [firstAttempt.attempt_id, successorAttempt.attempt_id],
    'the evidence seam wrote one diff per reviewed attempt')
  const reports = artifactRows(restarted, 'worker-report')
  assert.equal(reports.length, 2, 'the worker wrote one report per attempt')
  assert.equal(artifactRows(restarted, 'gate-result').length, 4, 'two passing gates per attempted run')
  assert.deepEqual(pieces.evidenceCalls.map(call => call.attemptId), [firstAttempt.attempt_id, successorAttempt.attempt_id])
  assert.equal(pieces.evidenceCalls.every(call => call.kinds.includes('context-snapshot')), true,
    'each review package carried the frozen context snapshot')
  assert.equal(pieces.evidenceCalls.every(call => call.kinds.includes('worker-report')), true,
    'each review package carried the worker report')
  assert.equal(pieces.evidenceCalls.every(call => call.kinds.filter(kind => kind === 'gate-result').length === 2), true,
    'each review package carried both gate verdicts')

  // ---- Stage 9: the replay of the settled operation identity changes nothing. ----
  const revisionsBeforeReplay = pieces.graph.task().revision
  const commitsBeforeReplay = pieces.git.commits
  const landsBeforeReplay = landCalls(pieces).length
  const replayed = unwrap(await restarted.integration.integrate({
    attemptId: successorAttempt.attempt_id,
    expectedRevision: revisionsBeforeReplay,
    meta: metaOf(operationId),
  }))
  assert.equal(replayed.state, 'done')
  assert.equal(replayed.landedHeadSha, operation.landed_head_sha)
  assert.equal(replayed.commitSha, operation.commit_sha)
  assert.equal(pieces.git.commits, commitsBeforeReplay, 'the replay created no commit')
  assert.equal(landCalls(pieces).length, landsBeforeReplay, 'the replay landed nothing')
  assert.equal(restarted.integration.entries().filter(entry => entry.event === 'dependency.closed').length, 1)
  assert.equal(pieces.graph.task().state, 'done')

  // ---- And one more restart over the same home still does nothing. ----
  const reviewRunsBeforeReadback = reviewRunRows(restarted)
  await restarted.stop()
  const readback = application(home, pieces, { instanceId: 'pipeline-happy-readback' })
  await readback.start()
  const readbackTicks = readback.scheduler.snapshot().ticks
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => readback.scheduler.snapshot().ticks > readbackTicks, 'the readback application safety tick')
  assert.deepEqual(reviewRunRows(readback), reviewRunsBeforeReadback, 'a readback application neither re-runs nor rewrites a review')
  assert.equal(pieces.reviewer.calls.length, 2)
  assert.equal(decisionRows(readback).length, 1)
  assert.equal(operationRows(readback).length, 1)
  assert.equal(landCalls(pieces).length, 1)
  assert.equal(pieces.git.commits, 3)

  process.stdout.write(
    `review-pipeline happy: attempts=${attemptRows(readback).length} reviews=${reviewRows(readback).length} `
      + `reviewerSessions=${pieces.reviewer.calls.length} ruled=${app.reviewRunner.stats()?.ruled ?? 0} `
      + `decisions=${decisionRows(readback).length} operation=${operation.state} lands=${landCalls(pieces).length} `
      + `commits=${pieces.git.commits} task=${pieces.graph.task().state}\n`,
  )
  await readback.stop()
})

// ---------------------------------------------------------------------------------------------
// B. A reviewer session that dies without a verdict: review-failed attention, no decision.
// ---------------------------------------------------------------------------------------------
test('a failed reviewer session raises one durable review-failed attention, no decision and no integration, and a restart adds nothing', async () => {
  assertScratchHome()
  const { home, pieces, app } = await startPipeline('pipeline-failed', {
    reviewerScript: [{ outcome: 'failed', reason: 'the reviewer session died before it stated a verdict' }],
  })
  const [firstAttempt] = attemptRows(app)
  assert.equal(firstAttempt.attempt_id, ATTEMPT_ID)
  const [review] = reviewRows(app)
  assert.equal(review.state, 'queued')

  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => pieces.graph.task().state === 'needs-attention', 'the failed review to raise durable attention')
  await waitFor(() => attentionArtifactRows(app).length === 1, 'the durable review-failed attention artifact')

  // ---- The terminal failure is recorded, not reopened. ----
  const [run] = reviewRunRows(app)
  assert.equal(run.review_id, review.review_id)
  assert.equal(run.state, 'failed', 'the run ended without a usable verdict')
  assert.equal(run.code, 'NO_VERDICT')
  assert.equal(run.session_id, pieces.reviewer.calls[0].sessionId, 'the session was bound before it died')
  assert.equal(run.verdict, null)
  assert.equal(pieces.reviewer.calls.length, 1)
  assert.equal(pieces.reviewer.calls[0].step.verdict, undefined)

  // ---- The review claim is escalated for the catalogue reason `review-failed`. ----
  assert.equal(contracts.NEEDS_ATTENTION_REASONS.includes('review-failed'), true,
    'review-failed is a member of the closed needs-attention catalogue (appended)')
  const [claim] = reviewRows(app)
  assert.equal(claim.state, 'escalated', 'the review itself is escalated, not left reviewing')
  const escalation = JSON.parse(claim.escalation)
  assert.equal(escalation.reason, 'review-failed')
  assert.equal(escalation.gate, undefined, 'a technical failure has no §28 gate to decide')
  assert.equal(escalation.taskId, TASK_ID)

  // ---- Exactly one durable attention artifact and audit row, and no decision. ----
  const attentionRows = attentionArtifactRows(app)
  assert.equal(attentionRows.length, 1)
  assert.equal(attentionRows[0].artifact_id, controller.reviewAttentionArtifactId(review.review_id, 'review-failed'),
    'the attention artifact id is derived deterministically from the review and reason')
  assert.equal(attentionRows[0].attempt_id, ATTEMPT_ID)
  const attention = artifactJson(app, attentionRows[0])
  assert.equal(attention.schema, 'mywork.review-attention/v1', 'the artifact names the review-attention schema')
  assert.equal(attention.reviewId, review.review_id)
  assert.equal(attention.taskId, TASK_ID)
  assert.equal(attention.attemptId, ATTEMPT_ID)
  assert.equal(attention.reason, 'review-failed')
  assert.equal(attention.code, 'NO_VERDICT', "the terminal code of the failed run travels into the artifact")
  assert.equal(typeof attention.detail, 'string')
  assert.ok(attention.detail.length > 0, 'the attention carries a human-readable detail')
  assert.match(attention.detail, /NO_VERDICT/)
  const audit = attentionAuditRows(app)
  assert.equal(audit.length, 1, 'the attention is one durable audit row naming the task')
  assert.equal(audit[0].artifactId, attentionRows[0].artifact_id)
  assert.equal(audit[0].auditId, controller.reviewAttentionAuditId(review.review_id, 'review-failed'),
    'the audit id is derived deterministically from the review and reason')
  assert.equal(audit[0].reviewId, review.review_id)
  assert.equal(decisionRows(app).length, 0, 'a technical failure has no human decision to answer')
  assert.equal(operationRows(app).length, 0, 'no integration operation was started')
  assert.equal(landCalls(pieces).length, 0, 'nothing was landed')
  assert.equal(pieces.git.commits, 1, 'only the worker commit exists')

  // ---- The runner's counters record the failure and the raised escalation. ----
  const stats = app.reviewRunner.stats()
  assert.equal(stats.failed, 1)
  assert.equal(stats.escalated, 1, 'the runner swept the terminal failure into durable attention')
  assert.equal(stats.escalationDeferred, 0)
  assert.ok(app.reviewRunner.entries().some(entry => entry.outcome === 'escalated' && entry.escalation === 'raised'),
    'the sweep step is recorded as a raised escalation')

  // ---- The completed escalation is durably acknowledged in the book (review fix P1). ----
  // The acknowledgement is written after the carrier, in the same sweep step; a
  // completed escalation leaves `failedPendingEscalation` for good, which is what
  // stops a restarted bounded sweep from re-raising it on every pass.
  await waitFor(
    () => typeof reviewRunRows(app)[0]?.escalated_at === 'number',
    'the sweep to durably acknowledge the completed escalation',
  )
  const acknowledged = reviewRunRows(app)[0]
  assert.equal(typeof acknowledged.escalated_at, 'number',
    'a completed escalation is acknowledged in review_run.escalated_at')
  assert.equal(typeof acknowledged.escalation_attempted_at, 'number',
    'the acknowledging pass stamps the rotation marker too')
  assert.equal(acknowledged.escalation_attempted_at, acknowledged.escalated_at)
  assert.equal(acknowledged.escalated_at, START_MS + INTERVAL_MS,
    'the acknowledgement is stamped by the tick that escalated the failure')

  // ---- The durable acknowledgement retires the row: a restart re-raises nothing. ----
  const before = {
    runs: reviewRunRows(app),
    claims: reviewRows(app),
    artifacts: attentionArtifactRows(app),
    audit: app.evidence.audit.read({}).length,
    decisions: decisionRows(app),
    operations: operationRows(app),
    commits: pieces.git.commits,
    lands: landCalls(pieces).length,
    state: pieces.graph.task().state,
  }
  await app.stop()
  const restarted = application(home, pieces, { instanceId: 'pipeline-failed-restart' })
  await restarted.start()
  const restartTicks = restarted.scheduler.snapshot().ticks
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => restarted.scheduler.snapshot().ticks > restartTicks, 'the restarted application safety tick')

  assert.deepEqual(reviewRunRows(restarted), before.runs,
    'the restart neither reopened, re-settled nor re-acknowledged the failed run')
  assert.deepEqual(reviewRows(restarted), before.claims, 'the restart did not move the escalated claim')
  assert.deepEqual(attentionArtifactRows(restarted), before.artifacts, 'the restart wrote no second artifact')
  assert.equal(restarted.evidence.audit.read({}).length, before.audit, 'the restart wrote no second audit row')
  assert.equal(decisionRows(restarted).length, 0, 'no decision appeared on replay')
  assert.equal(operationRows(restarted).length, 0)
  assert.equal(landCalls(pieces).length, before.lands)
  assert.equal(pieces.git.commits, before.commits)
  assert.equal(pieces.graph.task().state, before.state)
  assert.equal(pieces.reviewer.calls.length, 1, 'the restart did not prompt a reviewer for a terminal run')
  // P1: the acknowledged failure is not escalation work any more, so the restarted
  // sweep neither replays it nor records a deferred one.
  assert.equal(restarted.reviewRunner.stats().escalated, 0)
  assert.equal(restarted.reviewRunner.stats().escalationDeferred, 0)
  assert.equal(restarted.reviewRunner.entries().filter(entry => entry.escalation === 'raised').length, 0,
    'an acknowledged failure is not swept again')

  process.stdout.write(
    `review-pipeline failed: run=${run.state}/${String(run.code)} claim=${claim.state} reason=${String(escalation.reason)} `
      + `attention=${attentionRows[0].artifact_id.slice(0, 20)} acked=${acknowledged.escalated_at} audits=${audit.length} `
      + `decisions=0 escalated=${stats.escalated} restartSwept=${restarted.reviewRunner.stats().escalated} `
      + `lands=${landCalls(pieces).length} task=${pieces.graph.task().state}\n`,
  )
})

// ---------------------------------------------------------------------------------------------
// C. An escalated verdict: review-escalated attention plus one pending human decision.
// ---------------------------------------------------------------------------------------------
test('an escalated verdict raises one review-escalated decision bound to the reviewed head, and a restart/answer adds no second decision', async () => {
  assertScratchHome()
  const escalation = {
    verdict: {
      verdict: 'escalate',
      summary: 'the release needs a human decision before it ships',
      gate: 'release',
    },
  }
  const { home, pieces, app } = await startPipeline('pipeline-escalated', {
    reviewerScript: [escalation],
  })
  const [firstAttempt] = attemptRows(app)
  assert.equal(firstAttempt.attempt_id, ATTEMPT_ID)
  const [review] = reviewRows(app)
  assert.equal(review.state, 'queued')

  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => pieces.graph.task().state === 'needs-attention', 'the escalated review to raise durable attention')
  // The task and the review move first (the review path's half), the carrier's
  // artifact/decision second, and the run settles last; wait for all of them.
  await waitFor(() => {
    const row = reviewRunRows(app)[0]
    return row?.state === 'ruled' && decisionRows(app).length === 1 && attentionArtifactRows(app).length === 1
  }, 'the escalated run to be ruled, its attention recorded and the human decision filed')
  assert.equal(pieces.reviewer.calls.length, 1)

  // ---- The verdict was ruled: the run is terminal with the escalation. ----
  const [run] = reviewRunRows(app)
  assert.equal(run.review_id, review.review_id)
  assert.equal(run.state, 'ruled')
  assert.equal(run.session_id, pieces.reviewer.calls[0].sessionId)
  const storedVerdict = JSON.parse(run.verdict)
  assert.equal(storedVerdict.verdict, 'escalate')
  assert.equal(storedVerdict.gate, 'release')
  assert.equal(pieces.reviewer.calls.length, 1)
  assert.equal(pieces.reviewer.calls[0].concluded, 1, 'the verdict tool ended the reviewer turn')

  // ---- The review claim is escalated for the catalogue reason `review-escalated`. ----
  assert.equal(contracts.NEEDS_ATTENTION_REASONS.includes('review-escalated'), true,
    'review-escalated is a member of the closed needs-attention catalogue (appended)')
  const [claim] = reviewRows(app)
  assert.equal(claim.state, 'escalated')
  const claimEscalation = JSON.parse(claim.escalation)
  assert.equal(claimEscalation.reason, 'review-escalated')
  assert.equal(claimEscalation.gate, 'release', "the reviewer's own §28 gate is carried into the claim")
  assert.equal(claimEscalation.taskId, TASK_ID)

  // ---- One attention artifact, one audit row, one pending decision. ----
  const attentionRows = attentionArtifactRows(app)
  assert.equal(attentionRows.length, 1)
  assert.equal(attentionRows[0].artifact_id, controller.reviewAttentionArtifactId(review.review_id, 'review-escalated'),
    'the attention artifact id is derived deterministically from the review and reason')
  const attention = artifactJson(app, attentionRows[0])
  assert.equal(attention.reviewId, review.review_id)
  assert.equal(attention.reason, 'review-escalated')
  assert.equal(attention.gate, 'release')
  assert.equal(typeof attention.detail, 'string')
  const audit = attentionAuditRows(app)
  assert.equal(audit.length, 1, 'the attention is one durable audit row naming the task')
  assert.equal(audit[0].artifactId, attentionRows[0].artifact_id)
  assert.equal(audit[0].auditId, controller.reviewAttentionAuditId(review.review_id, 'review-escalated'))
  assert.equal(audit[0].reviewId, review.review_id)

  const decisions = decisionRows(app)
  assert.equal(decisions.length, 1, 'exactly one human decision is asked')
  const [decision] = decisions
  assert.equal(decision.decision_id, controller.reviewEscalationDecisionId(review.review_id),
    'the decision id is derived deterministically from the review')
  assert.equal(decision.request_operation_id, controller.reviewEscalationOperationId(review.review_id),
    'the opening operation identity is derived deterministically from the review')
  assert.equal(decision.gate, 'release', "the decision is the reviewer's own §28 gate")
  assert.equal(decision.state, 'pending')
  assert.equal(decision.task_id, TASK_ID)
  assert.equal(decision.attempt_id, ATTEMPT_ID)
  assert.equal(typeof controller.DEFAULT_REVIEW_ESCALATION_DEADLINE_MS, 'number',
    'the declared 24h escalation deadline is part of the delivered bundle')
  assert.equal(decision.deadline_at, decision.created_at + controller.DEFAULT_REVIEW_ESCALATION_DEADLINE_MS)
  const document = decisionDocument(decision)
  assert.deepEqual([...document.choices].sort(), ['proceed', 'rework'])
  assert.deepEqual([...document.reasonRequired], ['rework'], 'a rework must explain itself')
  assert.equal(document.bindings.taskId, TASK_ID)
  assert.equal(document.bindings.attemptId, ATTEMPT_ID)
  assert.equal(document.bindings.headSha, COMMIT_SHA, 'the question is bound to the reviewed head')
  const [pending] = await waitForDecision(app, 'the review escalation in the operator inbox')
  assert.equal(pending.decisionId, decision.decision_id)
  assert.deepEqual([...pending.choices].sort(), ['proceed', 'rework'])

  // ---- No integration path was taken: no operation, no land. ----
  assert.equal(operationRows(app).length, 0, 'an escalated review starts no integration operation')
  assert.equal(landCalls(pieces).length, 0, 'nothing was landed')
  assert.equal(pieces.git.commits, 1, 'only the worker commit exists')
  const stats = app.reviewRunner.stats()
  assert.equal(stats.escalated, 1)
  assert.equal(stats.escalationDeferred, 0)
  const escalatedStep = app.reviewRunner.entries().find(entry => entry.outcome === 'escalated')
  assert.notEqual(escalatedStep, undefined, 'the runner records the verdict as an escalation outcome')
  assert.equal(escalatedStep.escalation, 'raised')
  assert.equal(escalatedStep.verdict, 'escalate')

  // ---- A restart replays idempotently: no second decision and no second artifact. ----
  const before = {
    runs: reviewRunRows(app),
    claims: reviewRows(app),
    artifacts: attentionArtifactRows(app),
    audit: app.evidence.audit.read({}).length,
    decisions: decisionRows(app),
    operations: operationRows(app),
    commits: pieces.git.commits,
    lands: landCalls(pieces).length,
  }
  await app.stop()
  const restarted = application(home, pieces, { instanceId: 'pipeline-escalated-restart' })
  await restarted.start()
  const restartTicks = restarted.scheduler.snapshot().ticks
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => restarted.scheduler.snapshot().ticks > restartTicks, 'the restart safety tick')
  await pieces.clock.advance(INTERVAL_MS)
  await waitFor(() => restarted.scheduler.snapshot().ticks > restartTicks + 1, 'the second restart safety tick')
  assert.deepEqual(reviewRunRows(restarted), before.runs, 'the restart neither re-ran nor re-settled the escalated review')
  assert.deepEqual(decisionRows(restarted), before.decisions, 'the replay filed no second decision')
  assert.deepEqual(attentionArtifactRows(restarted), before.artifacts, 'the replayed carrier wrote no second artifact')
  assert.equal(restarted.evidence.audit.read({}).length, before.audit, 'the replayed carrier wrote no second audit row')
  assert.equal(operationRows(restarted).length, 0)
  assert.equal(landCalls(pieces).length, before.lands)
  assert.equal(pieces.git.commits, before.commits)
  assert.equal(pieces.reviewer.calls.length, 1, 'the restart did not prompt a reviewer for a terminal run')

  // ---- The answer is recorded durably; resolution itself is T08 (the task does not move). ----
  const answered = unwrap(await answer(restarted, pending, {
    choice: 'proceed',
    reason: 'the release is approved by the owner',
  }))
  assert.equal(answered.state, 'answered')
  assert.equal(answered.answer.choice, 'proceed')
  assert.equal(answered.answeredBy.kind, 'owner')
  const answeredRows = decisionRows(restarted)
  assert.equal(answeredRows.length, 1, 'answering the escalated decision filed no second one')
  assert.equal(answeredRows[0].state, 'answered')
  assert.equal(decisionDocument(answeredRows[0]).answer.choice, 'proceed')
  assert.equal(decisionDocument(answeredRows[0]).revision, answered.revision)
  await pieces.clock.advance(INTERVAL_MS)
  assert.equal(pieces.graph.task().state, 'needs-attention', 'the T08 resolution is not this slice: the task does not move on the answer')
  assert.equal(operationRows(restarted).length, 0, 'the answer started no integration operation')
  assert.equal(landCalls(pieces).length, before.lands)
  assert.equal(landCalls(pieces).length, 0)

  process.stdout.write(
    `review-pipeline escalated: run=${run.state} verdict=${storedVerdict.verdict} gate=${String(claimEscalation.gate)} `
      + `attention=${attentionRows[0].artifact_id.slice(0, 20)} decision=${decision.decision_id.slice(0, 20)} `
      + `deadline=+${controller.DEFAULT_REVIEW_ESCALATION_DEADLINE_MS}ms answer=${String(decisionDocument(answeredRows[0]).answer.choice)} `
      + `decisionRows=${answeredRows.length} lands=${landCalls(pieces).length} task=${pieces.graph.task().state}\n`,
  )
})
