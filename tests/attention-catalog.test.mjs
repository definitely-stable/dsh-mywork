/**
 * The attention resolution catalogue and the pure planner (T08-A1, plan 24
 * §T08:406).
 *
 * What this suite pins down is that the catalogue is **data**, not UI logic: for
 * every closed `needs-attention` reason the published capability offers exactly
 * the actions the table names, the planner refuses outside that table in the
 * Q-14 order, and both are computed from evidence facts alone. A change here is
 * a change of the product's permission model, so the assertions are exhaustive
 * over the union rather than sampled.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts, core, meta } from './lib/attention-fixtures.mjs'

/** Facts of a card with nothing open, nothing running, and a recorded trigger. */
const QUIET = Object.freeze({
  liveAttempts: 0,
  liveReviews: 0,
  openIntegration: false,
  integrationCommitted: false,
  integration: false,
})

/** A `needs-attention` task fixture. */
function attentionTask(overrides = {}) {
  return {
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'task',
    description: '',
    state: 'needs-attention',
    revision: 7,
    dependsOn: [],
    ...overrides,
  }
}

/** The capability one card publishes. */
function capability(recorded, facts = QUIET, extra = {}) {
  return core.attentionCapability({
    task: attentionTask(),
    ...(recorded === undefined ? {} : { recorded }),
    facts,
    epoch: 3,
    ...extra,
  })
}

/** The plan one request produces. */
function plan(recorded, request, facts = QUIET) {
  return core.planAttentionResolution({
    task: attentionTask(),
    ...(recorded === undefined ? {} : { recorded }),
    facts,
    request: { expectedRevision: 7, ...request },
    meta: meta(),
  })
}

/** The catalogue row of one reason, as the contract exposes it. */
const row = reason => contracts.ATTENTION_RESOLUTION_CATALOG[reason]

test('the catalogue keys are exactly the closed reason set, in the pinned order, with fourteen rows', () => {
  assert.equal(contracts.NEEDS_ATTENTION_REASONS.length, 14)
  assert.deepEqual(Object.keys(contracts.ATTENTION_RESOLUTION_CATALOG), [...contracts.NEEDS_ATTENTION_REASONS])
  assert.equal(Object.keys(contracts.ATTENTION_RESOLUTION_CATALOG).length, 14)
})

test('the catalogue invariants hold, and the frozen catalogue survives a second read unchanged', () => {
  assert.deepEqual(core.ATTENTION_CATALOG_INVARIANTS, { ok: true, violations: [] })
  assert.equal(Object.isFrozen(contracts.ATTENTION_RESOLUTION_CATALOG), true)
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    const policy = row(reason)
    assert.equal(Object.isFrozen(policy), true, reason)
    assert.equal(Object.isFrozen(policy.actions), true, reason)
    for (const action of policy.actions) {
      assert.equal(Object.isFrozen(action), true, `${reason}.${action.action}`)
      assert.equal(Object.isFrozen(action.evidence), true, `${reason}.${action.action}`)
    }
  }
})

test('every action targets its one mapping, every evidence token is of the ordered vocabulary, and notes are required only for terminal acts', () => {
  const order = core.ATTENTION_EVIDENCE_ORDER
  assert.equal(order.length, 8)
  assert.equal(new Set(order).size, 8)
  assert.deepEqual([...contracts.ATTENTION_ACTIONS], ['retry', 'abandon', 'fail'])
  assert.deepEqual({ ...contracts.ATTENTION_ACTION_TARGET }, { retry: 'ready', abandon: 'cancelled', fail: 'failed' })
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    for (const action of row(reason).actions) {
      assert.equal(action.target, contracts.ATTENTION_ACTION_TARGET[action.action], `${reason}.${action.action}`)
      assert.equal(
        action.noteRequired,
        action.action === 'abandon' || action.action === 'fail',
        `${reason}.${action.action} noteRequired`,
      )
      for (const evidence of action.evidence) {
        assert.ok(order.includes(evidence), `${reason}.${action.action} names unknown evidence "${evidence}"`)
      }
    }
  }
})

test('the per-reason matrix is the frozen table: fail for exactly four reasons, no retry on attempt-recovery-refused, no action on decision-delivery-unknown', () => {
  const actionsOf = reason => row(reason).actions.map(action => action.action)
  assert.deepEqual(actionsOf('review-failed'), ['retry', 'abandon'])
  assert.deepEqual(actionsOf('review-escalated'), ['retry', 'abandon'])
  assert.deepEqual(actionsOf('attempt-recovery-refused'), ['abandon', 'fail'])
  assert.deepEqual(actionsOf('attempt-end-unknown'), ['retry', 'abandon', 'fail'])
  assert.deepEqual(actionsOf('decision-delivery-unknown'), [])
  assert.deepEqual(actionsOf('budget-exhausted'), ['retry', 'abandon'])
  const withFail = contracts.NEEDS_ATTENTION_REASONS.filter(reason => actionsOf(reason).includes('fail'))
  assert.deepEqual(withFail, [
    'adapter-unavailable-with-live-attempt',
    'claim-recovery-refused',
    'attempt-recovery-refused',
    'attempt-end-unknown',
  ])
  // Every action a row offers rests on the recorded trigger itself.
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    for (const action of row(reason).actions) {
      assert.ok(action.evidence.includes('durable-reason'), `${reason}.${action.action} must rest on durable-reason`)
    }
  }
})

test('the unrecorded policy offers only cancel, with its three predicates and a required note', () => {
  const policy = contracts.ATTENTION_UNRECORDED_POLICY
  assert.deepEqual(policy.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...policy.actions[0].evidence], ['no-live-attempt', 'no-live-review', 'no-open-integration'])
  assert.equal(policy.actions[0].target, 'cancelled')
  assert.equal(policy.actions[0].noteRequired, true)
})

test('the integration overlay drops retry and fail, conditions abandon on the commit, and is idempotent', () => {
  const before = row('reconciliation-divergence')
  const overlaid = contracts.applyIntegrationOverlay(before, { integrationCommitted: false })
  assert.deepEqual(overlaid.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...overlaid.actions[0].evidence], ['durable-reason', 'integration-not-committed'])
  const twice = contracts.applyIntegrationOverlay(overlaid, { integrationCommitted: false })
  assert.deepEqual([...twice.actions[0].evidence], ['durable-reason', 'integration-not-committed'])
  // The input is not mutated, and the unrecorded policy has nothing to drop.
  assert.deepEqual(before.actions.map(action => action.action), ['retry', 'abandon'])
  assert.deepEqual(
    contracts.applyIntegrationOverlay(contracts.ATTENTION_UNRECORDED_POLICY, { integrationCommitted: false }).actions
      .map(action => action.action),
    ['abandon'],
  )
})

test('every catalogue row with a recorded trigger and quiet facts publishes exactly its actions, in order', () => {
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    const published = capability({ reason })
    assert.notEqual(published, undefined, reason)
    assert.deepEqual(published.reason, reason)
    assert.equal(published.reasonSource, 'recorded')
    assert.equal(published.expectedRevision, 7)
    assert.equal(published.controllerEpoch, 3)
    assert.deepEqual(published.actions.map(action => action.action), row(reason).actions.map(action => action.action), reason)
    assert.deepEqual(published.actions.map(action => action.target), row(reason).actions.map(action => action.target), reason)
    assert.deepEqual([...published.missing], [], reason)
  }
})

test('the capability is absent off needs-attention and while no lease is held', () => {
  assert.equal(core.attentionCapability({ task: attentionTask({ state: 'ready' }), facts: QUIET, epoch: 3 }), undefined)
  assert.equal(capability({ reason: 'attempt-stalled' }, QUIET, { epoch: undefined }), undefined)
  assert.equal(capability(undefined, QUIET, { epoch: undefined }), undefined)
})

test('missing evidence is filtered per action, ordered by the frozen vocabulary, and explained', () => {
  const facts = { ...QUIET, liveAttempts: 1, liveReviews: 1, decision: { decisionId: 'D-1', state: 'pending', revision: 2 } }
  const published = capability({ reason: 'reconciliation-divergence' }, facts)
  // `retry` needs all three; `abandon` needs only the trigger, so it stays.
  assert.deepEqual(published.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...published.missing], ['no-live-attempt', 'no-live-review', 'no-pending-decision'])
  assert.equal(published.decisionId, 'D-1')
})

test('a pending decision blocks retry, is named on the card, and never blocks abandon', () => {
  const facts = { ...QUIET, decision: { decisionId: 'D-9', state: 'pending', revision: 4 } }
  const published = capability({ reason: 'attempt-stalled' }, facts)
  assert.deepEqual(published.actions.map(action => action.action), ['abandon'])
  assert.equal(published.decisionId, 'D-9')
  assert.deepEqual([...published.missing], ['no-pending-decision'])
})

test('the unrecorded capability is cancel-only, missing the trigger, and says so honestly', () => {
  const published = capability(undefined)
  assert.equal(published.reason, undefined)
  assert.equal(published.reasonSource, 'unrecorded')
  assert.deepEqual(published.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...published.missing], ['durable-reason'])
  // A live attempt still withholds the cancel, and the token is published.
  const busy = capability(undefined, { ...QUIET, liveAttempts: 1 })
  assert.deepEqual(busy.actions, [])
  assert.deepEqual([...busy.missing], ['durable-reason', 'no-live-attempt'])
})

test('a derived trigger keeps its provenance on the card', () => {
  const published = capability({ reason: 'human-gate-deadline-exceeded', decisionId: 'D-2' }, QUIET, { source: 'derived' })
  assert.equal(published.reasonSource, 'derived')
  assert.equal(published.decisionId, 'D-2')
  assert.deepEqual(published.actions.map(action => action.action), ['retry', 'abandon'])
})

test('the integration overlay is applied to the capability only for a ledger trigger, and a recorded commit withholds abandon', () => {
  const integration = { ...QUIET, integration: true }
  const published = capability({ reason: 'reconciliation-divergence' }, integration)
  assert.deepEqual(published.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...published.missing], [])

  const committed = capability({ reason: 'reconciliation-divergence' }, { ...integration, integrationCommitted: true })
  assert.deepEqual(committed.actions, [])
  assert.deepEqual([...committed.missing], ['integration-not-committed'])

  // The flag is the trigger's provenance, so a review trigger never carries it
  // (`integration: false` is what the reader sets): retry survives.
  assert.deepEqual(
    capability({ reason: 'review-failed' }, QUIET).actions.map(action => action.action),
    ['retry', 'abandon'],
  )
})

test('the planner accepts each catalogue action it is offered and plans the mapped target and closure', () => {
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    for (const action of row(reason).actions) {
      const planned = plan({ reason }, {
        action: action.action,
        reason,
        ...(action.noteRequired ? { note: `why ${action.action}` } : {}),
      })
      assert.equal(planned.ok, true, `${reason}.${action.action}: ${planned.ok ? '' : planned.error.message}`)
      assert.equal(planned.value.action, action.action)
      assert.equal(planned.value.target, contracts.ATTENTION_ACTION_TARGET[action.action])
      assert.equal(planned.value.reason, reason)
      assert.equal(planned.value.reasonSource, 'recorded')
      assert.equal(planned.value.expectedRevision, 7)
      assert.deepEqual([...planned.value.closures], [])
    }
  }
})

test('the planner plans the closures in effect order: decision, then review, then integration', () => {
  const facts = {
    ...QUIET,
    liveReviews: 1,
    decision: { decisionId: 'D-3', state: 'pending', revision: 2 },
    review: { reviewId: 'R-1', state: 'reviewing', revision: 1 },
  }
  const planned = plan({ reason: 'attempt-stalled' }, { action: 'abandon', reason: 'attempt-stalled', note: 'stop it' }, facts)
  assert.equal(planned.ok, true)
  assert.deepEqual([...planned.value.closures], ['decision-cancelled', 'review-cancelled'])
  assert.equal(planned.value.decisionId, 'D-3')
  // Abandon does not need `no-live-review`, so the live claim is closed, not refused.
  assert.equal(planned.value.note, 'stop it')
})

test('the planner refuses in the Q-14 order with the closed refusal discriminants and existing §42 codes', () => {
  const cases = []
  // 1. Not in attention: state is checked before anything else.
  cases.push({
    refusal: 'not-in-attention',
    code: 'TASK_CONFLICT',
    run: () => core.planAttentionResolution({
      task: attentionTask({ state: 'ready' }),
      recorded: { reason: 'attempt-stalled' },
      facts: QUIET,
      request: { action: 'retry', reason: 'attempt-stalled', expectedRevision: 7 },
      meta: meta(),
    }),
  })
  // 2. Revision before reason: a stale view is not told why it is stale.
  cases.push({
    refusal: undefined,
    code: 'STALE_REVISION',
    run: () => plan({ reason: 'attempt-stalled' }, { action: 'retry', reason: 'attempt-stalled', expectedRevision: 6 }),
  })
  // 3. The reason the card carries must be echoed exactly.
  cases.push({
    refusal: 'reason-mismatch',
    code: 'TASK_CONFLICT',
    run: () => plan({ reason: 'attempt-stalled' }, { action: 'retry', reason: 'budget-exhausted' }),
  })
  // 4. An action the recorded trigger does not offer.
  cases.push({
    refusal: 'action-not-allowed',
    code: 'TASK_CONFLICT',
    run: () => plan({ reason: 'attempt-recovery-refused' }, { action: 'retry', reason: 'attempt-recovery-refused' }),
  })
  // 5. A predicate the action rests on does not hold.
  cases.push({
    refusal: 'evidence-missing',
    code: 'TASK_CONFLICT',
    run: () => plan({ reason: 'attempt-stalled' }, { action: 'retry', reason: 'attempt-stalled' }, { ...QUIET, liveAttempts: 1 }),
  })
  // 6. A committed integration has a different remedy.
  cases.push({
    refusal: 'integration-commit-recorded',
    code: 'TASK_CONFLICT',
    run: () => plan(
      { reason: 'reconciliation-divergence' },
      { action: 'abandon', reason: 'reconciliation-divergence', note: 'drop it' },
      { ...QUIET, integration: true, integrationCommitted: true },
    ),
  })
  // 7. A terminal action without its note.
  cases.push({
    refusal: 'note-required',
    code: 'REASON_REQUIRED',
    run: () => plan({ reason: 'review-failed' }, { action: 'abandon', reason: 'review-failed' }),
  })
  // 8. A note past the budget.
  cases.push({
    refusal: undefined,
    code: 'CONTRACT_MISMATCH',
    run: () => plan({ reason: 'review-failed' }, { action: 'abandon', reason: 'review-failed', note: 'x'.repeat(501) }),
  })
  for (const { refusal, code, run } of cases) {
    const refused = run()
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, code)
    assert.ok(contracts.MYWORK_ERROR_CODES.includes(refused.error.code), `${refused.error.code} must be a closed code`)
    if (refusal !== undefined) assert.equal(refused.error.details.refusal, refusal)
  }
  // The action list a refusal carries names what the row allows.
  const notAllowed = plan({ reason: 'attempt-recovery-refused' }, { action: 'retry', reason: 'attempt-recovery-refused' })
  assert.deepEqual([...notAllowed.error.details.allowed], ['abandon', 'fail'])
  // The missing list a refusal carries is the failing evidence, in order.
  const missing = plan({ reason: 'attempt-stalled' }, { action: 'retry', reason: 'attempt-stalled' }, {
    ...QUIET, liveAttempts: 1, liveReviews: 1,
    decision: { decisionId: 'D-1', state: 'pending', revision: 2 },
  })
  assert.deepEqual([...missing.error.details.missing], ['no-live-attempt', 'no-live-review', 'no-pending-decision'])
})

test('a note is trimmed, one exactly at the budget is accepted, and retry needs none', () => {
  const exact = plan({ reason: 'review-failed' }, { action: 'abandon', reason: 'review-failed', note: `  ${'x'.repeat(500)}  ` })
  assert.equal(exact.ok, true)
  assert.equal(exact.value.note.length, 500)
  const retry = plan({ reason: 'review-failed' }, { action: 'retry', reason: 'review-failed' })
  assert.equal(retry.ok, true)
  assert.equal(retry.value.note, '')
})

test('an unrecorded card can only be abandoned, and its request may not name a trigger', () => {
  const refusedRetry = plan(undefined, { action: 'retry' })
  assert.equal(refusedRetry.ok, false)
  assert.equal(refusedRetry.error.code, 'TASK_CONFLICT')
  assert.equal(refusedRetry.error.details.refusal, 'evidence-missing')
  assert.deepEqual([...refusedRetry.error.details.missing], ['durable-reason'])

  const refusedFail = plan(undefined, { action: 'fail', note: 'gone' })
  assert.equal(refusedFail.error.details.refusal, 'evidence-missing')

  const named = plan(undefined, { action: 'abandon', reason: 'attempt-stalled', note: 'stop' })
  assert.equal(named.ok, false)
  assert.equal(named.error.code, 'CONTRACT_MISMATCH')
  assert.equal(named.error.details.refusal, 'reason-mismatch')

  const accepted = plan(undefined, { action: 'abandon', note: 'stop it' })
  assert.equal(accepted.ok, true)
  assert.equal(accepted.value.reason, undefined)
  assert.equal(accepted.value.reasonSource, 'unrecorded')
  assert.equal(accepted.value.target, 'cancelled')
  assert.equal(accepted.value.note, 'stop it')
  assert.equal(accepted.value.decisionId, undefined)
})

test('the integration overlay is part of planning, so a ledger card cannot be retried or failed', () => {
  const facts = { ...QUIET, integration: true }
  for (const action of ['retry', 'fail']) {
    const refused = plan({ reason: 'reconciliation-divergence' }, { action, reason: 'reconciliation-divergence', note: 'why' }, facts)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.details.refusal, 'action-not-allowed')
    assert.deepEqual([...refused.error.details.allowed], ['abandon'])
  }
  const abandon = plan({ reason: 'reconciliation-divergence' }, { action: 'abandon', reason: 'reconciliation-divergence', note: 'drop' }, facts)
  assert.equal(abandon.ok, true)
  assert.equal(abandon.value.target, 'cancelled')
})

test('the planner is pure: the same input yields the same plan, and it never mutates its input', () => {
  const recorded = Object.freeze({ reason: 'review-escalated', decisionId: 'D-5' })
  const facts = Object.freeze({ ...QUIET })
  const request = { action: 'retry', reason: 'review-escalated', expectedRevision: 7 }
  const first = plan(recorded, request, facts)
  const second = plan(recorded, request, facts)
  assert.deepEqual(first.value, second.value)
  assert.deepEqual(recorded, { reason: 'review-escalated', decisionId: 'D-5' })
})
