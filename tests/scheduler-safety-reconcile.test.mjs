/**
 * §16.2 safety reconcile at the composition root.
 *
 * What this suite pins is not "the module counts calls" but "the deployed
 * application closes the bindings the platform no longer lists, on exactly the
 * ticks §16.2 allows, and never turns that compensation into a failed tick".
 * Every claim about the deployed path therefore runs the real
 * `createMyWorkApplication` over a throwaway home, its own SQLite file, an
 * injected `FakeClock`, and a mounted `taskgraph` adapter — the shape a tick
 * needs to settle — and reads the closed row back through the store (a real
 * `SELECT` against the file) instead of trusting the array a reconcile returned.
 *
 * Two claims are proven one level below the root, and they are named as such
 * where they appear rather than presented as end-to-end paths: a binding store
 * that *refuses* has no seam at the composition root (the root composes its own
 * store, and the store's write authority is fixed to `mywork-db`), and neither
 * has a *missing* store (the root composes the store in the same block that
 * composes the scheduler). Both are pinned against the real runtime with the
 * store doubled, which is the only place that face of the port is reachable.
 *
 * The six counters of §10.2 — `passes`, `closed`, `unknownLiveness`, `skipped`,
 * `failures`, and `lastError` — are read through
 * `app.schedulerArming.snapshot().safety`: the frozen surface, not a private
 * field.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterSdk, adapterTesting, meta, repoRoot, scheduler as runtime } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('scheduler safety reconcile tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** Interval the default policy sleeps between two safety ticks (`§16.2`). */
const INTERVAL_MS = 60_000
/** Reading the injected clock starts at; a `closed_at` equal to it is not wall time. */
const START_MS = 1_000
/** The session the roster below lists as live. */
const LIVE = 'S-live'
/** The session the roster below does not list: its row is the dead one. */
const DEAD = 'S-dead'

/** Let every pending microtask and timer callback of the runtime run. */
async function drain() {
  for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve))
}

/** Wait for a state the runtime reaches asynchronously, past every queued tick. */
async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await drain()
  }
  throw new Error(`scheduler safety reconcile: ${what} never happened`)
}

/** §16.2 counters, read through the composition root's frozen snapshot surface. */
function safety(app) {
  return app.schedulerArming.snapshot().safety
}

/**
 * A task graph with nothing ready.
 *
 * A mounted `taskgraph` adapter is what makes a tick resolvable at all, and its
 * `ready()` is called from inside `state.read()` — the one moment at which a
 * probe can observe the database *during* a read, which is what the order claim
 * below is made of.
 */
function taskGraphRegistry(probe) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'scheduler-safety-reconcile-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => ({
      ready: async () => {
        probe?.()
        return []
      },
      get: async id => {
        throw new Error(`the safety fixture has no ready task: ${String(id)}`)
      },
    }),
  })
  return registry
}

/**
 * The platform roster as the controller reads it: `live` is the mutable list a
 * scenario moves a session in and out of, and every enumeration is recorded with
 * the clock reading it happened at.
 */
function livenessPort(clock, live) {
  const calls = []
  return {
    calls,
    port: {
      isLive: sessionId => live.includes(sessionId),
      liveSessions: () => {
        calls.push(clock.now())
        return [...live]
      },
    },
  }
}

/** A registry that answers "is this one live" but cannot enumerate. */
function blindLivenessPort(live) {
  return {
    isLive: sessionId => live.includes(sessionId),
    liveSessions: () => undefined,
  }
}

/**
 * Start one controller over a throwaway home and hand it to one scenario.
 *
 * Every scenario gets its own home: an application that composed nothing must
 * never be observed through state another application left behind.
 */
async function withApp(options, scenario) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-safety-reconcile-'))
  const app = controller.createMyWorkApplication({ dshHome: home, ...options })
  try {
    await app.start()
    await scenario(app)
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, maxRetries: 5, retryDelay: 200 })
  }
}

/** Bind one session through the durable store the safety reconcile closes. */
function bind(app, sessionId) {
  const result = app.instanceBindings.bind({
    sessionId,
    agentId: 'Neo-1',
    workspaceId: 'W-1',
    resource: 'model-active',
    producer: 'attempt-run',
    meta: meta({ operationId: `op-safety-bind-${sessionId}` }),
  })
  assert.equal(result.ok, true, `the binding store refused ${sessionId}: ${result.ok ? '' : result.error.message}`)
  return result.value
}

/**
 * One column of the stored row, read from the SQLite file.
 *
 * The store's façade is deliberately bypassed: "the reconcile closed the row" is
 * a claim about a durable write, and the reconcile's own return value cannot
 * support it.
 */
function storedColumn(app, sessionId, column) {
  const row = app.store.read(reader =>
    reader.get(`SELECT ${column} FROM ${controller.INSTANCE_BINDING_TABLE} WHERE session_id = ?`, sessionId))
  assert.notEqual(row, undefined, `${sessionId}: no row in ${controller.INSTANCE_BINDING_TABLE}`)
  return row[column]
}

/** A complete projection over an empty graph: a tick there is resolvable. */
function completeProjection() {
  return controller.createSchedulerStateProjection({
    graph: {
      ready: async () => [],
      get: async id => {
        throw new Error(`the safety fixture has no ready task: ${String(id)}`)
      },
    },
    catalog: controller.createCatalogObservation(),
    sources: {
      reviews: { read: () => [] },
      instances: { read: () => [] },
      agents: { read: () => [] },
      workspaces: { read: () => [] },
    },
  })
}

/**
 * A binding store whose reconcile refuses, in the shape a failed `Result` has.
 *
 * The subject of the scenario is the *port's* handling of a refusal, not the SQL
 * the store runs, and this is the only way the refusal is reachable at all:
 * `createInstanceBindingStore` fixes its authority to the MyWork database, and
 * the root resolves its own store rather than a caller's.
 */
function refusingStore(message) {
  const calls = []
  return {
    calls,
    store: {
      reconcile(input) {
        calls.push(input)
        return { ok: false, error: { code: 'SECURITY_DENIED', message, details: {} }, meta: input.meta }
      },
    },
  }
}

/** A binding store whose reconcile throws, as a closed database would. */
function throwingStore(message) {
  const calls = []
  return {
    calls,
    store: {
      reconcile(input) {
        calls.push(input)
        throw new Error(message)
      },
    },
  }
}

/**
 * The §16.2 seam without the composition root: a real scheduler runtime, a real
 * projection, and the arming module between them.
 *
 * The port is joined to the runtime through the same forwarder `app.ts` uses,
 * because the runtime takes its safety port at construction while the arming
 * takes the runtime.
 */
function armingHarness(options = {}) {
  const clock = new adapterTesting.FakeClock(START_MS)
  const state = completeProjection()
  const liveness = options.liveness ?? livenessPort(clock, [LIVE]).port
  let arming
  const scheduler = runtime.createScheduler({
    state,
    admit: { admit() {} },
    clock,
    policy: { reconcileIntervalMs: INTERVAL_MS },
    safety: { reconcile: async () => { await arming?.safety.reconcile() } },
  })
  arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: controller.createCatalogObservation(),
    bindings: options.bindings ?? (() => options.store),
    liveness: () => liveness,
    clock,
  })
  return { clock, scheduler, arming }
}

test('the safety reconcile runs once per safety tick and never on an event kick', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const live = [LIVE]
  const liveness = livenessPort(clock, live)

  await withApp({ clock, adapters: taskGraphRegistry(), agentLiveness: liveness.port }, async app => {
    // The startup tick is a safety tick (§16.1): it asked for the compensation
    // before it read anything, once.
    const started = app.scheduler.snapshot()
    assert.equal(app.schedulerArming.snapshot().armed, true, 'a complete observation arms the timer')
    assert.equal(started.ticks, 1)
    assert.equal(started.safetyRuns, 1, 'the startup tick is a safety tick')
    assert.equal(safety(app).passes, 1, 'the port was asked exactly once at startup')
    assert.deepEqual(liveness.calls, [START_MS], 'and it enumerated the roster exactly once')
    assert.equal(safety(app).lastError, undefined)

    // One interval: exactly one more safety tick, exactly one more pass.
    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 2, 'the timer tick')
    assert.equal(app.scheduler.snapshot().safetyRuns, 2)
    assert.equal(safety(app).passes, 2, 'one pass per safety tick, not two')
    assert.equal(liveness.calls.length, 2)

    // Two event kicks: real, settled ticks that read state and decided — and a
    // tick that reconciles nothing. Asserting the ticks really ran is what keeps
    // "the counters did not move" from being evidence of nothing happening.
    for (const event of ['task.ready', 'agent.idle']) {
      const before = app.scheduler.snapshot()
      const passes = safety(app).passes
      const enumerations = liveness.calls.length
      const plan = await app.scheduler.kick({ source: 'event', event })
      await drain()
      const after = app.scheduler.snapshot()
      assert.deepEqual(plan.kick, { source: 'event', event }, `the ${event} kick ran its own tick`)
      assert.equal(after.ticks, before.ticks + 1, `the ${event} tick really ran`)
      assert.equal(after.consecutiveFailures, 0, `the ${event} tick settled`)
      assert.equal(after.safetyRuns, before.safetyRuns, `an event tick is not a safety tick (${event})`)
      assert.equal(safety(app).passes, passes, `no reconcile on the event path (${event})`)
      assert.equal(liveness.calls.length, enumerations, `the event tick never enumerated the roster (${event})`)
    }

    // And the count follows the safety ticks, not the kicks that happened between.
    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 5, 'the second timer tick')
    assert.equal(safety(app).passes, 3)
    assert.equal(app.scheduler.snapshot().safetyRuns, 3)
    assert.equal(safety(app).failures, 0, 'no way of asking for the compensation failed here')
  })
})

test('a registry that cannot enumerate is "unknown", not "nobody is live": nothing is closed', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const live = [LIVE]

  await withApp({ clock, adapters: taskGraphRegistry(), agentLiveness: blindLivenessPort(live) }, async app => {
    assert.equal(safety(app).passes, 1, 'the startup pass happened')
    assert.equal(safety(app).unknownLiveness, 1, 'and it could not enumerate')
    assert.equal(safety(app).skipped, 0, 'a composed port that cannot enumerate is not a missing port')

    // A row for a session the roster does not list: any reconcile against a
    // roster that excludes it would close it, so its staying open is the
    // observable half of "no reconcile ran".
    bind(app, DEAD)
    assert.deepEqual(app.instances.read(), [], 'a dead session is not observed')
    assert.deepEqual(app.instances.diagnostics().stale, [DEAD], 'the fixture row must really be dead and open')
    assert.equal(app.instances.diagnostics().unboundLiveSessions, undefined, 'the port really cannot enumerate')
    assert.equal(storedColumn(app, DEAD, 'closed_at'), null, 'the row is open before the timer tick')

    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 2, 'the timer tick')

    assert.equal(safety(app).passes, 2, 'the pass was asked for again')
    assert.equal(safety(app).unknownLiveness, 2, 'and was again counted as unknown')
    assert.equal(safety(app).closed, 0, 'a roster known to be incomplete closes nothing')
    assert.equal(safety(app).skipped, 0)
    assert.equal(safety(app).failures, 0, 'refusing to guess is not a failure')
    assert.equal(safety(app).lastError, undefined)

    // The durable half: the row is still open on disk, and the store's own
    // reader (a SELECT over the same file) agrees with the raw column read.
    assert.equal(storedColumn(app, DEAD, 'closed_at'), null, 'the row survived the pass open')
    assert.equal(app.instanceBindings.bindingOf(DEAD).closedAt, undefined)
    assert.deepEqual(app.instanceBindings.openBindings().map(row => row.sessionId), [DEAD])
    assert.equal(app.instanceBindings.allBindings().length, 1, 'no row was written at all')
  })
})

test('a dead binding is closed on the safety tick, and the next tick no longer observes it', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const live = [LIVE]
  const liveness = livenessPort(clock, live)

  await withApp({ clock, adapters: taskGraphRegistry(), agentLiveness: liveness.port }, async app => {
    bind(app, DEAD)
    assert.deepEqual(app.instances.diagnostics().stale, [DEAD], 'before the pass the dead row is stale and open')
    assert.equal(storedColumn(app, DEAD, 'closed_at'), null)
    assert.equal(storedColumn(app, DEAD, 'opened_at'), START_MS, 'the row carries the injected clock reading')

    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 2, 'the closing tick')

    // The stamp is the injected clock's reading at the pass, read back from
    // SQLite rather than from the value `reconcile` returned.
    const closedAt = storedColumn(app, DEAD, 'closed_at')
    assert.equal(closedAt, START_MS + INTERVAL_MS, 'closed_at is the injected reading of this tick')
    assert.equal(clock.now(), START_MS + INTERVAL_MS, 'the clock the store was opened with is the one that stamped it')
    assert.equal(app.instanceBindings.bindingOf(DEAD).closedAt, closedAt, 'the store reads the same stamp back')
    assert.equal(safety(app).closed, 1, 'one row was closed, and it is counted')
    assert.equal(safety(app).unknownLiveness, 0)
    assert.equal(safety(app).failures, 0)
    assert.deepEqual(app.instanceBindings.openBindings(), [], 'the closed row left the open set')
    assert.deepEqual(
      app.instanceBindings.allBindings().map(row => row.sessionId),
      [DEAD],
      'closing is not deleting',
    )

    // The next tick: nothing left to observe, nothing left to close, and the
    // stamp of a closed row is not rewritten.
    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 3, 'the tick after the close')
    assert.equal(safety(app).passes, 3)
    assert.equal(safety(app).closed, 1, 'the later pass closes nothing: there is nothing left')
    assert.equal(storedColumn(app, DEAD, 'closed_at'), closedAt, 'the stamp is stable across passes')
    assert.deepEqual(app.instances.diagnostics().stale, [], 'a closed row is nothing left to reconcile')
    assert.deepEqual(app.instances.read(), [])
  })
})

test('the reconcile runs before the state read: the tick reads the row it has just closed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-safety-reconcile-'))
  const clock = new adapterTesting.FakeClock(START_MS)
  const live = [LIVE]
  const liveness = livenessPort(clock, live)
  /** What each state read saw at the moment it began — the order evidence. */
  const reads = []
  let app
  const probe = () => {
    reads.push({
      at: clock.now(),
      passes: safety(app).passes,
      closedAt: app.instanceBindings.bindingOf(DEAD)?.closedAt,
      stale: app.instances.diagnostics().stale,
    })
  }
  app = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    adapters: taskGraphRegistry(probe),
    agentLiveness: liveness.port,
  })

  try {
    await app.start()
    bind(app, DEAD)
    assert.equal(storedColumn(app, DEAD, 'closed_at'), null, 'the row is open when the tick begins')
    reads.length = 0

    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 2, 'the tick that closes the row')

    assert.equal(reads.length, 1, 'the tick read the state exactly once')
    assert.deepEqual(reads[0], {
      at: START_MS + INTERVAL_MS,
      // If the read came first, this tick's pass would not be counted yet...
      passes: 2,
      // ...and the row would still be open at the moment it was read.
      closedAt: START_MS + INTERVAL_MS,
      // Which is also why the projection never reports the dead row as stale in
      // the tick that removes it: the reconcile of this very tick already ran.
      stale: [],
    }, 'the reconcile of this tick completed before the state was read')

    // The next tick: the row is closed and observed as such, and closes nothing.
    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 3, 'the tick after the closing one')
    assert.equal(reads.length, 2)
    assert.deepEqual(reads[1], {
      at: START_MS + 2 * INTERVAL_MS,
      passes: 3,
      closedAt: START_MS + INTERVAL_MS,
      stale: [],
    }, 'the next tick no longer observes the closed row, and does not re-stamp it')
    assert.equal(safety(app).closed, 1)
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('a deployment without a liveness resolver skips every safety pass and keeps ticking', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-safety-reconcile-'))
  const clock = new adapterTesting.FakeClock(START_MS)
  const owned = livenessPort(clock, [LIVE])
  let team
  let app

  // The documented `schedulerStateSources` seam: the observation this root reads
  // belongs to its caller, so the projection is complete and the guard arms —
  // while this deployment still cannot answer the *platform's* liveness question,
  // which is the resolver the safety pass reads. "The projection can read
  // instances" and "this deployment can reconcile them" are two different facts,
  // and this composition is the one that tells them apart.
  const ownedInstances = controller.createInstanceSchedulerSource({
    bindings: () => app?.instanceBindings,
    team: () => {
      if (app?.store === undefined) return undefined
      team ??= controller.createTeamStateStore(app.store)
      return team
    },
    liveness: () => owned.port,
  })
  app = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    adapters: taskGraphRegistry(),
    schedulerStateSources: { instances: ownedInstances },
  })

  try {
    await app.start()
    const armed = app.schedulerArming.snapshot()
    assert.equal(armed.armed, true, 'the caller-owned source completes the observation, so the timer is armed')
    assert.deepEqual([...armed.missingSources], [])
    assert.equal(app.instances, undefined, 'the root composed no instance source of its own in this deployment')

    assert.equal(safety(app).passes, 1, 'the pass happened: it was asked for and refused to guess')
    assert.equal(safety(app).skipped, 1, 'with no liveness resolver there is nothing to reconcile against')
    assert.equal(safety(app).unknownLiveness, 0, 'a missing port is skipped, not "unknown"')
    assert.equal(safety(app).failures, 0, 'a missing port is not a failure')
    assert.equal(safety(app).lastError, undefined)

    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.scheduler.snapshot().ticks === 2, 'the skipped pass tick')

    assert.equal(safety(app).skipped, 2)
    assert.equal(safety(app).passes, 2)
    assert.equal(safety(app).failures, 0)
    const running = app.scheduler.snapshot()
    assert.equal(running.running, true, 'nothing retired the timer')
    assert.equal(running.consecutiveFailures, 0, 'the tick that skipped still succeeded')
    assert.equal(running.lastPlan.kick.source, 'reconcile', 'the skipped pass still returned a plan')
    assert.equal(owned.calls.length, 0, 'the safety path read this deployment resolver, not the caller-owned port')
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('a safety pass whose store is not composed is skipped, not failed', async () => {
  // One level below the root, and named as such: the root composes its binding
  // store in the same block that composes the scheduler, so a deployment that is
  // armed but has no store does not exist at the composition root. What is
  // pinned here is the port's own discipline for that face of the dependency.
  const { scheduler, arming } = armingHarness({
    bindings: () => undefined,
    liveness: livenessPort(new adapterTesting.FakeClock(START_MS), [LIVE]).port,
  })
  try {
    await arming.arm()
    assert.equal(arming.snapshot().armed, true)
    assert.equal(arming.snapshot().safety.passes, 1)
    assert.equal(arming.snapshot().safety.skipped, 1, 'no store means no pass to make')
    assert.equal(arming.snapshot().safety.unknownLiveness, 0)
    assert.equal(arming.snapshot().safety.failures, 0)
    assert.equal(arming.snapshot().safety.lastError, undefined)

    const plan = await scheduler.reconcile()
    assert.equal(plan.kick.source, 'reconcile', 'the tick still ran and decided')
    assert.equal(arming.snapshot().safety.skipped, 2, 'and skipped the compensation again')
    assert.equal(scheduler.snapshot().consecutiveFailures, 0)
    assert.equal(scheduler.snapshot().running, true)
  } finally {
    await scheduler.stop()
  }
})

test('a refused safety reconcile neither throws nor stops the tick from deciding', async () => {
  // Also one level below the root: the root's store cannot be made to refuse
  // without editing the sources (its authority is fixed, and the deterministic
  // clock offers no failing write), so this scenario is a module-level proof of
  // criterion 9 and not an end-to-end path.
  const refusal = refusingStore('the binding store refused the pass')
  const { clock, scheduler, arming } = armingHarness({ store: refusal.store })
  try {
    await arming.arm()
    const armed = arming.snapshot()
    assert.equal(armed.armed, true, 'a refused reconcile must not refuse the arming')
    assert.equal(armed.safety.passes, 1)
    assert.equal(armed.safety.failures, 1, 'the refusal is counted as a failure of the compensation')
    assert.match(armed.safety.lastError, /refused the pass/)
    assert.equal(scheduler.snapshot().safetyFailures, 0, 'the port did not throw, so the tick saw no failure')
    assert.equal(scheduler.snapshot().ticks, 1, 'the startup tick decided after the refusal')
    assert.equal(scheduler.snapshot().consecutiveFailures, 0)

    const plan = await scheduler.reconcile()
    assert.equal(plan.kick.source, 'reconcile')
    assert.equal(plan.nowMs, clock.now(), 'the plan is the decision of a tick that completed')
    assert.deepEqual(plan.admissions, [], 'an empty observation admits nothing — and that is a decision')
    assert.equal(scheduler.snapshot().safetyRuns, 2, 'the tick did ask for the compensation')
    assert.equal(arming.snapshot().safety.failures, 2, 'the second refusal is counted too')
    assert.equal(arming.snapshot().safety.lastError, armed.safety.lastError, 'the message is sticky')
    assert.equal(scheduler.snapshot().running, true, 'one refused pass does not retire the timer')
    assert.equal(scheduler.snapshot().ticks, 2)

    // The refusal is a refusal, not a skipped pass: the store was really asked,
    // with the roster the port enumerated and the one stable identity per pass.
    assert.equal(refusal.calls.length, 2, 'the store was asked on both passes')
    assert.deepEqual(refusal.calls.map(call => call.liveSessions), [[LIVE], [LIVE]])
    assert.equal(refusal.calls[0].meta.operationId, 'scheduler-safety-reconcile')
    assert.equal(refusal.calls[0].meta.correlationId, 'scheduler')
    assert.equal(refusal.calls[1].meta.operationId, 'scheduler-safety-reconcile', 'the identity is stable, not growing')
  } finally {
    await scheduler.stop()
  }
})

test('a safety reconcile whose store throws is counted, and the tick still decides', async () => {
  // The other way a real store fails the same pass: a closed database throws
  // rather than answering with a failed `Result`. The requirement is the same
  // (§5) — the compensation fails, the decision does not — and the distinction
  // that matters is where the failure is counted: in the port, never as an
  // exception the tick has to survive.
  const broken = throwingStore('the binding store is closed')
  const { scheduler, arming } = armingHarness({ store: broken.store })
  try {
    await arming.arm()
    assert.equal(arming.snapshot().armed, true)
    assert.equal(arming.snapshot().safety.passes, 1)
    assert.equal(arming.snapshot().safety.failures, 1, 'a thrown store failure is counted like a refusal')
    assert.match(arming.snapshot().safety.lastError, /the binding store is closed/)
    assert.equal(scheduler.snapshot().safetyFailures, 0, 'the exception did not escape the port into the tick')
    assert.equal(scheduler.snapshot().lastSafetyError, undefined)
    assert.equal(scheduler.snapshot().ticks, 1, 'the startup tick still decided')
    assert.equal(scheduler.snapshot().consecutiveFailures, 0, 'and it is not a failed tick')

    const plan = await scheduler.reconcile()
    assert.equal(plan.kick.source, 'reconcile', 'the next tick decided too')
    assert.equal(scheduler.snapshot().ticks, 2)
    assert.equal(arming.snapshot().safety.passes, 2, 'the pass was asked for and failed, twice')
    assert.equal(arming.snapshot().safety.failures, 2)
    assert.equal(broken.calls.length, 2, 'the store was really asked both times')
    assert.equal(scheduler.snapshot().running, true)
  } finally {
    await scheduler.stop()
  }
})
