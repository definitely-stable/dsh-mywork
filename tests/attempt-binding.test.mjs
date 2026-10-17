/**
 * Attempt binding: the graph is told which attempt owns a task (`R-76`, §9).
 *
 * The defect this suite holds closed: a task in `assigned` or `executing` must
 * hold the attempt that owns it (`core/src/task.ts:147-154`), and
 * `TaskGraphPort.transition` has no field to tell a graph one — a state move
 * carries a state. The fact is therefore written by a second, **additive** port
 * operation (`bindAttempt`), whose only writer is the claim saga's projection.
 *
 * Four properties, each read from somewhere other than the code that claims it:
 *
 * - **A port without the operation degrades, it does not crash.** The saga always
 *   calls `bindAttempt` — probing with `typeof` would decide nothing through the
 *   composed application's forwarding `Proxy`, which answers a function for every
 *   property — so a raw port that lacks the method throws, and the throw becomes
 *   the durable `projection` detail `binding: failed:ADAPTER_UNAVAILABLE`. The
 *   attempt stays live and the saga finishes; what the deployment loses is the
 *   **next** move, refused `TASK_CONFLICT` by the invariant. That refusal is
 *   asserted here rather than assumed, and it is the negative control the step-7
 *   suite used to pin with a graph that synthesised the binding.
 * - **A port with the operation binds, and the move out of the state passes.**
 *   The revision handed to the port is the one the move into the state returned,
 *   never `intent.baseRevision` — read from the call the graph recorded, because
 *   the difference is invisible in the outcome.
 * - **`core/src/task.ts` is not touched**, and that is proven rather than argued:
 *   the same command over a task carrying a durable binding is `ok`, and over one
 *   without is `TASK_CONFLICT` *even though the command itself names the attempt*.
 *   That is the whole reason a field on `transition` cannot work: the invariant of
 *   the incoming task is checked (`core/src/task.ts:263`) before the binding is
 *   read from the command (`:275`).
 * - **A stale key in the backend is inert.** `beads` never clears its reserved
 *   metadata key — nothing but `bindAttempt` writes it, and a state move writes a
 *   status alone — so a task that has moved on still carries it. The adapter
 *   reports a binding only in the states that run an attempt, and the task it
 *   reads therefore passes the move out of review instead of being refused.
 *
 * No model call, no live profile, no board ledger: the store is a fresh temporary
 * SQLite file, the graph is either a local fake or a scripted `bd`, and
 * `$DSH_HOME` is never addressed.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { adapterTesting, beads, contracts, core, evidence, execution, lease, storage } from './lib/fixtures.mjs'

/** Temporary directories created by this suite, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-bind-'

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    // Refuse anything this suite did not create, and treat a locked database as a
    // best-effort cleanup: the assertion below is what protects the filesystem.
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** Operation identity for one call. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', controllerEpoch: 3, ...overrides })
}

/** Open a temporary controller database carrying every schema the saga writes through. */
async function openSagaDatabase(clock) {
  return storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
    ],
    clock: { now: () => clock.now() },
  })
}

/**
 * A `TaskGraphPort` that moves state and, optionally, records a binding.
 *
 * `withBinding: false` builds an object that genuinely has **no** `bindAttempt`
 * property — not one that throws — because "a port without the operation" is the
 * case the saga has to survive, and a stub that merely refuses would not model it.
 * The move into `assigned` never writes a binding here: a state move cannot carry
 * one, which is the defect (`R-76`).
 */
function fakeGraph(options = {}) {
  const tasks = new Map()
  const calls = []
  const bindCalls = []
  let bindReads = 0
  const port = {
    capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
    get: async id => {
      calls.push(`get:${id}`)
      const task = tasks.get(id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
      return Object.freeze({ ...task })
    },
    ready: async () => [...tasks.values()].filter(task => task.state === 'ready').map(task => ({ id: task.id })),
    blocked: async () => [],
    claim: async command => {
      calls.push(`claim:${command.id}`)
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      task.assignee = command.claimant
      return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
    },
    transition: async command => {
      calls.push(`transition:${command.id}->${command.to}`)
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task "${command.id}" moved on`)
      }
      if (!core.canTransitionTask(task.state, command.to)) {
        throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} → ${command.to}`)
      }
      task.state = command.to
      task.revision += 1
      return Object.freeze({ ...task })
    },
    dependencies: async () => [],
    mutatePlan: async () => ({ mode: 'atomic', created: {}, addedDependencies: [], removedDependencies: [] }),
    doctor: async () => [],
  }
  if (options.withBinding !== false) {
    port.bindAttempt = async command => {
      bindCalls.push(Object.freeze({
        id: command.id,
        attemptId: command.attemptId,
        expectedRevision: command.expectedRevision,
        operationId: command.meta.operationId,
      }))
      calls.push(`bind:${command.id}:${command.attemptId}`)
      if (options.onBind !== undefined) {
        const injected = await options.onBind(command)
        if (injected !== undefined) return injected
      }
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task "${command.id}" moved on`)
      }
      task.activeAttemptId = command.attemptId
      task.revision += 1
      return Object.freeze({ ...task })
    }
  } else {
    // The port genuinely has no such operation, and every read of the property is
    // counted. That distinguishes "the saga tried to call it" from "the saga never
    // asked" — a `typeof` guard would read the property too, so the *detail
    // string* is what tells the two policies apart, and this count is the second
    // half of the same observation.
    Object.defineProperty(port, 'bindAttempt', {
      configurable: true,
      get() {
        bindReads += 1
        return undefined
      },
    })
  }
  return {
    tasks,
    calls,
    bindCalls,
    /** How many times the saga read `bindAttempt` off the port. */
    bindReads: () => bindReads,
    addTask(id, state = 'ready', extra = {}) {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision: 1, dependsOn: [], ...extra })
      return this
    },
    port,
  }
}

/** A saga over a fresh store and a fresh fake graph. */
async function sagaFixture(options = {}) {
  const clock = new adapterTesting.FakeClock(1_000)
  const store = await openSagaDatabase(clock)
  const graph = fakeGraph(options)
  graph.addTask('T-1', 'ready')
  const saga = execution.createClaimSaga({ store, graph: graph.port, clock })
  return { clock, store, graph, saga }
}

/** A claim command for the fixture. */
function claimCommand(overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: 'W-1',
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    meta: meta(),
    ...overrides,
  }
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The durable detail of one §9 step, or `undefined` when it carries none. */
function stepDetail(saga, operationId, kind) {
  return saga.stepsOf(operationId).find(step => step.kind === kind)?.detail
}

/**
 * Rows a scripted `bd` answers, keyed by the command's first argument.
 *
 * Local to this suite on purpose: `tests/lib/**` is the Lead's, and a fake a slot
 * needs for its own claim is declared next to the claim.
 */
function scriptedRunner(answers) {
  const calls = []
  let last
  return {
    get calls() {
      return calls
    },
    async run(command) {
      calls.push(command)
      const key = command.args[0]
      const answer = answers[key]
      if (answer !== undefined) last = answer
      if (typeof answer === 'function') return answer(command)
      return answer ?? last ?? { code: 0, stdout: '[]', stderr: '' }
    },
  }
}

/** A `bd context` answer that names a workspace, so the adapter stops refusing. */
const CONTEXT = Object.freeze({
  code: 0,
  stdout: 'Repository:\n  beads dir:    /tmp/w/.beads\n  repo root:    /tmp/w\n',
  stderr: '',
})

/** One beads issue row, as `bd show --json` answers it. */
function beadsRow(overrides = {}) {
  return { id: 'mw-1', title: 'Task 1', status: 'open', revision: '11', ...overrides }
}

// ---------------------------------------------------------------------------
// A. The negative control: a port that cannot store a binding (acceptance 1а)
// ---------------------------------------------------------------------------

test('a port without the operation still claims, and records the binding as failed', async () => {
  const { store, graph, saga } = await sagaFixture({ withBinding: false })
  try {
    const outcome = unwrap(await saga.claim(claimCommand()))

    // The attempt is not rolled back and the saga is not left half-finished: a
    // binding that could not be written is a degraded projection, not a failed
    // claim (§49 keeps execution going when the graph cannot answer).
    assert.equal(outcome.state, 'completed')
    assert.equal(outcome.attemptId, 'attempt-op-1')
    assert.equal(saga.attemptOf('T-1').state, 'leased', 'the attempt is live, not revoked')
    assert.equal(outcome.task.state, 'assigned', 'the state move itself landed')
    assert.equal(outcome.task.activeAttemptId, undefined, 'and it carries no binding, because none was written')

    // The saga always called the operation — there is no `typeof` probe to make
    // this vacuous — and the throw became a durable, spelled-out detail. The read
    // count proves the property was reached; the detail proves the call was made
    // rather than skipped, because a skipped call would have recorded the
    // `unsupported` branch this design forbids.
    assert.equal(graph.bindReads(), 1, 'the saga reached for the operation')
    assert.equal(stepDetail(saga, 'op-1', 'projection'), 'binding: failed:ADAPTER_UNAVAILABLE')
    assert.equal(saga.stepsOf('op-1').find(step => step.kind === 'projection').state, 'applied')

    // And what the deployment loses is the next move: the task holds an attempt
    // it does not name, so the domain refuses to move it at all. This is the
    // negative control the step-7 suite pinned, kept as a typed refusal.
    const refused = core.transitionTask(
      graph.tasks.get('T-1'),
      { to: 'executing', expectedRevision: graph.tasks.get('T-1').revision, at: 2_000 },
      meta(),
    )
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.match(refused.error.message, /requires an active attempt/)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// B. The port that can: the binding is written and the move passes (1б)
// ---------------------------------------------------------------------------

test('a port with the operation binds the attempt, and the task moves out of assigned', async () => {
  const { store, graph, saga } = await sagaFixture()
  try {
    const outcome = unwrap(await saga.claim(claimCommand()))

    assert.equal(outcome.state, 'completed')
    assert.equal(outcome.task.activeAttemptId, 'attempt-op-1', 'the returned task carries the binding')
    assert.equal(stepDetail(saga, 'op-1', 'projection'), 'binding: applied')

    // The revision handed to the port is the one the move into `assigned`
    // returned (1 → 2), never `intent.baseRevision` (1). Reading the outcome
    // alone would not tell the two apart, so the call the graph recorded does.
    assert.deepEqual(graph.bindCalls, [{
      id: 'T-1',
      attemptId: 'attempt-op-1',
      expectedRevision: 2,
      operationId: 'op-1',
    }])

    // The point of the whole step: `assigned → executing` is reachable now.
    const bound = outcome.task
    const moved = core.transitionTask(
      bound,
      { to: 'executing', expectedRevision: bound.revision, at: 2_000 },
      meta(),
    )
    assert.equal(moved.ok, true, moved.ok ? '' : `${moved.error.code}: ${moved.error.message}`)
    assert.equal(moved.value.task.state, 'executing')
    assert.equal(moved.value.task.activeAttemptId, 'attempt-op-1', 'the binding survives the move')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// C. `core/src/task.ts` is unchanged, and the invariant is what proves it (1в)
// ---------------------------------------------------------------------------

test('the same command is ok with a durable binding and TASK_CONFLICT without one', () => {
  // `D4`. The command below names the attempt in both halves, so the difference
  // is only whether the **task** carries it — which is exactly why a field on
  // `TaskTransitionCommand` cannot fix `R-76`: the invariant of the incoming task
  // is checked before the binding is read from the command.
  const command = { to: 'executing', activeAttemptId: 'attempt-op-1', expectedRevision: 5, at: 1_000 }

  const bound = core.transitionTask(
    { id: 'T-1', workspaceId: 'W-1', title: 'Task 1', description: '', state: 'assigned', revision: 5, dependsOn: [], activeAttemptId: 'attempt-op-1' },
    command,
    meta(),
  )
  assert.equal(bound.ok, true, bound.ok ? '' : `${bound.error.code}: ${bound.error.message}`)
  assert.equal(bound.value.task.state, 'executing')
  assert.equal(bound.value.task.activeAttemptId, 'attempt-op-1')

  const unbound = core.transitionTask(
    { id: 'T-1', workspaceId: 'W-1', title: 'Task 1', description: '', state: 'assigned', revision: 5, dependsOn: [] },
    command,
    meta(),
  )
  assert.equal(unbound.ok, false)
  assert.equal(unbound.error.code, 'TASK_CONFLICT')
  assert.match(unbound.error.message, /requires an active attempt/)

  // The other half of the same invariant, stated once so a change to the rule is
  // caught here rather than in the review path: only `assigned` and `executing`
  // run an attempt. The adapter applies exactly this predicate, so a state list
  // that grew would have to be reconciled with the reader in the same change.
  assert.deepEqual(contracts.TASK_STATES_WITH_ACTIVE_ATTEMPT, ['assigned', 'executing'])
  assert.equal(core.requiresActiveAttempt('assigned'), true)
  assert.equal(core.requiresActiveAttempt('executing'), true)
  assert.equal(core.requiresActiveAttempt('awaiting-review'), false)
  assert.equal(core.requiresActiveAttempt('reviewing'), false)
})

// ---------------------------------------------------------------------------
// D. The beads reader: a stale key must not become a binding (delta 2а) (1г)
// ---------------------------------------------------------------------------

test('a beads task that has moved on reads back without the stale binding it still stores', async () => {
  // `beads` never clears the reserved key: `bindAttempt` is its only writer and a
  // state move writes a status alone. So this row — in review, with the key still
  // set — is the ordinary case after any completed attempt, not a corrupt one.
  const runner = scriptedRunner({
    context: CONTEXT,
    show: { code: 0, stdout: JSON.stringify([beadsRow({ status: 'mw_in_review', metadata: { 'mw.active_attempt': 'attempt-op-1' } })]), stderr: '' },
    dep: { code: 0, stdout: '[]', stderr: '' },
  })
  const adapter = new beads.BeadsTaskGraphAdapter({ runner, cwd: '/tmp/w' })
  const task = await adapter.get('mw-1')

  assert.equal(task.state, 'reviewing')
  assert.equal(task.activeAttemptId, undefined, 'a state that runs no attempt must carry no binding')
  assert.equal('activeAttemptId' in task, false, 'the field is absent, not empty')

  // The read task is coherent, so the move out of review is allowed. Without the
  // rule this is the `TASK_CONFLICT` that would stop the whole review path.
  const approved = core.transitionTask(task, { to: 'approved', expectedRevision: task.revision, at: 1_000 }, meta())
  assert.equal(approved.ok, true, approved.ok ? '' : `${approved.error.code}: ${approved.error.message}`)

  // `awaiting-review` and `reviewing` share one Beads status (`mw_in_review`), and
  // that status reads back as `reviewing` — so the state the frozen rule names is
  // not reachable *from this backend*. Relabelling the very task the adapter just
  // read isolates the decision under test (the reader dropped the binding) from
  // the backend's vocabulary, and pins the named edge `awaiting-review → reviewing`.
  const awaiting = Object.freeze({ ...task, state: 'awaiting-review' })
  const reviewing = core.transitionTask(awaiting, { to: 'reviewing', expectedRevision: awaiting.revision, at: 1_000 }, meta())
  assert.equal(reviewing.ok, true, reviewing.ok ? '' : `${reviewing.error.code}: ${reviewing.error.message}`)
  assert.equal(reviewing.value.task.state, 'reviewing')

  // The control that makes the rule non-vacuous: a state that *does* run an
  // attempt keeps its binding, so the reader is not simply dropping the key.
  const running = scriptedRunner({
    context: CONTEXT,
    show: { code: 0, stdout: JSON.stringify([beadsRow({ status: 'in_progress', metadata: { 'mw.active_attempt': 'attempt-op-1' } })]), stderr: '' },
    dep: { code: 0, stdout: '[]', stderr: '' },
  })
  const runningTask = await new beads.BeadsTaskGraphAdapter({ runner: running, cwd: '/tmp/w' }).get('mw-1')
  assert.equal(runningTask.state, 'executing')
  assert.equal(runningTask.activeAttemptId, 'attempt-op-1')

  // And an empty value is no binding at all, in either state: the key existing
  // must not be read as an attempt named "".
  const empty = scriptedRunner({
    context: CONTEXT,
    show: { code: 0, stdout: JSON.stringify([beadsRow({ status: 'in_progress', metadata: { 'mw.active_attempt': '' } })]), stderr: '' },
    dep: { code: 0, stdout: '[]', stderr: '' },
  })
  const emptyTask = await new beads.BeadsTaskGraphAdapter({ runner: empty, cwd: '/tmp/w' }).get('mw-1')
  assert.equal('activeAttemptId' in emptyTask, false)
})

// ---------------------------------------------------------------------------
// E. The revision precondition (delta 2г) (1д)
// ---------------------------------------------------------------------------

test('the adapter refuses to bind a task whose revision moved on', async () => {
  const runner = scriptedRunner({
    context: CONTEXT,
    show: { code: 0, stdout: JSON.stringify([beadsRow({ status: 'in_progress', revision: '22' })]), stderr: '' },
    dep: { code: 0, stdout: '[]', stderr: '' },
  })
  const adapter = new beads.BeadsTaskGraphAdapter({ runner, cwd: '/tmp/w' })

  await assert.rejects(
    () => adapter.bindAttempt({ id: 'mw-1', attemptId: 'attempt-op-1', expectedRevision: 11, meta: meta() }),
    error => {
      assert.equal(error.code, 'STALE_REVISION')
      assert.equal(error.details.expected, 11)
      assert.equal(error.details.actual, 22)
      return true
    },
  )
  // Nothing was written: a refusal that still wrote would be worse than none.
  assert.deepEqual(runner.calls.filter(call => call.args[0] === 'update'), [])

  // With the revision the graph actually reports, the write is issued once, as a
  // guarded single-issue update that names the status the task is in — the same
  // compare-and-set shape `transition` uses.
  const accepted = scriptedRunner({
    context: CONTEXT,
    show: { code: 0, stdout: JSON.stringify([beadsRow({ status: 'in_progress', revision: '22', metadata: { 'mw.active_attempt': 'attempt-op-1' } })]), stderr: '' },
    update: { code: 0, stdout: '[]', stderr: '' },
    dep: { code: 0, stdout: '[]', stderr: '' },
  })
  const bound = await new beads.BeadsTaskGraphAdapter({ runner: accepted, cwd: '/tmp/w' })
    .bindAttempt({ id: 'mw-1', attemptId: 'attempt-op-1', expectedRevision: 22, meta: meta() })
  assert.equal(bound.activeAttemptId, 'attempt-op-1')
  const writes = accepted.calls.filter(call => call.args[0] === 'update')
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].args, [
    'update',
    'mw-1',
    '--set-metadata',
    'mw.active_attempt=attempt-op-1',
    '--if-status',
    'in_progress',
    '--json',
  ])
})

test('the saga records a refused binding instead of losing the claim', async () => {
  // The port refuses the binding the way a superseded saga meets it: the task
  // moved on. The claim itself already succeeded, so the refusal is recorded and
  // the saga finishes — the alternative, throwing, would report a claim that did
  // not happen as one that failed.
  const { store, saga } = await sagaFixture({
    onBind: () => {
      throw new core.MyWorkError('STALE_REVISION', 'task "T-1" moved on')
    },
  })
  try {
    const outcome = unwrap(await saga.claim(claimCommand()))
    assert.equal(outcome.state, 'completed')
    assert.equal(saga.attemptOf('T-1').state, 'leased')
    assert.equal(stepDetail(saga, 'op-1', 'projection'), 'binding: failed:STALE_REVISION')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// F. Recovery writes the binding it owes, not only the state (delta 2а, §9)
// ---------------------------------------------------------------------------

for (const phase of ['claim', 'recover']) {
  for (const racing of [false, true]) {
    test(`${phase} finishes a conflicted projection ${racing ? 'without overwriting a concurrent binding' : 'with its own binding'}`, async () => {
      const { store, graph, saga } = await sagaFixture()
      try {
        if (phase === 'recover') {
          graph.port.transition = async () => {
            throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'projection offline')
          }
          assert.equal(unwrap(await saga.claim(claimCommand())).state, 'attempted')
        }

        let projected = false
        let raced = false
        const get = graph.port.get
        graph.port.transition = async () => {
          Object.assign(graph.tasks.get('T-1'), { state: 'assigned', revision: 2 })
          projected = true
          throw new core.MyWorkError('TASK_CONFLICT', 'the projection already landed')
        }
        graph.port.get = async id => {
          const observed = await get(id)
          if (projected && !raced && racing) {
            raced = true
            Object.assign(graph.tasks.get(id), { revision: 3, activeAttemptId: 'attempt-other' })
          }
          return observed
        }

        const outcome = unwrap(await (phase === 'claim'
          ? saga.claim(claimCommand())
          : saga.recover({ operationId: 'op-1', action: 'recover', decision: { decidedBy: 'operator', at: 3_000 } })))
        assert.equal(outcome.state, phase === 'claim' ? 'completed' : 'recovered')
        assert.equal(graph.tasks.get('T-1').activeAttemptId, racing ? 'attempt-other' : 'attempt-op-1')
        assert.equal(stepDetail(saga, 'op-1', 'projection'), racing ? 'binding: failed:STALE_REVISION' : 'binding: applied')
        if (!racing) assert.equal(outcome.task.activeAttemptId, 'attempt-op-1')
        assert.equal(graph.bindCalls.length, 1)
        assert.equal(graph.bindCalls[0].expectedRevision, 2, 'binding uses the observation that accepted the projection')
        assert.equal(saga.attemptOf('T-1').state, 'leased')
      } finally {
        store.close()
      }
    })
  }
  for (const competing of [
    { state: 'ready' },
    { state: 'assigned', assignee: 'worker-other' },
    { state: 'assigned', activeAttemptId: 'attempt-other' },
  ]) {
    test(`${phase} propagates a projection conflict with ${JSON.stringify(competing)}`, async () => {
      const { store, graph, saga } = await sagaFixture()
      try {
        if (phase === 'recover') {
          graph.port.transition = async () => {
            throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'projection offline')
          }
          unwrap(await saga.claim(claimCommand()))
        }
        const conflict = new core.MyWorkError('TASK_CONFLICT', 'another writer moved the task')
        graph.port.transition = async () => {
          Object.assign(graph.tasks.get('T-1'), competing)
          throw conflict
        }
        await assert.rejects(
          phase === 'claim'
            ? saga.claim(claimCommand())
            : saga.recover({ operationId: 'op-1', action: 'recover', decision: { decidedBy: 'operator', at: 3_000 } }),
          error => error === conflict,
        )
        assert.equal(graph.tasks.get('T-1').state, competing.state)
        assert.deepEqual(graph.bindCalls, [])
        assert.equal(saga.attemptOf('T-1').state, 'leased')
      } finally {
        store.close()
      }
    })
  }
}

test('a recovery that finds the state already projected still writes the missing binding', async () => {
  // §9 step 4 and step 5 are two commits, so a crash between them leaves the task
  // `assigned` with the saga still at `attempted` — the one window the recovery
  // path exists for. If the binding were skipped there because "the state already
  // looks right", the window would stay permanently half-fixed.
  const { store, graph, saga } = await sagaFixture({ withBinding: false })
  try {
    const outcome = unwrap(await saga.claim(claimCommand()))
    assert.equal(outcome.task.activeAttemptId, undefined, 'the first run could not bind')
    assert.equal(stepDetail(saga, 'op-1', 'projection'), 'binding: failed:ADAPTER_UNAVAILABLE')

    // Put the saga back exactly where the interrupted commit would have left it:
    // the projection landed, the completion did not. The step journal is the only
    // way to express that window, because no supported call produces it.
    store.transaction(tx => tx.run('UPDATE claim_intent SET state = ? WHERE operation_id = ?', 'attempted', 'op-1'))

    // The deployment gains the operation (an upgraded backend, a composed
    // adapter), and the unfinished saga is finished by a reconciler. Redefining
    // rather than assigning, because the fixture left the property getter-only to
    // count reads.
    Object.defineProperty(graph.port, 'bindAttempt', {
      configurable: true,
      value: async command => {
        graph.bindCalls.push(Object.freeze({
          id: command.id,
          attemptId: command.attemptId,
          expectedRevision: command.expectedRevision,
        }))
        const task = graph.tasks.get(command.id)
        task.activeAttemptId = command.attemptId
        task.revision += 1
        return Object.freeze({ ...task })
      },
    })
    const recovered = unwrap(await saga.recover({
      operationId: 'op-1',
      action: 'recover',
      decision: { decidedBy: 'operator', reason: 'the binding surface appeared', at: 3_000 },
    }))

    assert.equal(recovered.state, 'recovered')
    assert.equal(recovered.reconciliation.action, 'complete')
    assert.equal(stepDetail(saga, 'op-1', 'projection'), 'binding: applied')
    assert.equal(graph.tasks.get('T-1').activeAttemptId, 'attempt-op-1')
    assert.deepEqual(graph.bindCalls, [{ id: 'T-1', attemptId: 'attempt-op-1', expectedRevision: 2 }])
  } finally {
    store.close()
  }
})
