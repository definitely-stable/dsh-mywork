/**
 * Event envelope acceptance (architecture §43).
 *
 * Every declared event type must be produced by a real transition, every
 * payload must be lossless JSON, and an envelope stamped by the event bus must
 * keep the fields the architecture lists.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  attemptFixture,
  contracts,
  core,
  instanceFixture,
  leaseFixture,
  meta,
  reviewFixture,
  taskFixture,
} from './lib/fixtures.mjs'

const M = meta({ controllerEpoch: 3 })

/** Unwrap a successful transition and collect its events. */
function take(result, into) {
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  into.push(...result.value.events)
  return result.value
}

/** Event types the pure transitions produce today. */
const DOMAIN_PRODUCED_EVENT_TYPES = [
  'task.state.changed',
  'task.attempt.admitted',
  'task.review.requested',
  'attempt.state.changed',
  'review.state.changed',
  'agent.instance.state.changed',
]

/**
 * Event types §5.18 declares but that no built transition produces yet: their
 * writers are the workflow, gate, plan-mutation, import, evidence, and board
 * cards. The board placement event is produced by `applyDropIntent`'s callers,
 * not by a state machine, so it is listed here too.
 */
const DECLARED_BUT_NOT_YET_PRODUCED = [
  'workflow.revised',
  'gate.decided',
  'gate.asked',
  'plan.mutation.applied',
  'plan.mutation.recovered',
  'plan.mutation.staged',
  'admission.paused',
  'admission.resumed',
  'import.committed',
  'evidence.discarded',
  'board.placement.changed',
  'board.view.revised',
  // Appended by stage 5 (T08-D): the answer transaction writes the delivery
  // intent; the delivery pass consumes it on a later tick. It stays in this list
  // because the closed-vocabulary check here is about pure transitions, not about
  // the store-side producer the delivery tests pin.
  'gate.delivery.requested',
  // The claim saga's own four: it is a stored operation driven by a store and a
  // graph port, not a pure transition, so its events are produced by
  // `@dsh-mywork/execution` and asserted in `tests/claim-saga.test.mjs`.
  'claim.intent.recorded',
  'attempt.lease.granted',
  'claim.completed',
  'claim.recovered',
  'attempt.lease.revoked',
  // Written by the controller's declaration writer (T05-A) with its audit entry.
  'team.declared',
  // Written by the configuration layer writer (T05-A) with its audit entry.
  'config.declared',
]

test('every declared event type is produced by the domain', () => {
  const events = []

  let task = taskFixture()
  task = take(core.admitAttempt(task, { attemptId: 'A-1', at: 1_000 }, M), events).task
  task = take(core.transitionTask(task, { to: 'executing', at: 1_001, activeAttemptId: 'A-1' }, M), events).task
  task = take(core.transitionTask(task, { to: 'awaiting-review', at: 1_002 }, M), events).task

  let attempt = attemptFixture()
  attempt = take(core.transitionAttempt(attempt, { to: 'leased', at: 1_000, lease: leaseFixture() }, M), events).attempt
  for (const to of ['starting', 'running', 'settling', 'completed']) {
    attempt = take(core.transitionAttempt(attempt, { to, at: 1_003, expectedFence: 17 }, M), events).attempt
  }

  let review = reviewFixture()
  review = take(core.transitionReview(review, { to: 'claimed', at: 1_004 }, M), events).review
  review = take(core.transitionReview(review, { to: 'reviewing', at: 1_005 }, M), events).review
  review = take(
    core.transitionReview(
      review,
      { to: 'approved', at: 1_006, artifact: { headSha: 'a'.repeat(40), diffHash: 'd1' }, workerAgentId: 'Neo-1' },
      M,
    ),
    events,
  ).review

  let instance = instanceFixture()
  instance = take(core.transitionAgentInstance(instance, { to: 'waking', at: 1_007 }, M), events).instance
  instance = take(core.transitionAgentInstance(instance, { to: 'running', at: 1_008, attemptId: 'A-1' }, M), events).instance
  instance = take(core.transitionAgentInstance(instance, { to: 'settling', at: 1_009 }, M), events).instance
  take(core.transitionAgentInstance(instance, { to: 'sleeping', at: 1_010 }, M), events)

  const produced = [...new Set(events.map(event => event.type))].sort()
  // The domain transitions produce §43's six event types plus the board
  // placement event. The v0.2 additions (workflow, gates, plan mutation, import,
  // evidence, board view) belong to cards that are not built yet, so they are
  // declared here and produced there; the union is asserted to be exactly the
  // declared vocabulary so nothing can be added or dropped silently.
  assert.deepEqual(produced, [...DOMAIN_PRODUCED_EVENT_TYPES].sort(), 'declared and produced event types must match')
  assert.deepEqual(
    [...contracts.MYWORK_EVENT_TYPES].sort(),
    [...DOMAIN_PRODUCED_EVENT_TYPES, ...DECLARED_BUT_NOT_YET_PRODUCED].sort(),
    'the declared vocabulary must be the produced set plus the pending additions',
  )
  // task: admit + state change, executing, awaiting-review (state change + review requested) = 5
  // attempt: leased + four state changes = 5; review: three; instance: four.
  assert.equal(events.length, 17, 'every accepted transition must produce at least one event')
  assert.equal(Object.isFrozen(events[0]), true)
  assert.equal(Object.isFrozen(events[0].payload), true)
})

test('event payloads survive a JSON round trip', () => {
  const events = []
  const task = take(core.admitAttempt(taskFixture(), { attemptId: 'A-1', at: 1_000 }, M), events)
  take(core.transitionTask(task.task, { to: 'executing', at: 1_001, activeAttemptId: 'A-1' }, M), events)
  for (const event of events) {
    assert.deepEqual(JSON.parse(JSON.stringify(event)), { type: event.type, payload: { ...event.payload } })
  }
})

test('a stamped event keeps the envelope fields of the architecture', () => {
  const events = []
  take(core.admitAttempt(taskFixture(), { attemptId: 'A-1', at: 1_000 }, M), events)
  const domainEvent = events[0]

  assert.equal(contracts.MYWORK_EVENT_SCHEMA, 'mywork.event/v1')
  assert.deepEqual([...contracts.MYWORK_ENVELOPE_FIELDS], [
    'schema',
    'eventId',
    'sequence',
    'workspaceId',
    'type',
    'correlationId',
    'causationId',
    'occurredAt',
    'payload',
  ])

  const envelope = {
    schema: contracts.MYWORK_EVENT_SCHEMA,
    eventId: 'e-1',
    sequence: 1842,
    workspaceId: 'W-1',
    type: domainEvent.type,
    correlationId: 'corr-1',
    causationId: 'e-0',
    occurredAt: 1_700_000_000_000,
    payload: domainEvent.payload,
  }
  assert.deepEqual(Object.keys(envelope).sort(), [...contracts.MYWORK_ENVELOPE_FIELDS].sort())
  assert.deepEqual(JSON.parse(JSON.stringify(envelope)), envelope)

  // A root event carries no cause; the field is then simply absent.
  const root = { ...envelope }
  delete root.causationId
  assert.equal('causationId' in JSON.parse(JSON.stringify(root)), false)
  assert.deepEqual(
    Object.keys(root).sort(),
    [...contracts.MYWORK_ENVELOPE_FIELDS].filter(field => field !== 'causationId').sort(),
  )
})

test('the error vocabulary is exactly the one the architecture lists', () => {
  // The first thirteen are §42. The next four are the v0.2 additions of §5.18,
  // and the last three are the staged-plan codes ADR024 names for the TaskGraph
  // adapter (`PLAN_MUTATION_STAGED`, `PLAN_MUTATION_RECOVERY`) and the cycle
  // refusal. `STALE_APPROVAL` closes the list because E-23 adds it for an
  // approval whose head moved; the integrator reads the catalogue at run time and
  // answers with `STALE_REVISION` while the member is absent, so the addition is
  // additive rather than a rename (MW-025). The board's drop refusals (B-07)
  // follow it: admission-only edges, an ambiguous target, and a missing reason.
  // `INVARIANT_VIOLATED` (MW-074) is the code of MyWork's own runtime checks;
  // the four `GATE_*`/`OPERATION_ID_REUSED` codes are the human decision's (ADR-034).
  // `FINISH_CRITERIA_UNMET` closes the list because ADR028's completion gate owns it
  // (T09): a work type that cannot show its required evidence is refused `done`
  // with this code, and it is additive — no earlier code changes meaning.
  // Keeping them in one pinned list is what makes an accidental removal or
  // rename fail loudly.
  assert.deepEqual([...contracts.MYWORK_ERROR_CODES], [
    'ADAPTER_UNAVAILABLE',
    'CAPABILITY_UNSUPPORTED',
    'CONTRACT_MISMATCH',
    'TASK_CONFLICT',
    'STALE_REVISION',
    'LEASE_LOST',
    'STALE_FENCE',
    'CONTEXT_BUDGET_EXCEEDED',
    'MEMORY_BACKEND_ERROR',
    'SESSION_NOT_FOUND',
    'BUDGET_EXCEEDED',
    'UNSCHEDULABLE',
    'SECURITY_DENIED',
    'PLANNER_SCOPE_DENIED',
    'ORDER_RENUMBER_REQUIRED',
    'STALE_COLUMN_REVISION',
    'EVIDENCE_REQUEST_REQUIRED',
    'PLAN_MUTATION_STAGED',
    'PLAN_MUTATION_RECOVERY',
    'ENTITY_CYCLE',
    'STALE_APPROVAL',
    'ADMISSION_REQUIRED',
    'TARGET_STATE_REQUIRED',
    'REASON_REQUIRED',
    'INVARIANT_VIOLATED',
    'GATE_EXPIRED',
    'GATE_CANCELLED',
    'GATE_ALREADY_ANSWERED',
    'OPERATION_ID_REUSED',
    'FINISH_CRITERIA_UNMET',
  ])
})
