/**
 * Step 4 (admission) at the composition root: the ADR020 gate on the work-send path.
 *
 * Acceptance criteria 5 and 6 of
 * `.work/plan-v0.3/evidence/runtime-composition-admission.md` are claims about a
 * **deployed** controller, not about the routing module. "A durable hold means no
 * work is sent" is only honest if the tick really ran, really decided, and the §9
 * saga really wrote nothing — so every claim below is read from a real
 * `createMyWorkApplication` over a throwaway home, its own SQLite file, an
 * injected `FakeClock`, a mounted `taskgraph` adapter and a mounted
 * `model-catalog` adapter. The durable half is read with a raw `SELECT` against
 * that file, because "the saga wrote no row" is not a claim a façade's return
 * value can support.
 *
 * The hold is a **row**, not a flag: it is written through the planner's own
 * executor function (`holdAdmission`, the same code path `Planner.stage` uses) by
 * a setup application that is then stopped — the durable state a controller
 * killed mid-operation leaves behind. It has to exist **before** the application
 * under test activates: activation reads the row, so a hold written after
 * `start()` would not close the gate at all, and a suite that wrote it late would
 * pass while proving nothing.
 *
 * Two traps, named because each of them costs a hunting session:
 *
 * - a tick whose `model-catalog` is not mounted defers every decision with
 *   `route-unavailable`, which from the outside looks exactly like a closed gate.
 *   The fake catalog below is what makes the decision on the open path real;
 * - the `instances` source is overridden through `schedulerStateSources`, which is
 *   what completes the observation — and therefore arms the scheduler — without
 *   an `agentLiveness` port.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('admission-gate')
assertScratchHome()

/**
 * Repository root, derived from this file.
 *
 * This suite imports only the packages it exercises — the controller bundle, the
 * adapter SDK that mounts the graph and the catalog, its deterministic fakes, and
 * the planner whose executor function writes the hold — so a sibling rebuild of
 * an unrelated package cannot turn a gate test red.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The adapter registry and its contract negotiation. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** The planner as built: the suite writes and releases the durable hold with it. */
const planner = await import(pathToFileURL(join(repoRoot, 'packages/planner/lib/index.js')).href)

/** Lease window every application in this suite holds the scope with, in milliseconds. */
const LEASE_MS = 3_000

/** Reading the injected clock starts at; the hold's `heldAt` is this reading. */
const START_MS = 1_000

/** Identity of the durable admission hold, as a staged plan mutation would write it. */
const HOLD_ID = 'hold-op-1'

/** The workspace the hold pauses, and the one every fixture below names. */
const WORKSPACE_ID = 'W-1'

/** The decision's operation key (§7): task, revision read from the graph, agent. */
const OPERATION_ID = 'scheduler-claim:T-1:r1:Neo-1'

/** The attempt the §9 saga creates under that key (`service.ts:488`). */
const ATTEMPT_ID = `attempt-${OPERATION_ID}`

/** Temporary homes this suite created. */
const homes = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`admission-gate: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of homes) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      process.stderr.write(`admission-gate: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh home directory; the live profile is never addressed. */
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-admission-gate-'))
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
 * One raw `SELECT` against the controller's own SQLite file, through its store.
 *
 * Rows come back with a null prototype, so each one is copied into a plain object:
 * the assertions below are about the column **values** the file holds, not about
 * the header object SQLite happens to hand back.
 */
function rawRows(app, sql) {
  return app.store.read(reader => reader.all(sql).map(row => ({ ...row })))
}

/** The rows the gate must not produce while it is closed, and must produce once it opens. */
function sagaRows(app) {
  return {
    intents: rawRows(app, 'SELECT operation_id, state, task_id, attempt_id FROM claim_intent ORDER BY operation_id'),
    attempts: rawRows(app, 'SELECT attempt_id, state, task_id, operation_id FROM attempt ORDER BY attempt_id'),
  }
}

/**
 * Start one controller and take the admission pause of a staged plan mutation, then
 * stop it again.
 *
 * The setup application is deliberately composed **without** adapters and without
 * scheduler sources: an application that cannot read a complete observation is not
 * armed, so its own startup path writes nothing — the home it leaves behind holds a
 * lease row and this hold, and no claim saga rows at all. That is the state the
 * application under test then activates onto.
 * @param clock - the injected clock, whose reading the hold carries.
 * @param instanceId - identity the setup application holds the scope under.
 * @returns the home directory carrying the open hold.
 */
async function homeWithOpenHold(clock, instanceId) {
  const home = tempHome()
  const setup = appAt(home, clock, { instanceId })
  await setup.start()
  setup.store.transaction(tx => planner.holdAdmission(tx, {
    holdId: HOLD_ID,
    workspaceId: WORKSPACE_ID,
    operationId: 'op-1',
    reason: planner.PLAN_MUTATION_HOLD_REASON,
    heldAt: clock.now(),
  }))
  await setup.stop()
  return home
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

/** The worker blueprint of {@link workerRole}: the permissions the tick's §31 gate reads. */
function workerBlueprint() {
  return {
    id: 'backend-developer-default',
    revision: 17,
    roleId: 'backend-developer',
    modelPolicy: MODEL_POLICY,
    reasoning: 'high',
    preset: 'code',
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
    root: 'H:\\Repo\\DSH-MyWork',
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
 * The observation a tick needs to decide exactly one admission.
 *
 * `instances` is the caller-owned source named by the recipe: overriding it is what
 * makes `missingSources()` empty — and therefore arms the scheduler — without an
 * `agentLiveness` port, which is the seam a deployment that cannot answer the
 * liveness question leaves uncomposed.
 */
function gateSources() {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
    agents: { read: () => [workerAgent()] },
    workspaces: { read: () => [workerWorkspace()] },
  }
}

/**
 * The task graph a tick needs: exactly one ready task, and the two writes the §9
 * saga makes on its way to a completed claim.
 *
 * `transition` is the saga's step 4 (`to: 'assigned'`), and it moves the task out
 * of `ready()` — which is why a later tick has nothing left to admit, an
 * observation this suite reads back instead of assuming.
 * @returns the port, plus a reader for the task as the graph currently holds it.
 */
function taskGraphFixture() {
  let task = {
    id: 'T-1',
    workspaceId: WORKSPACE_ID,
    title: 'Task 1',
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
  }
  return {
    task: () => ({ ...task }),
    port: {
      capabilities: async () => ({}),
      ready: async () => (task.state === 'ready' ? [{ id: task.id }] : []),
      blocked: async () => [],
      get: async () => ({ ...task }),
      claim: async () => ({ won: true }),
      transition: async command => (task = { ...task, state: command.to, revision: task.revision + 1 }),
      dependencies: async () => [],
      mutatePlan: async () => ({ applied: false }),
      doctor: async () => [],
    },
  }
}

/**
 * A mounted `taskgraph` and a mounted `model-catalog`, in one registry.
 *
 * The catalog is not decoration. The identity's model policy names
 * `deepseek/flash`, and route availability is decided against the observed
 * provider ids (`core/src/scheduler.ts:176-198`): without the adapter, or with a
 * provider list that does not name `deepseek`, every decision would defer with
 * `route-unavailable` and this suite's gate assertions would hold for the wrong
 * reason.
 * @param graph - the task graph fixture to publish.
 */
function gateAdapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'admission-gate-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'admission-gate-catalog',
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
 * Start one controller with an **open** gate and let its claim reach the saga.
 *
 * The same fixtures as the gate scenario, minus the hold: this is the shape a
 * deployment has when nothing is staged, which is what makes the attempt's own
 * lease window observable. The extra `kick` states the tick rather than relying on
 * the startup one, and cannot start a second saga: the first claim already left
 * the task out of `ready()`, and the key is a function of the decision either way.
 * @param clock - the injected clock both the saga and the assertion read.
 * @param options - `instanceId`, and the `attemptLeaseMs` under test when there is one.
 */
async function routedLeaseApp(clock, options) {
  const home = tempHome()
  const app = appAt(home, clock, {
    adapters: gateAdapters(taskGraphFixture()),
    schedulerStateSources: gateSources(),
    ...options,
  })
  await app.start()
  await app.scheduler.kick({ source: 'reconcile' })
  return app
}

test('a durable hold keeps the gate shut, and releasing it is what lets work through', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await homeWithOpenHold(clock, 'gate-hold-setup')
  const graph = taskGraphFixture()
  const app = appAt(home, clock, {
    instanceId: 'gate-hold',
    adapters: gateAdapters(graph),
    schedulerStateSources: gateSources(),
  })
  await app.start()

  // ---- Criterion 5: the gate is closed, and it is a row that closed it. ----
  assert.equal(app.admitting, false, 'a durable hold is not an open gate')
  assert.notEqual(app.admissionHold, undefined, 'the projection can name the pause')
  assert.equal(app.admissionHold.holdId, HOLD_ID)
  assert.equal(app.admissionHold.workspaceId, WORKSPACE_ID)
  assert.equal(app.admissionHold.operationId, 'op-1')
  assert.equal(app.admissionHold.reason, planner.PLAN_MUTATION_HOLD_REASON)
  assert.equal(app.admissionHold.releasedAt, undefined, 'the pause was open when the controller activated')

  const activated = app.startupTrace.at(-1)
  assert.equal(activated.step, 'admission')
  assert.equal(activated.leaseHeld, true, 'this controller really leads; only admission is paused')
  assert.equal(activated.admitting, false)
  assert.equal(activated.admissionHeld, true)

  // The decision still happens: a closed gate defers work, it does not stop the tick.
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the startup tick ran')
  assert.equal(app.admissions.length, 1, 'the startup tick decided the T-1 admission')
  assert.deepEqual({ ...app.admissionJournal.entries()[0].kick }, { source: 'startup' })
  const startupDecision = app.admissions[0]
  assert.deepEqual(
    {
      kind: startupDecision.kind,
      workspaceId: startupDecision.workspaceId,
      taskId: startupDecision.taskId,
      agentId: startupDecision.agentId,
    },
    { kind: 'worker', workspaceId: WORKSPACE_ID, taskId: 'T-1', agentId: 'Neo-1' },
    'exactly the decision the fixtures make eligible',
  )

  // ...and what became of it: `deferred`/`admission-held`, with nothing minted.
  const startupRoute = app.admissionRouting.entries().at(-1)
  assert.equal(startupRoute.outcome, 'deferred')
  assert.equal(startupRoute.reason, 'admission-held')
  assert.equal(startupRoute.code, undefined, 'a held gate is not a refusal')
  assert.equal(startupRoute.kind, 'worker')
  assert.equal(startupRoute.taskId, 'T-1')
  assert.equal(startupRoute.agentId, 'Neo-1')
  assert.equal(startupRoute.operationId, undefined, 'the gate is read first: no key was even minted')
  assert.equal(startupRoute.attemptId, undefined)

  const heldStats = app.admissionRouting.stats()
  assert.equal(heldStats.deferred, 1)
  assert.equal(heldStats.heldByGate, 1)
  assert.equal(heldStats.routed, 0)
  assert.equal(heldStats.refused, 0)
  assert.equal(heldStats.unrouted, 0)
  assert.deepEqual({ ...heldStats.byCode }, {}, 'no code: the gate is not a failure of the routing')

  // The durable half: a tick that decided, and a saga that wrote nothing at all.
  assert.deepEqual(sagaRows(app).intents, [], 'no claim_intent row while the gate is closed')
  assert.deepEqual(sagaRows(app).attempts, [], 'no attempt row while the gate is closed')

  // A second tick on the same held state: the decision is re-derived, and it is
  // still not work.
  const heldPlan = await app.scheduler.kick({ source: 'reconcile' })
  assert.deepEqual({ ...heldPlan.kick }, { source: 'reconcile' })
  assert.equal(heldPlan.admissions.length, 1, 'the tick decided exactly one admission')
  assert.equal(app.scheduler.snapshot().consecutiveFailures, 0, 'a held gate is not a failed tick')
  assert.equal(app.admissions.length, 2, 'the held decision is recorded too')
  assert.equal(app.admissionRouting.stats().deferred, 2)
  assert.equal(app.admissionRouting.stats().heldByGate, 2)
  assert.deepEqual(sagaRows(app).intents, [])
  assert.deepEqual(sagaRows(app).attempts, [])

  // ---- Criterion 6, first half: the gate refuses to open while the row stands. ----
  await assert.rejects(
    app.resumeAdmission(),
    error => error.code === 'hold-still-open',
    'resuming before the row was released is refused by name',
  )
  assert.equal(app.admitting, false, 'the refused resume left the gate shut')
  assert.equal(app.admissionHold.holdId, HOLD_ID, 'and the row it names is still the same one')
  assert.deepEqual(
    rawRows(app, `SELECT hold_id, released_at FROM admission_hold WHERE hold_id = '${HOLD_ID}'`),
    [{ hold_id: HOLD_ID, released_at: null }],
    'the row is open in the database, which is why the resume was refused',
  )

  // ---- Criterion 6, second half: release the row, then open the gate. ----
  const released = app.store.transaction(tx => planner.releaseAdmission(tx, HOLD_ID, clock.now(), 'admission-gate'))
  assert.equal(released, true, 'the open hold was released')

  const resumed = await app.resumeAdmission()
  assert.equal(resumed.admitting, true)
  assert.equal(app.admitting, true, 'the gate is open')
  assert.equal(app.admissionHold, undefined, 'and the pause is gone from the projection')

  // The next tick: the same decision, now routed, and this time it is work.
  const routedPlan = await app.scheduler.kick({ source: 'reconcile' })
  assert.equal(routedPlan.admissions.length, 1, 'the ready task is still one decision')

  const routedRoute = app.admissionRouting.entries().at(-1)
  assert.equal(routedRoute.outcome, 'routed')
  assert.equal(routedRoute.code, undefined)
  assert.equal(routedRoute.reason, 'claim-accepted')
  assert.equal(routedRoute.operationId, OPERATION_ID, 'the key is the decision, exactly as §7 minted it')
  assert.equal(routedRoute.attemptId, ATTEMPT_ID, 'and the attempt the saga created is named back')

  const routedStats = app.admissionRouting.stats()
  assert.equal(routedStats.routed, 1)
  assert.equal(routedStats.deferred, 2, 'the two held decisions stay recorded as what they were')
  assert.equal(routedStats.heldByGate, 2)

  // The durable half of the open gate, read raw: one saga, one attempt, one key.
  const openRows = sagaRows(app)
  assert.deepEqual(
    openRows.intents,
    [{ operation_id: OPERATION_ID, state: 'completed', task_id: 'T-1', attempt_id: ATTEMPT_ID }],
    'exactly one claim_intent row, under the decision-derived key',
  )
  assert.deepEqual(
    openRows.attempts,
    [{ attempt_id: ATTEMPT_ID, state: 'leased', task_id: 'T-1', operation_id: OPERATION_ID }],
    'exactly one attempt row, named after that operation',
  )

  // The saga's own projection landed on the graph the tick read.
  assert.deepEqual(
    { state: graph.task().state, revision: graph.task().revision },
    { state: 'assigned', revision: 2 },
    'the claim moved the task out of ready',
  )

  // And the work the gate let through is not re-decided: the task is no longer ready.
  const drainedPlan = await app.scheduler.kick({ source: 'reconcile' })
  assert.equal(drainedPlan.admissions.length, 0, 'a routed task left the ready queue')
  assert.deepEqual(sagaRows(app), openRows, 'the durable rows did not move: no second saga')

  process.stdout.write(
    `admission-gate: held=${JSON.stringify(app.admissionRouting.entries().map(entry => [entry.outcome, entry.reason, entry.operationId]))} `
    + `claim_intent=${JSON.stringify(openRows.intents)} attempt=${JSON.stringify(openRows.attempts)}\n`,
  )

  await app.stop()
})

test('the attempt lease window is the configured one, and the design default when no option is given', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)

  /** A window nothing else in the deployment uses, so "the option was read" is observable. */
  const CONFIGURED_LEASE_MS = 123_456

  const configured = await routedLeaseApp(clock, { instanceId: 'gate-lease-configured', attemptLeaseMs: CONFIGURED_LEASE_MS })
  const defaulted = await routedLeaseApp(clock, { instanceId: 'gate-lease-default' })

  // Both applications really routed, so the rows below are the saga's own writes.
  assert.equal(configured.admissionRouting.entries().at(-1).outcome, 'routed')
  assert.equal(defaulted.admissionRouting.entries().at(-1).outcome, 'routed')

  // The default is §10.1's fifteen minutes, and it is read from the bundle rather
  // than restated here: a renamed constant must not be able to hide behind a literal.
  assert.equal(controller.DEFAULT_ATTEMPT_LEASE_MS, 900_000)

  // `claim_intent.lease_ms` is what the saga recorded at step 1 and
  // `attempt.lease_expires_at` is the deadline it minted from the same command —
  // both read raw, because the composition line under test is what fed them.
  const configuredIntent = rawRows(configured, 'SELECT operation_id, lease_ms, state FROM claim_intent')
  const configuredAttempt = rawRows(configured, 'SELECT attempt_id, lease_expires_at, created_at, state FROM attempt')
  assert.deepEqual(
    configuredIntent,
    [{ operation_id: OPERATION_ID, lease_ms: CONFIGURED_LEASE_MS, state: 'completed' }],
    'the saga recorded the configured window on the intent',
  )
  assert.deepEqual(
    configuredAttempt,
    [{
      attempt_id: ATTEMPT_ID,
      lease_expires_at: START_MS + CONFIGURED_LEASE_MS,
      created_at: START_MS,
      state: 'leased',
    }],
    'and minted the attempt deadline from the injected clock plus that window',
  )

  const defaultIntent = rawRows(defaulted, 'SELECT operation_id, lease_ms, state FROM claim_intent')
  const defaultAttempt = rawRows(defaulted, 'SELECT attempt_id, lease_expires_at, created_at, state FROM attempt')
  assert.deepEqual(
    defaultIntent,
    [{ operation_id: OPERATION_ID, lease_ms: controller.DEFAULT_ATTEMPT_LEASE_MS, state: 'completed' }],
    'a deployment that names no window gets the design default, not a missing one',
  )
  assert.deepEqual(
    defaultAttempt,
    [{
      attempt_id: ATTEMPT_ID,
      lease_expires_at: START_MS + controller.DEFAULT_ATTEMPT_LEASE_MS,
      created_at: START_MS,
      state: 'leased',
    }],
    'and the default is what its attempt expires at',
  )

  // The negative control: if the composition ignored the option, these two would
  // agree, and the assertions above would pass for a constant.
  assert.notEqual(
    configuredAttempt[0].lease_expires_at,
    defaultAttempt[0].lease_expires_at,
    'the two deployments must differ, or the option is not wired at all',
  )
  assert.equal(
    defaultAttempt[0].lease_expires_at - configuredAttempt[0].lease_expires_at,
    controller.DEFAULT_ATTEMPT_LEASE_MS - CONFIGURED_LEASE_MS,
    'and they differ by exactly the two windows, not by a coincidence',
  )

  process.stdout.write(
    `admission-gate lease: configured=${JSON.stringify(configuredAttempt)} `
    + `default=${JSON.stringify(defaultAttempt)} intents=${JSON.stringify([configuredIntent, defaultIntent])}\n`,
  )

  await configured.stop()
  await defaulted.stop()
})
