/**
 * The production composition's own path from an attempt to `done` (step 7, `W-E2E`;
 * §19, §25, §32, §48; acceptance of `MW-023`, `MW-024`, `MW-025`).
 *
 * The claim this suite holds is not "the modules work" — six sibling suites prove
 * that against harnesses they build themselves. The claim is that **one
 * deployment, composed by {@link createMyWorkApplication}, carries a decided task
 * all the way**: the §9 saga claims it and runs one attempt, the workspace's real
 * gate commands decide whether that attempt may be reviewed, the review path walks
 * the task into `awaiting-review` and queues a review for the **exact head the
 * gates answered about**, a deployment verdict turns the task into `approved`, and
 * the integrator — the only writer of `done` in the whole domain — closes it. No
 * model call happens anywhere in this file.
 *
 * Every assertion is read from one of three places, and each is named where it is
 * used: the composition's own surfaces (`attempts`/`reviewPath`/`integration`), the
 * controller's own SQLite file, and the fake ports' journals. Two of the five hops
 * are not ports (`claim`, `settle`) and are read from the database; the rest are
 * read as data.
 *
 * Four properties make the run a *deployment* rather than a fixture:
 *
 * - **The gates are real processes.** Every gate is `process.execPath` with an
 *   explicit `args` array and no shell, exactly as a deployment's `gatePolicies`
 *   states one (`tests/gates-worker-composition.test.mjs:320-333` is the sample).
 *   The verdicts they produce are stored through the composition's own Artifact
 *   Store, and the review admission reads them back from there.
 * - **Git is a fake, and only a fake.** The `GitPort` here is a table of heads and
 *   patch hashes: `git` is never spawned, no repository is touched, and the one
 *   process this suite starts is a gate. The same port is the saga's (the claim
 *   pins the base through it) and the queue's (an approval re-reads the artifact).
 * - **`DSH_HOME` never leaves the scratch tree.** `scratchDshHome` points the
 *   variable at `<repo>/.tmp/` before a bundle is imported, every application gets
 *   its own home inside that tree, and `assertScratchHome()` runs first in every
 *   test. The live profile and the board ledger are not addressed at all.
 * - **The durable attempt, the review claim, and the integration ledger are the
 *   composition's own.** Nothing here writes them by hand: the saga creates the
 *   attempt, the review path creates the claim, and the integrator creates its
 *   ledger row.
 *
 * ## What this suite reaches, and how it is honest about it
 *
 * `MyWorkApplication` publishes the review path and the integrator as **snapshots**
 * (`composed`/`missing`/`entries`/`stats`) and, since `R-77`, as **verbs** —
 * `reviewPath.rule`, `integration.integrate`, `integration.finalize` — each
 * delegating to the composed subsystem, so "the composition has no verb for this" is
 * no longer true of a deployment. This suite still rules and integrates through the
 * same production factories `app.ts` itself uses (`createReviewLaunch`,
 * `createIntegrationComposition`), over the composition's own store, graph, gate
 * artifacts and clock; the end-to-end gate is where the application's own surface is
 * exercised. Everything downstream of those calls is durable and shared, so the
 * assertions below are about one run, not about two harnesses.
 *
 * ## The defect this suite keeps visible, and the one it now closes
 *
 * - **`R-73`** — an attempt's head is never recorded, so its gates pin the base
 *   commit (`worker.ts:395`: `registration.headSha ?? registration.baseSha`). The
 *   main scenario therefore pins the fake checkout's head to that same base, which
 *   is what a deployment can honestly do today; the drift scenario states the
 *   consequence instead of hiding it: a checkout that moved produces verdicts about
 *   another head, and the admission refuses them (`head-moved` block).
 * - **`R-76` is closed** — a task in `assigned` must hold the attempt that owns it
 *   (`core/task.ts:147-154`), and a state move cannot carry that fact, so the claim
 *   saga writes it through the port's own `bindAttempt` operation. The fixture below
 *   records only what it is told — it never derives an attempt id — and the second
 *   test pins the other half: a port that cannot store the binding is refused
 *   `TASK_CONFLICT` on the first move out of `assigned`, and no review is queued.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

scratchDshHome('integration-production')
assertScratchHome()

/** Repository root, derived from this file: every artefact below is addressed from here. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The domain: the transition table and the pure machine the walk is judged by. */
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

/** The review queue and the claim saga, as built. */
const execution = await import(pathToFileURL(join(repoRoot, 'packages/execution/lib/index.js')).href)

/** The adapter registry and its contract negotiation. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** The gate runner's composition surface: policies, sink, and the attempt gate port. */
const gateRunner = await import(pathToFileURL(join(repoRoot, 'packages/gate-runner/lib/index.js')).href)

/** The recording fakes of the attempt pipeline's ports they do not cover. */
const { createAttemptFakes } = await import('./lib/attempt-fakes.mjs')

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Lease window every application in this suite holds the scope with, in milliseconds. */
const LEASE_MS = 3_000

/** Reading the injected clock starts at. */
const START_MS = 1_000

/** The workspace the fixtures declare, and the one every admission names. */
const WORKSPACE_ID = 'W-1'

/** The head the fake checkout is at, and the one the saga pins the attempt's base to. */
const HEAD_SHA = 'a'.repeat(40)

/** A head no gate of this suite ever answered about; the drift scenario's checkout. */
const OTHER_SHA = 'b'.repeat(40)

/** The diff hash the fake git answers with, and the one an approval covers. */
const DIFF_HASH = 'd'.repeat(64)

/**
 * File whose presence in a gate's working directory turns the `unit` gate red.
 *
 * The attempt's gates run in the attempt's own checkout and the integration's run in
 * the deployment's shared one, so one marker file is what makes the same policy pass
 * the first time and fail the second.
 */
const INTEGRATION_RED_MARKER = 'integration-red.marker'

/** The decision's operation key (§7): task, revision read from the graph, agent. */
const OPERATION_ID = 'scheduler-claim:T-1:r1:Neo-1'

/** The attempt the §9 saga creates under that key (`execution/src/service.ts:513`). */
const ATTEMPT_ID = `attempt-${OPERATION_ID}`

/** The reviewer identity every verdict in this suite is ruled by; never the worker's. */
const REVIEWER_ID = 'Trinity-1'

/** The reviewer grant a deployment rules with: an agent identity and no write permission. */
const REVIEWER = Object.freeze({ kind: 'agent', grant: Object.freeze({ agentId: REVIEWER_ID }) })

/**
 * Allocation key of the integration ledger, as the composition root names it.
 *
 * The **number** is never written here: it is read back from the allocator the
 * application itself holds (`F-63`, `D5`), so a re-allocation cannot silently
 * desynchronise this suite from the row.
 */
const INTEGRATION_ALLOCATION_KEY = 'integration-operation'

/** Temporary directories this suite created, removed at the end. */
const dirs = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`integration-production: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of dirs) {
    // Windows keeps a handle on a freshly written SQLite file for a moment — a
    // scanner, not a left-open store — so the removal is retried rather than
    // reported as a leak. A failure here is a warning: the assertions are done.
    assert.ok(dir.startsWith(scratchRoot), `refusing to remove ${dir}, which is not inside ${scratchRoot}`)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    } catch (error) {
      process.stderr.write(`integration-production: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh directory inside the scratch tree. */
function tempDir(prefix = 'w-e2e-') {
  const dir = mkdtempSync(join(scratchRoot, prefix))
  dirs.push(dir)
  return dir
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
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

/** The review claims the composition queued. */
function reviewRows(app) {
  return rawRows(
    app,
    'SELECT review_id, attempt_id, task_id, state, revision, head_sha, diff_hash FROM review_claim '
      + 'ORDER BY requested_at, review_id',
  )
}

/** The attempt row of one attempt, or `undefined` while it does not exist. */
function attemptOf(app, attemptId) {
  return rawRows(app, 'SELECT attempt_id, state, task_id FROM attempt WHERE attempt_id = ?', attemptId)[0]
}

/** The `gate-result` **verdicts** of one attempt: the rows that name it. */
function gateVerdicts(app, attemptId) {
  return rawRows(
    app,
    "SELECT artifact_id, hash, attempt_id FROM artifacts WHERE kind = 'gate-result' AND attempt_id = ? "
      + 'ORDER BY artifact_id',
    attemptId,
  )
}

/** The `gate-result` **logs** of the whole run: the rows no attempt is claimed by. */
function gateLogs(app) {
  return rawRows(app, "SELECT artifact_id FROM artifacts WHERE kind = 'gate-result' AND attempt_id IS NULL")
}

/** The integration ledger of the composition's own database. */
function integrationRows(app) {
  return rawRows(
    app,
    'SELECT operation_id, state, task_id, attempt_id, commit_sha FROM integration_operation ORDER BY operation_id',
  )
}

/** The model policy the fixture blueprint prefers; `deepseek` is the mounted provider. */
const MODEL_POLICY = Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] })

/** The durable identity the tick can draw from: one sleeping worker. */
function workerAgent() {
  return {
    identity: {
      id: 'Neo-1',
      name: 'Neo-1',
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
      preset: 'w-e2e-preset',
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
  const home = tempDir('w-e2e-home-')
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
 * The task graph the tick decides against.
 *
 * It is a real state machine rather than a recording stub: every transition is
 * judged against the domain's own table and the revision the caller observed, so a
 * walk the composition performs is a walk the domain allows. The journal of
 * *applied* edges is what makes "no attempt ever writes `done`" measurable.
 *
 * `withBinding: false` is the `R-76` knob. The binding is MyWork's own fact and a
 * state move cannot carry it (`core/task.ts:263` checks the invariants of the
 * incoming task before `:275` reads a binding from the command), so the saga writes
 * it through the port's own `bindAttempt` operation. This fixture therefore records
 * **only what it is told** — it never derives an attempt id from the operation — and
 * a port built without that operation models a backend that cannot store the fact at
 * all, which is the negative control of the second test.
 * @param options - `withBinding: false` models a port without the operation.
 */
function graphFixture(options = {}) {
  const records = options.withBinding !== false
  const tasks = new Map([[
    'T-1',
    {
      id: 'T-1',
      workspaceId: WORKSPACE_ID,
      title: 'Task 1',
      description: 'Do the work',
      state: 'ready',
      revision: 1,
      dependsOn: [],
    },
  ]])
  const edges = []
  const bindings = []
  const port = {
    capabilities: async () => ({
      adapterId: 'w-e2e-graph',
      contractVersion: 'taskgraph/v1',
      capabilities: {},
      source: 'declared',
    }),
    get: async id => {
      const task = tasks.get(id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
      return Object.freeze({ ...task })
    },
    ready: async () => (tasks.get('T-1').state === 'ready' ? [Object.freeze({ id: 'T-1' })] : []),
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
      const edge = Object.freeze({
        id: command.id,
        from: task.state,
        to: command.to,
        operationId: command.meta?.operationId ?? '',
      })
      edges.push(edge)
      const next = { ...task, state: command.to, revision: task.revision + 1 }
      // A state move carries a state, never the attempt that owns it. The binding
      // is therefore dropped on the way **out** of the state that runs an attempt
      // — a task in `awaiting-review` holding one would be refused by the domain
      // itself — and it is never invented on the way in.
      if (command.to !== 'executing') delete next.activeAttemptId
      tasks.set(command.id, next)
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
  }
  if (records) {
    port.bindAttempt = async command => {
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
        throw new core.MyWorkError(
          'STALE_REVISION',
          `task "${command.id}" is at revision ${task.revision}, not ${command.expectedRevision}`,
        )
      }
      // Exactly the attempt it was handed, under the id the caller derived: an
      // adapter that computed `attempt-<operationId>` itself would be the rejected
      // form, and would hide whether the saga ever spoke.
      bindings.push(Object.freeze({ id: command.id, attemptId: command.attemptId }))
      const next = { ...task, activeAttemptId: command.attemptId, revision: task.revision + 1 }
      tasks.set(command.id, next)
      return Object.freeze({ ...next })
    }
  }
  return {
    tasks,
    task: () => Object.freeze({ ...tasks.get('T-1') }),
    /** The applied edges, as `from->to`, which is the journal every check reads. */
    journal: () => edges.map(edge => `${edge.from}->${edge.to}`),
    /** The bindings the port was asked to record, as `<id>:<attemptId>`, in order. */
    bindings: () => bindings.map(entry => `${entry.id}:${entry.attemptId}`),
    port,
  }
}

/**
 * The deployment's `GitPort`: a table of heads and patch hashes, never a process.
 *
 * `commit` is the only writer, and it moves the target's head — which is what makes
 * "the integration moved nothing on a replay" an observation rather than a promise.
 * A scenario may state that a landing conflicts: the port then reports the conflict
 * the attacker would see and leaves the head where it was.
 * @param checkout - the shared checkout of the deployment.
 * @param options - `conflict: true` makes `land` report a conflicted merge.
 */
function gitFixture(checkout, options = {}) {
  const heads = new Map([[checkout, HEAD_SHA]])
  const patches = new Map([[HEAD_SHA, DIFF_HASH]])
  const calls = []
  let commits = 0
  return {
    heads,
    calls,
    get commits() {
      return commits
    },
    port: {
      async resolveHead(cwd, meta) {
        calls.push(`resolveHead:${cwd}`)
        return core.ok(heads.get(cwd) ?? HEAD_SHA, meta)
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
 * The worktree registry: one real directory per attempt, and a second `prepare`
 * refused the way the real adapter refuses it.
 *
 * The directory exists because the gates of the policy run **inside** it: a gate is
 * a real process with `cwd` set to the attempt's checkout. The checkout's head is
 * the base commit the saga pinned — unless a scenario says it moved, which is
 * `R-73` and is what the drift test measures.
 * @param root - directory the registrations live under.
 * @param git - the git fake whose head table a registration seeds.
 * @param options - `attemptHead` overrides the head the attempt's checkout reports.
 */
function worktreeFixture(root, git, options = {}) {
  const registrations = new Map()
  const calls = []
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
        // `:` is legal in an attempt id and not in a Windows path, so the
        // directory is named by a path-safe spelling of the same identity.
        const path = join(root, request.attemptId.replace(/[^A-Za-z0-9._-]/g, '_'))
        mkdirSync(path, { recursive: true })
        git.heads.set(path, options.attemptHead ?? request.baseSha)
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
        const registration = registrations.get(attemptId)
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

/** The adapter registry: one task graph, and the catalog route the decision needs. */
function adapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'w-e2e-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'w-e2e-catalog',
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
 * The `unit` gate is green unless a marker file named by
 * {@link INTEGRATION_RED_MARKER} is in its working directory. That is what lets one
 * policy be green on an attempt's own checkout and red on the shared one the
 * integration runs it in — a merge that broke the build, which is the one thing the
 * integration's own gate run exists to catch.
 * @param kind - `green` passes, `red` fails, `none` means the policy is not declared.
 */
function policyOf(kind) {
  if (kind === 'red') {
    return Object.freeze({ workspaceId: WORKSPACE_ID, gates: Object.freeze([nodeGate('unit', 'process.exit(3)')]) })
  }
  return Object.freeze({
    workspaceId: WORKSPACE_ID,
    gates: Object.freeze([
      nodeGate('unit', `process.exit(require('node:fs').existsSync(${JSON.stringify(INTEGRATION_RED_MARKER)}) ? 1 : 0)`),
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
 * The deployment's `IntegrationApprovalPort`: the release gate (`T05-D2a`).
 *
 * The application-level scenarios of this suite drive the integrator through the
 * production factories the root itself uses, not through the root's own composition,
 * so this allow-all fake is the seam they stand in for. The production gate and the
 * pending → answer → land walk are covered by `tests/integration-gate-continuation.test.mjs`;
 * here the gate must simply not stand between the composition and the ports it composes.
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
 * Everything one scenario composes over, except the application itself.
 *
 * @param options - `gatePolicy` (`green`/`red`/`none`), `withBinding` (false for a
 *   port without the `bindAttempt` operation), `attemptHead` (the checkout's head),
 *   `conflict` (a landing that conflicts), `evidenceHeadFromGit` (whether the
 *   evidence seam names the checkout's head, as a deployment does, or the head the
 *   gate verdicts answered about).
 */
function fixture(options = {}) {
  const dir = tempDir()
  const checkout = join(dir, 'checkout')
  const worktreesRoot = join(dir, 'worktrees')
  mkdirSync(checkout, { recursive: true })
  mkdirSync(worktreesRoot, { recursive: true })
  if (options.integrationRed === true) {
    writeFileSync(join(checkout, INTEGRATION_RED_MARKER), 'the merged head is red')
  }
  const clock = new adapterTesting.FakeClock(START_MS)
  const git = gitFixture(checkout, options)
  const worktrees = worktreeFixture(worktreesRoot, git, options)
  const graph = graphFixture(options)
  const fakes = createAttemptFakes({ worktreeRoot: join(dir, 'unused') })
  const attention = attentionWriter()
  const approval = approvalPort()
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
    fakes,
    attention,
    approval,
    policyKind: options.gatePolicy ?? 'green',
    evidenceCalls,
    /** The last package the evidence seam assembled, for a queue-level replay. */
    lastEvidence: undefined,
    app: () => app,
    setApp: value => {
      app = value
    },
    /**
     * The evidence seam of the deployment (`R-74`).
     *
     * The refs a review needs are produced by whoever ran the attempt, so the
     * composition injects this seam rather than inventing them. This one does what a
     * deployment does and nothing more:
     *
     * - the **worker's own report** and the **frozen context snapshot** are read back
     *   from the Artifact Store, under the ids the worker derived them from
     *   (`worker.ts:546`, `:699`) — a second copy would be refused as an artifact
     *   conflict, and rightly so: one attempt has one report;
     * - the **diff** has no writer anywhere in `packages/**` (`R-74`), so the
     *   deployment states it: this is the one artifact the seam creates;
     * - the **gate verdicts** are the `gate-result` rows the worker stored for this
     *   attempt, in the order they were recorded;
     * - the **reviewed head** is the checkout's own head, read through the `GitPort`,
     *   which is what makes a moved checkout visible as a refusal instead of a
     *   silent pass.
     */
    evidence: {
      async assemble(request) {
        const artifacts = app.evidence.artifacts
        const attemptId = request.attemptId
        const refOf = row => Object.freeze({ artifactId: row.artifact_id, hash: row.hash })
        const rowsOf = kind => rawRows(
          app,
          'SELECT artifact_id, hash FROM artifacts WHERE kind = ? AND attempt_id = ? ORDER BY created_at, artifact_id',
          kind,
          attemptId,
        )

        const [report] = rowsOf('worker-report')
        const [snapshot] = rowsOf('context-snapshot')
        if (report === undefined || snapshot === undefined) {
          return core.fail(
            new core.MyWorkError(
              'ADAPTER_UNAVAILABLE',
              `dsh-mywork: attempt "${attemptId}" has no stored report or context snapshot, so there is no package `
                + 'to review and none is invented here',
              { details: { attemptId, report: report !== undefined, snapshot: snapshot !== undefined } },
            ),
            request.meta,
          )
        }

        const diff = artifacts.put({
          artifactId: `diff-${attemptId}`,
          kind: 'diff',
          workspaceId: request.workspaceId,
          correlationId: 'w-e2e-review',
          contentType: 'text/x-diff',
          bytes: new TextEncoder().encode('--- a/work.txt\n+++ b/work.txt\n'),
          taskId: request.taskId,
          attemptId,
        }).ref

        const verdicts = gateVerdicts(app, attemptId)
        const gates = Object.freeze(verdicts.map(refOf))
        const registration = worktrees.registrations.get(attemptId)
        const head = await git.port.resolveHead(registration.path, request.meta)
        if (!head.ok) return core.fail(head.error, request.meta)
        const named = options.evidenceHead === 'verdict' && verdicts.length > 0
          ? JSON.parse(
            new TextDecoder().decode(artifacts.get(refOf(verdicts[0])).bytes),
          ).headSha
          : head.value
        const assembled = Object.freeze({
          reviewed: Object.freeze({ headSha: named, diffHash: DIFF_HASH }),
          diff,
          gates,
          workerReport: refOf(report),
          contextSnapshot: refOf(snapshot),
        })
        evidenceCalls.push({ attemptId, headSha: named, gates: gates.length })
        pieces.lastEvidence = assembled
        return core.ok(assembled, request.meta)
      },
    },
  }
  return pieces
}

/**
 * The application under test, composed exactly as a deployment composes one.
 * @param home - the isolated home the controller opens its state under.
 * @param pieces - the scenario's fixture.
 * @param options - the seams to leave out, and the instance identity.
 * @returns the application; nothing is opened until `start()`.
 */
function application(home, pieces, options = {}) {
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: pieces.clock,
    leaseMs: LEASE_MS,
    instanceId: options.instanceId ?? 'w-e2e',
    adapters: adapters(pieces.graph),
    // `instances` is the one source this deployment cannot answer: there is no
    // `agentLiveness` port here. Overriding it is what makes `missingSources()`
    // empty — and therefore arms the scheduler — without pretending this root can
    // answer a liveness question it has no registry for.
    schedulerStateSources: { instances: { read: () => [] } },
    attemptRun: pieces.fakes.run,
    attemptIsolation: Object.freeze({
      worktrees: pieces.worktrees.port,
      repository: pieces.checkout,
      git: pieces.git.port,
    }),
    attemptContext: pieces.fakes.context,
    ...(options.reviewEvidence === false ? {} : { reviewEvidence: pieces.evidence }),
    // T05-D2a: the escalation carrier and the approval gate are one pair, so a
    // scenario either injects both (the seam-level fakes) or neither (the
    // deployment's own production pair). The two flags exist so the surface tests
    // can state the half-pair cases the composition refuses: an injected half
    // without its counterpart is `missing` the absent one, never silently paired
    // with the production gate.
    ...(options.integrationAttention === false ? {} : { integrationAttention: pieces.attention.port }),
    ...(options.integrationApproval === false ? {} : { integrationApproval: pieces.approval.port }),
    ...(pieces.policyKind === 'none' ? {} : { gatePolicies: Object.freeze([policyOf(pieces.policyKind)]) }),
    // `R-73`: the pin a gate run carries is the attempt's `headSha ?? baseSha`, and
    // nothing writes a head. A live reader would refuse every attempt that committed
    // with `GATE_HEAD_MOVED`, so this scenario mounts one only where the checkout
    // really is at the pin the gates hold.
    ...(options.gateHeadReader === false ? {} : { gateHeadReader: async cwd => pieces.git.heads.get(cwd) ?? HEAD_SHA }),
  })
  pieces.setApp(app)
  started.push(app)
  return app
}

/**
 * Compose one scenario and bring it up.
 *
 * `start()` awaits the startup tick but not the launch the tick tracked, so this
 * waits for the two records the run produces, in the order it produces them: the
 * attempt launch first, then — where the deployment composed a review path and the
 * case reaches one — the review-path record. A case whose attempt is refused by its
 * gates never enters the review path, and says so with `awaitReviewRecord: false`.
 * @param name - instance identity, and the prefix a failure names.
 * @param options - the scenario's options, as {@link fixture} and {@link application} read them.
 */
async function startScenario(name, options = {}) {
  const pieces = fixture(options)
  const home = await preparedHome(pieces.clock, name, pieces.checkout)
  const app = application(home, pieces, { ...options, instanceId: name })
  await app.start()
  await waitFor(() => app.attempts.entries().length >= 1, `the attempt launch record of ${name}`)
  if (options.reviewEvidence !== false && options.awaitReviewRecord !== false) {
    await waitFor(() => app.reviewPath.entries().length >= 1, `the review-path record of ${name}`)
  }
  return { home, pieces, app }
}

/** The version the allocator handed one key in this database (`F-63`). */
function allocationOf(app, key) {
  const allocation = app.migrations.allocated().find(entry => entry.key === key)
  assert.notEqual(allocation, undefined, `the allocator handed no version to "${key}"`)
  return allocation
}

/**
 * The review queue the deployment rules through, composed the way `app.ts` composes
 * the one the review path uses: the same store, the same graph, the same git port,
 * and the migration version the composition's own allocator handed out. Two views
 * over one table, so a ruling here is a ruling on the composition's claim.
 */
function queueOver(app, pieces) {
  return execution.createReviewQueue({
    store: app.store,
    graph: pieces.graph.port,
    clock: pieces.clock,
    migration: execution.createReviewClaimMigration({
      version: allocationOf(app, execution.REVIEW_CLAIM_ALLOCATION_KEY).version,
    }),
    git: pieces.git.port,
  })
}

/** The deployment's review verb, composed as `app.ts` composes it (`D6`). */
function launchOver(app, pieces, queue) {
  return controller.createReviewLaunch({
    store: () => app.store,
    graph: pieces.graph.port,
    queue: () => queue,
    evidence: () => pieces.evidence,
    clock: pieces.clock,
  })
}

/** The production gate port, over the composition's own artifact store and policies. */
function gatePortOver(app, pieces) {
  return gateRunner.createAttemptGatePort({
    policies: gateRunner.defineGatePolicySource([policyOf(pieces.policyKind)]),
    clock: pieces.clock,
    artifacts: gateRunner.createArtifactGateSink(app.evidence.artifacts),
    readHead: async cwd => pieces.git.heads.get(cwd) ?? HEAD_SHA,
  })
}

/** The deployment's integrator, composed as `app.ts` composes it (§3.2, §3.4). */
function integratorOver(app, pieces, queue) {
  return controller.createIntegrationComposition({
    controllerEpoch: () => app.lease?.holdsLease() === true ? app.lease.info().epoch : undefined,
    store: () => app.store,
    graph: pieces.graph.port,
    queue: () => queue,
    git: () => pieces.git.port,
    gates: () => gatePortOver(app, pieces),
    attention: pieces.attention.port,
    approval: pieces.approval.port,
    // T09: the required finish-criteria port. The scenario's review evidence has
    // already stored the `diff` and its gates are green, so the `code` facts are
    // stated here; the app-level composition (`app.ts`) passes the production
    // evidence-backed provider instead.
    finishCriteria: {
      async factsFor(_taskId, _attemptId, callMeta) {
        return core.ok(Object.freeze({ present: Object.freeze(['diff', 'test-report']), acceptance: 'none' }), callMeta)
      },
    },
    // Full T09: the two non-Git ports are required composition dependencies. This
    // suite drives the accepted Git path, so a call into either is a defect.
    acceptance: {
      async request() {
        throw new Error('the Git integration path must not request a work acceptance')
      },
      async read() {
        throw new Error('the Git integration path must not read a work acceptance')
      },
    },
    publication: {
      async publishDeliverable() {
        throw new Error('the Git integration path must not publish a deliverable')
      },
      async publicationOf() {
        throw new Error('the Git integration path must not read a publication')
      },
    },
    clock: pieces.clock,
    integrationSchemaVersion: () => allocationOf(app, INTEGRATION_ALLOCATION_KEY).version,
    checkout: pieces.checkout,
    worktrees: pieces.worktrees.port,
  })
}

/** The checkout one attempt's review is about, as the registry registered it. */
function worktreeOf(pieces, attemptId) {
  const registration = pieces.worktrees.registrations.get(attemptId)
  assert.notEqual(registration, undefined, `the registry holds no worktree for "${attemptId}"`)
  return registration
}

/** The deployment's approval of one queued review, through the production verb. */
function approve(queue, launch, pieces, claim, operationId) {
  const registration = worktreeOf(pieces, claim.attempt_id)
  return launch.rule({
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
    meta: core.defineOperationMeta({ operationId, correlationId: 'w-e2e' }),
  })
}

/** The operation identity one integration call carries. */
function integrationMeta(operationId) {
  return core.defineOperationMeta({ operationId, correlationId: 'w-e2e' })
}

test('one decision runs one attempt, walks T-1 to awaiting-review, and queues a review for the exact head', async () => {
  assertScratchHome()
  const { home, pieces, app } = await startScenario('w-e2e-main')
  assert.equal(
    home.startsWith(scratchRoot),
    true,
    'the controller database of this run lives inside the scratch tree, never in a live profile',
  )

  // ---- The composition, read before anything it did: every seam is named. ----
  assert.equal(app.attempts.composed, true, 'run, isolation and context are all composed')
  assert.deepEqual(app.attempts.missing, [], 'nothing is missing from the attempt pipeline')
  assert.equal(app.reviewPath.composed, true, 'the evidence seam composes the review path')
  assert.deepEqual(app.reviewPath.missing, [])
  assert.equal(app.integration.composed, true, 'the carrier, the approval gate and the isolation compose the integrator')
  assert.deepEqual(app.integration.missing, [])
  assert.equal(app.integration.approval.composed, true, 'T05-D2a: the human gate of the landing is composed')
  assert.equal(app.integrationContinuation.composed(), true, 'and the pass that starts approved reviews is composed')
  assert.equal(typeof app.integrationContinuation.stats(), 'object', 'its counters are readable before the first pass')

  // ---- The tick decided against the declared team and routed the decision. ----
  assert.equal(app.admitting, true)
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the startup tick ran')
  const routed = app.admissionRouting.entries().at(-1)
  assert.equal(routed.outcome, 'routed', `the decision reached the claim: ${JSON.stringify(routed)}`)
  assert.equal(routed.operationId, OPERATION_ID)
  assert.equal(routed.attemptId, ATTEMPT_ID, 'the claim named the attempt back to the router')
  assert.deepEqual(attemptOf(app, ATTEMPT_ID), {
    attempt_id: ATTEMPT_ID,
    state: 'completed',
    task_id: 'T-1',
  }, 'the worker settled the attempt as completed')

  // ---- Criterion 1: the attempt's own walk ends in awaiting-review, never in done. ----
  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'launched', `the launch ran the attempt: ${JSON.stringify(launched)}`)
  assert.equal(launched.event, 'agent.idle', 'a completed run is the §16.2 idle transition')

  assert.deepEqual(
    pieces.graph.journal(),
    ['ready->assigned', 'assigned->executing', 'executing->awaiting-review'],
    'the saga projected the claim, and the review path walked the two hops the caller layer owns',
  )
  // The hop out of `assigned` is the one `R-76` blocked, and the fixture no longer
  // invents the fact that unblocks it: the port was *told* the attempt, under the id
  // the saga derived, and recorded exactly that.
  assert.deepEqual(
    pieces.graph.bindings(),
    [`T-1:${ATTEMPT_ID}`],
    "the binding the walk needs was written by the saga, through the port's own operation",
  )
  assert.equal(pieces.graph.task().state, 'awaiting-review')
  assert.equal(
    pieces.graph.journal().some(edge => edge.endsWith('->done')),
    false,
    'no hop of an attempt reaches done',
  )
  // The domain's own table, not this suite's opinion: `done` has exactly one
  // predecessor, and an attempt never produces it.
  assert.equal(core.canTransitionTask('awaiting-review', 'done'), false)
  assert.equal(core.canTransitionTask('reviewing', 'done'), false)
  assert.equal(core.canTransitionTask('executing', 'done'), false)
  assert.deepEqual(
    Object.entries(core.TASK_TRANSITIONS)
      .filter(([, targets]) => targets.includes('done'))
      .map(([from]) => from),
    ['integrating'],
    'the only edge into done starts at integrating, which only an approved review reaches',
  )

  // ---- Criterion 2, positive half: the review is admitted for the head the gates answered about. ----
  const request = app.reviewPath.entries().at(-1)
  assert.equal(request.outcome, 'requested', `the review path queued the review: ${JSON.stringify(request)}`)
  assert.equal(request.attemptId, ATTEMPT_ID)
  assert.equal(request.taskId, 'T-1')
  assert.equal(request.code, undefined, 'nothing was refused here')
  assert.equal(request.event, 'review.requested', 'the walk into awaiting-review is the §16.2 request')
  assert.equal(typeof request.reviewId, 'string')

  const claims = reviewRows(app)
  assert.equal(claims.length, 1, 'exactly one review claim, created by the composition')
  assert.equal(claims[0].review_id, request.reviewId)
  assert.equal(claims[0].state, 'queued')
  assert.equal(claims[0].head_sha, HEAD_SHA, 'the claim is about the pinned head, read from the gate verdicts')
  assert.equal(claims[0].diff_hash, DIFF_HASH)

  // ---- The gates were real processes, and their verdicts are the composition's evidence. ----
  const verdicts = gateVerdicts(app, ATTEMPT_ID)
  assert.deepEqual(verdicts.map(row => row.attempt_id), [ATTEMPT_ID, ATTEMPT_ID], 'two verdicts name the attempt')
  assert.equal(gateLogs(app).length, 2, 'and the two logs the runner stored name no attempt')
  for (const row of verdicts) {
    const stored = JSON.parse(
      new TextDecoder().decode(app.evidence.artifacts.get({ artifactId: row.artifact_id, hash: row.hash }).bytes),
    )
    assert.equal(stored.headSha, HEAD_SHA, 'a verdict is about the exact head the admission checks')
    assert.equal(stored.exitCode, 0)
    assert.equal(stored.verdict, 'pass')
  }
  assert.deepEqual(pieces.evidenceCalls, [{ attemptId: ATTEMPT_ID, headSha: HEAD_SHA, gates: 2 }])

  // ---- Criterion 4's runtime half: the request event is the record's, not the inventory's. ----
  assert.deepEqual(app.reviewPath.stats(), {
    requested: 1,
    ruled: 0,
    deferred: 0,
    refused: 0,
    failed: 0,
    records: 1,
    evicted: 0,
    byCode: {},
  })
  assert.equal(pieces.fakes.count('runtime.run'), 1, 'the model-facing port was asked exactly once')

  process.stdout.write(
    `integration-production main: edges=${JSON.stringify(pieces.graph.journal())} `
      + `review=${request.outcome}/${String(request.event)} head=${claims[0].head_sha.slice(0, 8)} `
      + `gates=${verdicts.length}+${gateLogs(app).length}\n`,
  )
})

test('a port without the binding operation cannot be walked out of assigned, and queues no review', async () => {
  assertScratchHome()
  // `R-76`'s other half, pinned as the typed refusal it is. The domain holds an
  // attempt for a task in `assigned` (`core/task.ts:147-154`) and a state move cannot
  // carry the fact, so a graph that offers no `bindAttempt` leaves the task holding an
  // attempt it does not name — and the first move out of that state is refused. The
  // port here is the ordinary object from the fixture with the operation left out,
  // which is what "this backend cannot store a binding" actually looks like; the saga
  // still reaches it and records `binding: failed:...` on its own step.
  //
  // The *reason* is part of the pin on purpose (F2 of the step's review). A
  // composition that stopped wrapping the graph would reach the same
  // `ADAPTER_UNAVAILABLE` through the raw forwarding proxy, so the code alone
  // cannot tell the deployment's explicit decision from an accident — the reason
  // can, and this line is what makes the wrapper's contribution regression-proof.
  const { pieces, app } = await startScenario('w-e2e-unbound', { withBinding: false })

  assert.equal(app.attempts.entries().at(-1).outcome, 'launched', 'the attempt itself ran and settled')
  assert.equal(attemptOf(app, ATTEMPT_ID).state, 'completed')
  assert.deepEqual(pieces.graph.bindings(), [], 'nothing was bound, because nothing could be')
  assert.deepEqual(
    rawRows(app, 'SELECT seq, kind, state, detail FROM claim_step WHERE operation_id = ? ORDER BY seq', OPERATION_ID),
    [
      { seq: 1, kind: 'intent', state: 'applied', detail: null },
      { seq: 2, kind: 'claim', state: 'applied', detail: null },
      { seq: 3, kind: 'attempt', state: 'applied', detail: null },
      { seq: 4, kind: 'projection', state: 'applied', detail: 'binding: failed:ADAPTER_UNAVAILABLE:binding-unsupported' },
      { seq: 5, kind: 'complete', state: 'applied', detail: 'settled as completed' },
    ],
    'the saga finished, and the failure it could not fix is durable rather than thrown',
  )

  const refused = app.reviewPath.entries().at(-1)
  assert.equal(refused.outcome, 'refused', `the walk was refused: ${JSON.stringify(refused)}`)
  assert.equal(refused.code, 'TASK_CONFLICT')
  assert.match(refused.reason, /requires an active attempt/, 'and it names the invariant that stopped it')
  assert.deepEqual(pieces.graph.journal(), ['ready->assigned'], 'the task never left assigned')
  assert.equal(pieces.graph.task().state, 'assigned')
  assert.deepEqual(reviewRows(app), [], 'no review claim was created')
  assert.deepEqual(app.reviewPath.stats().byCode, { TASK_CONFLICT: 1 })

  process.stdout.write(
    `integration-production R-76: state=${pieces.graph.task().state} `
      + `edges=${JSON.stringify(pieces.graph.journal())} reviews=${reviewRows(app).length}\n`,
  )
})

test('without the evidence seam the deployment publishes no review path, and the task never leaves assigned', async () => {
  assertScratchHome()
  // The negative control for the two surfaces the step added: `composed` is false
  // when the seam is absent, and the walk to `awaiting-review` is the review path's
  // own work — remove it and the settled attempt leaves its task exactly where the
  // saga projected it. The integrator, by contrast, is **not** absent here: T05-D2a
  // composes the production attention/approval pair when the deployment injected
  // neither half, so this same deployment reports a composed integration over the
  // seams it does have (isolation and gates) — the fact that makes the embedded
  // deployment's gate reachable at all.
  const { pieces, app } = await startScenario('w-e2e-no-review-path', {
    reviewEvidence: false,
    integrationAttention: false,
    integrationApproval: false,
  })

  assert.equal(app.attempts.composed, true, 'the attempt pipeline is composed and does run')
  assert.equal(app.reviewPath.composed, false)
  assert.deepEqual(app.reviewPath.missing, ['evidence'], 'the absent seam is named, not silently defaulted')
  assert.equal(app.integration.composed, true, 'the production gate pair composes the integrator')
  assert.deepEqual(app.integration.missing, [], 'attention is no longer a missing seam: the production pair is composed')
  assert.equal(app.integration.approval.composed, true, 'T05-D2a: the release gate is part of the delivered deployment')
  assert.equal(app.integrationContinuation.composed(), true, 'and so is the continuation that would start its integration')
  assert.deepEqual(app.integration.entries(), [], 'nothing integrated anything: no review was ever admitted')
  assert.deepEqual(app.reviewPath.entries(), [], 'no review path ran')
  assert.equal(app.attempts.entries().at(-1).outcome, 'launched', 'the attempt still ran')
  assert.deepEqual(pieces.graph.journal(), ['ready->assigned'], 'and nothing walked the task')
  assert.equal(pieces.graph.task().state, 'assigned')
  assert.deepEqual(reviewRows(app), [])

  process.stdout.write(
    `integration-production no-path: reviewPath=${String(app.reviewPath.composed)}/${JSON.stringify(app.reviewPath.missing)} `
      + `integration=${String(app.integration.composed)}/${JSON.stringify(app.integration.missing)}\n`,
  )
})

test('T05-D2a: only the attention carrier is injected, so the approval half is the missing seam', async () => {
  assertScratchHome()
  // Fail-closed half pair, control (a). The production gate pair is composed only
  // when the deployment injected **neither** half: naming the escalation carrier
  // alone leaves the release gate unnamed, and the composition refuses rather than
  // pairing the injected carrier with a production gate the deployment never
  // stated. Without this control a future "helpful" fallback would compile, pass
  // every other suite, and silently replace one half of the gate.
  const pieces = fixture({})
  const home = tempDir('w-e2e-half-attention-home-')
  const app = application(home, pieces, {
    instanceId: 'w-e2e-half-attention',
    integrationApproval: false,
  })
  await app.start()

  assert.equal(app.attempts.composed, true, 'the attempt pipeline is unaffected by the gate pair')
  assert.equal(app.integration.composed, false, 'half a gate does not compose an integrator')
  assert.deepEqual(app.integration.missing, ['approval'], 'the absent half is named, not replaced by a production one')
  assert.equal(app.integration.approval.composed, false, 'and the pair reports itself incomplete')
  assert.equal(app.integrationContinuation.composed(), false, 'no integrator, so no continuation starts one')
  assert.deepEqual(app.integrationContinuation.entries(), [], 'and no pass ran')

  const refused = refusal(await app.integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: 1,
    meta: integrationMeta('integration:half-attention'),
  }))
  assert.equal(refused.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(refused.details.reason, 'surface-not-composed')
  assert.equal(refused.details.seam, 'approval', 'the refusal names the half the deployment did not state')
  assert.equal(pieces.git.commits, 0, 'nothing touched the repository: there is no gate to land through')

  process.stdout.write(
    `integration-production half-attention: integration=${String(app.integration.composed)}/${JSON.stringify(app.integration.missing)} `
      + `seam=${String(refused.details.seam)} commits=${pieces.git.commits}\n`,
  )
})

test('T05-D2a: only the approval port is injected, so the attention half is the missing seam', async () => {
  assertScratchHome()
  // Fail-closed half pair, control (b): the mirror of the case above. An approval
  // injected without the carrier it escalates through is still half a gate — the
  // integrator could file a decision but could not record the conflict row a human
  // reads — so the composition refuses and names the missing half.
  const pieces = fixture({})
  const home = tempDir('w-e2e-half-approval-home-')
  const app = application(home, pieces, {
    instanceId: 'w-e2e-half-approval',
    integrationAttention: false,
  })
  await app.start()

  assert.equal(app.attempts.composed, true, 'the attempt pipeline is unaffected by the gate pair')
  assert.equal(app.integration.composed, false, 'half a gate does not compose an integrator')
  assert.deepEqual(app.integration.missing, ['attention'], 'the absent half is named, not replaced by a production one')
  assert.equal(app.integration.approval.composed, false, 'and the pair reports itself incomplete')
  assert.equal(app.integrationContinuation.composed(), false, 'no integrator, so no continuation starts one')
  assert.deepEqual(app.integrationContinuation.entries(), [], 'and no pass ran')

  const refused = refusal(await app.integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: 1,
    meta: integrationMeta('integration:half-approval'),
  }))
  assert.equal(refused.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(refused.details.reason, 'surface-not-composed')
  assert.equal(refused.details.seam, 'attention', 'the refusal names the half the deployment did not state')
  assert.equal(pieces.git.commits, 0, 'nothing touched the repository: there is no carrier to escalate through')

  process.stdout.write(
    `integration-production half-approval: integration=${String(app.integration.composed)}/${JSON.stringify(app.integration.missing)} `
      + `seam=${String(refused.details.seam)} commits=${pieces.git.commits}\n`,
  )
})

test('a workspace with no gate policy records no verdict, so review admission is refused REVIEW_GATES_MISSING', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('w-e2e-no-gates', { gatePolicy: 'none' })

  // The attempt completes — a deployment without a gate port performs no
  // verification — and the walk still happens: the task reaches `awaiting-review`
  // before the queue is asked, which is the frozen order.
  assert.equal(app.attempts.entries().at(-1).outcome, 'launched')
  assert.deepEqual(pieces.graph.journal(), ['ready->assigned', 'assigned->executing', 'executing->awaiting-review'])
  assert.deepEqual(gateVerdicts(app, ATTEMPT_ID), [], 'nothing verified this head')

  const refused = app.reviewPath.entries().at(-1)
  assert.equal(refused.outcome, 'refused', `the queue refused the admission: ${JSON.stringify(refused)}`)
  assert.equal(refused.code, 'TASK_CONFLICT')
  assert.match(refused.reason, /REVIEW_GATES_MISSING/)
  assert.deepEqual(reviewRows(app), [], 'no review was admitted')
  assert.equal(pieces.graph.task().state, 'awaiting-review', 'and the task waits where the refusal left it')

  // The composition's surface publishes records, not `Result`s, so the typed refusal
  // is read from the queue the composition mounts — the same production factory over
  // the same durable rows — with the package the deployment assembled here.
  const queue = queueOver(app, pieces)
  const admission = refusal(await queue.requestReview({
    attemptId: ATTEMPT_ID,
    evidence: pieces.lastEvidence,
    meta: core.defineOperationMeta({ operationId: `review-request:${ATTEMPT_ID}`, correlationId: 'w-e2e' }),
  }))
  assert.equal(admission.code, 'TASK_CONFLICT')
  assert.equal(admission.details.refusal, execution.REVIEW_ADMISSION_REFUSAL)
  assert.equal(admission.details.refusal, 'REVIEW_GATES_MISSING')
  assert.equal(admission.details.headSha, HEAD_SHA)
  assert.deepEqual(admission.details.blocks, [], 'no gate answered about this head at all')
  assert.deepEqual(reviewRows(app), [], 'and the replay admitted nothing either')

  process.stdout.write(
    `integration-production no-gates: refusal=${String(admission.details.refusal)} `
      + `blocks=${JSON.stringify(admission.details.blocks)} reviews=${reviewRows(app).length}\n`,
  )
})

test('a passing gate that answered about another head does not admit the review', async () => {
  assertScratchHome()
  // `R-73`'s consequence, stated rather than hidden: the gates pin the commit the
  // saga registered (the base), while the checkout moved to the head the run
  // produced. The verdicts are real passes — about another commit — and admission
  // is refused for exactly that reason.
  const { pieces, app } = await startScenario('w-e2e-head-moved', {
    attemptHead: OTHER_SHA,
    gateHeadReader: false,
    evidenceHead: 'git',
  })

  assert.equal(pieces.git.heads.get(worktreeOf(pieces, ATTEMPT_ID).path), OTHER_SHA)
  const verdicts = gateVerdicts(app, ATTEMPT_ID)
  assert.equal(verdicts.length, 2, 'the gates really ran and really passed')
  const stored = JSON.parse(
    new TextDecoder().decode(
      app.evidence.artifacts.get({ artifactId: verdicts[0].artifact_id, hash: verdicts[0].hash }).bytes,
    ),
  )
  assert.equal(stored.verdict, 'pass')
  assert.equal(stored.headSha, HEAD_SHA, 'and they answered about the pinned base')

  const refused = app.reviewPath.entries().at(-1)
  assert.equal(refused.outcome, 'refused')
  assert.equal(refused.code, 'TASK_CONFLICT')
  assert.deepEqual(reviewRows(app), [])

  const queue = queueOver(app, pieces)
  const admission = refusal(await queue.requestReview({
    attemptId: ATTEMPT_ID,
    evidence: pieces.lastEvidence,
    meta: core.defineOperationMeta({ operationId: `review-request:${ATTEMPT_ID}`, correlationId: 'w-e2e' }),
  }))
  assert.equal(admission.details.refusal, 'REVIEW_GATES_MISSING')
  assert.equal(admission.details.headSha, OTHER_SHA, 'the head under admission is the checkout\'s own')
  assert.deepEqual(
    admission.details.blocks.map(block => ({ id: block.id, reason: block.reason })),
    [{ id: 'lint', reason: 'head-moved' }, { id: 'unit', reason: 'head-moved' }],
    'every verdict is a pass about another head, so none of them counts',
  )
  assert.equal(pieces.graph.task().state, 'awaiting-review')

  process.stdout.write(
    `integration-production head-moved: pinned=${stored.headSha.slice(0, 8)} checkout=${OTHER_SHA.slice(0, 8)} `
      + `blocks=${JSON.stringify(admission.details.blocks.map(block => block.reason))}\n`,
  )
})

test('a failing gate refuses the attempt, so no review is entered and done stays unreachable', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('w-e2e-red-gate', { gatePolicy: 'red', awaitReviewRecord: false })

  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'failed', `a red gate is not a passing attempt: ${JSON.stringify(launched)}`)
  assert.equal(attemptOf(app, ATTEMPT_ID).state, 'failed', 'the worker settled the attempt as failed')
  assert.deepEqual(app.reviewPath.entries(), [], 'the review path is not entered for an attempt that did not succeed')
  assert.deepEqual(reviewRows(app), [], 'and no review claim exists')
  assert.deepEqual(pieces.graph.journal(), ['ready->assigned'], 'the task is left for the retry edge')
  assert.equal(pieces.graph.task().state, 'assigned')
  assert.equal(core.canTransitionTask('assigned', 'done'), false)
  assert.equal(
    pieces.graph.journal().some(edge => edge.endsWith('->done')),
    false,
    'a failing gate cannot close a task',
  )
  assert.deepEqual(integrationRows(app), [], 'and nothing was integrated')

  process.stdout.write(
    `integration-production red-gate: launch=${launched.outcome}/${String(launched.code)} `
      + `attempt=${attemptOf(app, ATTEMPT_ID).state} reviews=${reviewRows(app).length}\n`,
  )
})

test('a gate that fails on the integrated head leaves the task integrating, and never closes it', async () => {
  assertScratchHome()
  // The same policy is green on the attempt's own checkout and red on the shared
  // one: a merge that broke the build. The integration's gate run is the last check
  // before `done`, and a red verdict there is a refusal rather than a closure.
  const { pieces, app } = await startScenario('w-e2e-red-integration', { integrationRed: true })
  const queue = queueOver(app, pieces)
  const launch = launchOver(app, pieces, queue)
  const integration = integratorOver(app, pieces, queue)

  // The attempt's own gates passed, so the review was admitted and approved.
  assert.deepEqual(gateVerdicts(app, ATTEMPT_ID).length, 2)
  const [claim] = reviewRows(app)
  unwrap(await approve(queue, launch, pieces, claim, `review-rule:${claim.review_id}`))

  const refused = refusal(await integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: pieces.graph.task().revision,
    meta: integrationMeta(`integration:${ATTEMPT_ID}`),
  }))

  assert.equal(refused.details.reason, 'gate-not-passed')
  assert.deepEqual(refused.details.failed, ['unit:fail'], 'and it names the gate that failed')
  assert.equal(refused.details.headSha, pieces.git.heads.get(pieces.checkout), 'about the landed head, not the approved one')
  assert.equal(pieces.graph.task().state, 'integrating', 'the task is left where the refusal found it')
  assert.equal(
    pieces.graph.journal().includes('integrating->done'),
    false,
    'a red gate on the integrated head is never a done',
  )
  assert.deepEqual(
    integrationRows(app).map(row => [row.operation_id, row.state]),
    [[`integration:${ATTEMPT_ID}`, 'gated']],
    'the ledger holds the operation where it stopped',
  )
  const record = integration.entries().at(-1)
  assert.equal(record.outcome, 'refused')
  assert.equal(record.event, undefined, 'nothing was closed, so no §16.2 transition is claimed')
  assert.equal(pieces.git.commits, 1, 'the landing itself happened: the repository, not the board, is ahead')
  assert.deepEqual(pieces.attention.raised, [], 'a red head is a refusal, not an escalation')

  process.stdout.write(
    `integration-production red-integration: state=${pieces.graph.task().state} `
      + `reason=${String(refused.details.reason)} failed=${JSON.stringify(refused.details.failed)} `
      + `commits=${pieces.git.commits}\n`,
  )
})

test('the integrator is the only closer of done, and its replay moves nothing', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('w-e2e-integrate')
  const queue = queueOver(app, pieces)
  const launch = launchOver(app, pieces, queue)
  const integration = integratorOver(app, pieces, queue)

  // ---- A deployment verdict turns the queued review into an approved task. ----
  const [claim] = reviewRows(app)
  const ruled = unwrap(await approve(queue, launch, pieces, claim, `review-rule:${claim.review_id}`))
  assert.equal(ruled.outcome, 'ruled')
  assert.equal(ruled.event, undefined, 'an approval is not one of the two events the review map holds')
  assert.equal(queue.reviewOf(claim.review_id).state, 'approved')
  assert.equal(pieces.graph.task().state, 'approved', 'and the task is in the state the integrator reads')
  assert.deepEqual(
    pieces.graph.journal(),
    ['ready->assigned', 'assigned->executing', 'executing->awaiting-review', 'awaiting-review->reviewing', 'reviewing->approved'],
  )

  // ---- One integration closes the task. ----
  const operationId = `integration:${ATTEMPT_ID}`
  const revisionBefore = pieces.graph.task().revision
  const outcome = unwrap(await integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: revisionBefore,
    meta: integrationMeta(operationId),
  }))

  assert.equal(outcome.state, 'done')
  assert.equal(outcome.taskId, 'T-1')
  assert.equal(outcome.attemptId, ATTEMPT_ID)
  assert.equal(outcome.commitSha, pieces.git.heads.get(pieces.checkout), 'the commit the integrator created')
  assert.equal(outcome.landedHeadSha, outcome.commitSha)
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
    'the integrator walked the only edge into done, after the approval',
  )
  assert.deepEqual(
    integrationRows(app).map(row => [row.operation_id, row.state, row.task_id, row.attempt_id]),
    [[operationId, 'done', 'T-1', ATTEMPT_ID]],
    'the ledger row is the composition\'s own',
  )
  const first = integration.entries().at(-1)
  assert.equal(first.outcome, 'integrated')
  assert.equal(first.event, 'dependency.closed', 'finalizing a task is the §16.2 dependency-closed transition')
  // The gates of the integration ran against the landed head, in the shared
  // checkout, as real processes again.
  assert.deepEqual(outcome.gates.map(gate => [gate.id, gate.verdict, gate.headSha]), [
    ['unit', 'pass', outcome.commitSha],
    ['lint', 'pass', outcome.commitSha],
  ])
  assert.deepEqual(pieces.attention.raised, [], 'a clean integration escalates nothing')
  assert.deepEqual(pieces.attention.decisions, [])

  // ---- The replay: same answer, no second commit, no second transition. ----
  const commits = pieces.git.commits
  const edges = pieces.graph.journal().length
  const replay = unwrap(await integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: revisionBefore,
    meta: integrationMeta(operationId),
  }))
  // `T05-D2a`: the replay reads only the ledger, so the `approval` field is `null`
  // by contract — a settled operation owes no gate. Everything the ledger holds is
  // compared field for field, and the null is asserted on its own line so the
  // replay's shape stays pinned rather than excused.
  const { approval: replayedApproval, ...replayedFields } = replay
  const { approval: recordedApproval, ...recordedFields } = outcome
  assert.deepEqual(replayedFields, recordedFields, 'the settled operation replays its recorded outcome')
  assert.equal(replayedApproval, null, 'a replay reports no approval: the ledger is all it reads')
  assert.equal(recordedApproval?.state, 'approved', 'the call that landed read the approved decision')
  assert.equal(pieces.git.commits, commits, 'no second commit was created')
  assert.equal(pieces.graph.journal().length, edges, 'and the graph was not moved a second time')
  assert.deepEqual(
    integration.entries().map(record => [record.outcome, record.event ?? null]),
    [['integrated', 'dependency.closed'], ['integrated', null]],
    'only the call that performed the transition records the event',
  )
  assert.deepEqual(
    integrationRows(app).map(row => [row.operation_id, row.state]),
    [[operationId, 'done']],
    'one operation, one row',
  )

  // ---- One integration per task: a second operation finds the task closed. ----
  const second = refusal(await integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: pieces.graph.task().revision,
    meta: integrationMeta(`integration-second:${ATTEMPT_ID}`),
  }))
  assert.equal(second.code, 'TASK_CONFLICT')
  assert.equal(second.details.reason, 'task-not-approved')
  assert.equal(second.details.state, 'done')
  assert.equal(pieces.git.commits, commits, 'the refused call touched no repository')
  assert.deepEqual(
    integrationRows(app).map(row => row.operation_id),
    [operationId],
    'and admitted no second operation',
  )

  process.stdout.write(
    `integration-production integrate: state=${outcome.state} commit=${outcome.commitSha.slice(0, 8)} `
      + `edges=${pieces.graph.journal().length} replay=${replay.state}/commits+${pieces.git.commits - commits} `
      + `second=${second.code}/${String(second.details.reason)}\n`,
  )
})

test('a conflicted landing escalates to needs-attention instead of closing the task', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('w-e2e-conflict', { conflict: true })
  const queue = queueOver(app, pieces)
  const launch = launchOver(app, pieces, queue)
  const integration = integratorOver(app, pieces, queue)

  const [claim] = reviewRows(app)
  unwrap(await approve(queue, launch, pieces, claim, `review-rule:${claim.review_id}`))
  assert.equal(pieces.graph.task().state, 'approved')

  const conflicted = refusal(await integration.integrate({
    attemptId: ATTEMPT_ID,
    expectedRevision: pieces.graph.task().revision,
    meta: integrationMeta(`integration:${ATTEMPT_ID}`),
  }))

  // The conflict is not a silent "accepted": it is a refusal of its own catalogue,
  // a task moved to `needs-attention`, and two records a human reads.
  assert.equal(pieces.graph.task().state, 'needs-attention')
  assert.notEqual(pieces.graph.task().state, 'done')
  assert.deepEqual(
    pieces.graph.journal(),
    [
      'ready->assigned',
      'assigned->executing',
      'executing->awaiting-review',
      'awaiting-review->reviewing',
      'reviewing->approved',
      'approved->integrating',
      'integrating->needs-attention',
    ],
    'the integrator left the review line for attention, and never reached done',
  )
  assert.equal(conflicted.details.reason, 'merge-conflict')
  assert.equal(conflicted.details.taskMoved, true)
  assert.deepEqual(conflicted.details.conflictedPaths, ['work.txt'])
  assert.equal(pieces.attention.raised.length, 1, 'the carrier was asked to raise the attention')
  assert.equal(pieces.attention.raised[0].taskId, 'T-1')
  assert.equal(pieces.attention.raised[0].reason, 'reconciliation-divergence')
  assert.equal(pieces.attention.decisions.length, 1, 'and a human decision was requested, not awaited')
  assert.equal(pieces.attention.decisions[0].taskId, 'T-1')

  const record = integration.entries().at(-1)
  assert.equal(record.outcome, 'refused')
  assert.equal(record.state, 'needs-attention')
  assert.equal(record.event, undefined, 'nothing was closed, so no §16.2 transition is claimed')
  assert.deepEqual(pieces.git.calls.filter(call => call.startsWith('commit:')), [], 'and nothing was committed')

  process.stdout.write(
    `integration-production conflict: state=${pieces.graph.task().state} code=${String(conflicted.code)} `
      + `reason=${String(conflicted.details.reason)} attention=${pieces.attention.raised.length} `
      + `decisions=${pieces.attention.decisions.length} commits=${pieces.git.commits}\n`,
  )
})

test('a rejection produces review.rejected and reopens the task instead of approving it', async () => {
  assertScratchHome()
  const { pieces, app } = await startScenario('w-e2e-reject')
  const queue = queueOver(app, pieces)
  const launch = launchOver(app, pieces, queue)

  const [claim] = reviewRows(app)
  const registration = worktreeOf(pieces, claim.attempt_id)
  const ruled = unwrap(await launch.rule({
    reviewId: claim.review_id,
    expectedRevision: claim.revision,
    verdict: 'reject',
    actor: REVIEWER,
    worktree: Object.freeze({
      worktreeId: `wt-${claim.attempt_id}`,
      cwd: registration.path,
      baseSha: registration.baseSha,
    }),
    findings: Object.freeze({ summary: 'the diff does not implement the acceptance criterion' }),
    controllerEpoch: 1,
    leaseMs: 60_000,
    reason: 'the criterion is unimplemented',
    meta: core.defineOperationMeta({ operationId: `review-reject:${claim.review_id}`, correlationId: 'w-e2e' }),
  }))

  assert.equal(ruled.outcome, 'ruled')
  assert.equal(ruled.event, 'review.rejected', 'the reject flow is the producer of the §16.2 rejection')
  assert.equal(ruled.event, controller.REVIEW_EVENT_BY_OUTCOME.rejected)
  assert.equal(queue.reviewOf(claim.review_id).state, 'rejected')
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
    'step 9 (`R-81б`): the queue is the named writer of the retry edge, so the exit is two hops, not one',
  )
  assert.equal(pieces.graph.task().state, 'ready', 'the rejection leaves the task executable again')
  assert.equal(core.canTransitionTask('changes-requested', 'ready'), true, 'the domain still allows the retry edge')
  assert.equal(core.canTransitionTask('changes-requested', 'done'), false, 'and a rejection is never a closure')
  assert.deepEqual(integrationRows(app), [], 'nothing was integrated')
  assert.equal(
    rawRows(app, 'SELECT attempt_id FROM attempt_worktree ORDER BY created_at, attempt_id').length,
    2,
    '`R-81а`: the successor carries the reviewed attempt\'s own checkout, which is what makes the retry runnable',
  )

  process.stdout.write(
    `integration-production reject: event=${String(ruled.event)} state=${pieces.graph.task().state} `
      + `review=${queue.reviewOf(claim.review_id).state}\n`,
  )
})

test('the three producers are inventoried, and every anchor names a line of production code', () => {
  assertScratchHome()
  const produced = controller.producedSchedulerEvents()
  for (const event of ['review.requested', 'review.rejected', 'dependency.closed']) {
    assert.equal(produced.includes(event), true, `${event} is produced by this deployment`)
    const verdict = controller.SCHEDULER_EVENT_PRODUCERS[event]
    assert.equal(verdict.kind, 'producer', `${event} carries a producer verdict, not a reason it cannot exist`)
    assert.equal(typeof verdict.owner, 'string')
    assert.ok(verdict.owner.length > 0)

    // The anchor is re-derived here rather than trusted: the file must be production
    // code outside `tests/`, and the named line must carry the event literal in a
    // line of code — a comment quoting the event is not a transition.
    const [path, line] = verdict.at.split(':')
    assert.equal(path.startsWith('packages/'), true, `${event}: ${verdict.at} is production code`)
    const absolute = join(repoRoot, ...path.split('/'))
    const source = readFileSync(absolute, 'utf8').split(/\r?\n/)
    const text = source[Number(line) - 1]
    assert.equal(typeof text, 'string', `${event}: ${verdict.at} is a line of ${path}`)
    assert.equal(text.includes(`'${event}'`), true, `${event}: ${verdict.at} holds the literal`)
    assert.equal(text.trim().startsWith('*'), false, `${event}: ${verdict.at} is code, not documentation`)
    assert.equal(text.trim().startsWith('//'), false, `${event}: ${verdict.at} is code, not a comment`)
  }

  // The events this suite never produces are still unproduced, so the three above
  // are not a re-labelling of the whole catalogue.
  assert.deepEqual(controller.unproducedSchedulerEvents(), [
    'task.created',
    'task.ready',
    'config.changed',
    'workspace.enabled',
  ])
  assert.deepEqual(produced, [
    'dependency.closed',
    'review.requested',
    'review.rejected',
    'agent.idle',
    'agent.failed',
  ])

  process.stdout.write(
    `integration-production inventory: produced=${JSON.stringify(produced)} `
      + `anchors=${JSON.stringify(['review.requested', 'review.rejected', 'dependency.closed']
        .map(event => controller.SCHEDULER_EVENT_PRODUCERS[event].at))}\n`,
  )
})
