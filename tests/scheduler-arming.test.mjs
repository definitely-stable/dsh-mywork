/**
 * §16.1 arming of the scheduler, and the §16.2 safety port it owns.
 *
 * The suite drives the module through the real runtime and the real controller
 * projection wherever the claim is about their seam: the guard reads
 * `missingSources()` off the projection that actually refuses an incomplete
 * observation, the order claim is observed as an event sequence through a real
 * `createScheduler`, and the safety counters are read from the port the real
 * runtime calls on its own timer. The one thing doubled is the binding store,
 * because what is under test here is the *port's* discipline (when it calls, with
 * what identity, and what it does with a refusal), not the SQL the store runs —
 * the store's own reconcile is covered by its own suites.
 *
 * Every test that arms disarms again, so no test leaves a timer sleeping on its
 * clock: criterion 6 is "no leaked timer", and a suite that leaks one to assert
 * it elsewhere would be the defect it checks for.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, repoRoot, scheduler as runtime } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('scheduler arming tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

const NOW = 1_000_000
const INTERVAL = 1_000
const CLOSED_ROW = 'S-9'

/** One empty but valid scheduler observation, for the state doubles below. */
function observation() {
  return {
    workers: [],
    reviews: [],
    instances: [],
    agents: [],
    workspaces: [],
    catalog: { providers: [], models: [], outages: [] },
  }
}

/** A graph with nothing ready; `get()` is never reached with no reference. */
function emptyGraph() {
  return {
    ready: async () => [],
    get: async () => {
      throw new Error('the graph was asked for a task it never listed')
    },
  }
}

/** Every required projection source, each an empty collection. */
function completeSources() {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
    agents: { read: () => [] },
    workspaces: { read: () => [] },
  }
}

/** The real projection: `missingSources()` is the object the guard reads. */
function projection(sources) {
  return controller.createSchedulerStateProjection({
    graph: emptyGraph(),
    catalog: controller.createCatalogObservation(),
    ...(sources === undefined ? {} : { sources }),
  })
}

/**
 * A catalog observation double that records its calls.
 *
 * `refresh` is the §16.1 boundary: the order claim is "observed before the first
 * tick", so the double names itself in the shared event sequence.
 */
function catalogDouble(events = [], options = {}) {
  const calls = { refresh: 0, read: 0 }
  return {
    calls,
    observation: {
      ready: true,
      read() {
        calls.read += 1
        events.push('catalog-read')
        return { providers: [], models: [], outages: [] }
      },
      async refresh() {
        calls.refresh += 1
        events.push('refresh')
        if (options.refuse !== undefined) throw new Error(options.refuse)
        return { providers: [], models: [], outages: [] }
      },
    },
  }
}

/** Count the calls a test makes through the scheduler seam, and name them in an event sequence. */
function spiedScheduler(scheduler, events) {
  const calls = { start: 0, stop: 0, kick: 0, reconcile: 0 }
  return {
    calls,
    start() {
      calls.start += 1
      events?.push('start')
      return scheduler.start()
    },
    stop() {
      calls.stop += 1
      return scheduler.stop()
    },
    kick(kick) {
      calls.kick += 1
      return scheduler.kick(kick)
    },
    reconcile() {
      calls.reconcile += 1
      return scheduler.reconcile()
    },
    snapshot: () => scheduler.snapshot(),
  }
}

/** A store double with the `InstanceBindingStore.reconcile` face. */
function bindingsDouble(options = {}) {
  const calls = []
  return {
    calls,
    store: {
      reconcile(input) {
        calls.push(input)
        if (options.thrown !== undefined) throw new Error(options.thrown)
        if (options.refuse !== undefined) {
          return {
            ok: false,
            error: { code: 'SECURITY_DENIED', message: options.refuse, details: {} },
            meta: input.meta,
          }
        }
        return { ok: true, value: Object.freeze([...(options.closed ?? [])]), meta: input.meta }
      },
    },
  }
}

/** A liveness port double answering with a fixed roster (or `undefined`). */
function livenessDouble(sessions) {
  const calls = { liveSessions: 0 }
  return {
    calls,
    port: {
      isLive: () => false,
      liveSessions() {
        calls.liveSessions += 1
        return sessions
      },
    },
  }
}

/** Run the microtask/queue turns a `FakeClock` advance needs to reach the tick. */
async function settle() {
  for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve))
}

/** Wait for a condition the runtime reaches asynchronously. */
async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`scheduler arming: ${what} never happened`)
}

/** One application of the two halves the module joins, in the root's own shape. */
function buildScheduler(state, clock, options = {}) {
  return runtime.createScheduler({
    state,
    admit: { admit: options.admit ?? (() => {}) },
    clock,
    policy: { reconcileIntervalMs: INTERVAL },
    ...(options.safety === undefined ? {} : { safety: options.safety }),
  })
}

test('an incomplete observation is not armed: no start, no refresh, no timer', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble()
  const state = projection({
    reviews: { read: () => [] },
    agents: { read: () => [] },
    workspaces: { read: () => [] },
  })
  assert.deepEqual(
    [...state.missingSources()],
    ['instances'],
    'the fixture must really be missing a required source, or the guard below proves nothing',
  )

  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
  })

  const before = arming.snapshot()
  assert.equal(before.armed, false, 'an unarmed deployment is not armed before anyone asks')
  assert.deepEqual([...before.missingSources], ['instances'])

  const snap = await arming.arm()
  assert.equal(snap.armed, false)
  assert.equal(snap.runtime.running, false, 'the timer was never armed')
  assert.equal(snap.runtime.ticks, 0, 'not one tick ran')
  assert.equal(snap.reason, 'incomplete-observation')
  assert.match(snap.detail, /instances/, 'the detail names the missing source')
  assert.equal(Object.hasOwn(snap.runtime, 'lastError'), false, 'no failure was produced, because nothing ran')
  assert.equal(snap.lastRefreshError, undefined)
  assert.equal(scheduler.calls.start, 0, 'the startup reconcile was never asked for')
  assert.equal(scheduler.calls.stop, 0, 'nothing had to be stopped')
  assert.equal(catalog.calls.refresh, 0, 'the catalog is not observed for an arming that cannot happen')
  assert.equal(clock.pendingSleeps, 0, 'an unarmed scheduler schedules no sleep — no background error loop')
  assert.deepEqual(
    [...snap.missingSources],
    [...state.missingSources()],
    'the snapshot mirrors the projection rather than caching a guess',
  )
})

test('a partial attempt launch is not armed: no start, no refresh, the seams named', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble()
  const state = projection(completeSources())
  assert.deepEqual([...state.missingSources()], [], 'the observation is complete, so the seams are the only reason')

  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    missingSeams: () => ['isolation', 'context'],
    clock,
  })

  const snap = await arming.arm()
  assert.equal(snap.armed, false)
  assert.equal(snap.reason, 'missing-seams')
  assert.deepEqual([...snap.missingSeams], ['isolation', 'context'])
  assert.match(snap.detail, /isolation, context/, 'the detail names every missing seam')
  assert.equal(scheduler.calls.start, 0, 'the startup tick, which would admit, was never asked for')
  assert.equal(catalog.calls.refresh, 0)
  assert.equal(snap.runtime.ticks, 0)
  assert.equal(clock.pendingSleeps, 0)

  // A deployment with nothing missing — a full launch or no runtime at all — arms.
  const whole = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(state, clock)),
    state,
    catalog: catalogDouble().observation,
    bindings: () => undefined,
    liveness: () => undefined,
    missingSeams: () => [],
    clock,
  })
  const armed = await whole.arm()
  assert.equal(armed.armed, true)
  assert.deepEqual([...armed.missingSeams], [])
  await whole.disarm('stopped')
  assert.throws(
    () => controller.createSchedulerArming({
      scheduler, state, catalog: catalog.observation, bindings: () => undefined, liveness: () => undefined, missingSeams: ['context'], clock,
    }),
    TypeError,
  )
})

test('an armed launch that loses a seam is disarmed on the next arm(), and a throwing resolver refuses', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const state = projection(completeSources())
  let missing = []
  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalogDouble().observation,
    bindings: () => undefined,
    liveness: () => undefined,
    missingSeams: () => missing,
    clock,
  })
  assert.equal((await arming.arm()).armed, true)

  // The committed early return still asks the seams: a launch that lost one since
  // the commit would claim work it cannot start.
  missing = ['context']
  const lost = await arming.arm()
  assert.equal(lost.armed, false)
  assert.equal(lost.reason, 'missing-seams')
  assert.match(lost.detail, /context/)
  assert.equal(scheduler.calls.stop, 1, 'the running timer was stopped, not left ticking')
  assert.equal(scheduler.snapshot().running, false)

  // A resolver that throws is an unreadable seam, never "nothing is missing", and
  // arm() still answers instead of rejecting.
  const throwing = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(state, clock)),
    state,
    catalog: catalogDouble().observation,
    bindings: () => undefined,
    liveness: () => undefined,
    missingSeams: () => { throw new Error('resolver broke') },
    clock,
  })
  const refused = await throwing.arm()
  assert.equal(refused.armed, false)
  assert.equal(refused.reason, 'missing-seams')
  assert.match(refused.detail, /could not be read: resolver broke/)
  assert.equal(throwing.snapshot().missingSeams.length, 1, 'a snapshot read while the resolver throws does not throw')
})

test('a complete observation is armed: catalog first, then the startup tick', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const events = []
  const catalog = catalogDouble(events)
  const sources = completeSources()
  const graph = emptyGraph()
  const state = controller.createSchedulerStateProjection({
    graph: {
      ready: async () => {
        events.push('graph-ready')
        return graph.ready()
      },
      get: graph.get,
    },
    catalog: catalog.observation,
    sources: {
      reviews: {
        read: () => {
          events.push('reviews-read')
          return sources.reviews.read()
        },
      },
      instances: sources.instances,
      agents: sources.agents,
      workspaces: sources.workspaces,
    },
  })
  assert.deepEqual([...state.missingSources()], [], 'the fixture must be complete for this claim to mean anything')

  const scheduler = spiedScheduler(buildScheduler(state, clock), events)
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
  })

  const snap = await arming.arm()
  assert.equal(snap.armed, true)
  assert.equal(snap.runtime.running, true, 'the runtime owns a live timer')
  assert.equal(snap.runtime.ticks, 1, 'the startup reconcile ran exactly once')
  assert.equal(snap.runtime.admissions, 0, 'nothing was admissible, and nothing was invented')
  assert.equal(snap.reason, undefined)
  assert.equal(snap.detail, undefined)
  assert.equal(scheduler.calls.start, 1)
  assert.deepEqual(
    events,
    ['refresh', 'start', 'catalog-read', 'graph-ready', 'reviews-read'],
    '§16.1: the catalog is observed before the timer is armed, and both happen before the first state read — one read of one tick',
  )
  await waitFor(() => clock.pendingSleeps === 1, 'the armed timer slept once')

  await arming.disarm('stopped')
  assert.equal(arming.snapshot().runtime.running, false)
  assert.equal(clock.pendingSleeps, 0, 'a disarmed scheduler holds no sleep')
  assert.equal(arming.snapshot().armed, false)
})

test('a refused catalog refresh is recorded and does not cancel the arming', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble([], { refuse: 'the model-catalog adapter is down' })
  const state = projection(completeSources())
  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
  })

  const snap = await assert.doesNotReject(() => arming.arm()).then(() => arming.snapshot())
  assert.equal(catalog.calls.refresh, 1)
  assert.equal(snap.lastRefreshError, 'the model-catalog adapter is down', 'the refusal is recorded, not swallowed')
  assert.match(snap.detail, /catalog observation was refused/, '§10.2: the refusal is stated in the detail as well')
  assert.equal(snap.armed, true, 'У1: the arming continues past a refused observation')
  assert.equal(snap.runtime.running, true)
  assert.equal(snap.runtime.ticks, 1, 'the tick still read the world, catalog or not')
  assert.equal(scheduler.calls.start, 1)
  await arming.disarm('stopped')
})

test('a refused startup tick is recorded as the first failure and does not disarm', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble()
  const state = controller.createSchedulerStateProjection({
    graph: {
      ready: async () => {
        throw new Error('the taskgraph adapter is unavailable')
      },
      get: async () => {
        throw new Error('unreachable')
      },
    },
    catalog: catalog.observation,
    sources: completeSources(),
  })
  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
  })

  const snap = await assert.doesNotReject(() => arming.arm()).then(() => arming.snapshot())
  assert.equal(snap.armed, true, 'У1: the startup tick is a probe, not a condition of arming')
  assert.equal(snap.runtime.running, true, 'the timer is still armed for the next tick')
  assert.equal(snap.runtime.ticks, 0, 'the tick failed, so it counted no tick')
  assert.equal(snap.runtime.consecutiveFailures, 1, 'the refusal is the first of the runtime\'s own series')
  assert.equal(snap.runtime.lastError, 'the taskgraph adapter is unavailable')
  assert.match(snap.detail, /startup tick failed/)
  assert.ok(snap.detail.includes('the taskgraph adapter is unavailable'), 'the detail carries the cause')
  assert.equal(scheduler.calls.start, 1)
  assert.equal(scheduler.calls.stop, 0, 'a failed tick never stops the timer')

  await arming.disarm('stopped')
  assert.equal(arming.snapshot().runtime.running, false)
})

test('arm() is idempotent: a second call neither re-observes nor restarts', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble()
  const state = projection(completeSources())
  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
  })

  const first = await arming.arm()
  const second = await arming.arm()
  const third = await arming.arm()
  assert.equal(first.armed, true)
  assert.equal(second.armed, true)
  assert.equal(third.armed, true)
  assert.equal(scheduler.calls.start, 1, 'the runtime was started once')
  assert.equal(catalog.calls.refresh, 1, 'the catalog was observed once')
  assert.equal(third.runtime.ticks, 1, 'no extra tick was run by the repeat calls')
  assert.equal(third.reason, undefined)
  await arming.disarm('stopped')
})

test('disarm() stops the timer, records why, and is idempotent', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble()
  const state = projection(completeSources())
  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
  })

  await arming.arm()
  await arming.disarm('stopped')

  const stopped = arming.snapshot()
  assert.equal(stopped.armed, false)
  assert.equal(stopped.reason, 'stopped')
  assert.equal(stopped.runtime.running, false)
  const ticks = stopped.runtime.ticks

  await assert.doesNotReject(() => arming.disarm('stopped'))
  const again = arming.snapshot()
  assert.equal(again.armed, false)
  assert.equal(again.reason, 'stopped')
  assert.equal(again.runtime.running, false)
  assert.equal(again.runtime.ticks, ticks, 'a second disarm advances nothing')

  await clock.advance(10 * INTERVAL)
  await settle()
  assert.equal(arming.snapshot().runtime.ticks, ticks, 'a disarmed timer runs no further tick')
  assert.equal(clock.pendingSleeps, 0)
})

test('the safety port closes what the platform stopped listing, once per safety tick', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const catalog = catalogDouble()
  const state = projection(completeSources())
  const store = bindingsDouble({ closed: [CLOSED_ROW] })
  const live = livenessDouble(['S-1', 'S-2'])
  /** The root's own shape: the scheduler takes the port, the arming takes the scheduler. */
  let arming
  const scheduler = spiedScheduler(buildScheduler(state, clock, {
    safety: { reconcile: () => arming.safety.reconcile() },
  }))
  arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => store.store,
    liveness: () => live.port,
    clock,
  })

  await arming.arm()
  assert.equal(arming.snapshot().runtime.ticks, 1)
  assert.equal(arming.snapshot().safety.passes, 1, 'the startup tick is a safety tick (§16.1)')
  assert.equal(store.calls.length, 1)
  assert.deepEqual([...store.calls[0].liveSessions], ['S-1', 'S-2'])
  assert.deepEqual(
    { ...store.calls[0].meta },
    { operationId: 'scheduler-safety-reconcile', correlationId: 'scheduler' },
    'the reconcile carries the stable identity, not a per-tick one',
  )
  assert.equal(arming.snapshot().safety.closed, 1)

  await clock.advance(INTERVAL)
  await waitFor(() => arming.snapshot().runtime.ticks === 2, 'the safety timer ticked')
  assert.equal(arming.snapshot().safety.passes, 2, 'the timer tick reconciles too')
  assert.equal(store.calls.length, 2)
  assert.equal(arming.snapshot().safety.closed, 2, 'closed counts every row every pass closed')
  assert.equal(scheduler.snapshot().safetyRuns, 2, 'the runtime called the port on both safety ticks')

  await scheduler.kick({ source: 'event', event: 'task.ready' })
  assert.equal(arming.snapshot().safety.passes, 2, 'an event tick compensates nothing (§16.2)')

  await arming.disarm('stopped')
  assert.equal(clock.pendingSleeps, 0)
})

test('a missing store or liveness port is skipped and counted, never invented', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  let store
  let port
  const storeDouble = bindingsDouble({ closed: [CLOSED_ROW] })
  const live = livenessDouble(['S-1'])
  const arming = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(projection(completeSources()), clock)),
    state: projection(completeSources()),
    catalog: catalogDouble().observation,
    bindings: () => store,
    liveness: () => port,
    clock,
  })

  await arming.safety.reconcile()
  assert.equal(arming.snapshot().safety.skipped, 1, 'no store: the pass is skipped')
  assert.equal(storeDouble.calls.length, 0)

  store = storeDouble.store
  await arming.safety.reconcile()
  assert.equal(arming.snapshot().safety.skipped, 2, 'no liveness port: the pass is skipped')

  port = live.port
  await arming.safety.reconcile()
  const snap = arming.snapshot()
  assert.equal(snap.safety.passes, 3, 'every call is a pass, skipped or not')
  assert.equal(snap.safety.skipped, 2, 'a composed deployment does not keep skipping')
  assert.equal(snap.safety.closed, 1, 'the composed pass really closed the row')
  assert.equal(snap.safety.failures, 0)
  assert.equal(snap.safety.unknownLiveness, 0)
  assert.equal(storeDouble.calls.length, 1)
})

test('an unenumerable registry closes nothing: unknown is not zero', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const store = bindingsDouble({ closed: [CLOSED_ROW] })
  const live = livenessDouble(undefined)
  const arming = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(projection(completeSources()), clock)),
    state: projection(completeSources()),
    catalog: catalogDouble().observation,
    bindings: () => store.store,
    liveness: () => live.port,
    clock,
  })

  await arming.safety.reconcile()
  const snap = arming.snapshot()
  assert.equal(live.calls.liveSessions, 1, 'the port was asked')
  assert.equal(store.calls.length, 0, 'the store was never asked to reconcile against an unknown roster')
  assert.equal(snap.safety.unknownLiveness, 1)
  assert.equal(snap.safety.closed, 0, 'not one row was closed')
  assert.equal(snap.safety.failures, 0, 'cannot say is not a failure')
  assert.equal(snap.safety.passes, 1)

  await arming.safety.reconcile()
  assert.equal(arming.snapshot().safety.unknownLiveness, 2, 'the counter states the uncertainty each time')
  assert.equal(store.calls.length, 0)
})

test('a refused or throwing store counts a failure and never fails the tick', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const refusing = bindingsDouble({ refuse: 'write refused: SECURITY_DENIED' })
  const arming = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(projection(completeSources()), clock)),
    state: projection(completeSources()),
    catalog: catalogDouble().observation,
    bindings: () => refusing.store,
    liveness: () => livenessDouble(['S-1']).port,
    clock,
  })

  await assert.doesNotReject(() => arming.safety.reconcile())
  const refused = arming.snapshot().safety
  assert.equal(refused.failures, 1)
  assert.equal(refused.lastError, 'write refused: SECURITY_DENIED')
  assert.equal(refused.closed, 0)
  assert.equal(refused.passes, 1)

  const throwing = bindingsDouble({ thrown: 'the database is closed' })
  const other = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(projection(completeSources()), clock)),
    state: projection(completeSources()),
    catalog: catalogDouble().observation,
    bindings: () => throwing.store,
    liveness: () => livenessDouble([]).port,
    clock,
  })

  await assert.doesNotReject(() => other.safety.reconcile())
  const threw = other.snapshot().safety
  assert.equal(threw.failures, 1, 'an exception from the store is a counted failure')
  assert.equal(threw.lastError, 'the database is closed')
  assert.equal(threw.closed, 0, 'nothing was closed by a store that threw')

  // The failure is sticky: a later successful pass adds to `closed` without
  // rewriting history.
  const recovered = bindingsDouble({ closed: ['S-9'] })
  const third = controller.createSchedulerArming({
    scheduler: spiedScheduler(buildScheduler(projection(completeSources()), clock)),
    state: projection(completeSources()),
    catalog: catalogDouble().observation,
    bindings: () => recovered.store,
    liveness: () => livenessDouble([]).port,
    clock,
  })
  await third.safety.reconcile()
  assert.equal(third.snapshot().safety.failures, 0)
  assert.equal(third.snapshot().safety.closed, 1)
})

test('diagnostics write one line per transition, never one per tick', async () => {
  const clock = new adapterTesting.FakeClock(NOW)
  let missing = ['instances']
  const catalog = catalogDouble()
  const state = {
    missingSources: () => missing,
    read: () => observation(),
  }
  const scheduler = spiedScheduler(buildScheduler(state, clock))
  const arming = controller.createSchedulerArming({
    scheduler,
    state,
    catalog: catalog.observation,
    bindings: () => undefined,
    liveness: () => undefined,
    clock,
    diagnostics: true,
  })

  const lines = []
  const original = process.stderr.write
  process.stderr.write = chunk => {
    lines.push(String(chunk))
    return true
  }
  try {
    const refused = await arming.arm()
    assert.equal(refused.armed, false)
    assert.equal(lines.length, 1, 'the transition into "not armed" is one line')
    assert.match(lines[0], /scheduler not armed \(incomplete-observation\): missing sources: instances/)

    await arming.arm()
    assert.equal(lines.length, 1, 'asking again is not a transition')

    missing = []
    const armed = await arming.arm()
    assert.equal(armed.armed, true)
    assert.equal(lines.length, 2, 'the transition into "armed" is one line')
    assert.match(lines[1], new RegExp(`scheduler armed at ${NOW}`), 'the line carries the injected clock reading')

    await waitFor(() => clock.pendingSleeps === 1, 'the armed timer slept')
    await clock.advance(INTERVAL)
    await waitFor(() => scheduler.snapshot().ticks === 2, 'the timer ticked again')
    assert.equal(lines.length, 2, 'a tick is not a transition: nothing was written for it')

    await arming.disarm('stopped')
    assert.equal(lines.length, 3, 'the transition into "disarmed" is one line')
    assert.match(lines[2], /scheduler disarmed \(stopped\)/)
    assert.match(lines[2], new RegExp(`at ${NOW + INTERVAL}`), 'the disarm line carries the clock reading too')

    await arming.disarm('stopped')
    assert.equal(lines.length, 3, 'a repeated disarm is not a transition')
  } finally {
    process.stderr.write = original
  }

  assert.equal(clock.pendingSleeps, 0)
})
