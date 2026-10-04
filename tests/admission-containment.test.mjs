/**
 * Step 4 (admission) at the composition root: containment when the claim path
 * refuses forever (§8; acceptance criteria 7, 8 and 9 of
 * `.work/plan-v0.3/evidence/runtime-composition-admission.md`).
 *
 * **The point is the tick's health, not the refusal.** §8 asks what happens when a
 * decision is refused again and again, and the answer has to hold on the deployed
 * path, because a refusal the tick cannot absorb is a refusal that eventually
 * stops the scheduler: `runTick` (`packages/scheduler/src/service.ts:410-429`)
 * counts a thrown sink as a failed tick, rethrows, and **never sends the rest of
 * that plan** — and the runtime retires its own timer at the consecutive-failure
 * limit. So a refused decision must not stop every other decision, and the timer
 * must keep running. Every scenario below therefore asserts two things at once:
 * what the routing recorded, and that the tick was not harmed by it.
 *
 * Each claim is read from a real `createMyWorkApplication` over a throwaway home,
 * its own SQLite file, an injected `FakeClock`, a mounted `taskgraph` and
 * `model-catalog` adapter, and a raw `SELECT` against that file: "exactly one saga
 * row" is not a claim a façade's return value can support.
 *
 * The graph is broken on purpose in the three ways a deployment can break it:
 *
 * - **a lost race** — `claim` answers `{won:false}`, an ordinary outcome two
 *   workers produce when they reach one ready task (§9). The saga abandons the
 *   intent (`claim-lost`) and answers the repeat with what it recorded, so the
 *   graph is claimed once per decision and never again;
 * - **a broken claim** — `claim` throws a plain (non-refusal) error. The saga
 *   rethrows it with its intent still open, which is the "permanent refusal" the
 *   design's criterion 9 describes: every later tick refuses the same key as
 *   `claim-unfinished`, so the refusal counter really does equal the number of
 *   decisions;
 * - **an unreachable graph** — `get` answers the readiness read and refuses the
 *   router's revision read, the adapter going away between the readiness query and
 *   the routing read (the window design §14.2 names). The saga is never reached,
 *   so nothing at all is written.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('admission-containment')
assertScratchHome()

/**
 * Repository root, derived from this file.
 *
 * This suite imports only the packages it exercises — the controller bundle and
 * the adapter SDK that mounts the graph and the catalog — so a sibling rebuild of
 * an unrelated package cannot turn a containment test red.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The adapter registry and its contract negotiation. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** Lease window every application in this suite holds the scope with, in milliseconds. */
const LEASE_MS = 3_000

/** Reading the injected clock starts at; no timer in this suite ever advances it. */
const START_MS = 1_000

/** Ticks every scenario runs: the startup tick plus three manual ones. */
const TICKS = 4

/** The ready tasks every scenario works on: two, so "the plan still went out" is observable. */
const TASK_IDS = Object.freeze(['T-1', 'T-2'])

/** The sleeping identities the tick may draw from: one per ready task. */
const AGENT_IDS = Object.freeze(['Neo-1', 'Neo-2'])

/** The workspace every fixture names. */
const WORKSPACE_ID = 'W-1'

/** Every operation key this suite may see (§7): task `r1`, one of the two agents. */
const OPERATION_PATTERN = /^scheduler-claim:T-[12]:r1:Neo-[12]$/

/** Temporary homes this suite created. */
const homes = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

/** Identity counter, so two applications never share one. */
let instances = 0

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`admission-containment: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of homes) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      process.stderr.write(`admission-containment: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh home directory; the live profile is never addressed. */
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-admission-containment-'))
  homes.push(dir)
  return dir
}

/** An application over one isolated home, tracked so the teardown can stop it. */
function appAt(home, clock, options = {}) {
  instances += 1
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    leaseMs: LEASE_MS,
    instanceId: `containment-${instances}`,
    ...options,
  })
  started.push(app)
  return app
}

/** One raw `SELECT` against the controller's own SQLite file, through its store. */
function rawRows(app, sql) {
  return app.store.read(reader => reader.all(sql))
}

/** One manual tick; the clock never moves, so no timer decides anything here. */
function tick(app) {
  return app.scheduler.kick({ source: 'reconcile' })
}

/** Interval the scheduler's default policy sleeps between two safety ticks. */
const RECONCILE_INTERVAL_MS = 60_000

/**
 * Let the runtime's queued callbacks run until the state a scenario expects is
 * observable, so a timing assumption fails here by name instead of silently
 * reading a snapshot that has not moved yet.
 * @param predicate - what must become true.
 * @param what - what is being waited for, for the failure message.
 */
async function waitForState(predicate, what) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`admission-containment: ${what} never happened`)
}

/** The model policy of the worker role and of its blueprint; `deepseek` is the mounted provider. */
const MODEL_POLICY = Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] })

/** The worker role of the identities below: its contract is the ceiling for the blueprint. */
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

/**
 * One durable identity the tick can draw from: a sleeping worker of the role above.
 * @param id - the identity's id.
 */
function workerAgent(id) {
  return {
    identity: {
      id,
      name: id,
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
 * The observation a tick needs to decide both ready tasks.
 *
 * Two sleeping identities and two ready tasks are deliberate: with one of each, a
 * refusal that *did* stop the tick would be invisible, because there would be no
 * second decision for it to stop. `instances` is the caller-owned source named by
 * the step-4 recipe — overriding it is what makes `missingSources()` empty, and
 * therefore arms the scheduler, without an `agentLiveness` port this suite has no
 * registry for.
 */
function containmentSources() {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
    agents: { read: () => AGENT_IDS.map(id => workerAgent(id)) },
    workspaces: { read: () => [workerWorkspace()] },
  }
}

/**
 * The task graph as one scenario needs it broken.
 *
 * `claimMode` names the break, and the three are the three ways a deployment can
 * produce it:
 *
 * - `lost` — `claim` answers `{won:false, holder:'other-worker'}` for every task:
 *   the race is lost, which is an ordinary outcome, not an error;
 * - `throw` — `claim` throws a plain `Error`, which carries no §42 code and is
 *   therefore *rethrown* by the saga (`execution/src/service.ts:919-928` only
 *   converts a refusal-shaped error) with the intent it wrote still open;
 * - `unreachable` — `get` serves the projection's readiness read and then refuses
 *   the router's revision read, which is the adapter becoming unreachable between
 *   the readiness query and the routing read (design §14.2);
 * - `ready-throws` — the readiness query itself fails, so no tick can read an
 *   observation at all. Nothing reaches the routing, and this is the failure the
 *   timer really does retire on (the contrast scenario at the end of the file).
 * @param claimMode - which break to install.
 * @returns the port plus the calls it served and the tasks as it holds them.
 */
function taskGraphFixture(claimMode) {
  const tasks = new Map(TASK_IDS.map(id => [id, {
    id,
    workspaceId: WORKSPACE_ID,
    title: `Task ${id}`,
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
  }]))
  const calls = { claim: 0, get: 0, ready: 0 }
  /** Reads the projection is still allowed; the router's read comes after them. */
  let readinessReadsLeft = 0

  return {
    calls,
    task: id => ({ ...tasks.get(id) }),
    port: {
      capabilities: async () => ({}),
      ready: async () => {
        calls.ready += 1
        if (claimMode === 'ready-throws') throw new Error('dsh-mywork: the task graph is down')
        const ready = [...tasks.values()].filter(task => task.state === 'ready')
        // The projection re-reads every ready task with `get`, one read each; the
        // router's read of the same task follows, and that is the read
        // `unreachable` breaks. Counting the reads rather than the ids is what
        // makes the break land on the router and not on the state read — the
        // distinction the whole scenario is about.
        readinessReadsLeft = ready.length
        return ready.map(task => ({ id: task.id }))
      },
      blocked: async () => [],
      get: async id => {
        calls.get += 1
        if (claimMode === 'unreachable' && readinessReadsLeft <= 0) {
          throw new Error('dsh-mywork: the task graph adapter is unreachable')
        }
        readinessReadsLeft -= 1
        const task = tasks.get(id)
        if (task === undefined) throw new Error(`admission-containment: the fixture has no task ${String(id)}`)
        return { ...task }
      },
      claim: async () => {
        calls.claim += 1
        if (claimMode === 'throw') throw new Error('graph exploded')
        return { won: false, holder: 'other-worker' }
      },
      transition: async command => {
        const task = tasks.get(command.id)
        const moved = { ...task, state: command.to, revision: task.revision + 1 }
        tasks.set(command.id, moved)
        return { ...moved }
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
 * provider ids (`core/src/scheduler.ts:176-198`). Without the adapter — or with a
 * provider list that does not name `deepseek` — every decision would defer with
 * `route-unavailable` and this suite would prove containment of nothing.
 * @param graph - the task graph fixture to publish.
 */
function fixtureAdapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'admission-containment-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'admission-containment-catalog',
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
 * Start one controller over its own home and hand it back.
 * @param clock - the injected clock.
 * @param graph - the broken graph this scenario uses.
 * @param options - application options to replace; the retirement contrast needs a
 *   lease window longer than the clock it advances.
 * @returns the started application.
 */
async function startApp(clock, graph, options = {}) {
  const home = tempHome()
  const app = appAt(home, clock, {
    adapters: fixtureAdapters(graph),
    schedulerStateSources: containmentSources(),
    ...options,
  })
  await app.start()
  return app
}

/**
 * The evidence line every scenario prints: the counters the run read, and the
 * durable rows behind them.
 * @param label - scenario name.
 * @param app - the application under test.
 * @param graph - the graph fixture, for the calls it served.
 * @param intents - the `claim_intent` rows read raw.
 */
function report(label, app, graph, intents) {
  const snapshot = app.scheduler.snapshot()
  const stats = app.admissionRouting.stats()
  process.stdout.write(
    `admission-containment [${label}] ticks=${snapshot.ticks} running=${snapshot.running} `
    + `consecutiveFailures=${snapshot.consecutiveFailures} admissions=${app.admissions.length} `
    + `entries=${app.admissionRouting.entries().length} refused=${stats.refused} routed=${stats.routed} `
    + `byCode=${JSON.stringify({ ...stats.byCode })} claimCalls=${graph.calls.claim} graphGets=${graph.calls.get} `
    + `claim_intent=${JSON.stringify(intents)}\n`,
  )
}

test('a lost race is one saga per decision, and the repeats never reach the graph (criteria 7, 9)', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraphFixture('lost')
  const app = await startApp(clock, graph)

  // ---- The startup tick: both decisions went out, and both claims lost. ----
  assert.equal(app.scheduler.snapshot().ticks, 1, 'the startup tick ran')
  assert.equal(app.admissions.length, 2, 'the startup tick decided both ready tasks')

  const startup = app.admissionRouting.entries()
  assert.equal(startup.length, 2, 'both decisions were routed, in one tick')
  for (const entry of startup) {
    assert.equal(entry.outcome, 'refused')
    assert.equal(entry.code, 'TASK_CONFLICT', 'the saga\'s own code, not one of the router\'s')
    assert.match(entry.operationId, OPERATION_PATTERN, 'the refusal keeps the key the decision minted')
    assert.equal(
      entry.reason,
      `dsh-mywork: task "${entry.taskId}" is held by "other-worker"`,
      'the reason is the saga\'s own message',
    )
  }
  assert.equal(graph.calls.claim, 2, 'each decision reached the graph exactly once')

  // ---- Three more ticks over unchanged state: the decision is re-derived. ----
  for (let index = 1; index < TICKS; index += 1) await tick(app)

  const snapshot = app.scheduler.snapshot()
  assert.equal(snapshot.ticks, TICKS)
  assert.equal(snapshot.consecutiveFailures, 0, 'a refusal is an outcome, not a failed tick')
  // `running` is context here, not discrimination: with the scheduler's default
  // failure limit (5) and four ticks, the timer could not have retired even if
  // every tick had failed. The assertion that catches a regression is the
  // `consecutiveFailures === 0` above — mutating `refused()` to throw reddens it —
  // and the retirement contrast at the end of this file proves that a timer which
  // *should* retire really does in this fixture.
  assert.equal(snapshot.running, true, 'the timer was not retired by a permanently refusing claim path')
  assert.equal(snapshot.lastError, undefined)
  assert.equal(app.admissions.length, TICKS * 2, 'every tick kept deciding: the plan still went out')

  // ---- The durable half: exactly one saga per decision, and no second claim. ----
  const intents = rawRows(app, 'SELECT operation_id, state, task_id FROM claim_intent ORDER BY task_id')
  assert.equal(intents.length, TASK_IDS.length, 'the key is stable, so the repeat finds the recorded saga')
  assert.deepEqual(intents.map(row => row.task_id), [...TASK_IDS].sort())
  assert.ok(intents.every(row => row.state === 'abandoned'), 'a lost race abandons the intent')
  assert.ok(intents.every(row => OPERATION_PATTERN.test(row.operation_id)))
  assert.equal(graph.calls.claim, 2, 'the abandoned saga answers the repeat: the graph is never claimed twice')
  assert.deepEqual(rawRows(app, 'SELECT attempt_id FROM attempt'), [], 'nothing was attempted, so nothing is leased')

  // ---- What the routing recorded: one refusal, then the recorded outcome. ----
  const stats = app.admissionRouting.stats()
  assert.equal(stats.refused, 2, 'the lost race is recorded once per decision')
  // A terminal saga answers `Result{ok:true}` carrying what it recorded — the port
  // has no "already settled" shape — so a repeat is `routed`, and the honest
  // reading of `routed` is "§9 answered", not "an attempt now exists". The
  // attempt table above is what says whether work started.
  assert.equal(stats.routed, TICKS * 2 - 2, 'and every repeat is answered with the recorded outcome')
  assert.deepEqual({ ...stats.byCode }, { TASK_CONFLICT: 2 }, 'the code names what happened, once')
  assert.equal(app.admissionRouting.entries().length, TICKS * 2)

  report('lost-race', app, graph, intents)
  await app.stop()
})

test('a claim path that throws forever refuses every decision and never retires the timer (criteria 7, 8, 9)', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraphFixture('throw')
  const app = await startApp(clock, graph)

  // ---- The first tick: the adapter threw under the saga, and both decisions still went out. ----
  const first = app.admissionRouting.entries()
  assert.equal(first.length, 2, 'the second decision of the plan went out even though the first one threw')
  for (const entry of first) {
    assert.equal(entry.outcome, 'refused')
    assert.equal(entry.code, 'CLAIM_FAILED', 'a throw inside the claim path is a recorded refusal, not a failed tick')
    assert.equal(entry.reason, 'graph exploded')
    assert.match(entry.operationId, OPERATION_PATTERN, 'the key is kept, so the intent the saga wrote stays findable')
  }

  const opened = rawRows(app, 'SELECT operation_id, state FROM claim_intent ORDER BY operation_id')
  assert.equal(opened.length, TASK_IDS.length, 'the saga keeps exactly one intent per decision (§7)')
  assert.ok(opened.every(row => row.state === 'recorded'), 'a rethrown claim leaves its intent open')

  // ---- Three more ticks: the open saga refuses every repeat as `claim-unfinished`. ----
  for (let index = 1; index < TICKS; index += 1) await tick(app)

  const snapshot = app.scheduler.snapshot()
  assert.equal(snapshot.ticks, TICKS, 'the timer kept ticking')
  assert.equal(snapshot.consecutiveFailures, 0, 'eight refusals, zero failed ticks')
  // Context, not discrimination — see the note in the lost-race scenario: the
  // discriminating assertion is the `consecutiveFailures === 0` above.
  assert.equal(snapshot.running, true, 'and the timer was never retired')
  assert.equal(snapshot.lastError, undefined)
  assert.equal(app.admissions.length, TICKS * 2, 'every tick decided both tasks; nothing was skipped')

  const stats = app.admissionRouting.stats()
  assert.equal(stats.refused, TICKS * 2, 'criterion 9: the refusal counter equals the decisions taken')
  assert.equal(stats.routed, 0, 'not one decision became work')
  assert.deepEqual(
    { ...stats.byCode },
    { CLAIM_FAILED: 2, TASK_CONFLICT: TICKS * 2 - 2 },
    'the throw is named once per decision; every repeat is the saga refusing an open claim',
  )

  const intents = rawRows(app, 'SELECT operation_id, state FROM claim_intent ORDER BY operation_id')
  assert.equal(intents.length, TASK_IDS.length, 'still exactly one saga per decision after four ticks')
  assert.equal(graph.calls.claim, 2, 'only the first tick reached the graph: the open saga refuses before claiming')
  assert.deepEqual(rawRows(app, 'SELECT attempt_id FROM attempt'), [], 'nothing was attempted')

  report('claim-throws', app, graph, intents)
  await app.stop()
})

test('an unreachable graph is refused before anything is minted, and the tick still decides (criterion 7)', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraphFixture('unreachable')
  const app = await startApp(clock, graph)

  const first = app.admissionRouting.entries()
  assert.equal(first.length, 2, 'the plan went out in full even though the first revision read failed')
  for (const entry of first) {
    assert.equal(entry.outcome, 'refused')
    assert.equal(entry.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(entry.reason, 'dsh-mywork: the task graph adapter is unreachable')
    assert.equal(entry.operationId, undefined, 'the revision is read before anything is minted')
    assert.equal(entry.attemptId, undefined)
  }
  assert.deepEqual(
    rawRows(app, 'SELECT operation_id FROM claim_intent'),
    [],
    'the claim path was never reached, so the saga wrote nothing at all',
  )

  for (let index = 1; index < TICKS; index += 1) await tick(app)

  const snapshot = app.scheduler.snapshot()
  assert.equal(snapshot.ticks, TICKS)
  assert.equal(snapshot.consecutiveFailures, 0, 'an unreachable adapter is a refusal the tick absorbs')
  // Context, not discrimination — see the note in the lost-race scenario.
  assert.equal(snapshot.running, true)
  assert.equal(snapshot.lastError, undefined)

  const stats = app.admissionRouting.stats()
  assert.equal(stats.refused, TICKS * 2, 'every decision of every tick was refused')
  assert.deepEqual({ ...stats.byCode }, { ADAPTER_UNAVAILABLE: TICKS * 2 })
  assert.equal(graph.calls.claim, 0, 'the saga was never asked: the revision is read first')
  assert.deepEqual(rawRows(app, 'SELECT operation_id FROM claim_intent'), [], 'and the database stayed empty')

  report('adapter-unreachable', app, graph, rawRows(app, 'SELECT operation_id, state FROM claim_intent'))
  await app.stop()
})

test('the timer really does retire when the observation itself fails (what "running" would look like)', async () => {
  // This scenario exists to give the three `running === true` assertions above a
  // meaning: retirement is reachable in this fixture, and it is what a genuinely
  // failing tick produces — never a refused claim. The mechanics are pinned here
  // rather than assumed: the loop tests the consecutive-failure limit at the top
  // of an iteration, *after* waking from a sleep
  // (`packages/scheduler/src/service.ts:376-399`), so the clock has to move for
  // the timer to give up on itself; and retiring stops the timer, never the
  // service, so a manual `kick()` still runs ticks afterwards.
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraphFixture('ready-throws')
  // A lease window far longer than the clock this scenario advances, so the
  // heartbeat never fires and the only sleeper that wakes is the tick loop.
  const app = await startApp(clock, graph, { leaseMs: 3_600_000 })

  assert.equal(app.scheduler.snapshot().consecutiveFailures, 1, 'the startup tick failed on the state read')
  assert.equal(app.scheduler.snapshot().running, true, 'one failure does not retire the loop')
  assert.deepEqual(
    app.admissionRouting.entries(),
    [],
    'no decision was even taken: the observation never completed, so the routing was never consulted',
  )

  // Walk the loop to its failure limit: each wake runs one failing tick. The limit
  // is private to the scheduler (`service.ts:61`, default 5), so the bound below is
  // deliberately larger: a raised limit fails this test loudly instead of hanging.
  for (let wake = 0; wake < 12 && app.scheduler.snapshot().running; wake += 1) {
    const before = app.scheduler.snapshot().consecutiveFailures
    await clock.advance(RECONCILE_INTERVAL_MS)
    await waitForState(
      () => app.scheduler.snapshot().consecutiveFailures > before || !app.scheduler.snapshot().running,
      `wake ${wake + 1} to run a failing tick`,
    )
  }

  await waitForState(() => app.scheduler.snapshot().running === false, 'the loop to retire at its failure limit')
  const retired = app.scheduler.snapshot()
  assert.ok(retired.consecutiveFailures >= 2, 'retirement took more than one failure')
  assert.equal(retired.lastError, 'dsh-mywork: the task graph is down', 'and the reason it gave up is named')

  // Retiring stops the timer, never the service: a manual kick still runs a tick,
  // and it still fails, because the observation is still broken.
  const ticksBefore = retired.ticks
  await assert.rejects(tick(app), 'a manual tick after retirement still runs and still fails')
  assert.equal(
    app.scheduler.snapshot().ticks,
    ticksBefore,
    'a tick that fails in the state read never reaches planning, so it counts no tick',
  )
  assert.equal(app.scheduler.snapshot().running, false, 'and it does not re-arm the timer')

  process.stdout.write(
    `admission-containment [observation-fails] running=${app.scheduler.snapshot().running} `
    + `consecutiveFailures=${app.scheduler.snapshot().consecutiveFailures} ticks=${app.scheduler.snapshot().ticks} `
    + `lastError=${String(app.scheduler.snapshot().lastError)} entries=${app.admissionRouting.entries().length}\n`,
  )
  await app.stop()
})
