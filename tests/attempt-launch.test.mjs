/**
 * The launch of one attempt, at its own level (step 6; architecture §9, §16.2).
 *
 * `worker-production.test.mjs` proves the pipeline end to end over the real
 * composition; this suite proves the *rules* that make the pipeline safe to run,
 * and it proves them by refusing rather than by succeeding — which is why it needs
 * no store, no saga and no session:
 *
 * - the right to run is read **before** anything else, so a closed gate performs
 *   neither a read nor a write (the property step 4 established);
 * - a decision this deployment cannot execute is not claimed at all, so the task's
 *   only lease slot is never held by work that cannot start;
 * - the surface is bounded and counted the way every other journal here is, and an
 *   eviction is a number rather than a silence.
 *
 * What this suite deliberately does **not** claim: the order of the ports, the
 * settlement and the instance binding. Those need the real worker and the real
 * store and are asserted in `worker-production.test.mjs`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { adapterTesting, contracts, evidence, execution, lease, storage } from './lib/fixtures.mjs'

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** Temporary directories this suite creates, removed at the end. */
const tempDirs = []

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-attempt-launch-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** A clock that never moves unless a test moves it. */
function clock() {
  return new adapterTesting.FakeClock(1_000)
}

/** A decision shaped as the scheduler hands it over; only the fields read here are stated. */
function decision(overrides = {}) {
  return {
    kind: 'worker',
    workspaceId: 'W-1',
    pool: 'workers',
    roleId: 'worker',
    agentId: 'Neo-1',
    blueprintId: 'BP-1',
    taskId: 'T-1',
    rank: { priority: 0, agingMs: 0, agingBonus: 0, score: 0 },
    budgetScopes: [],
    ...overrides,
  }
}

/** A declared identity whose blueprint names the preset a session is composed under. */
function agent(overrides = {}) {
  return {
    identity: { id: 'Neo-1' },
    role: { id: 'worker', contractRevision: 11, strategyRevision: 12 },
    blueprint: { id: 'BP-1', revision: 13, preset: 'mywork-worker', roleId: 'worker' },
    ...overrides,
  }
}

/** A graph that answers one task, or throws. */
function graphThat(answer) {
  return {
    async get() {
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

/** A launch whose every seam is a recording double; each test overrides what it exercises. */
function launchWith(overrides = {}) {
  const calls = { store: 0, worker: 0, agents: 0, graph: 0, admitting: 0 }
  const launch = controller.createAttemptLaunch({
    worker: () => {
      calls.worker += 1
      return undefined
    },
    store: () => {
      calls.store += 1
      return undefined
    },
    graph: {
      async get() {
        calls.graph += 1
        return { revision: 7, title: 'the task', description: 'its description' }
      },
    },
    agents: async () => {
      calls.agents += 1
      return [agent()]
    },
    admitting: () => {
      calls.admitting += 1
      return true
    },
    bindings: () => undefined,
    leaseMs: 60_000,
    clock: clock(),
    ...overrides,
  })
  return { launch, calls }
}

test('the launch refuses to be composed without its resolvers', () => {
  assert.throws(() => controller.createAttemptLaunch({}), TypeError)
  assert.throws(
    () => controller.createAttemptLaunch({ admitting: () => true, store: () => undefined, graph: {} }),
    TypeError,
    'a graph without get() is a composition mistake, not a launch that does nothing',
  )
})

test('the right to run is read first: a closed gate touches nothing (step 4 property)', async () => {
  const { launch, calls } = launchWith({ admitting: () => false })
  const record = await launch.launch({ admission: decision(), attemptId: 'attempt-1', operationId: 'op-1' })

  assert.equal(record.outcome, 'deferred')
  assert.equal(record.code, 'ADMISSION_CLOSED')
  assert.equal(calls.store, 0, 'no store was resolved')
  assert.equal(calls.graph, 0, 'no task was read')
  assert.equal(calls.agents, 0, 'no identity was read')
  assert.equal(calls.worker, 0, 'no worker was resolved')
})

test('a gate that cannot be read is a deferral, not a launch', async () => {
  const { launch, calls } = launchWith({
    admitting: () => {
      throw new Error('the lease handle is gone')
    },
  })
  const record = await launch.launch({ admission: decision(), attemptId: 'attempt-1', operationId: 'op-1' })

  assert.equal(record.outcome, 'deferred')
  assert.equal(record.code, 'ADMISSION_UNREADABLE')
  assert.match(record.reason, /lease handle is gone/)
  assert.equal(calls.store, 0)
})

test('without a store or a worker nothing is read: the launch says so and stops', async () => {
  const noStore = launchWith()
  const refused = await noStore.launch.launch({ admission: decision(), attemptId: 'attempt-1', operationId: 'op-1' })
  assert.equal(refused.outcome, 'refused')
  assert.equal(refused.code, 'STORE_UNAVAILABLE')
  assert.equal(noStore.calls.worker, 0, 'the worker is not consulted before the store exists')

  const noWorker = launchWith({ store: () => ({}), worker: () => undefined })
  const unreachable = await noWorker.launch.launch({ admission: decision(), attemptId: 'attempt-1', operationId: 'op-1' })
  assert.equal(unreachable.outcome, 'refused')
  assert.equal(unreachable.code, 'WORKER_UNAVAILABLE')
})

test('the pre-check refuses a decision this deployment cannot execute, and does not claim it', async () => {
  const unknownPreset = launchWith({ agents: async () => [] })
  const refused = await unknownPreset.launch.precheck(decision())
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'AGENT_PRESET_UNKNOWN')
  assert.equal(unknownPreset.calls.graph, 0, 'a decision with no preset never reaches the graph')
  assert.equal(unknownPreset.launch.entries().length, 1, 'the refusal is recorded, not silent')

  const unknownTask = launchWith({ graph: graphThat(new Error('no such task')) })
  const missing = await unknownTask.launch.precheck(decision())
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'TASK_NOT_FOUND')

  const fine = launchWith()
  assert.deepEqual(await fine.launch.precheck(decision()), { ok: true })
  assert.equal(fine.launch.entries().length, 0, 'a pre-check that passes records nothing')
})

test('the pre-check leaves a closed gate to the routing, which owns the deferral', async () => {
  const { launch } = launchWith({ admitting: () => false })
  assert.deepEqual(await launch.precheck(decision()), { ok: true })
  assert.equal(launch.entries().length, 0, 'the routing records the deferral, not the launch')
})

test('the pre-check resolves the named agent when identities share a blueprint', async () => {
  const { launch } = launchWith({ agents: async () => [
    agent({ identity: { id: 'other-agent' }, blueprint: { id: 'BP-1' } }),
    agent(),
  ] })
  assert.deepEqual(await launch.precheck(decision()), { ok: true })
  const missing = await launch.precheck(decision({ agentId: 'undeclared' }))
  assert.equal(missing.ok, false, 'another identity with the same blueprint cannot stand in for an absent agent')
  const changed = await launch.precheck(decision({ blueprintId: 'BP-other' }))
  assert.equal(changed.ok, false, 'the identity must still declare the blueprint the decision named')
})

test('the surface counts what happened and evicts the oldest record, visibly', async () => {
  const { launch } = launchWith({ admitting: () => false })
  const capacity = controller.ATTEMPT_LAUNCH_CAPACITY
  for (let index = 0; index < capacity + 1; index += 1) {
    await launch.launch({ admission: decision(), attemptId: `attempt-${String(index)}`, operationId: 'op-1' })
  }

  const stats = launch.stats()
  assert.equal(stats.deferred, capacity + 1, 'every call is counted, evicted ones included')
  assert.equal(stats.retained, capacity, 'the ring holds its bound')
  assert.equal(stats.evicted, 1, 'the eviction is a number an operator can read')
  assert.equal(stats.byCode['ADMISSION_CLOSED'], capacity + 1)
  assert.equal(Object.isFrozen(stats), true)
  assert.equal(launch.entries().length, capacity)
  assert.equal(Object.isFrozen(launch.entries()), true)
})

test('the instructions are the task text the worker will label, and nothing else', () => {
  assert.equal(controller.buildAttemptInstructions('  title  ', '  body  '), 'title\nbody')
  assert.equal(controller.buildAttemptInstructions('title', ''), 'title')
  assert.equal(controller.buildAttemptInstructions('', 'body'), 'body')
  assert.equal(controller.buildAttemptInstructions('   ', '   '), '')
})

test('the revisions frozen at launch are the ones the identity declares', () => {
  assert.deepEqual(controller.frozenRevisionsOf(agent()), {
    role: 11,
    'role-strategy': 12,
    'agent-blueprint': 13,
  })
  assert.deepEqual(controller.frozenRevisionsOf(undefined), {}, 'no identity freezes nothing, and says so')
})

test('every terminal outcome names the §16.2 transition it produces', () => {
  assert.deepEqual(controller.LAUNCH_EVENT_BY_OUTCOME, {
    completed: 'agent.idle',
    failed: 'agent.failed',
    cancelled: 'agent.failed',
  })
  assert.equal(Object.isFrozen(controller.LAUNCH_EVENT_BY_OUTCOME), true)
})

test('the live runtime resolves the platform port on every call, by its registered kind', async () => {
  // The other half of the switch: `apply` builds this port only for `'live'`, so
  // the port itself is asserted here rather than through the row (F14 of the
  // step's review). The registry is a recording double; the runtime is a fake, so
  // no session and no model call exists anywhere in this test.
  const calls = []
  const runtime = {
    async start(request) {
      calls.push(['start', request])
      return { runId: request.runId, sessionId: 'session-1', turnFloor: 0 }
    },
    async resume(request) {
      calls.push(['resume', request])
      return { runId: request.runId, sessionId: request.sessionId }
    },
    async status(handle) {
      calls.push(['status', handle])
      // T05-B: a stopped session completes the run only with an end above its floor.
      return { runId: handle.runId, sessionId: handle.sessionId, running: false, lastTurnEnd: { turn: 1, kind: 'completed' } }
    },
  }
  const kinds = []
  const adapters = {
    require(kind) {
      kinds.push(kind)
      return runtime
    },
  }

  const port = controller.liveAttemptRuntime(adapters, clock())
  const ran = await port.run(
    {
      runId: 'run-1',
      attemptId: 'attempt-1',
      worktree: { path: 'C:/work/tree', branch: 'mywork/attempt-1', baseSha: 'base', headSha: 'head' },
      frozen: {},
      scope: { agentPreset: 'mywork-worker' },
      prompt: 'do the thing',
    },
    { operationId: 'op-1', correlationId: 'launch', controllerEpoch: 1 },
  )

  assert.equal(ran.ok, true, 'the run resolved')
  assert.equal(ran.value.outcome, 'completed')
  assert.equal(ran.value.sessionId, 'session-1')
  assert.equal(ran.value.runId, 'run-1', 'the caller-owned run id is the one the port reports back')
  assert.equal(
    kinds.every(kind => kind === 'agent-runtime'),
    true,
    'the platform runtime is resolved by the kind the row registers',
  )
  assert.ok(
    kinds.length >= 2,
    `the runtime is resolved per call, so an adapter mounted after composition is still seen (resolved ${String(kinds.length)} times)`,
  )
  assert.equal(calls[0][0], 'start')
  assert.equal(calls[0][1].runId, 'run-1')
  assert.equal(calls[0][1].workspacePath, 'C:/work/tree', 'the attempt runs in its own worktree, not in the shared checkout')
  assert.equal(calls[0][1].scope.agentPreset, 'mywork-worker')
})

test('the live runtime is off unless the profile asks for it, and a typo is refused', () => {
  // The switch is what keeps a deployment from paying for attempts by accident
  // (owner decision 0.2 of the step). A value that is neither `off` nor `live`
  // must not silently read as "off".
  assert.equal(controller.attemptRuntimeEnabled(), false)
  assert.equal(controller.attemptRuntimeEnabled({ diagnostics: true }), false)
  assert.equal(controller.attemptRuntimeEnabled({ attemptRuntime: 'off' }), false)
  assert.equal(controller.attemptRuntimeEnabled({ attemptRuntime: 'live' }), true)
  assert.throws(() => controller.attemptRuntimeEnabled({ attemptRuntime: 'yes' }), TypeError)
})

test('the launch names the seams a deployment did not provide', () => {
  // No home is created: this asserts the surface of a composition that is never
  // started, so nothing is opened and nothing is written.
  const home = join(tmpdir(), `dsh-mywork-launch-surface-${String(process.pid)}`)
  const bare = controller.createMyWorkApplication({ dshHome: home, clock: clock() })
  assert.equal(bare.attempts.composed, false, 'without a runtime there is no pipeline')
  assert.deepEqual(bare.attempts.missing, ['run', 'isolation', 'context'])
  assert.deepEqual(bare.attempts.entries(), [])
  assert.equal(bare.attempts.stats().launched, 0)

  const withRuntime = controller.createMyWorkApplication({
    dshHome: home,
    clock: clock(),
    attemptRun: {
      run: () => Promise.reject(new Error('not exercised')),
      resume: () => Promise.reject(new Error('not exercised')),
      status: () => Promise.reject(new Error('not exercised')),
    },
  })
  assert.equal(withRuntime.attempts.composed, false, 'the runtime alone is not a pipeline')
  assert.deepEqual(
    withRuntime.attempts.missing,
    ['isolation', 'context'],
    'the missing seams are named in the order the launch reads them',
  )
})

// ---------------------------------------------------------------------------
// Full T09: the durable work-type plan (ADR028; plan 28 §B3/B4)
// ---------------------------------------------------------------------------

/** Open the store the plan reads go through, with every schema the launch touches. */
async function openLaunchStore(clock) {
  const base = [
    ...storage.MYWORK_MIGRATIONS,
    ...evidence.EVIDENCE_MIGRATIONS,
    ...lease.LEASE_MIGRATIONS,
    ...execution.CLAIM_SAGA_MIGRATIONS,
  ]
  const next = Math.max(...base.map(migration => migration.version)) + 1
  return storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [...base, execution.createAttemptWorktreeMigration(next), execution.createAttemptWorkTypeMigration(next + 1)],
    clock: { now: () => clock.now() },
  })
}

/** One running attempt row, carrying the plan its claim recorded (absent ⇒ code). */
function runningAttempt({ id = 'A-1', taskId = 'T-1', workType } = {}) {
  return {
    id,
    taskId,
    workspaceId: 'W-1',
    agentId: 'Neo-1',
    state: 'running',
    revision: 2,
    fence: 1,
    controllerEpoch: 1,
    leaseExpiresAt: 9_000,
    operationId: `op-${id}`,
    createdAt: 1_000,
    ...(workType === undefined ? {} : { workType }),
  }
}

/** One attempt↔worktree binding row for the fixture attempt. */
function worktreeRow({ attemptId = 'A-1' } = {}) {
  return {
    attemptId,
    path: join(tmpdir(), 'worktrees', attemptId),
    branch: `mywork/${attemptId}`,
    baseSha: 'a'.repeat(40),
    createdAt: 1_500,
  }
}

/** A launch over a real store, a one-task graph, and an optional wait store. */
async function planLaunchFixture(options = {}) {
  const fixtureClock = clock()
  const store = await openLaunchStore(fixtureClock)
  const task = {
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'Task 1',
    description: 'Do the work',
    state: 'assigned',
    revision: 2,
    dependsOn: [],
    ...(options.task ?? {}),
  }
  const graphCalls = []
  const graph = {
    async get(id) {
      graphCalls.push(id)
      if (options.graphThrows === true) throw new Error('the graph is down')
      return { ...task }
    },
  }
  store.transaction(tx => {
    for (const attempt of options.attempts ?? [runningAttempt()]) execution.insertAttempt(tx, attempt)
    for (const row of options.worktrees ?? []) execution.insertAttemptWorktree(tx, row)
  })
  const workerResolutions = []
  const built = launchWith({
    store: () => store,
    graph,
    worker: () => {
      workerResolutions.push('resolved')
      return undefined
    },
    ...(options.waits === undefined ? {} : { waits: options.waits }),
  })
  return { ...built, store, graphCalls, workerResolutions, task }
}

/** A wait store the continuation checks pass: one resumed wait for `A-1`. */
function resumedWaitStore(attemptId = 'A-1') {
  const wait = {
    attemptId,
    decisionId: 'D-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    sessionId: 'S-1',
    state: 'resumed',
  }
  return { waitOf: id => (id === attemptId ? wait : undefined) }
}

test('revalidateWorkType accepts a durable plan that still agrees with the task, writing nothing', async () => {
  const fixture = await planLaunchFixture({
    attempts: [runningAttempt({ workType: 'research' })],
    task: { workType: 'research' },
  })
  try {
    const checked = await fixture.launch.revalidateWorkType('A-1')
    assert.equal(checked.ok, true, checked.ok ? '' : `${checked.error.code}: ${checked.error.message}`)
    assert.equal(checked.value.attemptId, 'A-1')
    assert.equal(checked.value.taskId, 'T-1')
    assert.equal(checked.value.workType, 'research')
    assert.equal(checked.value.plan.execution, 'isolated-session')
    assert.equal(checked.value.plan.integration, 'artifact-publish')
    assert.equal(checked.value.plan.acceptance, 'always')
    // Read-only: one task read, no write, and the attempt row is exactly as it was.
    assert.deepEqual(fixture.graphCalls, ['T-1'])
    const row = fixture.store.transaction(tx => execution.readAttempt(tx, 'A-1'))
    assert.equal(row.state, 'running')
    assert.equal(row.revision, 2)
    assert.equal(row.workType, 'research')
  } finally {
    fixture.store.close()
  }
})

test('revalidateWorkType refuses a changed plan and an unreadable work type with the typed shape', async () => {
  // A recorded `code` plan against a task that now declares `research`.
  const mismatch = await planLaunchFixture({
    attempts: [runningAttempt({ workType: 'code' })],
    task: { workType: 'research' },
  })
  try {
    const refused = await mismatch.launch.revalidateWorkType('A-1')
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    assert.equal(refused.error.details.durableWorkType, 'code')
    assert.equal(refused.error.details.observedWorkType, 'research')
    assert.equal(refused.error.details.attemptId, 'A-1')
    assert.equal(refused.error.details.taskId, 'T-1')
    assert.match(refused.error.message, /does not match the task's current work type/)
    const row = mismatch.store.transaction(tx => execution.readAttempt(tx, 'A-1'))
    assert.equal(row.state, 'running', 'the refusal moved nothing')
    assert.equal(row.revision, 2)
  } finally {
    mismatch.store.close()
  }

  // An absent durable plan means `code`, so the same task is a mismatch in the
  // other direction — never a silent re-plan as `research`.
  const absent = await planLaunchFixture({ task: { workType: 'research' } })
  try {
    const refused = await absent.launch.revalidateWorkType('A-1')
    assert.equal(refused.ok, false)
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    assert.equal(refused.error.details.durableWorkType, 'code')
  } finally {
    absent.store.close()
  }

  // The projection's per-card marker is `work-type-unreadable`, its own reason.
  const marker = 'mw.work_type="qa" is not one of the six ADR028 work types'
  const unreadable = await planLaunchFixture({ task: { workTypeProblem: marker } })
  try {
    const refused = await unreadable.launch.revalidateWorkType('A-1')
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-unreadable')
    assert.match(refused.error.message, /unreadable work type/)
  } finally {
    unreadable.store.close()
  }

  // A malformed value a port answered without the marker is unreadable too: no
  // plan is resolved from it.
  const malformed = await planLaunchFixture({ task: { workType: 'qa' } })
  try {
    const refused = await malformed.launch.revalidateWorkType('A-1')
    assert.equal(refused.ok, false)
    assert.equal(refused.error.details.reason, 'work-type-unreadable')
  } finally {
    malformed.store.close()
  }
})

test('revalidateWorkType fails closed when the attempt, the graph, or the store cannot answer', async () => {
  const missingAttempt = await planLaunchFixture({ attempts: [] })
  try {
    const refused = await missingAttempt.launch.revalidateWorkType('A-1')
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
  } finally {
    missingAttempt.store.close()
  }

  const graphDown = await planLaunchFixture({ graphThrows: true })
  try {
    const refused = await graphDown.launch.revalidateWorkType('A-1')
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
    assert.equal(refused.error.details.reason, 'task-unreadable')
  } finally {
    graphDown.store.close()
  }

  const noStore = launchWith({ store: () => undefined })
  const refused = await noStore.launch.revalidateWorkType('A-1')
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
})

test('resumeWaiting revalidates the durable plan before the worker and before the no-worktree refusal', async () => {
  const request = { attemptId: 'A-1', sessionId: 'S-1', decisionId: 'D-1', decisionRevision: 1 }

  // A recorded `code` plan against a task that now declares `research`.
  const mismatch = await planLaunchFixture({
    attempts: [runningAttempt({ workType: 'code' })],
    task: { workType: 'research' },
    waits: () => resumedWaitStore('A-1'),
  })
  try {
    const refused = await mismatch.launch.resumeWaiting(request)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
    assert.equal(refused.error.details.attemptId, 'A-1')
    assert.equal(mismatch.workerResolutions.length, 0, 'the worker was never resolved')
    const row = mismatch.store.transaction(tx => execution.readAttempt(tx, 'A-1'))
    assert.equal(row.state, 'running', 'the attempt is not settled or moved by the refusal')
    assert.equal(row.revision, 2)
    // The one task read is the revalidation's, reused by the continuation: no
    // second read, no other port.
    assert.deepEqual(mismatch.graphCalls, ['T-1'])
  } finally {
    mismatch.store.close()
  }

  // The mismatch is refused even when the attempt holds no worktree row: the plan
  // revalidation was deliberately moved above the checkout check, so the honest
  // reason is reported instead of a masked `no-worktree`.
  const worktreeLess = await planLaunchFixture({
    attempts: [runningAttempt({ workType: 'code' })],
    task: { workType: 'research' },
    waits: () => resumedWaitStore('A-1'),
  })
  try {
    const refused = await worktreeLess.launch.resumeWaiting(request)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refused.error.details.reason, 'work-type-plan-mismatch')
  } finally {
    worktreeLess.store.close()
  }

  // Positive control: an agreeing plan passes the revalidation and reaches the
  // worker resolution (which answers `ADAPTER_UNAVAILABLE` because the fixture
  // composes no worker) — proving the check is a gate, not a blanket refusal.
  const agreeing = await planLaunchFixture({
    attempts: [runningAttempt({ workType: 'research' })],
    task: { workType: 'research' },
    worktrees: [worktreeRow()],
    waits: () => resumedWaitStore('A-1'),
  })
  try {
    const refused = await agreeing.launch.resumeWaiting(request)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE', 'it passed the plan gate and stopped at the missing worker')
    assert.equal(agreeing.workerResolutions.length, 1)
  } finally {
    agreeing.store.close()
  }
})

test('precheck refuses an unreadable work type and names the card an operator must repair', async () => {
  // Slice-B review finding F5: the precheck/launch record carries only `code` and
  // `reason`, so the refusal message must name the task — the shape the pre-plan
  // refusal had (`details.taskId`/`details.workTypeProblem`). A malformed card is
  // actionable only when the operator knows which card it is.
  const marker = 'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types'
  const unreadable = launchWith({
    graph: graphThat({ id: 'T-1', revision: 7, title: 'the task', description: 'its description', workTypeProblem: marker }),
  })
  const refused = await unreadable.launch.precheck(decision())
  assert.equal(refused.ok, false, 'an unreadable work type is not claimed')
  assert.equal(refused.code, 'CAPABILITY_UNSUPPORTED')
  assert.match(refused.reason, /task "T-1" carries an unreadable work type/, 'the message names the card')
  assert.match(refused.reason, /mw\.work_type/, 'and quotes the projection problem marker')

  // A malformed value a port answered without the projection's marker is the same
  // typed refusal, still naming the card and the value it cannot plan.
  const malformed = launchWith({
    graph: graphThat({ id: 'T-1', revision: 7, title: 'the task', description: 'its description', workType: 'qa' }),
  })
  const refusedMalformed = await malformed.launch.precheck(decision())
  assert.equal(refusedMalformed.ok, false)
  assert.equal(refusedMalformed.code, 'CAPABILITY_UNSUPPORTED')
  assert.match(refusedMalformed.reason, /task "T-1" carries an unreadable work type/)
  assert.match(refusedMalformed.reason, /"qa" is not one of the six ADR028 work types/)

  // Negative control: every readable declared type passes the precheck (the
  // unreadable refusal above is about readability, not about non-`code` types).
  for (const workType of contracts.WORK_TYPES) {
    const fine = launchWith({
      graph: graphThat({ id: 'T-1', revision: 7, title: 'the task', description: 'its description', workType }),
      workspaces: () => [{ workspaceId: 'W-1', root: join(tmpdir(), 'workspace-W-1') }],
    })
    assert.deepEqual(await fine.launch.precheck(decision()), { ok: true }, `${workType} is runnable here`)
  }
})
