/**
 * §49 recovery scenarios: the reconciliation pass over a real saga and a real
 * store (MW-031 `E-46`).
 *
 * Eight scenarios, each with a positive and a negative control, and each checked
 * against the database or the graph rather than through the pass's own report:
 *
 * - (a) a claim recorded without an attempt — finished, and the attempt it owes
 *   is created exactly once, in one workspace only;
 * - (b) an attempt whose agent no longer exists — revoked, escalated with a
 *   catalogued reason, and its slot released;
 * - (c) the clock decides — a lease inside its window is untouched and does not
 *   even consult liveness, while a lapsed one is taken away;
 * - (d) a failover — the new epoch settles the previous epoch's leftover without
 *   rewriting the recorded epoch, and the old authority cannot settle it again;
 * - (e) an unreachable graph — a typed refusal, no exception, and the intent is
 *   left exactly as it was until the graph returns;
 * - (f) an unreachable board — the projection is refused and the execution lease
 *   survives the outage;
 * - (g) memory — degradation is explicit in the fabric's own policy, and the
 *   recovery report has no channel to carry, consume, or fabricate it;
 * - (h) a second pass — idempotent, with the launch count unchanged by an exact
 *   delta and a positive control proving the counter observes launches;
 * - (i) the mass case — a lapsed lease behind a saga that already ended is closed
 *   through `settle` as `timed-out` (with the typed refusal of an attempt no saga
 *   holds beside it), and a pass without an epoch settles nothing.
 *
 * The suites this one takes its techniques from are `tests/claim-saga.test.mjs`
 * (real saga over a real store, fault injection at a named graph call) and
 * `tests/controller-reconcile-order.test.mjs` (the scratch-home guard). The
 * pass opens no `$DSH_HOME` path of its own — every store below is addressed by
 * an explicit temporary path — but the guard is established and re-asserted,
 * because a suite that ever resolved a default would write into the live
 * profile.
 *
 * Time comes from `FakeClock`; the task graph is a local fake, so the suite
 * needs neither `bd` nor a model, and no session or model call is possible here.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { adapterTesting, contracts, core, evidence, execution, lease, memoryNative, storage } from './lib/fixtures.mjs'
import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('step5-recon')

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-recovery-'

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
 * A deterministic `TaskGraphPort` for the recovery path.
 *
 * It records every call and every transition, so a test can prove that a step
 * ran — or did not — rather than inferring it from an outcome, and it injects
 * failures at a named call so "graph unreachable" and "board unreachable" are
 * two different injected faults rather than one.
 */
function fakeGraph(options = {}) {
  const tasks = new Map()
  const calls = []
  let claimAttempts = 0
  let transitions = 0
  /** Tasks whose claim answer was already lost once. */
  const lostAnswers = new Set()
  return {
    tasks,
    calls,
    /** How many times `claim` was entered: the only call that begins an execution. */
    get claimAttempts() {
      return claimAttempts
    },
    /** How many times the graph was asked to move a task. */
    get transitions() {
      return transitions
    },
    addTask(id, state = 'ready', extra = {}) {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision: 1, dependsOn: [], ...extra })
      return this
    },
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        calls.push(`get:${id}`)
        if (options.onGet !== undefined) await options.onGet(id)
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => [...tasks.values()].filter(task => task.state === 'ready').map(task => ({ id: task.id, state: task.state })),
      blocked: async () => [],
      claim: async command => {
        claimAttempts += 1
        calls.push(`claim:${command.id}:${command.claimant}`)
        if (options.onClaim !== undefined) {
          const injected = await options.onClaim(command, claimAttempts)
          if (injected !== undefined) return injected
        }
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        // `bd update --claim` is idempotent for the same actor and refuses a
        // different one, which is exactly the semantics the saga depends on.
        if (task.assignee !== undefined && task.assignee !== command.claimant) {
          return Object.freeze({ won: false, holder: task.assignee })
        }
        task.assignee = command.claimant
        // The graph committed, but the answer was lost on the way back: §9's crash
        // window between step 2 and step 3, and the case a reconciler has to
        // resolve without guessing. Injected once per task, so a recovery that
        // re-claims does not re-break itself.
        if (options.loseAnswerFor?.includes(command.id) === true && !lostAnswers.has(command.id)) {
          lostAnswers.add(command.id)
          throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the claim landed but the answer was lost')
        }
        return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
      },
      transition: async command => {
        transitions += 1
        calls.push(`transition:${command.id}->${command.to}`)
        if (options.onTransition !== undefined) await options.onTransition(command)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} → ${command.to}`)
        }
        task.state = command.to
        task.revision += 1
        return Object.freeze({ ...task })
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ mode: 'atomic', created: {} }),
      doctor: async () => [],
    },
  }
}

/** A saga over a fresh store and a fresh fake graph. */
async function sagaFixture(options = {}) {
  const clock = new adapterTesting.FakeClock(options.start ?? 1_000)
  const store = await openSagaDatabase(clock)
  const graph = fakeGraph(options)
  graph.addTask(options.taskId ?? 'T-1', options.taskState ?? 'ready', options.taskExtra ?? {})
  const saga = execution.createClaimSaga({ store, graph: graph.port, clock })
  return { clock, store, graph, saga }
}

/** A pass over the fixture's workspace, with `liveness`, `epoch` and `decidedBy` as given. */
function reconcilerFor(saga, clock, options = {}) {
  return execution.createReconciler({
    saga,
    clock,
    workspaceId: options.workspaceId ?? 'W-1',
    decidedBy: options.decidedBy ?? 'reconciler',
    ...(options.liveness === undefined ? {} : { liveness: options.liveness }),
    ...(options.epoch === undefined ? {} : { epoch: options.epoch }),
  })
}

/** `kind:action:why` — the stable triple every assertion below keys off. */
function tag(entry) {
  return `${entry.kind}:${entry.action}:${entry.why}`
}

/** Entries about attempts, in the order the pass considered them. */
function attemptTags(outcome) {
  return outcome.entries.filter(entry => entry.kind === 'attempt').map(tag)
}

/** The raw attempt rows of one task, straight from the database. */
function attemptRows(store, taskId) {
  return store.transaction(tx =>
    tx.all(
      `SELECT attempt_id, state, settled_at, controller_epoch, fence, revision, operation_id, lease_expires_at
         FROM attempt WHERE task_id = ? ORDER BY attempt_id`,
      taskId,
    ),
  )
}

/** How many attempt rows a task has, settled or not. */
function attemptCount(store, taskId) {
  return Number(
    store.transaction(tx => tx.get('SELECT COUNT(*) AS n FROM attempt WHERE task_id = ?', taskId)).n,
  )
}

/** How many attempts of a task still hold its slot. */
function liveCount(store, taskId) {
  return Number(
    store.transaction(tx => tx.get('SELECT COUNT(*) AS n FROM attempt WHERE task_id = ? AND settled_at IS NULL', taskId)).n,
  )
}

/** The intent row of one saga. */
function intentRow(store, operationId) {
  return store.transaction(tx =>
    tx.get('SELECT state, decided_by, decision_reason, controller_epoch FROM claim_intent WHERE operation_id = ?', operationId),
  )
}

/** Advance the clock to one millisecond past an attempt's lease. */
function lapseLease(clock, attempt) {
  clock.advance(attempt.leaseExpiresAt - clock.now() + 1)
}

/**
 * Insert a second live attempt for one task directly through SQL.
 *
 * This is the only honest probe of the slot itself: the partial unique index
 * `attempt_task_live_lease` — not the service — is what makes a task's lease a
 * slot, so the same statement is refused while a slot is held and accepted once
 * it is free. The row carries an operation no saga holds, which is also how the
 * pass's typed refusal is exercised.
 * @param store - open store to write through.
 * @param taskId - task the row claims a lease on.
 * @param now - clock reading of the write.
 * @param leaseExpiresAt - when the lease lapses; defaults to a fresh window.
 * @returns the refusal message when SQLite refused the write, else `undefined`.
 */
function duplicateLiveAttempt(store, taskId, now, leaseExpiresAt = now + 60_000) {
  try {
    store.transaction(tx => tx.run(
      `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence,
                            controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
       VALUES (?, ?, 'W-1', 'Neo-9', 'leased', 1, 1, 3, ?, 'op-probe', ?, NULL)`,
      `probe-${taskId}`,
      taskId,
      leaseExpiresAt,
      now,
    ))
    return undefined
  } catch (error) {
    return String(error.message)
  }
}

// ---------------------------------------------------------------------------
// (a) ClaimIntent exists, Attempt missing (§49)
// ---------------------------------------------------------------------------

test('(a) a claim recorded without an attempt is finished in its own workspace', async () => {
  assertScratchHome()
  // The graph committed T-1's claim and the answer was lost — §9's crash window —
  // and T-9's claim never reached the graph at all.
  const { store, graph, saga, clock } = await sagaFixture({
    loseAnswerFor: ['T-1'],
    onClaim: async command => {
      if (command.id === 'T-9') throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the graph is unreachable for W-2')
    },
  })
  try {
    graph.addTask('T-9', 'ready', { workspaceId: 'W-2' })
    const crashed = await saga.claim(claimCommand())
    assert.equal(crashed.ok, false)
    assert.equal(crashed.error.code, 'ADAPTER_UNAVAILABLE')
    const elsewhere = await saga.claim(claimCommand({
      taskId: 'T-9',
      workspaceId: 'W-2',
      meta: meta({ operationId: 'op-9' }),
    }))
    assert.equal(elsewhere.ok, false)

    // Positive evidence of the state the crash left: two open sagas, no attempt,
    // and the graph holding the claimant T-1's saga claimed for. A claim that lost
    // its answer is `recovering`, not `recorded` — the saga recorded that the step
    // failed, which is the state a reconciler acts on.
    assert.equal(saga.openIntents().length, 2, 'both sagas are open before the pass')
    assert.equal(attemptCount(store, 'T-1'), 0, 'step 3 never landed')
    assert.equal(graph.tasks.get('T-1').assignee, 'worker-1')
    assert.equal(intentRow(store, 'op-1').state, 'recovering')
    assert.equal(intentRow(store, 'op-9').state, 'recovering')

    const outcome = await reconcilerFor(saga, clock).reconcile()

    assert.equal(outcome.operations, 1, 'one saga was finished')
    assert.equal(outcome.leases, 0, 'and no lease was taken away')
    assert.deepEqual(outcome.entries.map(tag), ['claim:recovered:completed'], 'the recovery ran the §9 steps it owed')
    assert.deepEqual(outcome.attention, [])

    assert.equal(attemptCount(store, 'T-1'), 1, 'the attempt §9 step 3 owed exists now')
    assert.equal(liveCount(store, 'T-1'), 1)
    assert.equal(intentRow(store, 'op-1').state, 'completed')
    assert.equal(saga.openIntents().length, 1, 'and the other workspace was not touched')

    // The scope filter is real in both directions: the pass only looks at W-1, so
    // op-9 is still exactly where the crash left it...
    assert.equal(intentRow(store, 'op-9').state, 'recovering')
    assert.ok(
      contracts.CLAIM_INTENT_OPEN_STATES.includes(intentRow(store, 'op-9').state),
      'and still open, not silently closed by a pass that was scoped elsewhere',
    )

    // ...and a pass scoped to W-2 closes it.
    const second = await reconcilerFor(saga, clock, { workspaceId: 'W-2' }).reconcile()
    assert.equal(second.operations, 1)
    assert.deepEqual(second.entries.map(tag), ['claim:recovered:abandoned'], 'the claim never took effect')
    assert.equal(intentRow(store, 'op-9').state, 'abandoned')

    // Negative control for the first half: nothing is left for a repeat, and the
    // attempt is not created a second time.
    const repeat = await reconcilerFor(saga, clock).reconcile()
    assert.equal(repeat.operations, 0)
    assert.equal(repeat.leases, 0)
    assert.equal(attemptCount(store, 'T-1'), 1, 'a repeated pass launches nothing')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (b) Attempt exists, agent does not (§49)
// ---------------------------------------------------------------------------

test('(b) an attempt whose agent no longer exists is revoked, escalated, and its slot released', async () => {
  assertScratchHome()
  /**
   * §49's "attempt exists, agent does not": the board is down, so the saga stops
   * at `attempted` with a live lease, and the clock is moved past that lease.
   */
  async function leftover() {
    const fixture = await sagaFixture({
      onTransition: async () => {
        throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'board down')
      },
    })
    const partial = unwrap(await fixture.saga.claim(claimCommand()))
    assert.equal(partial.state, 'attempted')
    const attempt = fixture.saga.attemptOf('T-1')
    assert.notEqual(attempt, undefined, 'the fixture must have a live attempt')
    lapseLease(fixture.clock, attempt)
    return { ...fixture, attempt }
  }

  const dead = await leftover()
  try {
    const before = attemptRows(dead.store, 'T-1')
    assert.equal(before.length, 1)
    assert.equal(before[0].settled_at, null, 'the flight recorder, before the pass')
    assert.equal(liveCount(dead.store, 'T-1'), 1)

    const asked = []
    const transitionsBefore = dead.graph.transitions
    const outcome = await reconcilerFor(dead.saga, dead.clock, {
      liveness: agentId => {
        asked.push(agentId)
        return false
      },
    }).reconcile()

    assert.deepEqual(asked, ['Neo-1'], 'the pass asked about the attempt it saw, and nothing else')
    assert.equal(outcome.leases, 1)
    assert.equal(outcome.operations, 0, 'the saga it took away is counted once, in leases')
    assert.deepEqual(attemptTags(outcome), ['attempt:revoked:agent-gone'])
    assert.equal(outcome.attention.length, 1)
    const escalated = outcome.attention[0]
    assert.equal(escalated.taskId, 'T-1')
    assert.equal(escalated.operationId, 'op-1')
    assert.equal(escalated.attemptId, dead.attempt.id)
    assert.equal(escalated.reason, 'lease-lost-without-successor')
    assert.ok(
      contracts.NEEDS_ATTENTION_REASONS.includes(escalated.reason),
      'an escalation must name a reason from the closed catalogue',
    )
    assert.match(escalated.detail, /no longer exists/)

    // The raw row is what proves the slot was released: `settled_at` is written,
    // and the live count of the task went down.
    const after = attemptRows(dead.store, 'T-1')
    assert.equal(after[0].settled_at, dead.clock.now(), 'settled at the pass’s own clock reading')
    assert.equal(after[0].state, 'revoked')
    assert.equal(liveCount(dead.store, 'T-1'), 0)
    assert.equal(intentRow(dead.store, 'op-1').state, 'revoked')

    // Criterion 3: a revocation is not a restart.
    assert.equal(attemptCount(dead.store, 'T-1'), 1, 'no second attempt was created')
    assert.equal(dead.graph.transitions, transitionsBefore, 'the pass revokes; escalating the task is the caller’s act')
  } finally {
    dead.store.close()
  }

  // Negative control — criterion 4, "unknown ≠ zero". The same state, and a pass
  // whose liveness predicate answers "unknown": the attempt must not be touched,
  // and neither must the task.
  const unknown = await leftover()
  try {
    const asked = []
    const outcome = await reconcilerFor(unknown.saga, unknown.clock, {
      liveness: agentId => {
        asked.push(agentId)
        return undefined
      },
    }).reconcile()

    assert.deepEqual(asked, ['Neo-1'], 'the predicate was consulted — so the zero below is a decision, not a gap')
    assert.equal(outcome.leases, 0)
    assert.deepEqual(attemptTags(outcome), ['attempt:skipped:liveness-unknown'])

    // This control is about the **lease** path, so it is read on that path: an
    // unknown liveness escalates nothing as a lost lease. Step 11 (`R-89`) gives
    // the same pass a second, unrelated producer — the open intent whose `recover`
    // the still-unreachable board refuses — so the list is no longer empty, and
    // asserting it empty would have tested the board outage rather than the
    // liveness rule this negative control exists for.
    assert.deepEqual(
      outcome.attention.filter(request => request.reason === 'lease-lost-without-successor'),
      [],
      'an unknown agent is not escalated as a lost lease',
    )
    assert.equal(outcome.attention.length, 1, 'exactly one escalation here, and it is the refused intent, not the attempt')
    assert.equal(outcome.attention[0].reason, 'claim-recovery-refused')
    assert.equal(outcome.attention[0].operationId, 'op-1')
    assert.equal(outcome.attention[0].attemptId, unknown.attempt.id, 'the record names the intent’s own attempt')
    assert.match(outcome.attention[0].detail, /ADAPTER_UNAVAILABLE/, 'and the outage that refused it')

    assert.equal(attemptRows(unknown.store, 'T-1')[0].settled_at, null, 'settled_at is untouched')
    assert.equal(liveCount(unknown.store, 'T-1'), 1, 'and the task keeps its live attempt')
    assert.equal(unknown.graph.tasks.get('T-1').state, 'ready', 'the task state is untouched too')
    assert.equal(unknown.graph.tasks.get('T-1').revision, 1, 'no transition landed')
    assert.equal(intentRow(unknown.store, 'op-1').state, 'attempted', 'and the saga is still exactly where it stopped')
  } finally {
    unknown.store.close()
  }
})

// ---------------------------------------------------------------------------
// (c) Expired leases, and the slot itself
// ---------------------------------------------------------------------------

test('(c) the clock decides: a live lease is untouched, and a lapsed one frees its slot', async () => {
  assertScratchHome()
  const { store, graph, saga, clock } = await sagaFixture({
    onTransition: async () => {
      throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'board down')
    },
  })
  try {
    const partial = unwrap(await saga.claim(claimCommand()))
    assert.equal(partial.state, 'attempted')
    const attempt = saga.attemptOf('T-1')
    assert.ok(attempt.leaseExpiresAt > clock.now(), 'the fixture starts inside the lease window')

    const asked = []
    const reconciler = reconcilerFor(saga, clock, {
      liveness: agentId => {
        asked.push(agentId)
        return true
      },
    })

    // Inside the window: nothing happens to the lease, and liveness is not even
    // asked about — a healthy worker must not be classified at all.
    const early = await reconciler.reconcile()
    assert.deepEqual(attemptTags(early), ['attempt:skipped:lease-live'])
    assert.equal(early.leases, 0)
    assert.deepEqual(asked, [], 'a lease inside its window does not consult liveness')
    assert.equal(attemptRows(store, 'T-1')[0].settled_at, null)
    assert.equal(liveCount(store, 'T-1'), 1)
    assert.match(
      duplicateLiveAttempt(store, 'T-1', clock.now()) ?? '',
      /UNIQUE/,
      'while the lease holds, SQLite itself refuses a second live attempt for the task',
    )

    // One millisecond past the lease, and the same pass takes it away.
    lapseLease(clock, attempt)
    const late = await reconciler.reconcile()
    assert.deepEqual(attemptTags(late), ['attempt:revoked:lease-expired'])
    assert.equal(late.leases, 1)
    assert.deepEqual(asked, ['Neo-1'], 'liveness is consulted once per lapsed attempt')
    assert.equal(attemptRows(store, 'T-1')[0].settled_at, clock.now())
    assert.equal(liveCount(store, 'T-1'), 0, 'the task’s live attempt count went down')
    assert.equal(intentRow(store, 'op-1').state, 'revoked', 'the saga that owned the lease is settled too')
    assert.equal(
      duplicateLiveAttempt(store, 'T-1', clock.now()),
      undefined,
      'the same INSERT is accepted now: the slot the lease held is free',
    )

    // Negative control: the revocation is not repeated, and the probe row is the
    // only live attempt left — a second pass takes nothing else away.
    const again = await reconciler.reconcile()
    assert.equal(again.leases, 0)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (d) Controller failover by epoch
// ---------------------------------------------------------------------------

test('(d) a failover settles the previous epoch’s leftover without rewriting it', async () => {
  assertScratchHome()
  const { store, graph, saga, clock } = await sagaFixture({
    onTransition: async () => {
      throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'board down')
    },
  })
  try {
    graph.addTask('T-2')
    // Epoch 3 leaves two sagas at `attempted` with a live lease each: one whose
    // lease has lapsed, and one still inside its window.
    const victim = unwrap(await saga.claim(claimCommand()))
    const control = unwrap(await saga.claim(claimCommand({
      taskId: 'T-2',
      leaseMs: 100_000,
      meta: meta({ operationId: 'op-2' }),
    })))
    assert.equal(victim.state, 'attempted')
    assert.equal(control.state, 'attempted')
    const victimAttempt = saga.attemptOf('T-1')
    const controlAttempt = saga.attemptOf('T-2')
    assert.equal(victimAttempt.controllerEpoch, 3)
    lapseLease(clock, victimAttempt)
    assert.ok(controlAttempt.leaseExpiresAt > clock.now(), 'the control’s lease is still inside its window')

    // The controller failed over: a new epoch runs the pass.
    const outcome = await reconcilerFor(saga, clock, {
      decidedBy: 'controller-epoch-4',
      liveness: () => false,
    }).reconcile()

    assert.equal(outcome.leases, 1, 'the new epoch takes away the lease it inherited')
    assert.deepEqual(attemptTags(outcome), ['attempt:revoked:agent-gone', 'attempt:skipped:lease-live'])
    const taken = attemptRows(store, 'T-1')[0]
    assert.equal(taken.settled_at, clock.now())
    assert.equal(taken.state, 'revoked', 'an open saga is taken away through `revoke`')
    assert.equal(taken.controller_epoch, 3, 'the recorded epoch is history, and the pass does not rewrite it')
    assert.equal(taken.operation_id, 'op-1')
    assert.equal(intentRow(store, 'op-1').decided_by, 'controller-epoch-4', 'the decision names the new epoch')
    assert.equal(attemptRows(store, 'T-2')[0].settled_at, null, 'the epoch alone does not revoke anything')

    // The old authority cannot speak for its attempt any more: the same call that
    // is accepted for the control is refused for the victim.
    const stale = await saga.settle({
      authority: {
        attemptId: victimAttempt.id,
        expectedRevision: victimAttempt.revision,
        controllerEpoch: 3,
        expectedFence: victimAttempt.fence,
        at: clock.now(),
      },
      to: 'completed',
      meta: meta({ operationId: 'op-1', controllerEpoch: 3 }),
    })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'TASK_CONFLICT')
    assert.match(stale.error.message, /already "revoked"/)

    // Positive control: the same settlement shape succeeds on the live control
    // attempt, so the refusal above is the revocation and not the call.
    const accepted = await saga.settle({
      authority: {
        attemptId: controlAttempt.id,
        expectedRevision: controlAttempt.revision,
        controllerEpoch: 3,
        expectedFence: controlAttempt.fence,
        at: clock.now(),
      },
      to: 'completed',
      meta: meta({ operationId: 'op-2', controllerEpoch: 3 }),
    })
    unwrap(accepted)
    assert.notEqual(attemptRows(store, 'T-2')[0].settled_at, null)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (e) TaskGraph outage
// ---------------------------------------------------------------------------

test('(e) an unreachable graph refuses the open claim instead of raising', async () => {
  assertScratchHome()
  let graphDown = false
  const { store, graph, saga, clock } = await sagaFixture({
    onClaim: async () => {
      throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the graph is unreachable at claim time')
    },
    onGet: async () => {
      if (graphDown) throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'graph unreachable')
    },
  })
  try {
    const failed = await saga.claim(claimCommand())
    assert.equal(failed.ok, false)
    assert.equal(intentRow(store, 'op-1').state, 'recovering')

    const reconciler = reconcilerFor(saga, clock)
    graphDown = true
    const blind = await reconciler.reconcile()

    // §49 and `recover`'s own rule: absent evidence is not evidence of absence.
    assert.equal(blind.operations, 0)
    assert.equal(blind.leases, 0)
    assert.deepEqual(blind.entries.map(tag), ['claim:refused:ADAPTER_UNAVAILABLE'])
    assert.equal(intentRow(store, 'op-1').state, 'recovering', 'an unreadable graph leaves the intent exactly as it was')
    assert.equal(graph.transitions, 0, 'and nothing was invented from a read that failed')

    // Positive control for the same intent: with the graph answering, the very
    // same pass closes it — so the refusal above was the outage, not the state.
    graphDown = false
    const repaired = await reconciler.reconcile()
    assert.equal(repaired.operations, 1)
    assert.deepEqual(repaired.entries.map(tag), ['claim:recovered:abandoned'])
    assert.equal(intentRow(store, 'op-1').state, 'abandoned')
    assert.ok(!contracts.CLAIM_INTENT_OPEN_STATES.includes(intentRow(store, 'op-1').state))
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (f) Task Board outage
// ---------------------------------------------------------------------------

test('(f) an unreachable board refuses the projection and keeps the execution lease', async () => {
  assertScratchHome()
  let boardDown = true
  const { store, graph, saga, clock } = await sagaFixture({
    onTransition: async () => {
      if (boardDown) throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'board down')
    },
  })
  try {
    // A long lease keeps the clock out of this scenario: the board is the only
    // variable, so an untouched lease can only mean the outage spared it.
    const partial = unwrap(await saga.claim(claimCommand({ leaseMs: 60_000 })))
    assert.equal(partial.state, 'attempted')
    const attempt = saga.attemptOf('T-1')
    assert.ok(attempt.leaseExpiresAt > clock.now())

    const reconciler = reconcilerFor(saga, clock, { liveness: () => false })
    const outage = await reconciler.reconcile()

    assert.equal(outage.operations, 0, 'a refused projection is not a settled saga')
    assert.equal(outage.leases, 0)
    assert.deepEqual(outage.entries.map(tag), ['attempt:skipped:lease-live', 'claim:refused:ADAPTER_UNAVAILABLE'])
    assert.equal(attemptRows(store, 'T-1')[0].settled_at, null, 'the running attempt keeps its lease through the outage')
    assert.equal(liveCount(store, 'T-1'), 1)
    assert.equal(saga.stepsOf('op-1').find(step => step.kind === 'projection').state, 'failed')

    // Positive control: the same pass, the same state, the board back.
    boardDown = false
    const repaired = await reconciler.reconcile()
    assert.equal(repaired.operations, 1)
    assert.equal(intentRow(store, 'op-1').state, 'recovered')
    assert.equal(graph.tasks.get('T-1').state, 'assigned', 'the projection the outage owed landed')
    assert.equal(attemptRows(store, 'T-1')[0].settled_at, null, 'and the attempt was not revoked to do it')
    assert.equal(attemptRows(store, 'T-1')[0].state, attempt.state)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (g) Memory, by explicit degraded policy
// ---------------------------------------------------------------------------

/** A memory provider that counts what it was asked, and answers when healthy. */
function spyProvider() {
  const spy = { healthCalls: 0, recallCalls: 0 }
  const port = {
    capabilities: async () => ({ reflect: false, resolve: false, scopeTypes: ['workspace'], kinds: [] }),
    health: async () => {
      spy.healthCalls += 1
      return { available: true }
    },
    recall: async () => {
      spy.recallCalls += 1
      return { records: [] }
    },
    retain: async ({ record }) => ({ record, created: false }),
  }
  return { spy, port }
}

test('(g) memory degrades explicitly, and recovery neither consults nor fabricates it', async () => {
  assertScratchHome()
  const scope = { type: 'workspace', id: 'W-1' }
  const { spy, port } = spyProvider()
  const fabric = core.createMemoryFabric({
    providers: [{ provider: 'spy', port }],
    policy: { routes: [{ match: { scope: 'workspace' }, primary: 'spy', optional: true }], timeoutMs: 50, diagnosticLimit: 5 },
  })

  // A real recovery pass, with the fabric bound and in scope throughout.
  const { store, saga, clock } = await sagaFixture({
    onTransition: async () => {
      throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'board down')
    },
  })
  try {
    unwrap(await saga.claim(claimCommand()))
    lapseLease(clock, saga.attemptOf('T-1'))
    const outcome = await reconcilerFor(saga, clock, { liveness: () => false }).reconcile()

    assert.equal(outcome.leases, 1, 'the pass did its work with the fabric present')
    assert.equal(spy.recallCalls, 0, 'recovery never reads memory')
    assert.equal(spy.healthCalls, 0, 'and never even asks a provider whether it is well')

    // Positive control for those two zeroes: the same spy is consulted when the
    // fabric itself is used, so they mean "not consulted", not "dead counter".
    const recalled = await fabric.recall({ scopes: [scope], nowMs: clock.now() })
    assert.equal(recalled.ok, true)
    assert.equal(recalled.degraded, false)
    assert.deepEqual(recalled.records, [])
    assert.equal(spy.recallCalls, 1)
    assert.equal(spy.healthCalls, 1)

    // There is no channel from a memory observation into the recovery report: the
    // outcome carries the §6 numbers, the two `R-80` binding counters, and nothing
    // else — the set below is closed, so a seventh, undeclared field still fails —
    // and every escalation names a catalogued reason.
    assert.deepEqual(
      Object.keys(outcome).sort(),
      ['attention', 'entries', 'headsHealed', 'headsUnwitnessed', 'leases', 'operations'],
      'no memory observation reaches the recovery report: the fields are exactly the declared ones',
    )
    assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes(outcome.attention[0].reason))
    assert.ok(
      !contracts.NEEDS_ATTENTION_REASONS.includes('memory-degraded'),
      'the catalogue has no memory reason, so none can leak into a recovery escalation',
    )

    // The other half: what "explicit" means in the policy itself. An unavailable
    // provider on an optional route answers degraded and empty — never invented.
    const degraded = core.createMemoryFabric({
      providers: [{ provider: 'disabled', port: memoryNative.createDisabledMemoryProvider() }],
      policy: { routes: [{ match: { scope: 'workspace' }, primary: 'disabled', optional: true }], timeoutMs: 50, diagnosticLimit: 5 },
    })
    const degradedAnswer = await degraded.recall({ scopes: [scope], nowMs: clock.now() })
    assert.equal(degradedAnswer.ok, true)
    assert.equal(degradedAnswer.degraded, true, 'the degradation is stated, not implied by an empty list')
    assert.deepEqual(degradedAnswer.records, [])
    assert.ok(degradedAnswer.diagnostics.some(diagnostic => diagnostic.code === 'disabled'))
    assert.ok(degradedAnswer.diagnostics.some(diagnostic => diagnostic.code === 'degraded'))

    // ...and a required route refuses instead of degrading, which is the other
    // half of "explicit": the policy, not the caller, decides.
    const required = core.createMemoryFabric({
      providers: [{ provider: 'disabled', port: memoryNative.createDisabledMemoryProvider() }],
      policy: { routes: [{ match: { scope: 'workspace' }, primary: 'disabled', optional: false }], timeoutMs: 50, diagnosticLimit: 5 },
    })
    const refused = await required.recall({ scopes: [scope], nowMs: clock.now() })
    assert.equal(refused.ok, false)
    assert.equal(typeof refused.code, 'string')
    assert.equal(refused.reason, 'provider-unavailable')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (h) A repeated pass is idempotent and launches nothing
// ---------------------------------------------------------------------------

test('(h) a second pass settles nothing new and launches no runtime', async () => {
  assertScratchHome()
  // The board fails exactly once — the claim's projection — and answers afterwards.
  // That is what makes the order of the pass observable: `recover` could finish
  // T-2's saga during the pass, and the lease must still be taken away first,
  // because a saga that reached a terminal state can no longer be revoked.
  let projections = 0
  const { store, graph, saga, clock } = await sagaFixture({
    loseAnswerFor: ['T-1'],
    onTransition: async command => {
      if (command.id === 'T-2') {
        projections += 1
        if (projections === 1) throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'board down')
      }
    },
  })
  try {
    graph.addTask('T-2')
    graph.addTask('T-3')
    // Two §49 leftovers at once: a claim with no attempt, and an attempt whose
    // agent is gone.
    const crashed = await saga.claim(claimCommand())
    assert.equal(crashed.ok, false)
    const stopped = unwrap(await saga.claim(claimCommand({ taskId: 'T-2', meta: meta({ operationId: 'op-2' }) })))
    assert.equal(stopped.state, 'attempted')
    lapseLease(clock, saga.attemptOf('T-2'))
    assert.equal(graph.claimAttempts, 2, 'two claims were made, and the counter saw both')

    const reconciler = reconcilerFor(saga, clock, { liveness: () => false })
    const first = await reconciler.reconcile()
    assert.equal(first.operations, 1, 'the claim without an attempt was finished')
    assert.equal(first.leases, 1, 'the attempt without an agent was revoked')
    assert.deepEqual(first.entries.map(tag), ['attempt:revoked:agent-gone', 'claim:recovered:completed'])
    assert.equal(first.attention.length, 1)
    assert.equal(projections, 1, 'the board was writable during the pass, and the lease was still taken first')
    assert.equal(intentRow(store, 'op-2').state, 'revoked', 'not `recovered`: the lapsed lease decided, not the graph')

    const attemptsAfterFirst = attemptRows(store, 'T-1').length + attemptRows(store, 'T-2').length
    const intentsAfterFirst = [intentRow(store, 'op-1').state, intentRow(store, 'op-2').state]
    const rowsAfterFirst = JSON.stringify(store.transaction(tx => tx.all('SELECT * FROM attempt ORDER BY attempt_id')))
    const launchesAfterFirst = graph.claimAttempts
    const transitionsAfterFirst = graph.transitions

    const second = await reconciler.reconcile()

    // Criterion 5, by the two numbers the lifecycle publishes.
    assert.equal(second.operations, 0)
    assert.equal(second.leases, 0)
    assert.deepEqual(second.attention, [], 'no second escalation')
    assert.deepEqual(attemptTags(second), ['attempt:skipped:lease-live'], 'the attempt the recovery created is simply alive')

    // Nothing durable moved, and no launch happened — equality with a delta, not
    // a lower bound.
    assert.equal(attemptRows(store, 'T-1').length + attemptRows(store, 'T-2').length - attemptsAfterFirst, 0)
    assert.deepEqual([intentRow(store, 'op-1').state, intentRow(store, 'op-2').state], intentsAfterFirst)
    assert.equal(JSON.stringify(store.transaction(tx => tx.all('SELECT * FROM attempt ORDER BY attempt_id'))), rowsAfterFirst)
    assert.equal(graph.claimAttempts - launchesAfterFirst, 0, 'the pass launched no execution')
    assert.equal(graph.transitions - transitionsAfterFirst, 0)

    // Positive control: the counter above does observe a launch, so the exact
    // zero is a fact about the pass and not a broken probe.
    const third = unwrap(await saga.claim(claimCommand({ taskId: 'T-3', meta: meta({ operationId: 'op-3' }) })))
    assert.equal(third.state, 'completed')
    assert.equal(graph.claimAttempts - launchesAfterFirst, 1, 'one claim, one launch, exactly')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// (i) The mass case: a lapsed lease behind a saga that already ended
// ---------------------------------------------------------------------------

test('recovery settles a completed saga with a long scheduler operation id', async () => {
  const { store, clock, saga } = await sagaFixture()
  try {
    const operationId = `scheduler-claim:${'t'.repeat(36)}:r12:${'a'.repeat(36)}`
    unwrap(await saga.claim(claimCommand({ meta: meta({ operationId }) })))
    const attempt = saga.attemptOf('T-1')
    lapseLease(clock, attempt)
    const outcome = await reconcilerFor(saga, clock, { liveness: () => false, epoch: () => 4 }).reconcile()
    assert.equal(outcome.leases, 1)
    assert.equal(attemptRows(store, 'T-1')[0].state, 'timed-out')
    const correlationId = `recovery:${operationId}`
    assert.ok(correlationId.length > 64)
    assert.ok(store.transaction(tx => evidence.readAuditLog(tx, { workspaceId: 'W-1' }))
      .some(row => row.correlationId === correlationId))
  } finally {
    store.close()
  }
})

test('(i) a lapsed lease behind a completed saga is settled as timed-out, and needs an epoch', async () => {
  assertScratchHome()
  /**
   * §49's mass population: a normally claimed task whose worker died after §9
   * step 5. The saga is `completed`, so `openIntents` does not report it and no
   * recovery will ever look at it — and `revoke` refuses it (`claim-settled`),
   * which is why the lease has to be closed through the settlement callback.
   */
  async function completedLeftover() {
    const fixture = await sagaFixture()
    const claimed = unwrap(await fixture.saga.claim(claimCommand()))
    assert.equal(claimed.state, 'completed')
    assert.equal(fixture.saga.openIntents('W-1').length, 0, 'a terminal saga is invisible to the recovery path')
    const attempt = fixture.saga.attemptOf('T-1')
    assert.notEqual(attempt, undefined, 'and it still holds a live lease')
    lapseLease(fixture.clock, attempt)
    return { ...fixture, attempt }
  }

  const wired = await completedLeftover()
  try {
    // A second live attempt whose operation no saga holds: the pass must report a
    // typed refusal for it rather than raise, and it must not stop the settlement
    // next to it.
    assert.equal(
      duplicateLiveAttempt(wired.store, 'T-9', wired.clock.now(), wired.clock.now() - 1),
      undefined,
      'the orphan row must land',
    )

    const outcome = await reconcilerFor(wired.saga, wired.clock, {
      liveness: () => false,
      epoch: () => 4,
    }).reconcile()

    assert.equal(outcome.leases, 1, 'the mass leftover was taken away')
    assert.deepEqual(
      attemptTags(outcome),
      ['attempt:revoked:agent-gone', 'attempt:refused:CONTRACT_MISMATCH'],
      'the orphan is refused without an exception, and the settlement beside it still ran',
    )
    assert.equal(outcome.attention.length, 2)
    assert.equal(outcome.attention[1].reason, 'attempt-recovery-refused')
    assert.equal(outcome.attention[0].reason, 'lease-lost-without-successor')
    assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes(outcome.attention[0].reason))
    assert.match(outcome.attention[0].detail, /settled as timed-out/)

    // The durable facts: the slot is free, and the row says which mechanism ran.
    const settled = attemptRows(wired.store, 'T-1')[0]
    assert.equal(settled.state, 'timed-out', 'the authority window lapsed with no successor')
    assert.equal(settled.settled_at, wired.clock.now())
    assert.equal(settled.controller_epoch, 3, 'the attempt’s own epoch is history and is not rewritten')
    assert.equal(liveCount(wired.store, 'T-1'), 0)
    assert.deepEqual(wired.saga.liveAttempts('W-1').map(row => row.id), ['probe-T-9'], 'only the orphan is left')
    assert.equal(intentRow(wired.store, 'op-1').state, 'completed', 'a completed saga is not rewritten')
    assert.equal(intentRow(wired.store, 'op-1').decided_by, null, 'and no decision is invented on it')

    // Idempotent on the mass path too: the second pass finds no lapsed lease it
    // can still take away.
    const again = await reconcilerFor(wired.saga, wired.clock, { liveness: () => false, epoch: () => 4 }).reconcile()
    assert.equal(again.leases, 0)
    assert.equal(again.operations, 0)
  } finally {
    wired.store.close()
  }

  // Negative control: the same leftover, and a pass with no epoch. A settlement is
  // an act of the live leadership, so without one nothing is settled — no invented
  // epoch, and not a single durable change.
  const unwired = await completedLeftover()
  try {
    const outcome = await reconcilerFor(unwired.saga, unwired.clock, { liveness: () => false }).reconcile()
    assert.equal(outcome.leases, 0)
    assert.deepEqual(attemptTags(outcome), ['attempt:skipped:epoch-unavailable'])
    assert.deepEqual(outcome.attention, [])
    assert.equal(attemptRows(unwired.store, 'T-1')[0].settled_at, null, 'nothing was settled')
    assert.equal(attemptRows(unwired.store, 'T-1')[0].state, unwired.attempt.state, 'the attempt is exactly as it was')
    assert.equal(liveCount(unwired.store, 'T-1'), 1)
    assert.deepEqual(unwired.saga.liveAttempts('W-1').map(row => row.id), [unwired.attempt.id])

    // Positive control for the gate itself: the same pass, the same state, and an
    // epoch — so the skip above is the missing epoch and not a broken path.
    const wiredAgain = await reconcilerFor(unwired.saga, unwired.clock, { liveness: () => false, epoch: () => 4 }).reconcile()
    assert.equal(wiredAgain.leases, 1)
    assert.equal(attemptRows(unwired.store, 'T-1')[0].settled_at, unwired.clock.now())
    assert.equal(attemptRows(unwired.store, 'T-1')[0].state, 'timed-out')
  } finally {
    unwired.store.close()
  }
})
