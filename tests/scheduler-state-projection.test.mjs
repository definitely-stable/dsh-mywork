/**
 * Controller scheduler-state projection: authoritative sources are distinguished
 * from missing sources, graph readiness is re-read as full tasks, and the
 * scheduler consumes an already-observed model catalog without refreshing it.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('scheduler-state projection tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages', 'adapter-sdk', 'lib', 'index.js')).href)
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages', 'adapter-sdk', 'lib', 'testing.js')).href)
const contracts = await import(pathToFileURL(join(repoRoot, 'packages', 'contracts', 'lib', 'index.js')).href)

/**
 * An adapter registry whose task graph answers with no ready task.
 *
 * A bare application has no mounted adapter, so its graph port refuses and no
 * reconcile can ever settle — which would leave "the projection is complete"
 * unobservable at the composition root. Mounting the one adapter a tick needs
 * turns a complete observation into a settled tick, and the instance source is
 * then read as part of it.
 */
function taskGraphRegistry() {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'scheduler-state-projection-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => ({
      ready: async () => [],
      get: async id => {
        throw new Error(`the scheduler-state fixture has no ready task: ${String(id)}`)
      },
    }),
  })
  return registry
}

function task(id, overrides = {}) {
  return {
    id,
    workspaceId: 'W-1',
    title: `task ${id}`,
    description: 'projection fixture',
    state: 'ready',
    revision: 1,
    dependsOn: [],
    ...overrides,
  }
}

function graph(tasks, readyIds = Object.keys(tasks)) {
  const getCalls = []
  let readyCalls = 0
  return {
    getCalls,
    get readyCalls() {
      return readyCalls
    },
    async ready() {
      readyCalls += 1
      return readyIds.map(id => ({ id, state: 'ready' }))
    },
    async get(id) {
      getCalls.push(id)
      const value = tasks[id]
      if (value === undefined) throw new Error(`missing fixture task ${id}`)
      return value
    },
  }
}

function sources(overrides = {}) {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
    agents: { read: () => [] },
    workspaces: { read: () => [] },
    ...overrides,
  }
}

function catalogSource(snapshot = { providers: [], models: [], outages: [] }) {
  return { read: () => snapshot }
}

/** One open instance binding row, shaped as the binding store hands it out. */
function bindingRow(overrides = {}) {
  return {
    sessionId: 'S-1',
    instanceId: 'mywork-instance-S-1',
    agentId: 'Neo-1',
    workspaceId: 'W-1',
    attemptId: 'A-1',
    resource: 'model-active',
    producer: 'attempt-run',
    openedAt: 1_000,
    ...overrides,
  }
}

/**
 * The instance slice's three lazy resolvers over local fakes.
 *
 * The instance source is a composition boundary, not a store: it reads the
 * binding rows, the team state, and the platform liveness port through
 * resolvers, and each test removes exactly one of them.
 */
function instanceDeps(overrides = {}) {
  return {
    bindings: () => ({ openBindings: () => [bindingRow()] }),
    team: () => ({
      agents: () => [{ identity: { id: 'Neo-1', roleId: 'backend-developer' }, blueprint: { pool: 'workers' } }],
      workspaces: () => [{ workspaceId: 'W-1' }],
    }),
    liveness: () => ({ isLive: sessionId => sessionId === 'S-1', liveSessions: () => ['S-1'] }),
    ...overrides,
  }
}

/** The projection sources other than `instances`, so only that slot varies. */
function siblingSources(overrides = {}) {
  return {
    reviews: { read: () => [] },
    agents: { read: () => [] },
    workspaces: { read: () => [] },
    ...overrides,
  }
}

test('missing runtime sources fail closed before the task graph is touched', async () => {
  const tasks = graph({ 'T-1': task('T-1') })
  const projection = controller.createSchedulerStateProjection({ graph: tasks, catalog: catalogSource() })

  // No runtime source is composed here at all: every required slot is missing.
  assert.deepEqual(
    projection.missingSources(),
    ['reviews', 'instances', 'agents', 'workspaces'],
  )
  assert.equal(Object.isFrozen(projection.missingSources()), true)

  await assert.rejects(
    projection.read(),
    error => {
      assert.equal(controller.isControllerRuntimeError(error), true)
      assert.equal(error.code, 'state-unavailable')
      assert.deepEqual(error.details.missingSources, ['reviews', 'instances', 'agents', 'workspaces'])
      return true
    },
  )
  assert.equal(tasks.readyCalls, 0, 'an incomplete projection must not perform a partial graph read')
})

test('an unavailable cached catalog fails before any TaskGraph or runtime source read starts', async () => {
  const tasks = graph({ 'T-1': task('T-1') })
  let sourceReads = 0
  const countedSources = sources({
    reviews: { read: () => { sourceReads += 1; return [] } },
    instances: { read: () => { sourceReads += 1; return [] } },
    agents: { read: () => { sourceReads += 1; return [] } },
    workspaces: { read: () => { sourceReads += 1; return [] } },
  })
  const unavailable = Object.assign(new Error('catalog not observed'), { code: 'state-unavailable' })
  const projection = controller.createSchedulerStateProjection({
    graph: tasks,
    catalog: { read: () => { throw unavailable } },
    sources: countedSources,
  })

  await assert.rejects(projection.read(), error => error === unavailable)
  assert.equal(tasks.readyCalls, 0)
  assert.equal(sourceReads, 0, 'a catalog prerequisite failure must not launch a partial state observation')
})

test('ready references are expanded once and a task that moved meanwhile is dropped', async () => {
  const tasks = graph(
    {
      'T-1': task('T-1', { dependsOn: ['T-0'] }),
      'T-2': task('T-2', { state: 'assigned', assignee: 'Neo-1', activeAttemptId: 'A-1' }),
    },
    ['T-1', 'T-1', 'T-2'],
  )
  const projection = controller.createSchedulerStateProjection({ graph: tasks, catalog: catalogSource(), sources: sources() })

  const observed = await projection.read()
  assert.deepEqual(observed.workers.map(entry => entry.task.id), ['T-1'])
  assert.deepEqual(tasks.getCalls, ['T-1', 'T-2'], 'duplicate ready refs must not duplicate graph reads')
  assert.equal(Object.isFrozen(observed), true)
  assert.equal(Object.isFrozen(observed.workers), true)
  assert.equal(Object.isFrozen(observed.workers[0]), true)
  assert.equal(Object.isFrozen(observed.workers[0].task), true)
  assert.equal(Object.isFrozen(observed.workers[0].task.dependsOn), true)
  assert.deepEqual(observed.catalog, { providers: [], models: [], outages: [] })
})

test('the projection reads a cached catalog snapshot and never asks it to refresh', async () => {
  let reads = 0
  let refreshes = 0
  const snapshot = {
    providers: [{ id: 'observed', name: 'Observed' }],
    models: [{ provider: 'observed', id: 'm-1', name: 'Model 1' }],
    outages: [],
  }
  const catalog = {
    read() {
      reads += 1
      return snapshot
    },
    refresh() {
      refreshes += 1
      throw new Error('scheduler-state projection must never refresh the catalog')
    },
  }
  const projection = controller.createSchedulerStateProjection({
    graph: graph({}),
    catalog,
    sources: sources(),
  })

  const first = await projection.read()
  const second = await projection.read()
  assert.equal(reads, 2, 'each state read takes exactly one already-observed snapshot')
  assert.equal(refreshes, 0, 'a scheduler state read performs no catalog/provider I/O')
  assert.deepEqual(first.catalog, snapshot)
  assert.deepEqual(second.catalog, snapshot)
  assert.notEqual(first.catalog, snapshot, 'the projection owns the snapshot it hands to policy')
  assert.equal(Object.isFrozen(first.catalog), true)
  assert.equal(Object.isFrozen(first.catalog.providers), true)
})

test('composed collection sources are read into owned frozen arrays', async () => {
  const reviewRows = [{ reviewId: 'R-1', taskId: 'T-1', workspaceId: 'W-1' }]
  const instanceRows = [{ instanceId: 'I-1' }]
  const agentRows = [{ identity: { id: 'Neo-1' } }]
  const workspaceRows = [{ workspaceId: 'W-1' }]
  const projection = controller.createSchedulerStateProjection({
    graph: graph({}),
    catalog: catalogSource(),
    sources: sources({
      reviews: { read: () => reviewRows },
      instances: { read: () => instanceRows },
      agents: { read: () => agentRows },
      workspaces: { read: () => workspaceRows },
    }),
  })

  const observed = await projection.read()
  reviewRows.push({ reviewId: 'R-2', taskId: 'T-2', workspaceId: 'W-1' })
  reviewRows[0].workspaceId = 'W-mutated'
  instanceRows[0].instanceId = 'I-mutated'
  agentRows[0].identity.id = 'mutated-agent'
  workspaceRows[0].workspaceId = 'W-mutated'
  assert.equal(observed.reviews.length, 1, 'the observation must not retain the source array identity')
  assert.equal(observed.reviews[0].workspaceId, 'W-1', 'nested source mutation must not rewrite a snapshot')
  assert.equal(observed.instances[0].instanceId, 'I-1')
  assert.equal(observed.agents[0].identity.id, 'Neo-1')
  assert.equal(observed.workspaces[0].workspaceId, 'W-1')
  for (const field of ['reviews', 'instances', 'agents', 'workspaces']) {
    assert.equal(Object.isFrozen(observed[field]), true, `${field} array must be frozen`)
    assert.equal(Object.isFrozen(observed[field][0]), true, `${field} values must be frozen`)
  }
  assert.equal(Object.isFrozen(observed.agents[0].identity), true, 'nested agent data must be frozen')
})


test('the instances slot stops being missing exactly when its source is composed', async () => {
  const instanceSource = controller.createInstanceSchedulerSource(instanceDeps())
  const tasks = graph({})

  // The two projections differ in one slot only, so the difference in the
  // diagnostic can only come from that slot.
  const uncomposed = controller.createSchedulerStateProjection({
    graph: tasks,
    catalog: catalogSource(),
    sources: siblingSources(),
  })
  const composed = controller.createSchedulerStateProjection({
    graph: graph({}),
    catalog: catalogSource(),
    sources: siblingSources({ instances: instanceSource }),
  })

  assert.deepEqual(
    uncomposed.missingSources(),
    ['instances'],
    'a projection without the instance source must still report it missing',
  )
  assert.deepEqual(
    composed.missingSources(),
    [],
    'a composed instance source must satisfy the instances slot',
  )

  await assert.rejects(
    uncomposed.read(),
    error => {
      assert.equal(controller.isControllerRuntimeError(error), true)
      assert.equal(error.code, 'state-unavailable')
      assert.deepEqual(
        error.details.missingSources,
        ['instances'],
        'the one absent source must be the only reason for the refusal',
      )
      return true
    },
  )
  assert.equal(tasks.readyCalls, 0, 'an incomplete projection must not perform a partial graph read')
})

test('a composed instance source carries its whole observation into the scheduler state', async () => {
  const projection = controller.createSchedulerStateProjection({
    graph: graph({}),
    catalog: catalogSource(),
    sources: siblingSources({ instances: controller.createInstanceSchedulerSource(instanceDeps()) }),
  })

  const observed = await projection.read()
  assert.equal(observed.instances.length, 1, 'the observation must carry the instance, never an empty placeholder')
  // All six fields of SchedulerInstanceObservation: the identity of the
  // instance, the identity it was mounted from, the pool and role it charges,
  // the workspace it works in, and the resource state it holds.
  assert.deepEqual(
    observed.instances[0],
    {
      instanceId: 'mywork-instance-S-1',
      agentId: 'Neo-1',
      pool: 'workers',
      roleId: 'backend-developer',
      workspaceId: 'W-1',
      resource: 'model-active',
    },
    'every observation field must reach the scheduler state unchanged',
  )
  assert.equal(Object.isFrozen(observed.instances), true)
  assert.equal(Object.isFrozen(observed.instances[0]), true)
})

test('an uncomposed resolver inside the instance source refuses the read instead of observing nothing', async () => {
  const cases = [
    ['bindings', 'binding-store-not-composed'],
    ['team', 'team-state-not-composed'],
    ['liveness', 'liveness-not-composed'],
  ]

  for (const [resolver, reason] of cases) {
    const projection = controller.createSchedulerStateProjection({
      graph: graph({}),
      catalog: catalogSource(),
      sources: siblingSources({
        instances: controller.createInstanceSchedulerSource(instanceDeps({ [resolver]: () => undefined })),
      }),
    })

    // An absent resolver is not an empty collection: the projection must refuse
    // rather than hand policy an observation with no instances at all.
    await assert.rejects(
      projection.read(),
      error => {
        assert.equal(controller.isControllerRuntimeError(error), true, `${resolver}: the refusal must be typed`)
        assert.equal(error.code, 'state-unavailable', `${resolver}: a missing resolver is not an idle instance set`)
        assert.equal(error.details.source, 'instances', `${resolver}: the refusal must name the instance source`)
        assert.equal(error.details.reason, reason, `${resolver}: the refusal must name the absent resolver`)
        return true
      },
    )
  }
})

test('the composition root exposes an unarmed scheduler that refuses an incomplete state', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-scheduler-state-'))
  const app = controller.createMyWorkApplication({ dshHome: home })
  try {
    await app.start()
    assert.notEqual(app.scheduler, undefined, 'an active controller still composes the scheduler service')
    await assert.rejects(
      app.scheduler.reconcile(),
      error => {
        assert.equal(controller.isControllerRuntimeError(error), true)
        assert.equal(error.code, 'state-unavailable')
        assert.deepEqual(error.details.missingSources, ['instances'])
        return true
      },
    )
    // No platform registry was handed to this deployment, so the root composes
    // no instance source at all: the slot is missing rather than present and
    // permanently refusing.
    assert.equal(app.instances, undefined, 'without a registry the root composes no instance source')
    assert.deepEqual(app.admissions, [], 'an incomplete observation cannot produce an admission')
    assert.equal(
      app.scheduler.snapshot().running,
      false,
      'the guard refuses an incomplete observation: without a liveness port there is nothing to arm',
    )
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

/**
 * Start one controller over a throwaway home and hand it to one scenario.
 *
 * Every scenario gets its own home: an application that composed nothing must
 * never be observed through state another application left behind.
 */
async function withApp(options, scenario) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-scheduler-state-'))
  const app = controller.createMyWorkApplication({ dshHome: home, ...options })
  try {
    await app.start()
    await scenario(app)
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('the composition root composes the instance source exactly when a registry is provided', async () => {
  // A registry that can enumerate: it sees no sessions, which is a known zero.
  // The projection is complete, so the scheduler reconciles over a genuine empty
  // observation instead of refusing it as an incomplete one.
  await withApp(
    {
      adapters: taskGraphRegistry(),
      agentLiveness: controller.createAgentLivenessPort({ get: () => undefined, list: () => [] }),
    },
    async app => {
      assert.notEqual(app.instances, undefined, 'a provided registry composes the instance source')
      assert.notEqual(app.schedulerArming, undefined, 'an active controller composes and exposes its arming')
      // §16.1: a complete observation is armed on activation. The reading is
      // taken *before* the reconcile below and not after it, so the assertion
      // can never be satisfied by the tick the scenario then runs: what arms is
      // `app.start()`, and a tick neither arms nor disarms the timer.
      const onActivation = app.schedulerArming.snapshot()
      assert.equal(onActivation.armed, true, 'a complete observation is armed on activation, not by a tick')
      assert.equal(onActivation.reason, undefined, 'an armed deployment records no refusal reason')
      // A tick reads the already-observed catalog before any runtime source, so
      // the deployment has to complete one observation first. This registry
      // mounts no catalog adapter, which is itself an observation: no provider.
      await app.catalog.refresh()
      const plan = await app.scheduler.reconcile()
      assert.equal(plan.kick.source, 'reconcile', 'the complete projection must reach a settled tick')
      assert.deepEqual(plan.admissions, [], 'an empty observation cannot admit work')
      assert.deepEqual(app.admissions, [], 'the admission sink stays empty too')
      assert.equal(
        app.scheduler.snapshot().running,
        true,
        'the safety timer is armed by the activation: reconcile() runs a tick over the timer it finds, it never arms one',
      )
      const enumerated = app.instances.diagnostics()
      assert.equal(enumerated.live, 0, 'no binding row is live in a fresh deployment')
      assert.deepEqual(enumerated.stale, [], 'no binding row is stale either')
      assert.equal(
        enumerated.unboundLiveSessions,
        0,
        'a registry that enumerates nobody is a known zero, not an unknown count',
      )
    },
  )

  // A registry that cannot enumerate: liveness of one session is still answered
  // through `get`, so the source is composed and reads an empty binding table as
  // an empty observation — while the count of unbound live sessions stays
  // unknown rather than being rounded to zero.
  await withApp(
    {
      adapters: taskGraphRegistry(),
      agentLiveness: controller.createAgentLivenessPort({ get: () => undefined }),
    },
    async app => {
      assert.notEqual(app.instances, undefined, 'enumeration is optional; the source is still composed')
      assert.deepEqual(
        await app.instances.read(),
        [],
        'an empty binding table is a genuine empty observation, not a refusal',
      )
      await app.catalog.refresh()
      await app.scheduler.reconcile()
      const unenumerable = app.instances.diagnostics()
      assert.equal(unenumerable.live, 0, 'no binding row is live in a fresh deployment')
      assert.deepEqual(unenumerable.stale, [], 'no binding row is stale either')
      assert.equal(
        unenumerable.unboundLiveSessions,
        undefined,
        'unknown is not zero: a registry without list() must not report an observed zero',
      )
    },
  )
})

/**
 * A fake clock that remembers every delay it was asked to sleep for.
 *
 * `pendingSleeps` alone cannot say *which* timer is waiting: the controller's
 * own heartbeat sleeps on the same injected clock (its `leaseMs / 3`), so one
 * pending sleep is true with and without an armed scheduler. The delay is the
 * fact that tells the safety timer apart from the heartbeat.
 */
class RecordingClock extends adapterTesting.FakeClock {
  constructor(startMs) {
    super(startMs)
    /** Every delay handed to {@link RecordingClock.sleep}, in call order. */
    this.delays = []
  }

  sleep(ms, signal) {
    this.delays.push(ms)
    return super.sleep(ms, signal)
  }
}

test('arming happens on activation and is lifted by the stop', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-scheduler-state-'))
  const clock = new RecordingClock(1_000)
  const intervalMs = contracts.DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock,
    // The graph adapter is what makes the startup tick settle: without it the
    // tick fails `ADAPTER_UNAVAILABLE` and a deployment is armed with a failing
    // first tick (У1), which is not the arming this scenario is about.
    adapters: taskGraphRegistry(),
    agentLiveness: controller.createAgentLivenessPort({ get: () => undefined, list: () => [] }),
  })
  // A stopped application drops both surfaces from its composition, so the
  // readings taken after the stop must come from the objects the stop acted on.
  let arming
  let scheduler
  try {
    await app.start()
    arming = app.schedulerArming
    scheduler = app.scheduler
    const armed = arming.snapshot()
    assert.equal(armed.armed, true, 'a complete observation is armed on activation')
    assert.equal(armed.reason, undefined, 'an armed deployment records no refusal reason')
    assert.equal(armed.runtime.running, true, 'the armed deployment owns a live timer')
    assert.equal(
      armed.runtime.ticks >= 1,
      true,
      'the arming is read over a settled startup tick, not over a refused one',
    )
    // The delay, and not a count of pending sleeps: the heartbeat waits on this
    // same clock, so "something sleeps" is also true of a deployment that never
    // armed anything. Only the reconcile interval belongs to the safety timer.
    assert.equal(
      clock.delays.filter(delay => delay === intervalMs).length,
      1,
      `the armed safety timer waits on exactly one sleep of ${String(intervalMs)} ms;`
      + ' the heartbeat sleeps on its own delay, so a bare count of sleepers is not this evidence',
    )
    assert.equal(
      clock.pendingSleeps >= 1,
      true,
      'a weak companion to the delay above: something waits, and the delay says which timer it is',
    )
  } finally {
    await app.stop()
  }

  try {
    const delaysAtStop = clock.delays.length
    const stopped = arming.snapshot()
    assert.equal(stopped.armed, false, 'the stop lifts the arming: armed only on activation, disarmed on shutdown')
    assert.equal(stopped.reason, 'stopped', 'the disarm records why it happened')
    assert.equal(stopped.runtime.running, false, 'the runtime timer is down')
    assert.equal(clock.pendingSleeps, 0, 'not one sleep of the timer survives the shutdown')
    // Time moves after the stop: a timer that leaked would come back for another
    // round here, which is exactly what "no sleep left" has to exclude.
    await clock.advance(intervalMs * 10)
    assert.equal(clock.pendingSleeps, 0, 'a stopped controller never re-sleeps')
    assert.equal(
      clock.delays.length,
      delaysAtStop,
      'the stop adds no further delay: no timer asked for another interval',
    )
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
