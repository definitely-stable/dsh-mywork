/**
 * The §50 stall detector and its escalator (E-47; step-5 criteria 6–10 of §11).
 *
 * Three claims are under test, and they are the three the design hangs on:
 *
 * 1. **The detector is a pure function of its input.** The same observations and
 *    the same clock reading give the same list, in the same order; the threshold
 *    is the option the caller passed, never a constant; and `leaseExpired` is a
 *    field of the report rather than a second trigger — an attempt whose lease
 *    lapsed is §49's case, not this detector's.
 * 2. **The detector is cheap.** No model port is consulted and no attempt budget
 *    is spent. That is asserted behaviourally, over doubles that record what
 *    they are asked for, and each recorder carries its own positive control: a
 *    double that could not record a call would make "zero calls" vacuous.
 * 3. **The escalation is deduplicated by the escalator's own read of the task.**
 *    One fresh read for the revision, one guarded transition, and a second pass
 *    reports `already` instead of writing again; a task that moved underneath
 *    the caller is refused rather than overwritten. The graph's edge table does
 *    not do this work — the production adapter reads none.
 *
 * The tests read the built package exactly as a consumer does, so a module the
 * bundle forgot to publish fails here instead of passing on sources.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { contracts, core, execution, repoRoot, taskFixture } from './lib/fixtures.mjs'

/** Clock reading every test starts from. */
const NOW = 1_000_000
/** Threshold the tests pass in, well under the module default. */
const THRESHOLD = 60_000
/** Task the default fixtures name. */
const TASK = 'T-1'
/** Workspace the default fixtures name. */
const WORKSPACE = 'W-1'
/** Agent the default fixtures name. */
const AGENT = 'Neo-1'
/** The state a stalled task is escalated to. */
const STALLED_STATE = 'needs-attention'

/** A deterministic clock: the only time source these tests allow. */
function fakeClock(start = NOW) {
  return { port: { now: () => start, sleep: async () => {} } }
}

/**
 * One live attempt as the detector sees it: silent since well before the window.
 * @param overrides - fields to replace.
 */
function observationFixture(overrides = {}) {
  return Object.freeze({
    attemptId: 'A-1',
    taskId: TASK,
    workspaceId: WORKSPACE,
    agentId: AGENT,
    state: 'running',
    createdAt: NOW - 5 * THRESHOLD,
    leaseExpiresAt: NOW + THRESHOLD,
    ...overrides,
  })
}

/**
 * One stored attempt row, as `store.ts` reads it into `AttemptRecord`.
 * @param overrides - fields to replace.
 */
function attemptRowFixture(overrides = {}) {
  return Object.freeze({
    id: 'A-1',
    taskId: TASK,
    workspaceId: WORKSPACE,
    agentId: AGENT,
    state: 'running',
    revision: 2,
    fence: 17,
    controllerEpoch: 3,
    leaseExpiresAt: NOW + THRESHOLD,
    operationId: 'op-1',
    createdAt: NOW - 5 * THRESHOLD,
    ...overrides,
  })
}

/**
 * One activity row: the newest audit event of an attempt.
 * @param attemptId - attempt the event belongs to.
 * @param lastEventAt - `MAX(occurred_at)` of that attempt.
 */
function activityFixture(attemptId, lastEventAt) {
  return Object.freeze({ attemptId, lastEventAt })
}

/**
 * A `TaskGraphPort` double for the tasks given.
 *
 * It is deliberately stricter than the production adapter: a guarded transition
 * whose `expectedRevision` is not the revision on disk is refused with
 * `STALE_REVISION` — the production port guards the same way, by re-reading and
 * passing `--if-status` — and an edge the catalogue does not carry is refused
 * with `TASK_CONFLICT`. Only the first rule is one the escalator may lean on:
 * `BeadsTaskGraphAdapter.transition` (`beads-adapter/src/adapter.ts:584-619`)
 * consults no transition table and would accept a repeat of the same status, so
 * the deduplication the tests observe is the escalator's own read, not the
 * graph's edges.
 * @param seeds - tasks to hold, as `taskFixture` seeds.
 */
function graphDouble(seeds = [{ id: TASK, state: 'executing', revision: 7 }]) {
  const tasks = new Map(seeds.map(seed => [seed.id, taskFixture(seed)]))
  const commands = []
  const moves = []
  const pending = []

  function taskOf(id) {
    const task = tasks.get(id)
    if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: no task "${id}"`)
    return task
  }

  return {
    tasks,
    commands,
    moves,
    /**
     * Move a task *between* the escalator's read and its write, as a concurrent
     * writer does: the read answers the revision it saw, the store no longer
     * agrees with it.
     */
    raceOnNextRead(id, next) {
      pending.push({ id, next })
    },
    port: {
      capabilities: async () => ({
        adapterId: 'fake',
        contractVersion: 'taskgraph/v1',
        capabilities: {},
        source: 'declared',
      }),
      get: async id => {
        const task = taskOf(id)
        const index = pending.findIndex(entry => entry.id === id)
        if (index >= 0) {
          const [entry] = pending.splice(index, 1)
          tasks.set(id, Object.freeze({ ...taskOf(id), ...entry.next }))
        }
        return task
      },
      ready: async () => [],
      blocked: async () => [],
      dependencies: async () => [],
      claim: async () => {
        throw new Error('the stall escalator never claims a task')
      },
      mutatePlan: async () => {
        throw new Error('the stall escalator never mutates a plan')
      },
      transition: async command => {
        commands.push(command)
        const task = taskOf(command.id)
        if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
          throw new core.MyWorkError('STALE_REVISION', `dsh-mywork: task "${command.id}" moved`, {
            details: { expected: command.expectedRevision, actual: task.revision },
          })
        }
        const allowed = core.TASK_TRANSITIONS[task.state] ?? []
        if (!allowed.includes(command.to)) {
          throw new core.MyWorkError(
            'TASK_CONFLICT',
            `dsh-mywork: task "${command.id}" cannot move from "${task.state}" to "${command.to}"`,
            { details: { from: task.state, to: command.to } },
          )
        }
        const next = Object.freeze({ ...task, state: command.to, revision: task.revision + 1 })
        tasks.set(command.id, next)
        moves.push(command.to)
        return next
      },
    },
  }
}

/**
 * A model port double.
 *
 * `complete` records the call — the positive control for "zero calls" — and
 * every other property read is recorded and then thrown, so an implementation
 * that so much as reaches for a model is observable even if it swallows the
 * error. The escalator does swallow everything, which is exactly why the read
 * list is asserted and not just the call list.
 */
function modelPortDouble() {
  const calls = []
  const reads = []
  const target = { complete: async request => (calls.push(request), Object.freeze({ text: 'recorded' })) }
  return {
    calls,
    reads,
    port: new Proxy(target, {
      get(object, property, receiver) {
        if (property === 'complete') return Reflect.get(object, property, receiver)
        reads.push(String(property))
        throw new Error(`the stall path must not reach a model; it read model.${String(property)}`)
      },
    }),
  }
}

/**
 * An attempt-budget double: a counter, and a trap on every other read.
 *
 * The positive control is `consume()` moving the counter, so "the counter did
 * not move" is a statement about the code under test rather than about an inert
 * object.
 */
function budgetDouble() {
  const reads = []
  const ledger = {
    spent: 0,
    consume() {
      this.spent += 1
      return this.spent
    },
  }
  return {
    ledger,
    reads,
    port: new Proxy(ledger, {
      get(object, property, receiver) {
        if (property === 'spent' || property === 'consume') return Reflect.get(object, property, receiver)
        reads.push(String(property))
        throw new Error(`the stall path must not spend an attempt budget; it read budget.${String(property)}`)
      },
    }),
  }
}

/** One silent attempt of `TASK`, escalated by the given graph. */
function oneSilentFinding() {
  return execution.detectStalls({
    now: NOW,
    attempts: [observationFixture()],
    activity: [],
    stallAfterMs: THRESHOLD,
  })
}

/** The detector's own adapter: findings as the escalator's requests (§10.3). */
function requestsFor(findings) {
  return findings.map(finding => execution.stallEscalationRequest(finding))
}

test('an attempt silent past the threshold is found, in id order, and escalated (E-47а, criterion 6)', async () => {
  const expiredLease = observationFixture({ attemptId: 'A-1', taskId: 'T-1', leaseExpiresAt: NOW })
  const currentLease = observationFixture({ attemptId: 'A-2', taskId: 'T-2', leaseExpiresAt: NOW + 1 })

  const findings = execution.detectStalls({
    now: NOW,
    // Deliberately unsorted: the detector owns the order of its own output.
    attempts: [currentLease, expiredLease],
    activity: [],
    stallAfterMs: THRESHOLD,
  })

  assert.deepEqual(findings.map(finding => finding.attemptId), ['A-1', 'A-2'], 'findings are sorted by attemptId')
  const [first, second] = findings
  assert.equal(first.lastActivityAt, expiredLease.createdAt, 'no audit row means createdAt is the fallback')
  assert.equal(first.silentForMs, NOW - expiredLease.createdAt)
  assert.equal(first.taskId, 'T-1')
  assert.equal(first.workspaceId, WORKSPACE)
  assert.equal(first.agentId, AGENT)
  // `leaseExpired` is a field of the report and not a condition: the attempt
  // whose lease lapsed and the one whose lease still runs are both findings.
  assert.equal(first.leaseExpired, true, 'the lapsed lease is reported')
  assert.equal(second.leaseExpired, false, 'a current lease does not suppress the finding')

  // Purity: the same input gives an equal output, and the reading comes from the
  // input rather than from a clock the function could have reached for.
  const again = execution.detectStalls({
    now: NOW,
    attempts: [currentLease, expiredLease],
    activity: [],
    stallAfterMs: THRESHOLD,
  })
  assert.deepEqual(again, findings, 'the detector is a function: same input, same output')
  assert.ok(Object.isFrozen(findings), 'the returned list is frozen')
  const later = execution.detectStalls({
    now: NOW + 10 * THRESHOLD,
    attempts: [currentLease, expiredLease],
    activity: [],
    stallAfterMs: THRESHOLD,
  })
  assert.equal(later[0].silentForMs, NOW + 10 * THRESHOLD - expiredLease.createdAt, '`now` is read from the input')

  const graph = graphDouble([
    { id: 'T-1', state: 'executing', revision: 7 },
    { id: 'T-2', state: 'awaiting-review', revision: 3 },
  ])
  const escalator = execution.createStallEscalator({ graph: graph.port, clock: fakeClock().port })
  const outcomes = await escalator.escalate(requestsFor(findings))

  assert.deepEqual(outcomes.map(outcome => outcome.outcome), ['escalated', 'escalated'])
  assert.deepEqual(outcomes.map(outcome => outcome.attemptId), ['A-1', 'A-2'])
  assert.deepEqual(graph.moves, [STALLED_STATE, STALLED_STATE])
  assert.deepEqual(graph.commands.map(command => command.id), ['T-1', 'T-2'])
  // Anti-vacuum: the double really did move the tasks it was asked about.
  assert.equal(graph.tasks.get('T-1').state, STALLED_STATE)
  assert.equal(graph.tasks.get('T-2').state, STALLED_STATE)
})

test('the reason comes from the catalogue rather than from the call site (E-47б, criterion 2)', async () => {
  assert.equal(execution.STALL_REASON, 'attempt-stalled')
  assert.ok(
    contracts.NEEDS_ATTENTION_REASONS.includes(execution.STALL_REASON),
    `${execution.STALL_REASON} must be a value of the closed catalogue`,
  )
  // Not "the last value" any more: step 11 (§F-1) appended a ninth reason after
  // this one. The property that matters is that `attempt-stalled` kept the place
  // it was appended at — a stored card names the value, and a reordering would
  // re-interpret the cards that already name one of the seven below it.
  assert.equal(contracts.NEEDS_ATTENTION_REASONS.indexOf(execution.STALL_REASON), 7)
  assert.equal(contracts.NEEDS_ATTENTION_REASONS[7], 'attempt-stalled')

  const findings = oneSilentFinding()
  assert.equal(findings.length, 1, 'the fixture must produce exactly one finding')
  assert.equal(findings[0].reason, execution.STALL_REASON)

  const request = execution.stallEscalationRequest(findings[0])
  assert.equal(request.taskId, 'T-1')
  assert.equal(request.attemptId, 'A-1')
  assert.equal(request.reason, execution.STALL_REASON, 'the adapter stamps the catalogue reason')
  assert.match(request.detail, /no activity for/, 'the detector writes the sentence a human reads')

  const graph = graphDouble()
  const escalator = execution.createStallEscalator({ graph: graph.port, clock: fakeClock().port })
  await escalator.escalate([request])

  assert.equal(graph.commands.length, 1, 'the escalation must have written one transition')
  const [command] = graph.commands
  assert.equal(command.to, STALLED_STATE)
  assert.equal(command.meta.reason, execution.STALL_REASON, 'the transition names the catalogue value')
  assert.ok(
    contracts.NEEDS_ATTENTION_REASONS.includes(command.meta.reason),
    'the metadata reason is a catalogue value, not free text',
  )
  assert.equal(command.meta.attemptId, 'A-1', 'the metadata names the attempt that went silent')
  assert.equal(command.meta.detail, request.detail, 'the request owns the wording, not the escalator')
  assert.ok(String(command.meta.operationId).length > 0, 'the §9 operation identity is carried')
  assert.ok(String(command.meta.correlationId).length > 0)

  // The escalator is shared with the §49 reconciler, so the reason must be the
  // request's own catalogue value rather than the detector's constant — and a
  // request that names no attempt must still move the task.
  const shared = graphDouble()
  const sharedEscalator = execution.createStallEscalator({ graph: shared.port, clock: fakeClock().port })
  const reconcilerRequest = Object.freeze({
    taskId: TASK,
    reason: 'lease-lost-without-successor',
    detail: 'the lease of the attempt lapsed and no successor took over',
  })
  const [sharedOutcome] = await sharedEscalator.escalate([reconcilerRequest])

  assert.equal(sharedOutcome.outcome, 'escalated', 'a request without an attempt escalates all the same')
  assert.equal(Object.hasOwn(sharedOutcome, 'attemptId'), false, 'an unknown attempt is absent, not empty')
  assert.equal(shared.commands[0].meta.reason, 'lease-lost-without-successor', 'the reason comes from the request')
  assert.notEqual(shared.commands[0].meta.reason, execution.STALL_REASON, 'not from the detector constant')
  assert.equal(shared.commands[0].meta.detail, reconcilerRequest.detail)
  assert.equal(Object.hasOwn(shared.commands[0].meta, 'attemptId'), false)
})

test('the catalogue grew by appends only, after the previous seven (E-47в, criterion 10)', () => {
  // The seven reasons a stored card could already name, in the order they were
  // stored in. A reordering would re-interpret what an existing card says.
  const before = [
    'reconciliation-divergence',
    'adapter-unavailable-with-live-attempt',
    'budget-exhausted',
    'human-gate-deadline-exceeded',
    'retry-budget-exhausted',
    'dependency-unresolvable-after-void',
    'lease-lost-without-successor',
  ]
  // Step 5 appended its value after the seven; step 11 (§F-1, `R-89`) appended a
  // ninth after it. Both keep their place — the seven because a stored card names
  // one of them by value, `attempt-stalled` because step 5 stored it there.
  assert.deepEqual(
    contracts.NEEDS_ATTENTION_REASONS.slice(0, before.length + 2),
    [...before, 'attempt-stalled', 'claim-recovery-refused'],
  )
  assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes('attempt-stalled'))
  assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes('claim-recovery-refused'))
  assert.equal(new Set(contracts.NEEDS_ATTENTION_REASONS).size, contracts.NEEDS_ATTENTION_REASONS.length, 'no value was duplicated')
  for (const reason of before) {
    assert.notEqual(reason, execution.STALL_REASON, 'the new reason is not a reuse of an existing one')
  }
  assert.notEqual(
    execution.STALL_REASON,
    'claim-recovery-refused',
    'the two appends name two different conditions: a silent attempt, and a refused intent',
  )
  // Anti-vacuum: the list is the catalogue's own and not an empty scan target.
  assert.ok(contracts.NEEDS_ATTENTION_REASONS.every(reason => typeof reason === 'string' && reason.length > 0))
})

test('the stall path calls no model port, and the same double records a call (E-47г, criterion 7)', async () => {
  const model = modelPortDouble()
  const graph = graphDouble()
  const escalator = execution.createStallEscalator({
    graph: graph.port,
    clock: fakeClock().port,
    // A deployment that hands the detector a model port by mistake gets a
    // detector that ignores it: the port is not part of its dependencies.
    model: model.port,
  })

  const findings = oneSilentFinding()
  const requests = requestsFor(findings)
  await escalator.escalate(requests)
  await escalator.escalate(requests)

  assert.deepEqual(model.reads, [], 'nothing reached for a model method')
  assert.deepEqual(model.calls, [], 'the stall path never asks a model for anything')

  // Positive control: the same double does record a call when something calls
  // it, so the two empty lists above are facts about the code, not about a
  // double that cannot record.
  await model.port.complete({ prompt: 'positive control' })
  assert.equal(model.calls.length, 1, 'the double records a call')
  model.calls.length = 0
  // Positive control for the trap: an unexpected read is recorded and thrown.
  assert.throws(() => model.port.listModels('deepseek'), /must not reach a model/)
  assert.deepEqual(model.reads, ['listModels'], 'the trap saw the unexpected read')
  model.reads.length = 0

  // The source says the same thing the behaviour does, over a scanner with its
  // own positive control below.
  const source = readFileSync(join(repoRoot, 'packages', 'execution', 'src', 'stall.ts'), 'utf8')
  const needles = ['ModelCatalogPort', 'listModels', 'AgentRuntimePort', 'BudgetLedger']
  const carriers = new Map([
    ['ModelCatalogPort', 'packages/contracts/src/model-catalog.ts'],
    ['listModels', 'packages/contracts/src/model-catalog.ts'],
    ['AgentRuntimePort', 'packages/contracts/src/agent-runtime.ts'],
    ['BudgetLedger', 'packages/contracts/src/budget.ts'],
  ])
  for (const needle of needles) {
    const carrier = readFileSync(join(repoRoot, carriers.get(needle)), 'utf8')
    assert.ok(carrier.includes(needle), `the scanner is vacuous: "${needle}" is not in its own carrier file`)
    assert.equal(source.includes(needle), false, `stall.ts must not name ${needle}`)
  }
})

test('the detector spends no attempt budget, and the mapper drops what is not live (E-47д)', async () => {
  const rows = [
    attemptRowFixture({ id: 'A-1', state: 'running' }),
    // Released: `settled_at` is what frees the task's slot, so the attempt is done.
    attemptRowFixture({ id: 'A-2', state: 'running', settledAt: NOW - 1 }),
    // A terminal state without a settlement reading: a race the mapper refuses to trust.
    attemptRowFixture({ id: 'A-3', state: 'completed' }),
    attemptRowFixture({ id: 'A-4', state: 'stale' }),
    attemptRowFixture({ id: 'A-5', state: 'leased' }),
  ]
  const live = execution.liveStallAttempts(rows)

  assert.deepEqual(live.map(attempt => attempt.attemptId), ['A-1', 'A-5'], 'only the live attempts survive')
  assert.deepEqual(
    Object.keys(live[0]).sort(),
    ['agentId', 'attemptId', 'createdAt', 'leaseExpiresAt', 'state', 'taskId', 'workspaceId'],
    'the observation carries the seven fields the detector reads and nothing else',
  )
  assert.equal(live[0].taskId, rows[0].taskId)
  assert.equal(live[0].createdAt, rows[0].createdAt)
  assert.equal(live[0].leaseExpiresAt, rows[0].leaseExpiresAt)
  assert.ok(Object.isFrozen(live), 'the mapped list is frozen')
  // Anti-vacuum: the mapper is not dropping everything.
  assert.equal(live.length, 2)

  const budget = budgetDouble()
  const graph = graphDouble()
  const escalator = execution.createStallEscalator({
    graph: graph.port,
    clock: fakeClock().port,
    // The attempt budget is not part of the escalator's dependencies either.
    budget: budget.port,
  })
  const findings = execution.detectStalls({ now: NOW, attempts: live, activity: [], stallAfterMs: THRESHOLD })
  assert.equal(findings.length, 2, 'both live attempts are silent past the window')
  await escalator.escalate(requestsFor(findings))
  assert.equal(budget.ledger.spent, 0, 'the escalation spent nothing from the attempt budget')
  assert.deepEqual(budget.reads, [], 'the escalation did not even read a budget method')

  // Positive control: the same counter moves when something spends it.
  budget.ledger.consume()
  assert.equal(budget.ledger.spent, 1, 'the counter is not inert')
  budget.ledger.spent = 0
})

test('a fresh attempt and one with activity inside the window are not escalated (E-47е, criterion 8)', async () => {
  const fresh = observationFixture({ attemptId: 'A-1', createdAt: NOW - 1, leaseExpiresAt: NOW + THRESHOLD })
  const atTheThreshold = observationFixture({
    attemptId: 'A-2',
    createdAt: NOW - 10 * THRESHOLD,
    leaseExpiresAt: NOW + THRESHOLD,
  })
  const silent = observationFixture({ attemptId: 'A-3', createdAt: NOW - 10 * THRESHOLD })

  const input = {
    now: NOW,
    attempts: [fresh, atTheThreshold, silent],
    // A-2's newest event is exactly at the threshold: the comparison is strict,
    // so this is still work in progress. A-3's newest event is one millisecond
    // past it, and that is the finding.
    activity: [activityFixture('A-2', NOW - THRESHOLD), activityFixture('A-3', NOW - THRESHOLD - 1)],
    stallAfterMs: THRESHOLD,
  }
  const findings = execution.detectStalls(input)

  assert.deepEqual(findings.map(finding => finding.attemptId), ['A-3'], 'only the attempt past the window is found')
  assert.equal(findings[0].lastActivityAt, NOW - THRESHOLD - 1, 'the newest event beats createdAt')
  assert.equal(findings[0].silentForMs, THRESHOLD + 1)

  // The threshold is the caller's option, not a constant: widen it and the same
  // observations produce nothing.
  const wide = execution.detectStalls({ ...input, stallAfterMs: 2 * THRESHOLD })
  assert.deepEqual(wide, [], 'a wider threshold silences the same input')
  // And the default is the documented thirty minutes.
  assert.equal(execution.DEFAULT_STALL_AFTER_MS, 30 * 60 * 1000)
  const byDefault = execution.detectStalls({ ...input, stallAfterMs: undefined })
  assert.deepEqual(byDefault, [], 'the default threshold is far wider than this fixture')

  const graph = graphDouble()
  const escalator = execution.createStallEscalator({ graph: graph.port, clock: fakeClock().port })
  const outcomes = await escalator.escalate(requestsFor(findings))
  assert.deepEqual(outcomes.map(outcome => outcome.outcome), ['escalated'])
  // Anti-vacuum: nothing was written for the two attempts that were not findings.
  assert.equal(graph.commands.length, 1, 'exactly one transition, for the one finding')
  assert.deepEqual(graph.moves, [STALLED_STATE])
})

test('a repeated run reports already, and a moved task is refused rather than overwritten (E-47ж, criterion 9)', async () => {
  const graph = graphDouble()
  const escalator = execution.createStallEscalator({ graph: graph.port, clock: fakeClock().port })
  const findings = oneSilentFinding()
  const requests = requestsFor(findings)

  const first = await escalator.escalate(requests)
  assert.deepEqual(first.map(outcome => outcome.outcome), ['escalated'])
  assert.equal(graph.commands[0].expectedRevision, 7, 'the transition carries the revision it read')

  const second = await escalator.escalate(requests)
  assert.deepEqual(second.map(outcome => outcome.outcome), ['already'], 'the caller read the state: that is the dedup')
  assert.equal(second[0].code, undefined)
  assert.equal(graph.commands.length, 1, 'no second transition was written')
  assert.deepEqual(graph.moves, [STALLED_STATE], 'the graph moved exactly once')
  assert.equal(graph.tasks.get(TASK).state, STALLED_STATE, 'exactly one task state, and it is needs-attention')
  assert.equal(graph.tasks.get(TASK).revision, 8)

  // What this control pins is a property of the *double*, not of the port under
  // test: this double reads the catalogue, so it refuses the self-edge the
  // production adapter would accept — which is why the observations above are
  // observations of a conforming graph rather than of a rubber stamp. The
  // deduplication itself is the caller's: `already` was returned without a
  // second command, and the guard the escalator does rely on — the revision it
  // read — is exercised by the racing case below.
  await assert.rejects(
    () =>
      graph.port.transition({
        id: TASK,
        to: STALLED_STATE,
        meta: core.defineOperationMeta({ operationId: 'op-control', correlationId: 'corr-control' }),
        expectedRevision: graph.tasks.get(TASK).revision,
      }),
    error => error.code === 'TASK_CONFLICT',
    'the double, unlike the production adapter, refuses needs-attention → needs-attention',
  )

  // A task that moved underneath the caller: the guarded transition must refuse
  // rather than clobber the concurrent state, and every write must be guarded.
  const racing = graphDouble()
  const racingEscalator = execution.createStallEscalator({ graph: racing.port, clock: fakeClock().port })
  racing.raceOnNextRead(TASK, { state: 'executing', revision: 8 })
  const refused = await racingEscalator.escalate(requests)
  assert.deepEqual(refused.map(outcome => outcome.outcome), ['refused'])
  assert.equal(refused[0].code, 'STALE_REVISION', 'the refusal is the CAS failure, not a lost update')
  assert.equal(racing.tasks.get(TASK).state, 'executing', 'the concurrent state was not overwritten')
  assert.equal(racing.tasks.get(TASK).revision, 8, 'the concurrent revision was not clobbered')
  assert.ok(racing.commands.every(command => command.expectedRevision !== undefined), 'every write is guarded')

  // Positive control: with the revision it actually read, the same double and
  // the same escalator do escalate — the refusal above was the CAS, not a
  // broken double.
  const readFresh = await racingEscalator.escalate(requests)
  assert.deepEqual(readFresh.map(outcome => outcome.outcome), ['escalated'])
  assert.equal(racing.tasks.get(TASK).state, STALLED_STATE)
  assert.equal(racing.tasks.get(TASK).revision, 9)

  // The third way a write does not happen: the deployment has no task graph
  // mounted at all. That is a fact about the deployment, not a refusal, and it
  // must not throw into the tick that called it.
  const unmounted = {
    get: async () => {
      throw new Error('no task graph adapter is mounted')
    },
    transition: async () => {
      throw new Error('the graph was asked to move a task without being able to read it')
    },
  }
  const unmountedEscalator = execution.createStallEscalator({ graph: unmounted, clock: fakeClock().port })
  const unavailable = await unmountedEscalator.escalate(requests)
  assert.deepEqual(unavailable.map(outcome => outcome.outcome), ['unavailable'])
  assert.equal(unavailable[0].code, undefined, 'an unmounted graph is not a typed refusal')

  // And an adapter that answers without a §42 code is `unavailable` too, rather
  // than a refusal the caller could branch on.
  const codeless = {
    get: async () => taskFixture({ id: TASK, state: 'executing', revision: 7 }),
    transition: async () => {
      throw new Error('socket closed')
    },
  }
  const codelessEscalator = execution.createStallEscalator({ graph: codeless, clock: fakeClock().port })
  const codelessOutcome = await codelessEscalator.escalate(requests)
  assert.deepEqual(codelessOutcome.map(outcome => outcome.outcome), ['unavailable'])
  assert.match(codelessOutcome[0].detail, /socket closed/, 'the detail carries what the adapter said')
})
