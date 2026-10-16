/**
 * Step 11 · W-ESCALATE — a refused claim intent reaches a human (`R-89`).
 *
 * Step 10 (`R-84`, `tests/recovery-isolation.test.mjs`) made one saga's refusal
 * stop poisoning the pass: the refusal became a `refused` entry and the other
 * intents were still recovered. What it could not do is *tell anyone* — `entries`
 * never leave the reconciliation layer, and `RecoveryAttention.reason` was a
 * closed catalogue of exactly one value (`lease-lost-without-successor`), so the
 * only producer of an escalation request was the lease path. The controller came
 * up, the human never heard about the poisoned intent, and the intent stayed open
 * for every later activation to meet again.
 *
 * The wiring that carries an escalation to the graph already exists
 * (`controller/src/app.ts:1499-1503` calls `stallEscalator.escalate(outcome.attention)`
 * from `recoverUnfinishedWork`); it was dead only because nothing on the refusal
 * path ever pushed into `attention`. Step 11 adds the producer and one catalogue
 * value (`claim-recovery-refused`), and this suite is that acceptance:
 *
 * - **one poisoned intent + two healthy ones** — `{operations: 2}`, `{leases: 0}`,
 *   the poisoned intent **still open**, and exactly one attention record naming it;
 * - **the record is escalated** — the real `createStallEscalator` over a graph
 *   double writes exactly one transition to `needs-attention`, and the transition
 *   carries the new catalogue value;
 * - **a second activation writes no second transition** — measured by the graph's
 *   own command count and not by `outcome.attention`, because the pass is
 *   deliberately **not** idempotent for a refusal (the intent is still open, so
 *   the refusal is met and named again) while the escalator is (it reads the task
 *   and answers `already`).
 *
 * The catalogue value is asserted **explicitly**. The escalator validates no
 * `reason` against the catalogue at runtime — it only carries it, and its own
 * documentation says so (`stall.ts:334-338`) — so "the value is in the catalogue"
 * is a fact this suite has to state, not one it can rely on someone else rejecting.
 *
 * The saga fake **closes the intents it answers `ok` for**; the fake in
 * `tests/recovery-isolation.test.mjs:70-107` is stateless, and over it a second
 * pass reports `operations: 2` again, which would make "the second activation has
 * nothing left to settle" untestable.
 *
 * No store is opened, no `$DSH_HOME` path is resolved, no adapter is mounted, and
 * nothing here can reach a session or a model. The fake clock fixes the instant
 * every decision cites.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { adapterTesting, contracts, core, execution, meta, taskFixture } from './lib/fixtures.mjs'

/** Reading of the injected clock; the pass and the escalator both cite it. */
const NOW_MS = 1_000

/** The workspace the pass is scoped to; the fake ignores it, as a real saga would not. */
const WORKSPACE_ID = 'W-1'

/** The state an escalation moves a task to (`stall.ts:63`). */
const STALLED_STATE = 'needs-attention'

/**
 * The catalogue value step 11 appends (`§F-1`, `contracts/src/board.ts`).
 *
 * Spelled here as a literal on purpose: the point of the acceptance is that the
 * *value* is in the closed catalogue, so reading it from the implementation under
 * test would make the assertion vacuous.
 */
const REFUSAL_REASON = 'claim-recovery-refused'

/** The three intents of the main scenario: a poisoned one in the middle on purpose. */
const POISONED_INTENTS = Object.freeze([
  Object.freeze({ operationId: 'op-a', taskId: 'T-a' }),
  Object.freeze({ operationId: 'op-poisoned', taskId: 'T-poisoned' }),
  Object.freeze({ operationId: 'op-b', taskId: 'T-b' }),
])

/**
 * A `ClaimSaga` façade exactly as wide as the pass uses it — and **stateful**.
 *
 * `recover` closes the intent it answers `ok` for, which is what the real saga
 * does, so the second pass over the same fake really has nothing left to settle.
 * A throwing or refused intent stays open, which is what makes the refusal a
 * permanent fact rather than a one-off: `§R-89`'s whole difficulty is that the
 * intent is met again on every activation.
 * @param options - `intents` to report and the refusal to inject on one of them.
 * @returns the façade, the list of operations it was asked about, and the ids it
 *   still holds open.
 */
function statefulSaga(options = {}) {
  const seeds = options.intents ?? POISONED_INTENTS
  const open = new Set(seeds.map(intent => intent.operationId))
  const byId = new Map(seeds.map(intent => [intent.operationId, intent]))
  const asked = []
  return {
    asked,
    /** Operations still open, in the order the seeds declared them. */
    get openIds() {
      return seeds.map(intent => intent.operationId).filter(operationId => open.has(operationId))
    },
    openIntents: () =>
      seeds
        .filter(intent => open.has(intent.operationId))
        .map(intent =>
          Object.freeze({
            correlationId: 'corr-1',
            workspaceId: WORKSPACE_ID,
            claimant: 'worker-1',
            controllerEpoch: 3,
            baseRevision: 1,
            state: 'recovering',
            ...byId.get(intent.operationId),
          }),
        ),
    liveAttempts: () => [],
    async recover(request) {
      asked.push(request.operationId)
      if (options.failRecover === request.operationId) {
        if (options.failResult !== undefined) return options.failResult
        throw options.failWith
      }
      open.delete(request.operationId)
      return Object.freeze({ ok: true, value: Object.freeze({ state: 'completed' }) })
    },
  }
}

/** One pass over one fake, with only the dependencies the pass actually reads. */
function passOver(saga) {
  return execution.createReconciler({
    saga,
    clock: new adapterTesting.FakeClock(NOW_MS),
    workspaceId: WORKSPACE_ID,
    decidedBy: 'reconciler',
  }).reconcile()
}

/** `kind:action:why` — the stable triple the refusal entries are read by. */
function tag(entry) {
  return `${entry.kind}:${entry.action}:${entry.why}`
}

/**
 * A `TaskGraphPort` double for the tasks given, in the form
 * `tests/stall-detection.test.mjs:111` uses.
 *
 * It is deliberately stricter than the production adapter: a guarded transition
 * whose `expectedRevision` is not the revision on disk is refused with
 * `STALE_REVISION`, and an edge the catalogue does not carry is refused with
 * `TASK_CONFLICT`. Both rules are what make the command list below a record of
 * writes that really happened rather than of calls that were merely attempted.
 * @param seeds - tasks to hold, as `taskFixture` seeds.
 */
function graphDouble(seeds = [{ id: 'T-poisoned', state: 'executing', revision: 7 }]) {
  const tasks = new Map(seeds.map(seed => [seed.id, taskFixture(seed)]))
  const commands = []

  function taskOf(id) {
    const task = tasks.get(id)
    if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: no task "${id}"`)
    return task
  }

  return {
    tasks,
    commands,
    port: {
      capabilities: async () => ({
        adapterId: 'fake',
        contractVersion: 'taskgraph/v1',
        capabilities: {},
        source: 'declared',
      }),
      get: async id => taskOf(id),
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
        return next
      },
    },
  }
}

/** The real escalator over a fresh double, so each test counts its own writes. */
function escalatorOver(graph) {
  return execution.createStallEscalator({
    graph: graph.port,
    clock: new adapterTesting.FakeClock(NOW_MS),
  })
}

// ---------------------------------------------------------------------------
// The acceptance: refusal → attention → one transition, and no second one
// ---------------------------------------------------------------------------

test('R-89: a refused intent is escalated once, and a second activation writes no second transition', async () => {
  const refusal = Object.assign(new Error('the evidence store refused the write'), { code: 'invalid-input' })
  const saga = statefulSaga({ failRecover: 'op-poisoned', failWith: refusal })
  const graph = graphDouble()
  const escalator = escalatorOver(graph)

  // --- pass 1: the isolated refusal of `R-84`, now with a name a human can see ---
  const first = await passOver(saga)

  assert.equal(first.operations, 2, 'the two healthy sagas were settled, and the refusal was not counted as one')
  assert.equal(first.leases, 0)
  assert.deepEqual(
    first.entries.map(tag),
    ['claim:recovered:completed', 'claim:refused:invalid-input', 'claim:recovered:completed'],
    'the entries of step 10 are unchanged: the refusal sits between the two recoveries',
  )
  assert.deepEqual(saga.openIds, ['op-poisoned'], 'the poisoned intent is the one the saga could not finish')

  assert.equal(first.attention.length, 1, 'exactly one intent was refused, so exactly one escalation is asked for')
  const [request] = first.attention
  assert.deepEqual(
    { taskId: request.taskId, operationId: request.operationId, reason: request.reason },
    { taskId: 'T-poisoned', operationId: 'op-poisoned', reason: REFUSAL_REASON },
    'the record names the refused intent by identity and by the new catalogue value',
  )
  assert.equal(Object.hasOwn(request, 'attemptId'), false, 'an intent with no attempt leaves the field absent, not empty')
  assert.match(request.detail, /invalid-input/, 'the same refusal token the entry carries is in the sentence a human reads')

  // The catalogue is asserted explicitly: the escalator validates no `reason` at
  // runtime, it only carries it (`stall.ts:334-338`), so nothing below would
  // reject a value this suite failed to check.
  assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes(REFUSAL_REASON), `${REFUSAL_REASON} must be in the catalogue`)
  assert.equal(new Set(contracts.NEEDS_ATTENTION_REASONS).size, contracts.NEEDS_ATTENTION_REASONS.length, 'catalogue entries are unique')

  // --- the graph is the acceptance surface, not the attention list ---
  const firstRound = await escalator.escalate(first.attention)
  assert.deepEqual(firstRound.map(outcome => outcome.outcome), ['escalated'], 'the real escalator moved the task')
  assert.deepEqual(firstRound.map(outcome => outcome.taskId), ['T-poisoned'])
  assert.equal(graph.commands.length, 1, 'exactly one transition was written')
  assert.equal(graph.commands[0].to, STALLED_STATE)
  assert.equal(graph.commands[0].meta.reason, REFUSAL_REASON, 'the transition carries the new catalogue value')
  assert.ok(
    String(graph.commands[0].meta.operationId).startsWith(`escalation:${REFUSAL_REASON}:T-poisoned:`),
    'the escalation names its own trigger, and the reason it names is the new value',
  )
  assert.equal(graph.tasks.get('T-poisoned').state, STALLED_STATE, 'anti-vacuum: the task really is in needs-attention')

  // --- pass 2: the pass is not idempotent for a refusal, the escalator is ---
  const second = await passOver(saga)
  assert.equal(second.operations, 0, 'the healthy sagas are terminal, so the second activation settles nothing')
  assert.equal(second.leases, 0)
  assert.deepEqual(second.entries.map(tag), ['claim:refused:invalid-input'], 'the poison is met, and named, again')
  assert.deepEqual(saga.openIds, ['op-poisoned'], 'and it is still open: the pass may not finish what the saga refused')
  assert.equal(second.attention.length, 1, 'the refusal is met again, so a second escalation is asked for')

  const secondRound = await escalator.escalate(second.attention)
  assert.deepEqual(
    secondRound.map(outcome => outcome.outcome),
    ['already'],
    'the escalator read the task, found it in needs-attention, and wrote nothing',
  )
  assert.equal(graph.commands.length, 1, 'no second transition was written — counted on the graph, not on `attention`')
  assert.equal(graph.tasks.get('T-poisoned').state, STALLED_STATE)

  // --- pass 3: nothing dares start the poisoned intent behind the human's back ---
  const third = await passOver(saga)
  assert.equal(third.operations, 0)
  assert.deepEqual(third.entries.map(tag), ['claim:refused:invalid-input'])
  assert.equal(graph.commands.length, 1, 'and still no second transition')

  // --- positive control: the same fake without the poison escalates nobody ---
  const healthy = await passOver(statefulSaga({}))
  assert.equal(healthy.operations, 3, 'the fixture really does close the intents it answers `ok` for')
  assert.deepEqual(healthy.attention, [], 'no refusal, no escalation request — the record above is the poison')
  assert.deepEqual(healthy.entries.map(tag), [
    'claim:recovered:completed',
    'claim:recovered:completed',
    'claim:recovered:completed',
  ])
})

// ---------------------------------------------------------------------------
// The second branch: a typed refusal (`ok: false`) and the throw fallback
// ---------------------------------------------------------------------------

test('R-89: the typed-refusal branch carries its code, and an intent with an attempt names it', async () => {
  // `recover` answering `Result` rather than throwing is the other half of §F-2,
  // and the intent here carries the attempt §9 step 3 created — so the record has
  // to pass it on through the conditional spread rather than drop it.
  const saga = statefulSaga({
    intents: [{ operationId: 'op-typed', taskId: 'T-typed', attemptId: 'A-typed' }],
    failRecover: 'op-typed',
    failResult: core.fail(
      new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the graph is unreachable at recovery time'),
      meta({ operationId: 'op-typed', correlationId: 'corr-1' }),
    ),
  })

  const outcome = await passOver(saga)

  assert.equal(outcome.operations, 0, 'a typed refusal is not a settled saga')
  assert.deepEqual(outcome.entries.map(tag), ['claim:refused:ADAPTER_UNAVAILABLE'])
  assert.equal(outcome.attention.length, 1, 'the typed branch escalates too, not only the throwing one')
  const [request] = outcome.attention
  assert.deepEqual(
    {
      taskId: request.taskId,
      operationId: request.operationId,
      attemptId: request.attemptId,
      reason: request.reason,
    },
    { taskId: 'T-typed', operationId: 'op-typed', attemptId: 'A-typed', reason: REFUSAL_REASON },
  )
  assert.match(request.detail, /ADAPTER_UNAVAILABLE/, 'the sentence carries the code the saga answered with')
  assert.equal(outcome.entries[0].why, request.detail.match(/ADAPTER_UNAVAILABLE/)[0], 'entry and record name one refusal')

  // The same record through the real escalator: a refusal that names an attempt
  // must still move the task, and the transition must name the attempt.
  const graph = graphDouble([{ id: 'T-typed', state: 'executing', revision: 7 }])
  const [escalated] = await escalatorOver(graph).escalate(outcome.attention)
  assert.equal(escalated.outcome, 'escalated')
  assert.equal(escalated.attemptId, 'A-typed')
  assert.equal(graph.commands.length, 1)
  assert.equal(graph.commands[0].meta.attemptId, 'A-typed', 'the attempt the record named reached the graph')
  assert.equal(graph.commands[0].meta.reason, REFUSAL_REASON)
})

test('R-89: a throw with no usable code is named claim-threw in the escalation as well', async () => {
  // The infrastructure face of the same exception: a closed store, a transaction
  // that could not begin. The pass names it by the fallback token rather than
  // inventing a contract code, and the escalation has to carry that very token —
  // otherwise the human reads a sentence that disagrees with the report.
  const saga = statefulSaga({
    intents: [{ operationId: 'op-bare', taskId: 'T-bare' }],
    failRecover: 'op-bare',
    failWith: new Error('the store is closed'),
  })

  const outcome = await passOver(saga)

  assert.deepEqual(outcome.entries.map(tag), ['claim:refused:claim-threw'])
  assert.equal(outcome.attention.length, 1)
  assert.equal(outcome.attention[0].reason, REFUSAL_REASON)
  assert.match(outcome.attention[0].detail, /claim-threw/, 'the record carries the same token as the entry')
  assert.equal(Object.hasOwn(outcome.attention[0], 'attemptId'), false)
})

for (const open of [false, true]) for (const throws of [false, true]) {
  test(`lease recovery ${open ? 'revokes' : 'settles'} and escalates ${throws ? 'thrown' : 'typed'} refusals`, async () => {
    const attempts = ['poisoned', 'healthy'].map(name => ({
      id: `A-${name}`, operationId: `op-${name}`, taskId: `T-${name}`,
      agentId: 'Neo-1', revision: 1, fence: 1, controllerEpoch: 3, leaseExpiresAt: NOW_MS - 1,
    }))
    const settled = []
    const mutate = async request => {
      const attemptId = request.authority?.attemptId ?? attempts.find(item => item.operationId === request.operationId).id
      if (attemptId === 'A-poisoned') {
        const error = new core.MyWorkError('ADAPTER_UNAVAILABLE', 'backend unavailable')
        if (throws) throw error
        return core.fail(error, request.meta ?? meta({ operationId: request.operationId }))
      }
      settled.push(attemptId)
      return { ok: true, value: {} }
    }
    const outcome = await execution.createReconciler({
      clock: new adapterTesting.FakeClock(NOW_MS), workspaceId: WORKSPACE_ID,
      epoch: () => 4, liveness: () => false,
      saga: {
        openIntents: () => open ? attempts.filter(item => !settled.includes(item.id)) : [],
        liveAttempts: () => attempts, settle: mutate, revoke: mutate,
        recover: async () => ({ ok: true, value: { state: 'completed' } }),
      },
    }).reconcile()
    assert.equal(outcome.leases, 1)
    assert.deepEqual(settled, ['A-healthy'])
    assert.deepEqual(outcome.attention.map(item => [item.taskId, item.reason]), [
      ['T-poisoned', 'attempt-recovery-refused'], ['T-healthy', 'lease-lost-without-successor'],
    ])
    assert.match(outcome.attention[0].detail, /ADAPTER_UNAVAILABLE/)
    assert.equal(outcome.attention[0].attemptId, 'A-poisoned')
    assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes('attempt-recovery-refused'))
    const graph = graphDouble([{ id: 'T-poisoned', state: 'executing', revision: 7 }])
    assert.equal((await escalatorOver(graph).escalate([outcome.attention[0]]))[0].outcome, 'escalated')
    assert.equal(graph.commands[0].meta.reason, 'attempt-recovery-refused')
  })
}
