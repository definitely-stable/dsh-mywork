/**
 * The attempt pipeline in the production composition (step 6; architecture §9,
 * §17, §19, §21.7, §22, §35, §36).
 *
 * Step 6's claim is not "the worker can run an attempt" — `worker-flow.test.mjs`
 * proved that against a saga it builds itself. The claim is that a **decision
 * reaching the composition root** really becomes a run: the sink the scheduler
 * was given routes the admission, the §9 saga claims it, the attempt's checkout
 * is prepared, its context frozen, its session started, and the attempt settled —
 * in that order, once, with no model call anywhere.
 *
 * So every assertion below is read from a real `createMyWorkApplication` over a
 * throwaway `DSH_HOME`: its own SQLite file, an injected `FakeClock`, a mounted
 * `taskgraph` and `model-catalog`, and the three seams the pipeline needs
 * (`attemptRun`, `attemptIsolation`, `attemptContext`) injected as recording
 * fakes. Two of the five hops are not ports and are therefore read from the
 * database rather than from a fake — and they are read at the one moment that
 * makes the claim measurable:
 *
 * - **claim** — the fake `worktrees.prepare` calls {@link createAttemptFakes}'s
 *   `observeAttempt` hook *while it runs*, and the attempt row's state at that
 *   instant is recorded with the call. A row that exists before the checkout is
 *   prepared is what "the claim happened first" means; a registration alone could
 *   not tell the two orders apart.
 * - **settle** — the fake `runtime.run` takes the same reading, and the row is
 *   polled to its terminal state afterwards. `leased` when the run was asked for
 *   and `completed` after it answered is the settlement, observed rather than
 *   inferred.
 *
 * Four more traps are named because each one costs a hunting session:
 *
 * - the `reviews`/`instances` projection sources are overridden the way
 *   `admission-gate.test.mjs` overrides them: without `instances` the controller
 *   is never armed, and without a catalog route the decision defers with
 *   `route-unavailable` and the pipeline is never reached for the wrong reason.
 *   `agents` and `workspaces` are **not** overridden — they are declared durably
 *   in `team_agent`/`team_workspace` by a setup application, so the tick's
 *   projection and the launch's preset lookup read one declaration rather than a
 *   fixture's memory;
 * - the graph's observation deliberately **does not move**: the same ready task
 *   with the same revision is read by both ticks, which is what makes a second
 *   `admit` of the *same* decision constructible at all (a graph that answered
 *   `assigned` after the claim would leave the second tick with nothing to decide,
 *   and the dedup would go untested);
 * - the pipeline is observed through the committed tree only: `packages/**` is not
 *   touched by this suite, and nothing here reaches a model, git, or the network.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('worker-production')
assertScratchHome()

/**
 * Repository root, derived from this file.
 *
 * The built controller, the contracts (for `attemptRunId`), the adapter SDK that
 * mounts the graph and the catalog, its deterministic fakes, the planner whose
 * executor function writes the durable admission hold, and the recording port
 * fakes of `./lib/attempt-fakes.mjs` — and nothing else, so a sibling rebuild of
 * an unrelated package cannot turn this suite red.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The contracts as built: the derived run identifier is read from them, not restated. */
const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)

/** The adapter registry and its contract negotiation. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** The planner as built: the suite writes the durable hold with it. */
const planner = await import(pathToFileURL(join(repoRoot, 'packages/planner/lib/index.js')).href)

/** The recording fakes of the attempt pipeline's ports. */
const { createAttemptFakes, FAKE_BASE_SHA } = await import('./lib/attempt-fakes.mjs')

/** Lease window every application in this suite holds the scope with, in milliseconds. */
const LEASE_MS = 3_000

/** Reading the injected clock starts at. */
const START_MS = 1_000

/** The workspace the fixtures declare, and the one every admission names. */
const WORKSPACE_ID = 'W-1'

/** The shared checkout the isolation is configured with; no fake touches it. */
const REPOSITORY = repoRoot

/** The decision's operation key (§7): task, revision read from the graph, agent. */
const OPERATION_ID = 'scheduler-claim:T-1:r1:Neo-1'

/** The attempt the §9 saga creates under that key (`service.ts:488`). */
const ATTEMPT_ID = `attempt-${OPERATION_ID}`

/** Identity of the durable admission hold, as a staged plan mutation would write it. */
const HOLD_ID = 'hold-op-1'

/** Temporary homes this suite created. */
const homes = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`worker-production: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of homes) {
    try {
      // Windows keeps a handle on a freshly written SQLite file for a moment —
      // a scanner, not a left-open store — so the removal is retried rather than
      // reported as a leak. A failure here is a warning: the assertions are done.
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    } catch (error) {
      process.stderr.write(`worker-production: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh home directory; the live profile is never addressed. */
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-worker-production-'))
  homes.push(dir)
  return dir
}

/** An application over one isolated home, tracked so the teardown can stop it. */
function appAt(home, clock, options = {}) {
  const app = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS, ...options })
  started.push(app)
  return app
}

/**
 * The three seams one launch needs, taken from one set of recording fakes.
 * @param fakes - the fakes of {@link createAttemptFakes}.
 */
function pipeline(fakes) {
  return {
    attemptRun: fakes.run,
    attemptIsolation: Object.freeze({
      worktrees: fakes.worktrees,
      repository: REPOSITORY,
      git: fakes.git,
    }),
    attemptContext: fakes.context,
  }
}

/** One raw `SELECT` against the controller's own SQLite file, through its store. */
function rawRows(app, sql, ...params) {
  return app.store.read(reader => reader.all(sql, ...params).map(row => ({ ...row })))
}

/** The saga rows the pipeline must produce exactly once. */
function sagaRows(app) {
  return {
    intents: rawRows(app, 'SELECT operation_id, state, task_id, attempt_id FROM claim_intent ORDER BY operation_id'),
    attempts: rawRows(app, 'SELECT attempt_id, state, task_id, operation_id FROM attempt ORDER BY attempt_id'),
  }
}

/** The worktree rows the saga wrote when the claim pinned the base commit. */
function worktreeRows(app) {
  return rawRows(app, 'SELECT attempt_id, path, branch, base_sha FROM attempt_worktree ORDER BY attempt_id')
}

/** The durable instance bindings, read raw: the row a façade's value cannot support. */
function bindingRows(app) {
  return rawRows(
    app,
    `SELECT session_id, agent_id, workspace_id, attempt_id, resource_state, resource_producer, opened_at, closed_at `
      + `FROM ${controller.INSTANCE_BINDING_TABLE} ORDER BY session_id`,
  )
}

/** The state of the fixture attempt, or `undefined` while no row exists. */
function attemptState(app) {
  if (app.store === undefined) return undefined
  const row = app.store.read(reader =>
    reader.get('SELECT state FROM attempt WHERE attempt_id = ?', ATTEMPT_ID))
  return row === undefined ? undefined : row.state
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** One launch record, as a readable line for an assertion message. */
function show(record) {
  return JSON.stringify(record)
}

/** The model policy of the worker role and of its blueprint; `deepseek` is the mounted provider. */
const MODEL_POLICY = Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] })

/** The worker role of the identity below: its contract is the ceiling for the blueprint. */
function workerRole() {
  return {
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
  }
}

/**
 * The worker blueprint of {@link workerRole}.
 *
 * Its `preset` is deliberately not a plausible deployment default: the run's
 * `scope.agentPreset` must be the blueprint's own value, and a preset a
 * composition could have invented would make that assertion vacuous.
 */
function workerBlueprint() {
  return {
    id: 'backend-developer-default',
    revision: 17,
    roleId: 'backend-developer',
    modelPolicy: MODEL_POLICY,
    reasoning: 'high',
    preset: 'worker-composition-e2e',
    permissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
    skills: [],
    pool: 'workers',
  }
}

/** The durable identity the tick can draw from: one sleeping worker of the role above. */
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
    role: workerRole(),
    blueprint: workerBlueprint(),
  }
}

/** One enabled workspace with room in the worker pool and no budget ceiling. */
function workerWorkspace() {
  return {
    workspaceId: WORKSPACE_ID,
    enabled: true,
    root: REPOSITORY,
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
 * The two projection sources a deployment of this shape has to state itself.
 *
 * `instances` is overridden because this deployment has no `agentLiveness` port:
 * overriding it is what makes `missingSources()` empty — and therefore arms the
 * scheduler — without pretending this root can answer the liveness question.
 * `reviews` is overridden for the same shape rather than for a missing seam: the
 * composed source reads the durable review queue, which is empty here, and the
 * fixture says so instead of leaving the projection one read away from a store
 * that could not answer.
 *
 * `agents` and `workspaces` are deliberately **not** overridden. In a deployment
 * the declared identities and workspaces live in `team_agent`/`team_workspace`,
 * and the composed sources read them from there — one declaration, read by the
 * tick *and* by the launch that resolves the session preset from it. A fixture
 * that answered those two from memory would test the pipeline against a team the
 * deployment never declared.
 */
function workerSources() {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
  }
}

/**
 * The task graph the tick decides against.
 *
 * `ready` and `get` deliberately answer the **same** observation on every call,
 * and `transition` answers the task unchanged: the fixture's subject is the
 * composition's own dedup, and the only way to hand the sink the *same* decision
 * twice is a graph whose observation does not move. A replica that recorded the
 * projection would answer `assigned` after the first claim, the second tick would
 * decide nothing, and "a repeat does not run twice" would be asserted against a
 * tick that never happened.
 * @returns the port, plus a reader for the task as the fixture holds it.
 */
function taskGraphFixture() {
  const task = {
    id: 'T-1',
    workspaceId: WORKSPACE_ID,
    title: 'Task 1',
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
  }
  let transitions = 0
  /** Every transition command, as the graph received it. */
  const commands = []
  return {
    task: () => ({ ...task }),
    transitions: () => transitions,
    commands: () => [...commands],
    port: {
      capabilities: async () => ({}),
      ready: async () => [{ id: task.id }],
      blocked: async () => [],
      get: async () => ({ ...task }),
      claim: async () => ({ won: true }),
      transition: async command => {
        transitions += 1
        commands.push(command)
        return { ...task }
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ applied: false }),
      doctor: async () => [],
    },
  }
}

/**
 * A mounted `taskgraph` and a mounted `model-catalog`, in one registry.
 *
 * The catalog is not decoration: the identity's model policy names
 * `deepseek/flash`, and route availability is decided against the observed
 * provider ids (`core/src/scheduler.ts:176-198`). Without it every decision would
 * defer with `route-unavailable`, and this suite's pipeline assertions would hold
 * for the wrong reason.
 * @param graph - the task graph fixture to publish.
 */
function gateAdapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'worker-production-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'worker-production-catalog',
    contractVersion: adapterSdk.portContractVersion('model-catalog'),
    capabilities: {},
    create: () => ({
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [],
    }),
  })
  return registry
}

/**
 * A home prepared by a setup application that is then stopped.
 *
 * The setup application is composed **without** adapters and without scheduler
 * sources: an application that cannot read a complete observation is not armed,
 * so its own startup path decides and claims nothing. What it leaves behind is
 * the durable state the tests below activate onto:
 *
 * - the declared workspace and identity in `team_workspace`/`team_agent`, in the
 *   exact shape `SchedulerWorkspaceState` and `SchedulerAgent` read, because both
 *   the tick's projection and the launch's preset lookup read the declaration
 *   rather than a fixture's memory;
 * - the ADR020 hold, when one is asked for, because the gate is a row and it has
 *   to exist **before** the application under test activates — a hold written
 *   after `start()` would not have closed anything.
 * @param clock - the injected clock both applications read.
 * @param instanceId - identity the setup application holds the scope under.
 * @param options - `hold` writes the durable admission pause.
 * @returns the home directory carrying the declarations.
 */
async function preparedHome(clock, instanceId, options = {}) {
  const home = tempHome()
  const setup = appAt(home, clock, { instanceId })
  await setup.start()
  const agent = workerAgent()
  const workspace = workerWorkspace()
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
      workspace.enabled ? 1 : 0,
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
    if (options.hold === true) {
      planner.holdAdmission(tx, {
        holdId: HOLD_ID,
        workspaceId: WORKSPACE_ID,
        operationId: 'op-1',
        reason: planner.PLAN_MUTATION_HOLD_REASON,
        heldAt: clock.now(),
      })
    }
  })
  await setup.stop()
  return home
}

/**
 * The fake ports of one scenario, wired to read the attempt row while they run.
 *
 * `observeAttempt` is the hook that makes the order measurable: it is called
 * inside `worktrees.prepare` and inside `runtime.run`, and answers with the
 * attempt's durable state at that instant. The application is read through a
 * thunk because it does not exist yet when its fakes are built.
 *
 * The directory a registration names is deliberately **not** derived from the
 * attempt id (`worktreePathFor` below): with the fixture's default
 * (`join(worktreeRoot, attemptId)`) the durable row the claim writes and a
 * directory re-derived from the id are the same string, so the path pin in the
 * pipeline test could not redden under the `R-81г` regression it exists to catch
 * (design §7.4).
 * @param readApp - thunk answering the application under test.
 * @param home - the home the fake worktree paths live under (never created).
 * @param answers - what the ports answer: `sessionId`, `outcome`, `reason`,
 *   `materializeFailure` (see {@link createAttemptFakes}).
 */
function fakesFor(readApp, home, answers = {}) {
  const worktreeRoot = join(home, 'worktrees')
  /** How many registrations this fixture made; an ordinal, never the attempt id. */
  let ordinal = 0
  return createAttemptFakes({
    observeAttempt: () => attemptState(readApp()),
    worktreeRoot,
    worktreePathFor: () => join(worktreeRoot, `binding-${(ordinal += 1)}`),
    ...answers,
  })
}

/**
 * One attempt through the production composition, with the ports answering
 * whatever the case under test needs them to answer.
 *
 * Every case below differs only in those answers — the wiring, the declared
 * team, the mounted adapters and the wait for the launch record are the same —
 * so they live here. The case then reads what the composition made of them.
 * @param clock - the injected clock.
 * @param name - instance id of both the setup application and the one under test.
 * @param answers - the port answers of this case.
 * @returns the application, its fakes, and the graph fixture it decided against.
 */
async function runOneAttempt(clock, name, answers = {}) {
  const home = await preparedHome(clock, name)
  const graph = taskGraphFixture()
  /** The application under test; the fakes read its row through this binding. */
  let app
  const fakes = fakesFor(() => app, home, answers)
  app = appAt(home, clock, {
    instanceId: name,
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...pipeline(fakes),
  })
  assert.equal(app.attempts.composed, true, 'the case needs the full three-seam pipeline')
  await app.start()
  assert.equal(
    app.admissionRouting.entries().at(-1).outcome,
    'routed',
    'the decision reached the claim, so the pipeline was entered',
  )
  await waitFor(() => app.attempts.entries().length === 1, `the launch record of ${name}`)
  return { app, fakes, graph }
}

test('an in-flight run holds workspace capacity across scheduler ticks and releases it on completion', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'capacity-setup')
  const setup = appAt(home, clock, { instanceId: 'capacity-limits' })
  await setup.start()
  setup.store.transaction(tx => tx.run(
    `UPDATE ${controller.TEAM_WORKSPACE_TABLE} SET limits = ? WHERE workspace_id = ?`,
    JSON.stringify({ maxWorkers: 1 }), WORKSPACE_ID,
  ))
  await setup.stop()
  const tasks = new Map(['T-1', 'T-2'].map(id => [id, {
    id, workspaceId: WORKSPACE_ID, title: id, description: 'Do the work', state: 'ready', revision: 1, dependsOn: [],
  }]))
  const graph = taskGraphFixture()
  graph.port.ready = async () => [...tasks.values()].filter(task => task.state === 'ready').map(task => ({ id: task.id }))
  graph.port.get = async id => ({ ...tasks.get(id) })
  graph.port.transition = async command => {
    const task = tasks.get(command.id)
    task.state = command.to
    task.revision += 1
    return { ...task }
  }
  graph.port.bindAttempt = async command => {
    const task = tasks.get(command.id)
    task.activeAttemptId = command.attemptId
    task.revision += 1
    return { ...task }
  }
  const fakes = createAttemptFakes({ worktreeRoot: join(home, 'worktrees') })
  const runs = []
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  const run = { ...fakes.run, async run(request, meta, options) {
    runs.push(request.attemptId)
    await gate
    return fakes.run.run(request, meta, options)
  } }
  const app = appAt(home, clock, {
    instanceId: 'capacity-running', adapters: gateAdapters(graph),
    agentLiveness: { isLive: () => true, liveSessions: () => ['session-attempt-1'] },
    ...pipeline(fakes), attemptRun: run,
  })
  try {
    await app.start()
    await waitFor(() => runs.length === 1, 'the first run')
    assert.deepEqual(app.instances.read(), [], 'the running session has no completed-run binding yet')
    const blocked = await app.scheduler.reconcile()
    assert.equal(runs.length, 1, 'the second tick must not start a second run')
    assert.equal(blocked.occupancy.activeAttempts, 1)
    assert.equal(blocked.occupancy.llmCalls, 0)
    assert.deepEqual(blocked.deferrals.map(entry => entry.reason), ['workspace-capacity'])
    const meta = { operationId: 'capacity-binding', correlationId: 'capacity-binding' }
    assert.equal(app.instanceBindings.bind({
      sessionId: 'session-attempt-1', attemptId: runs[0], agentId: 'Neo-1', workspaceId: WORKSPACE_ID,
      resource: 'model-active', producer: 'attempt-run', meta,
    }).ok, true)
    const observed = await app.scheduler.reconcile()
    assert.equal(observed.occupancy.activeAttempts, 1, 'a charged binding replaces the reservation')
    assert.equal(observed.occupancy.llmCalls, 1)
    app.instanceBindings.transition({ sessionId: 'session-attempt-1', resource: 'idle', producer: 'instance-lifecycle', meta })
    const idle = await app.scheduler.reconcile()
    assert.equal(idle.occupancy.activeAttempts, 1, 'an idle binding does not erase the executing launch reservation')
    app.store.transaction(tx => tx.run(`DELETE FROM ${controller.TEAM_AGENT_TABLE} WHERE agent_id = ?`, 'Neo-1'))
    await assert.rejects(app.scheduler.reconcile(), /no declared identity|no declared identity declares/)
    const agent = workerAgent()
    app.store.transaction(tx => tx.run(
      `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
      agent.identity.id, JSON.stringify(agent.identity), JSON.stringify(agent.role), JSON.stringify(agent.blueprint),
    ))
    finish()
    await waitFor(() => app.attempts.entries().length === 1, 'the first settlement')
    const next = await app.scheduler.reconcile()
    await waitFor(() => runs.length === 2, 'the next run after capacity was released')
    assert.equal(next.occupancy.activeAttempts, 0)
  } finally {
    finish()
    await app.stop()
  }
})

test('reject continuation charges the registered worker role before admitting its successor', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'continuation-capacity-setup')
  const graph = taskGraphFixture()
  let ready = false
  let occupied = true
  graph.port.ready = async () => ready ? [{ id: 'T-1' }] : []
  const fakes = createAttemptFakes({ worktreeRoot: join(home, 'worktrees') })
  const app = appAt(home, clock, {
    instanceId: 'continuation-capacity', adapters: gateAdapters(graph), ...pipeline(fakes),
    schedulerStateSources: {
      ...workerSources(),
      instances: { read: () => occupied ? [{
        instanceId: 'busy-backend', agentId: 'Neo-1', pool: 'workers', roleId: 'backend-developer',
        workspaceId: WORKSPACE_ID, resource: 'waiting-external',
      }] : [] },
    },
  })
  try {
    await app.start()
    const owner = workerAgent()
    const other = structuredClone(owner)
    Object.assign(other.identity, { id: 'Alpha', name: 'Alpha', roleId: 'other-role', blueprintId: 'other-blueprint' })
    other.role.id = 'other-role'
    Object.assign(other.blueprint, { id: 'other-blueprint', roleId: 'other-role' })
    app.store.transaction(tx => {
      tx.run(
        `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
        other.identity.id, JSON.stringify(other.identity), JSON.stringify(other.role), JSON.stringify(other.blueprint),
      )
      tx.run(`UPDATE ${controller.TEAM_WORKSPACE_TABLE} SET roles = ? WHERE workspace_id = ?`,
        JSON.stringify({ 'backend-developer': { maxActive: 1 } }), WORKSPACE_ID)
      tx.run(`INSERT INTO attempt
        (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
         lease_expires_at, operation_id, created_at, settled_at)
        VALUES (?, ?, ?, ?, 'created', 1, 1, ?, ?, ?, ?, NULL)`,
        'reject-successor', 'T-1', WORKSPACE_ID, owner.identity.id, app.lease.heldEpoch,
        START_MS + 60_000, 'review-reject:R-capacity', START_MS)
    })
    ready = true
    const blocked = await app.scheduler.reconcile()
    assert.equal(blocked.admissions.length, 0, 'another role cannot lend its capacity to the registered worker')
    assert.deepEqual(blocked.deferrals.map(entry => entry.reason), ['role-capacity'])
    occupied = false
    app.store.transaction(tx => tx.run(`DELETE FROM ${controller.TEAM_AGENT_TABLE} WHERE agent_id = ?`, owner.identity.id))
    const missing = await app.scheduler.reconcile()
    assert.equal(missing.admissions.length, 0, 'an unavailable owner cannot be replaced by another identity')
    assert.deepEqual(missing.deferrals.map(entry => entry.reason), ['no-agent'])
    app.store.transaction(tx => tx.run(
      `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
      owner.identity.id, JSON.stringify(owner.identity), JSON.stringify(owner.role), JSON.stringify(owner.blueprint),
    ))
    const admitted = await app.scheduler.reconcile()
    assert.deepEqual(admitted.admissions.map(entry => entry.agentId), [owner.identity.id])
    assert.equal(admitted.occupancy.activeAttempts, 0, 'an unlaunched successor does not reserve itself')
  } finally {
    await app.stop()
  }
})

test('one decision runs one attempt through claim → prepare → materialize → run → settle', async () => {
  assertScratchHome()
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'worker-e2e-main')
  const graph = taskGraphFixture()

  /** The application under test; the fakes read its row through this binding. */
  let app
  const fakes = fakesFor(() => app, home)
  app = appAt(home, clock, {
    instanceId: 'worker-e2e-main',
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...pipeline(fakes),
  })

  // ---- Composition: every seam the launch needs is present, and named. ----
  assert.notEqual(app.attempts, undefined, 'the composition publishes the launch surface')
  assert.equal(app.attempts.composed, true, 'run, isolation and context are all composed')
  assert.deepEqual(app.attempts.missing, [], 'nothing is missing from the pipeline')
  assert.deepEqual(app.attempts.entries(), [], 'composition alone launches nothing')

  await app.start()

  // ---- The tick decided against the *declared* team, not against a fixture. ----
  //
  // The projection and the launch both resolve the identity from this table, so
  // the declaration the setup application wrote is read back through the same
  // store the composition reads it through — a fixture whose declaration was
  // unreadable would make every assertion below about a team nobody declared.
  assert.deepEqual(
    controller.createTeamStateStore(app.store).agents().map(agent => [
      agent.identity.id,
      agent.blueprint.id,
      agent.blueprint.preset,
    ]),
    [['Neo-1', 'backend-developer-default', workerBlueprint().preset]],
    'the durable identity declaration is readable, with the blueprint preset the run is scoped by',
  )

  // ---- The startup tick really decided, and really routed the decision. ----
  assert.equal(app.admitting, true)
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the startup tick ran')
  assert.equal(app.admissions.length, 1, 'the startup tick decided the T-1 admission')
  const routed = app.admissionRouting.entries().at(-1)
  assert.equal(routed.outcome, 'routed')
  assert.equal(routed.operationId, OPERATION_ID)
  assert.equal(routed.attemptId, ATTEMPT_ID, 'the claim named the attempt back to the router')

  // The launch is tracked work, not part of the tick: wait for its record, which
  // is written only after the worker settled the attempt, and read both. A launch
  // that refused is named here rather than timing out as an unsettled row.
  await waitFor(() => app.attempts.entries().length === 1, 'the launch record')
  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'launched', `the launch ran the attempt: ${show(launched)}`)
  assert.equal(launched.event, 'agent.idle', 'a completed run is the §16.2 idle transition')
  await waitFor(() => attemptState(app) === 'completed', 'the attempt to settle as completed')

  // ---- Criterion 1: the order, with claim and settle read from the row. ----
  //
  // `claim` and `settle` are not port calls. The attempt row existed — `leased` —
  // when `prepare` and when `run` were called, and it is `completed` now: that is
  // the claim before the checkout and the settlement after the run.
  const portCalls = fakes.names()
  assert.deepEqual(
    portCalls,
    [
      // the saga pins the base commit of the shared checkout, then cuts the
      // attempt's own checkout inside the claim (§19);
      'git.resolveHead',
      'worktrees.prepare',
      // and the worker asks for nothing: `R-81г` makes it adopt the durable
      // binding the claim just wrote, so the port that names a directory from the
      // attempt id is never asked for a second one;
      'context.materialize',
      'runtime.run',
    ],
    'the ports were called in exactly this order, and only these were called',
  )
  assert.deepEqual(
    ['claim', ...portCalls, 'settle'],
    [
      'claim',
      'git.resolveHead',
      'worktrees.prepare',
      'context.materialize',
      'runtime.run',
      'settle',
    ],
    "the criterion's sequence: claim → prepare → materialize → run → settle",
  )

  // `R-81г`: exactly one checkout is cut, and it is the claim's. The worker asks
  // neither `prepare` — which would name a second directory derived from the attempt
  // id — nor `resolve`, which answers from the in-process registry a restart does
  // not have; its registration comes from the `attempt_worktree` row, which is why
  // the run below lands in the directory that row names.
  const prepares = fakes.journal.filter(entry => entry.call === 'worktrees.prepare')
  assert.equal(prepares.length, 1, 'one attempt, one checkout: the worker cut none')
  assert.equal(prepares[0].attemptRow, 'leased', 'the claim wrote the attempt row before the checkout')
  assert.equal(fakes.count('worktrees.resolve'), 0, 'the worker adopts the durable row, not the registry')
  const ranCall = fakes.journal.find(entry => entry.call === 'runtime.run')
  assert.equal(ranCall.attemptRow, 'leased', 'the attempt was live when the run was asked for')
  assert.equal(attemptState(app), 'completed', 'and terminal once it answered: the worker settled it')

  // ---- Criterion 2: the run is the attempt's own run, in its worktree, scoped. ----
  assert.equal(fakes.runRequests.length, 1, 'exactly one run was started')
  const request = fakes.runRequests[0]
  assert.equal(request.attemptId, ATTEMPT_ID)
  assert.equal(request.runId, contracts.attemptRunId(ATTEMPT_ID), 'the run id is the derived one')
  assert.equal(request.runId, `${contracts.ATTEMPT_RUN_ID_PREFIX}${ATTEMPT_ID}`)
  const registration = fakes.registrations.get(ATTEMPT_ID)
  assert.notEqual(registration, undefined, 'the fake prepared exactly one worktree for the attempt')

  // ---- Criterion 2, the durable half: the run happens where the row says. ----
  //
  // The pin is the row `attempt_worktree`, never `registration.path`: the
  // registration is a value this fixture produced, so comparing the run request
  // with it asserts nothing about the composition. And the row is only an
  // independent target because the fixture names the directory so that it is NOT
  // derivable from the attempt id — with `join(worktreeRoot, attemptId)` a
  // re-derived directory and the row are the same string, which is the
  // tautology the falsifier measured (design §7.4). The guard below keeps that
  // premise from being lost silently.
  const durableWorktrees = worktreeRows(app)
  assert.equal(durableWorktrees.length, 1, 'the claim wrote exactly one binding')
  const durablePath = durableWorktrees[0].path
  assert.notEqual(
    basename(durablePath),
    ATTEMPT_ID,
    'the fixture must not name the durable directory after the attempt id, or the pin below is vacuous',
  )
  assert.equal(registration.path, durablePath, 'the claim pinned the checkout the port prepared')
  assert.equal(
    request.worktree.path,
    durablePath,
    'the session runs in the directory the durable binding names, not one derived from the attempt id',
  )
  assert.equal(request.worktree.baseSha, FAKE_BASE_SHA)
  assert.equal(request.scope.agentPreset, workerBlueprint().preset, 'the blueprint\'s own preset')
  assert.equal(
    request.prompt.startsWith('Task 1\nDo the work'),
    true,
    `the task text reached the prompt: ${JSON.stringify(request.prompt)}`,
  )

  // The context fabric was asked for the same attempt's checkout, and the frozen
  // revisions travel with the request rather than being invented at the seam.
  assert.equal(fakes.materializeRequests.length, 1)
  const materialized = fakes.materializeRequests[0]
  assert.equal(materialized.attemptId, ATTEMPT_ID)
  assert.equal(materialized.taskId, 'T-1')
  assert.equal(materialized.workspaceId, WORKSPACE_ID)
  assert.equal(
    materialized.worktreePath,
    durablePath,
    'the context is materialized in the directory the durable binding names too',
  )
  assert.deepEqual({ ...materialized.frozen }, { ...fakes.runRequests[0].frozen })

  // The durable half: one claim, one attempt, one checkout, settled as completed.
  const rows = sagaRows(app)
  assert.deepEqual(
    rows.intents,
    [{ operation_id: OPERATION_ID, state: 'completed', task_id: 'T-1', attempt_id: ATTEMPT_ID }],
    'exactly one claim intent, under the decision-derived key',
  )
  assert.deepEqual(
    rows.attempts,
    [{ attempt_id: ATTEMPT_ID, state: 'completed', task_id: 'T-1', operation_id: OPERATION_ID }],
    'exactly one attempt, settled by the run',
  )
  assert.deepEqual(
    durableWorktrees,
    [{
      attempt_id: ATTEMPT_ID,
      path: registration.path,
      branch: registration.branch,
      base_sha: FAKE_BASE_SHA,
    }],
    'the claim pinned the checkout it prepared',
  )

  const stats = app.attempts.stats()
  assert.equal(stats.launched, 1)
  assert.equal(stats.refused, 0, `no launch was refused: ${JSON.stringify(stats.byCode)}`)
  assert.equal(stats.failed, 0)
  assert.equal(stats.deferred, 0)

  // ---- Criterion 4: the completed run's session is bound as an idle instance. ----
  const bindings = bindingRows(app)
  assert.deepEqual(
    bindings,
    [{
      session_id: 'session-attempt-1',
      agent_id: 'Neo-1',
      workspace_id: WORKSPACE_ID,
      attempt_id: ATTEMPT_ID,
      resource_state: 'idle',
      resource_producer: 'instance-lifecycle',
      opened_at: START_MS,
      closed_at: null,
    }],
    'the session the run reported is recorded as the idle instance it holds (§15)',
  )
  assert.match(launched.reason, /idle instance/, 'and the record says so')

  // ---- Criterion 1, second half: the same decision admitted again runs nothing. ----
  const before = { rows: sagaRows(app), portCalls: fakes.names() }
  const repeat = await app.scheduler.kick({ source: 'reconcile' })
  assert.equal(repeat.admissions.length, 1, 'the fixture re-derives the same decision, so it is admitted again')
  const rerouted = app.admissionRouting.entries().at(-1)
  assert.equal(rerouted.outcome, 'routed', 'the saga answers the second call with what it recorded')
  assert.equal(rerouted.attemptId, ATTEMPT_ID, 'and with the attempt the first call created')
  await waitFor(() => app.attempts.entries().length === 2, 'the second launch record')

  const reused = app.attempts.entries().at(-1)
  assert.equal(reused.outcome, 'reused', `the repeat touched no port: ${show(reused)}`)
  assert.equal(reused.code, 'ATTEMPT_TERMINAL')
  assert.equal(reused.attemptId, ATTEMPT_ID)

  assert.equal(fakes.count('runtime.run'), 1, 'the model-facing port was called exactly once')
  assert.deepEqual(fakes.names(), before.portCalls, 'and no port was touched by the repeat')
  assert.deepEqual(sagaRows(app), before.rows, 'the durable rows did not move: no second attempt')
  assert.equal(app.attempts.stats().launched, 1)
  assert.equal(app.attempts.stats().reused, 1)

  process.stdout.write(
    `worker-production: order=${JSON.stringify(['claim', ...before.portCalls, 'settle'])} `
      + `runId=${request.runId} preset=${request.scope.agentPreset} `
      + `binding=${JSON.stringify(bindings)} repeat=${reused.outcome}/${reused.code}\n`,
  )

  await app.stop()
})

test('a run that fails is launched as the failure transition and settles the attempt as failed', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const RUN_REASON = 'the model refused the prompt'
  const { app, fakes } = await runOneAttempt(clock, 'worker-e2e-run-failed', {
    outcome: 'failed',
    reason: RUN_REASON,
  })

  // The launch did not refuse anything: it ran the attempt, and the *run* failed.
  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'launched', `the launch ran the attempt: ${show(launched)}`)
  assert.equal(launched.code, undefined, 'the launch itself refused nothing')
  assert.equal(launched.event, 'agent.failed', 'a failed run is the §16.2 failure transition')
  assert.equal(
    launched.reason.includes(RUN_REASON),
    true,
    `the run's own reason travels into the record: ${launched.reason}`,
  )

  await waitFor(() => attemptState(app) === 'failed', 'the attempt to settle as failed')
  assert.deepEqual(
    sagaRows(app).attempts,
    [{ attempt_id: ATTEMPT_ID, state: 'failed', task_id: 'T-1', operation_id: OPERATION_ID }],
    'the worker settled the attempt as failed, once',
  )
  // §15: a failed run is not a mounted, waiting session — so nothing is bound as
  // an idle instance, and the record above does not claim one.
  assert.deepEqual(bindingRows(app), [], 'a failed run binds no instance')
  assert.equal(fakes.count('runtime.run'), 1)
  assert.equal(app.attempts.stats().launched, 1)
  assert.equal(app.attempts.stats().failed, 0, 'the launch did not fail; the run did')

  process.stdout.write(
    `worker-production failed-run: event=${String(launched.event)} state=${String(attemptState(app))} `
      + `binding=${bindingRows(app).length} reason=${JSON.stringify(launched.reason)}\n`,
  )

  await app.stop()
})

test('a run whose end is unknown is not settled: the attempt stays live and the task is escalated', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const RUN_REASON = 'the owner reported no turn end'
  const { app, fakes, graph } = await runOneAttempt(clock, 'worker-e2e-run-unknown', {
    report: 'state-unknown',
    reason: RUN_REASON,
  })

  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'failed', `the launch reports the unknown end: ${show(launched)}`)
  assert.equal(launched.code, controller.ATTEMPT_LAUNCH_END_UNKNOWN_CODE)
  assert.equal(launched.event, undefined, 'no §16.2 transition happened: nothing was settled')
  assert.equal(launched.artifactRefs, undefined, 'nothing settled, so no reference reaches the review path')
  assert.equal(launched.reason.includes(RUN_REASON), true, launched.reason)
  assert.match(launched.reason, /moved to needs-attention/)

  // T05-B: a live turn may still hold the slot, so the attempt is neither failed
  // nor released; it stays as the claim left it, under its lease.
  assert.equal(contracts.ATTEMPT_TERMINAL_STATES.includes(attemptState(app)), false, `state ${attemptState(app)}`)
  assert.deepEqual(
    rawRows(app, "SELECT artifact_id FROM artifacts WHERE kind = 'worker-report' AND attempt_id = ?", ATTEMPT_ID),
    [],
    'no report is written for an end nobody observed',
  )
  assert.deepEqual(bindingRows(app), [], 'no instance is bound')
  const escalation = graph.commands().find(command => command.to === 'needs-attention')
  assert.notEqual(escalation, undefined, 'the task was escalated')
  assert.equal(escalation.meta.reason, 'attempt-end-unknown')
  assert.equal(escalation.meta.attemptId, ATTEMPT_ID)
  assert.equal(contracts.NEEDS_ATTENTION_REASONS.includes(escalation.meta.reason), true)
  assert.equal(fakes.count('runtime.run'), 1)
  assert.equal(app.attempts.stats().byCode[controller.ATTEMPT_LAUNCH_END_UNKNOWN_CODE], 1)

  await app.stop()
})

test('a completed run that reported no session declares no idle transition', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const { app, fakes } = await runOneAttempt(clock, 'worker-e2e-no-session', { sessionId: null })

  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'launched', `the attempt ran and completed: ${show(launched)}`)
  // `agent.idle` names the binding transition. No session was reported, so no
  // binding happened, so the record must not claim the transition at all — not
  // even as a key holding `undefined`.
  assert.equal(launched.event, undefined, 'no session was bound, so no idle transition is declared')
  assert.equal('event' in launched, false, 'the record does not name a transition it did not produce')
  assert.equal(
    launched.reason.includes('no session'),
    true,
    `and it says why: ${launched.reason}`,
  )

  await waitFor(() => attemptState(app) === 'completed', 'the attempt to settle as completed')
  assert.deepEqual(bindingRows(app), [], 'a run without a session binds nothing')
  assert.equal(fakes.count('runtime.run'), 1)
  assert.equal(app.attempts.stats().launched, 1)

  process.stdout.write(
    `worker-production no-session: event=${'event' in launched ? String(launched.event) : '<absent>'} `
      + `state=${String(attemptState(app))} binding=${bindingRows(app).length}\n`,
  )

  await app.stop()
})

test('a context fabric that refuses settles the attempt as failed and names the failure transition', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const REFUSAL = 'the fabric could not select a snapshot for the attempt'
  const { app, fakes } = await runOneAttempt(clock, 'worker-e2e-context-refused', {
    materializeFailure: { code: 'ADAPTER_UNAVAILABLE', message: REFUSAL },
  })

  // The worker refuses the attempt *after* settling it (`refuse` → `settle`), so
  // the launch reports a failure whose transition really happened: the row is
  // terminal, which is exactly the condition the record's event is read against.
  const launched = app.attempts.entries().at(-1)
  assert.equal(launched.outcome, 'failed', `the worker refused the attempt: ${show(launched)}`)
  assert.equal(launched.code, 'ADAPTER_UNAVAILABLE', 'the refusal is carried by its own code')
  assert.equal(launched.event, 'agent.failed', 'the refusal settled the row, so the transition happened')
  assert.equal(launched.reason.includes(REFUSAL), true, `the refusal travels: ${launched.reason}`)

  await waitFor(() => attemptState(app) === 'failed', 'the attempt to settle as failed')
  assert.deepEqual(
    sagaRows(app).attempts,
    [{ attempt_id: ATTEMPT_ID, state: 'failed', task_id: 'T-1', operation_id: OPERATION_ID }],
    'the refusal settled the attempt rather than leaving it live',
  )
  assert.equal(fakes.count('context.materialize'), 1, 'the fabric was asked for a snapshot')
  assert.equal(fakes.count('runtime.run'), 0, 'and no session was started after it refused')
  assert.deepEqual(bindingRows(app), [], 'no session was bound')
  assert.equal(app.attempts.stats().failed, 1, 'the launch is counted as what it was')
  assert.equal(app.attempts.stats().launched, 0)

  process.stdout.write(
    `worker-production context-refused: code=${String(launched.code)} event=${String(launched.event)} `
      + `state=${String(attemptState(app))} runs=${fakes.count('runtime.run')}\n`,
  )

  await app.stop()
})

test('a workspace rooted outside the isolated repository is not claimed', async () => {
  assertScratchHome()
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'worker-e2e-foreign-root')
  const graph = taskGraphFixture()

  let app
  const fakes = fakesFor(() => app, home)
  const seams = pipeline(fakes)
  // The deployment cuts worktrees from another checkout than the one the
  // workspace declares: an attempt would work, pass its gates and land there.
  const elsewhere = join(home, 'another-checkout')
  app = appAt(home, clock, {
    instanceId: 'worker-e2e-foreign-root',
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...seams,
    attemptIsolation: Object.freeze({ ...seams.attemptIsolation, repository: elsewhere }),
  })
  assert.equal(app.attempts.composed, true, 'every seam is present; the root is what disagrees')

  await app.start()

  assert.equal(app.schedulerArming.snapshot().armed, true)
  assert.equal(app.admissions.length, 1, 'the tick decided the admission')
  const refused = app.attempts.entries().at(-1)
  assert.equal(refused?.outcome, 'refused')
  assert.equal(refused?.code, 'WORKSPACE_OUTSIDE_REPOSITORY')
  assert.deepEqual(app.admissionRouting.entries(), [], 'the decision never reached the claim')
  assert.deepEqual(sagaRows(app), { intents: [], attempts: [] }, 'no claim and no attempt were written')
  assert.deepEqual(fakes.names(), [], 'no port of the pipeline was reached')

  await app.stop()
})

test('a closed gate performs no port call and writes no attempt row', async () => {
  assertScratchHome()
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'worker-e2e-held', { hold: true })
  const graph = taskGraphFixture()

  let app
  const fakes = fakesFor(() => app, home)
  app = appAt(home, clock, {
    instanceId: 'worker-e2e-held',
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...pipeline(fakes),
  })
  assert.equal(app.attempts.composed, true, 'the pipeline is composed; the gate is what is shut')

  await app.start()

  assert.equal(app.admitting, false, 'a durable hold is not an open gate')
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the tick still ran: a held gate defers work, it does not stop it')
  assert.equal(app.admissions.length, 1, 'and it still decided the admission')
  const held = app.admissionRouting.entries().at(-1)
  assert.equal(held.outcome, 'deferred')
  assert.equal(held.reason, 'admission-held')
  assert.equal(held.attemptId, undefined, 'no attempt was ever named')

  // The claim never happened, so no port of the pipeline was reached at all.
  assert.deepEqual(fakes.names(), [], 'a closed gate touches no port')
  assert.deepEqual(app.attempts.entries(), [], 'and the launch is never called')
  assert.equal(app.attempts.stats().launched, 0)
  assert.equal(app.attempts.stats().deferred, 0, 'the sink never reached the launch: this is routing\'s deferral')
  assert.deepEqual(sagaRows(app), { intents: [], attempts: [] }, 'and the saga wrote nothing')
  assert.deepEqual(worktreeRows(app), [], 'no checkout row either')
  assert.deepEqual(bindingRows(app), [], 'and no session was bound')
  assert.equal(graph.transitions(), 0, 'the graph was not asked to project a claim')

  process.stdout.write(
    `worker-production held: routing=${held.outcome}/${held.reason} ports=${fakes.names().length} rows=0\n`,
  )

  await app.stop()
})

test('a composed controller that never started runs nothing and opens nothing', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'worker-e2e-passive')

  let app
  const fakes = fakesFor(() => app, home)
  // No adapters and no projection sources: this application is never activated, so
  // it has no graph to decide against and no store to write to.
  app = appAt(home, clock, { instanceId: 'worker-e2e-passive', ...pipeline(fakes) })

  assert.equal(app.attempts.composed, true, 'the seams are composed before any activation')
  assert.deepEqual(app.attempts.missing, [])
  assert.equal(app.admitting, false, 'a passive controller does not admit work')
  assert.equal(app.scheduler, undefined, 'and has no scheduler to decide with')
  assert.equal(app.store, undefined, 'and no store was opened')

  assert.deepEqual(fakes.names(), [], 'no port call before activation')
  assert.deepEqual(app.attempts.entries(), [], 'no launch record either')
  const stats = app.attempts.stats()
  assert.deepEqual(
    { launched: stats.launched, reused: stats.reused, deferred: stats.deferred, refused: stats.refused, failed: stats.failed },
    { launched: 0, reused: 0, deferred: 0, refused: 0, failed: 0 },
    'every counter is a count of launches, and none happened',
  )

  process.stdout.write('worker-production passive: ports=0 rows=0 launched=0\n')

  await app.stop()
})

test('a partly composed pipeline is not armed, claims nothing, and names the missing seam', async () => {
  assertScratchHome()
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'worker-e2e-partial')
  const graph = taskGraphFixture()

  let app
  const fakes = fakesFor(() => app, home)
  const { attemptContext, ...partial } = pipeline(fakes)
  assert.notEqual(attemptContext, undefined, 'the context fake exists; this deployment just does not mount it')
  app = appAt(home, clock, {
    instanceId: 'worker-e2e-partial',
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...partial,
  })

  // The negative control the green test needs: the composition *can* be composed
  // with two of the three seams, and then it must not run an attempt — otherwise
  // a `runtime.run` observed in the main test could have come from something
  // other than the three-seam pipeline.
  assert.equal(app.attempts.composed, false)
  assert.deepEqual(app.attempts.missing, ['context'], 'the absent seam is named, not silently defaulted')

  await app.start()

  // The observation is complete, so the only reason left not to arm is the
  // partial launch: a timer here would claim work that nothing starts.
  const arming = app.schedulerArming.snapshot()
  assert.deepEqual([...arming.missingSources], [], 'the fixture observation is complete; the seams are the reason')
  assert.equal(arming.armed, false)
  assert.equal(arming.reason, 'missing-seams')
  assert.deepEqual([...arming.missingSeams], ['context'])
  assert.match(arming.detail, /context/, 'the detail names the missing seam')
  assert.equal(app.scheduler.snapshot().ticks, 0, 'not even the startup tick ran')
  assert.equal(app.scheduler.snapshot().running, false, 'and the timer was never armed')

  // A tick run by hand decides the same task and still claims nothing. The
  // arming observed no catalog for a timer it refused, so the caller does.
  await app.catalog.refresh()
  await app.scheduler.kick({ source: 'event', event: 'task.ready' })
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the manual tick really ran')
  assert.equal(app.admissions.length, 1, 'and it decided the admission')
  assert.deepEqual(app.admissionRouting.entries(), [], 'the decision never reached the routing')
  assert.deepEqual(sagaRows(app), { intents: [], attempts: [] }, 'no claim and no attempt were written')
  assert.deepEqual(worktreeRows(app), [], 'no checkout row either')
  assert.deepEqual(fakes.names(), [], 'no port of the pipeline was reached')
  assert.equal(graph.transitions(), 0, 'the graph was not asked to project a claim')

  process.stdout.write(
    `worker-production partial: missing=${JSON.stringify(app.attempts.missing)} `
      + `reason=${arming.reason} rows=0 ports=${fakes.names().length}
`,
  )

  await app.stop()
})
