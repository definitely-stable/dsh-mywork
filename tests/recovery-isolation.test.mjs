/**
 * Step 10 · W-RECOVER — one saga's refusal does not stop the recovery pass (`R-84`).
 *
 * Scout B measured the defect on the production path: a `recover` of a still-open
 * saga can throw (`EvidenceError code=invalid-input` when the identity the saga
 * composes outgrows the evidence store's budget), and until now that throw
 * propagated out of `reconcile()`, out of `lifecycle.activate()`, and out of
 * `app.start()`. The pass writes nothing on that path and the all-or-nothing
 * transaction rolls the intent back to open, so **every** later activation meets
 * the same intent and fails in the same place: one poisoned saga makes the
 * controller permanently un-activatable, and it also blocks the lease revocations
 * that have nothing to do with it.
 *
 * What this suite pins, and what it deliberately does not:
 *
 * - **D7** — a pass over three intents, the middle one whose `recover` throws a
 *   named refusal: the pass **resolves**, the refusal is one `refused` entry
 *   carrying the thrown code, `operations` counts only the two healthy sagas, and
 *   the intent after the poisoned one is still reached. The fallback token
 *   (`claim-threw`) is pinned on throws that carry no usable code, which is how an
 *   infrastructure refusal — a closed store, a transaction that could not begin —
 *   is named without being dressed up as a code the saga never produced.
 * - **D7, step 11 (`R-89`)** — the refusal is not only an entry: it is also one
 *   `attention` record naming the same intent and the same refusal token, so the
 *   controller's escalation wiring has something to carry. The catalogue value is
 *   asserted here rather than assumed, because the escalator carries a `reason`
 *   without validating it against the catalogue.
 * - **D8** — the negative control that keeps the catch from being a blanket
 *   swallow: a throw from `openIntents` (either call) and from the lease step
 *   still rejects the pass, with the very value that was thrown.
 *
 * The suite runs over a `ClaimSaga` façade exactly as wide as the pass uses it —
 * `openIntents`, `liveAttempts`, `recover` — so every fact below is a fact about
 * the pass's own control flow and not about a store. No store is opened, no
 * `$DSH_HOME` path is resolved, and nothing here can reach a session, a model, or
 * an adapter. The fake clock fixes the instant every decision cites.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { adapterTesting, contracts, execution } from './lib/fixtures.mjs'

/** Reading of the injected clock; the pass takes one and cites it on every decision. */
const NOW_MS = 1_000

/** The workspace the pass is scoped to; the fake ignores it, as a real saga would not. */
const WORKSPACE_ID = 'W-1'

/** The three intents of the main scenario: a poisoned one in the middle on purpose. */
const POISONED_INTENTS = Object.freeze([
  Object.freeze({ operationId: 'op-a', taskId: 'T-a' }),
  Object.freeze({ operationId: 'op-poisoned', taskId: 'T-poisoned' }),
  Object.freeze({ operationId: 'op-b', taskId: 'T-b' }),
])

/** The same population with nothing poisoned. */
const HEALTHY_INTENTS = Object.freeze([
  Object.freeze({ operationId: 'op-a', taskId: 'T-a' }),
  Object.freeze({ operationId: 'op-b', taskId: 'T-b' }),
  Object.freeze({ operationId: 'op-c', taskId: 'T-c' }),
])

/**
 * A `ClaimSaga` façade, exactly as wide as the pass uses it.
 *
 * Only the three methods `reconcile` calls are here, and each can be made to
 * throw on demand: `failOpenCall` names the ordinal of an `openIntents` call, so
 * the *second* read — the one the pass iterates — is distinguishable from the
 * first, which is what a catch wrapped around the whole loop rather than around
 * the single `recover` would swallow.
 * @param options - `intents` to report, and the injected failures.
 * @returns the façade, plus the list of operations `recover` was asked about.
 */
function fakeSaga(options = {}) {
  const intents = (options.intents ?? []).map(intent =>
    Object.freeze({
      correlationId: 'corr-1',
      workspaceId: WORKSPACE_ID,
      claimant: 'worker-1',
      controllerEpoch: 3,
      baseRevision: 1,
      state: 'recovering',
      ...intent,
    }),
  )
  const asked = []
  let openCalls = 0
  const failure = () => options.failWith ?? new Error('the reader is unreadable')
  return {
    intents,
    asked,
    /** How many times the pass read the open-saga population. */
    get openCalls() {
      return openCalls
    },
    openIntents() {
      openCalls += 1
      if (options.failOpenCall === openCalls) throw failure()
      return intents
    },
    liveAttempts() {
      if (options.failLiveAttempts === true) throw failure()
      return []
    },
    async recover(request) {
      asked.push(request.operationId)
      if (options.failRecover === request.operationId) throw failure()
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

/**
 * Run one pass and return the value it rejected with.
 *
 * The negative controls below need the thrown value itself, not merely "something
 * was thrown": `assert.rejects` cannot say whether the pass passed the reader's
 * own error through or converted it on the way out.
 * @param saga - the fake the pass runs over.
 * @returns the value the pass rejected with.
 */
async function rejectionOf(saga) {
  try {
    await passOver(saga)
  } catch (error) {
    return error
  }
  return assert.fail('the pass resolved, but this control requires it to reject')
}

/** `kind:action:why` — the stable triple every assertion below keys off. */
function tag(entry) {
  return `${entry.kind}:${entry.action}:${entry.why}`
}

// ---------------------------------------------------------------------------
// D7 — a throwing intent is refused; the other intents are still recovered
// ---------------------------------------------------------------------------

test('D7: a saga whose recover throws is refused by name, and the other intents are still recovered', async () => {
  const refusal = Object.assign(new Error('the evidence store refused the write'), { code: 'invalid-input' })
  const saga = fakeSaga({
    intents: POISONED_INTENTS,
    failRecover: 'op-poisoned',
    failWith: refusal,
  })

  const outcome = await passOver(saga)

  // The pass answered with a report instead of rejecting: this is the whole of
  // `R-84`. Everything below is about the report being honest, not merely present.
  assert.equal(outcome.operations, 2, 'the two healthy sagas were settled, and the refusal was not counted as one')
  assert.equal(outcome.leases, 0)

  // Step 11 (`R-89`): the refusal does not stay inside `entries`. The pass names it
  // in `attention` too, so the layer above has something to escalate — the isolated
  // refusal of `R-84` is the fact, and this is the fact becoming visible to a human.
  // Exactly one record, naming the poisoned intent and the appended catalogue value.
  assert.equal(outcome.attention.length, 1, 'one poisoned intent, one escalation request')
  assert.deepEqual(
    {
      taskId: outcome.attention[0].taskId,
      operationId: outcome.attention[0].operationId,
      reason: outcome.attention[0].reason,
    },
    { taskId: 'T-poisoned', operationId: 'op-poisoned', reason: 'claim-recovery-refused' },
  )
  assert.ok(
    contracts.NEEDS_ATTENTION_REASONS.includes(outcome.attention[0].reason),
    'the reason is a catalogue value, not free text',
  )
  assert.match(outcome.attention[0].detail, /invalid-input/, 'and the sentence names the code the throw carried')

  assert.deepEqual(
    outcome.entries.map(tag),
    ['claim:recovered:completed', 'claim:refused:invalid-input', 'claim:recovered:completed'],
    'the refusal sits between the two recoveries: the pass carried on, it did not stop at the poison',
  )

  // Exactly one refusal, and it names the intent, its task, and the code the
  // throw carried — not a code this layer invented.
  const refusals = outcome.entries.filter(entry => entry.action === 'refused')
  assert.equal(refusals.length, 1, 'one poisoned intent, one refusal')
  assert.deepEqual(
    { kind: refusals[0].kind, operationId: refusals[0].operationId, taskId: refusals[0].taskId, why: refusals[0].why },
    { kind: 'claim', operationId: 'op-poisoned', taskId: 'T-poisoned', why: 'invalid-input' },
  )

  // Both healthy sagas are in the report by identity, so "operations === 2" is
  // two named recoveries rather than a count that happens to match.
  assert.deepEqual(
    outcome.entries.filter(entry => entry.action === 'recovered').map(entry => entry.operationId),
    ['op-a', 'op-b'],
    'the intent after the poisoned one was reached — a `break` here would hide it',
  )
  assert.deepEqual(saga.asked, ['op-a', 'op-poisoned', 'op-b'], 'the saga was asked about all three, in order')

  // Positive control for the fixture and for the counts above: the same pass over
  // the same population without the poison settles three sagas, so the two and the
  // one refusal are the poison and not the shape of the fake.
  const control = await passOver(fakeSaga({ intents: POISONED_INTENTS }))
  assert.equal(control.operations, 3, 'the control fake is healthy')
  assert.deepEqual(
    control.entries.map(tag),
    ['claim:recovered:completed', 'claim:recovered:completed', 'claim:recovered:completed'],
  )

  // The fallback token: a throw that carries no usable code is named by
  // `claim-threw`. This is the infrastructure face of the same exception — a
  // closed store, a transaction that could not begin — and it is neither invented
  // as a contract code nor left silent.
  for (const [label, thrown] of [
    ['no code at all', new Error('the store is closed')],
    ['an empty code', Object.assign(new Error('the store is closed'), { code: '' })],
    ['not an object', 'the store is closed'],
  ]) {
    const bare = fakeSaga({
      intents: [{ operationId: 'op-bare', taskId: 'T-bare' }],
      failRecover: 'op-bare',
      failWith: thrown,
    })
    const answered = await passOver(bare)
    assert.deepEqual(answered.entries.map(tag), ['claim:refused:claim-threw'], `${label}: named by the fallback`)
    assert.equal(answered.operations, 0, `${label}: a throw is not a settled saga`)
    assert.equal(answered.entries[0].operationId, 'op-bare', `${label}: and the entry still names the intent`)
    // The escalation carries the same fallback token rather than a code the layer
    // guessed, so the sentence a human reads agrees with the report (step 11, §F-2).
    assert.equal(answered.attention.length, 1, `${label}: the refusal is escalated too`)
    assert.match(answered.attention[0].detail, /claim-threw/, `${label}: the record carries the same token`)
  }
})

// ---------------------------------------------------------------------------
// D8 — negative control: the catch is narrow
// ---------------------------------------------------------------------------

test('D8: a throw outside the recover call still rejects the pass', async () => {
  const thrown = Object.assign(new Error('the reader is unreadable'), { code: 'ADAPTER_UNAVAILABLE' })

  // (i) The population read that builds the open-saga set. A catch drawn around
  // the pass body — rather than around one call — would swallow this.
  const first = await rejectionOf(fakeSaga({ intents: POISONED_INTENTS, failOpenCall: 1, failWith: thrown }))
  assert.equal(first, thrown, 'the first read threw, and the pass rejected with that very value')

  // (ii) The second read — the one the loop iterates — which is the discriminating
  // case: a catch drawn around the whole `for` statement swallows exactly this.
  const second = await rejectionOf(fakeSaga({ intents: POISONED_INTENTS, failOpenCall: 2, failWith: thrown }))
  assert.equal(second, thrown, 'the second read still rejects, so the catch is around the call, not around the loop')

  // (iii) The lease step, which the module comment names as outside the exception:
  // a revoked-lease refusal must not lose the revocations that follow it.
  const lease = await rejectionOf(fakeSaga({ intents: POISONED_INTENTS, failLiveAttempts: true, failWith: thrown }))
  assert.equal(lease, thrown, 'the lease step still rejects too')

  // Positive control: the same fake with the injections disarmed resolves and
  // finishes every saga — so the three rejections above are the injected throws
  // and not a fixture that cannot run a pass at all.
  const control = await passOver(fakeSaga({ intents: HEALTHY_INTENTS, failOpenCall: 3, failWith: thrown }))
  assert.equal(control.operations, 3, 'the same shape without a failing read finishes all three sagas')
  assert.equal(control.entries.length, 3)
})
