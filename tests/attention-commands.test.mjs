/**
 * `task.resolve-attention` — the operator handler (T08-A1, plan 24 §T08:406-408).
 *
 * The handler is judged by what survives a crash and what a caller sees:
 *
 * - every refusal is a typed §42 code plus `details.refusal`, reachable before
 *   anything is written (shape, availability, epoch, workspace, revision);
 * - the effects close open work **before** the task moves (decision → review →
 *   transition), and the outcome is one transaction (artifact + audit + outbox);
 * - the same `operationId` replays the recorded answer, a different request under
 *   it is `OPERATION_ID_REUSED`, and a retry after a lost response finds the
 *   answer even across a new handler instance;
 * - a crash between the transition and the outcome is repaired from the effect
 *   itself (AF design §4.6);
 * - no external call runs inside a store transaction (§10.5).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  contracts,
  core,
  controller,
  manualClock,
  memoryGraph,
  openState,
  task as graphTask,
  tempDir,
} from './lib/attention-fixtures.mjs'

/** The task every case resolves unless it says otherwise. */
const ATTENTION_TASK = { revision: 7 }

/** A valid request against {@link ATTENTION_TASK}. */
function request(overrides = {}) {
  return Object.freeze({
    taskId: 'T-1',
    workspaceId: 'W-1',
    expectedRevision: 7,
    controllerEpoch: 3,
    action: 'retry',
    ...overrides,
  })
}

/** Operation identity of the request. */
const meta = (operationId = 'op-1') => core.defineOperationMeta({ operationId, correlationId: 'attention-test' })

/** A review claim fixture. */
function claim(overrides = {}) {
  return {
    reviewId: 'R-1',
    attemptId: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    state: 'escalated',
    revision: 3,
    requestedAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  }
}

/** The word-for-word escalation the queue records. */
function escalation(reason = 'review-failed', taskId = 'T-1') {
  return { taskId, reason, detail: 'a human must decide', requestedAt: 1_000 }
}

/** A review queue fake: claims in memory, a truthful cancelReview CAS, and call records. */
function queueOf(claims, attempts = []) {
  const queue = {
    claims,
    cancelled: [],
    queueOf: () => claims,
    attemptsOf: () => attempts,
    reviewOf: reviewId => claims.find(entry => entry.reviewId === reviewId),
    cancelReview(command) {
      queue.cancelled.push(command)
      const found = claims.find(entry => entry.reviewId === command.reviewId)
      if (found === undefined) return { ok: false, error: { code: 'TASK_CONFLICT', message: 'missing' }, meta: command.meta }
      if (found.state === 'cancelled' || found.state === 'rejected' || found.state === 'escalated') {
        return { ok: false, error: { code: 'TASK_CONFLICT', message: 'terminal' }, meta: command.meta }
      }
      if (found.state === 'approved') return { ok: false, error: { code: 'TASK_CONFLICT', message: 'approved' }, meta: command.meta }
      if (found.revision !== command.expectedRevision) {
        return { ok: false, error: { code: 'STALE_REVISION', message: 'moved' }, meta: command.meta }
      }
      found.state = 'cancelled'
      found.revision += 1
      found.settledAt = 3_000
      return { ok: true, value: found, meta: command.meta }
    },
  }
  return queue
}

/**
 * One handler over a real store, a real decision store and an in-memory graph.
 * @param options - task/claims/operation overrides and fault injection for the graph.
 */
async function harness(t, options = {}) {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const clock = manualClock()
  const epoch = options.epoch ?? 3
  const currentEpoch = 'currentEpoch' in options ? options.currentEpoch : () => epoch
  const graphTasks = (options.tasks ?? [graphTask('T-1', 'needs-attention', ATTENTION_TASK)]).map(entry => ({ ...entry }))
  const graph = options.graph ?? memoryGraph(graphTasks)
  const claims = (options.claims ?? []).map(entry => ({ ...entry }))
  const attempts = (options.attempts ?? []).map(entry => ({ ...entry }))
  const queue = queueOf(claims, attempts)
  const integration = { operationForTask: () => options.operation }
  const decisionStore = controller.createHumanDecisionStore({ store: state.store, clock, currentEpoch })
  const humanDecisions = controller.createHumanDecisionCommands({
    store: () => state.store,
    clock,
    currentEpoch,
    readHead: async () => undefined,
  })
  const reader = controller.createAttentionReader({
    queue: () => queue,
    integration: () => integration,
    decisions: () => decisionStore,
  })
  const attention = controller.createAttentionCommands({
    store: () => state.store,
    graph: () => graph,
    currentEpoch,
    clock,
    decisions: humanDecisions,
    queue: () => queue,
    attention: task => reader.read(task),
  })
  /** Rows written by the outcome transaction. */
  const counts = () => state.store.read(reader => ({
    audit: reader.get("SELECT count(*) AS n FROM audit_events WHERE type = 'human.override'").n,
    outbox: reader.get("SELECT count(*) AS n FROM outbox WHERE type = 'task.state.changed'").n,
    artifacts: reader.get('SELECT count(*) AS n FROM artifacts').n,
  }))
  /** The stored task, as the graph reports it. */
  const taskNow = async () => graph.get('T-1')
  /** The artifact document of a result. */
  const outcome = artifactId => {
    const row = state.store.read(reader => reader.get('SELECT bytes FROM artifacts WHERE artifact_id = ?', artifactId))
    return row === undefined ? undefined : JSON.parse(new TextDecoder().decode(row.bytes))
  }
  return { state, clock, epoch, graph, claims, attempts, queue, integration, decisionStore, humanDecisions, reader, attention, counts, taskNow, outcome }
}

test('retry of a recorded review failure moves the card to ready and writes one artifact, one audit and one event', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const result = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.action, 'retry')
  assert.equal(result.value.toState, 'ready')
  assert.equal(result.value.fromState, 'needs-attention')
  assert.equal(result.value.reason, 'review-failed')
  assert.equal(result.value.reasonSource, 'recorded')
  assert.equal(result.value.replayed, false)
  assert.equal(result.value.taskRevision, 8)
  assert.deepEqual([...result.value.closed], [])
  assert.deepEqual(await h.taskNow(), { ...graphTask('T-1', 'ready', { revision: 8 }) })
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
  const document = h.outcome(result.value.artifactId)
  assert.equal(document.schema, 'mywork.attention-resolution/v1')
  assert.equal(document.result.operationId, 'op-1')
  assert.equal(document.plan.note, '')
  assert.deepEqual(document.closed, [])
})

test('the published capability is computed from the same facts the handler plans against', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const entry = controller.attentionFactsOf(h.reader, () => h.epoch)([await h.taskNow()]).get('T-1')
  assert.deepEqual(entry.capabilities.resolveAttention.actions.map(action => action.action), ['retry', 'abandon'])
  const retry = entry.capabilities.resolveAttention.actions.find(action => action.action === 'retry')
  assert.equal(retry.target, 'ready')
  assert.equal(retry.noteRequired, false)
})

test('abandon closes a pending decision before the task moves, and that order is observable', async t => {
  const opened = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const filed = opened.humanDecisions.request({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Accept?',
    choices: ['approve', 'reject'],
    deadlineAt: 20_000,
    bindings: { taskId: 'T-1' },
  }, meta('open-decision'))
  assert.equal(filed.ok, true)
  // Record the decision's state at the moment the graph transition runs.
  const observations = []
  const graph = opened.graph
  const transition = graph.transition.bind(graph)
  graph.transition = async command => {
    observations.push({ decision: opened.decisionStore.getDecision('D-1')?.state, review: opened.claims[0]?.state })
    return transition(command)
  }
  const result = await opened.attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: 'the work is obsolete' }),
    { kind: 'owner', id: 'owner' },
    meta('abandon-1'),
  )
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.deepEqual([...result.value.closed], ['decision-cancelled'])
  assert.equal(opened.decisionStore.getDecision('D-1').state, 'cancelled')
  assert.deepEqual(observations, [{ decision: 'cancelled', review: 'escalated' }])
  assert.equal((await opened.taskNow()).state, 'cancelled')
  // The outcome artifact says who closed the question, not just that it closed.
  assert.deepEqual(opened.outcome(result.value.artifactId).decisionClosures, [
    { decisionId: 'D-1', outcome: 'cancelled' },
  ])
})

test('a decision answered between planning and the effect is recorded as answered, not as withdrawn', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const filed = h.humanDecisions.request({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Accept?',
    choices: ['approve', 'reject'],
    deadlineAt: 20_000,
    bindings: { taskId: 'T-1' },
  }, meta('open-raced'))
  assert.equal(filed.ok, true)
  // The person answers the question in the window between the planner's read and
  // this command's withdrawal: the withdrawal loses, and the answer must not be
  // rewritten as a cancellation.
  const racing = Object.freeze({
    ...h.humanDecisions,
    cancel(decisionId, withdrawal, meta_) {
      const answered = h.decisionStore.decideDecision({
        decisionId,
        workspaceId: 'W-1',
        expectedRevision: 1,
        controllerEpoch: 3,
        answer: { choice: 'approve' },
      }, { kind: 'owner', id: 'owner' }, core.defineOperationMeta({ operationId: 'race-answer', correlationId: 'race' }))
      assert.equal(answered.ok, true, answered.ok ? '' : answered.error.message)
      return h.humanDecisions.cancel(decisionId, withdrawal, meta_)
    },
  })
  const attention = controller.createAttentionCommands({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch,
    clock: h.clock,
    decisions: racing,
    queue: () => h.queue,
    attention: task => h.reader.read(task),
  })
  const result = await attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: 'dropped' }),
    { kind: 'owner', id: 'owner' },
    meta('raced-abandon'),
  )
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  // The frozen result vocabulary still says "the open question is closed"…
  assert.deepEqual([...result.value.closed], ['decision-cancelled'])
  // …and the artifact records that the *answer* closed it, with the choice.
  const document = h.outcome(result.value.artifactId)
  assert.deepEqual(document.decisionClosures, [{ decisionId: 'D-1', outcome: 'answered', choice: 'approve' }])
  assert.equal(h.decisionStore.getDecision('D-1').state, 'answered')
})

test('a decision expired between planning and the effect is recorded as expired', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const filed = h.humanDecisions.request({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Accept?',
    choices: ['approve', 'reject'],
    deadlineAt: h.clock.now() + 10,
    bindings: { taskId: 'T-1' },
  }, meta('open-expiry'))
  assert.equal(filed.ok, true)
  const expiring = Object.freeze({
    ...h.humanDecisions,
    cancel(decisionId, withdrawal, meta_) {
      h.clock.advance(100)
      const expired = h.decisionStore.expireDueDecisions('race')
      assert.equal(expired.length, 1)
      return h.humanDecisions.cancel(decisionId, withdrawal, meta_)
    },
  })
  const attention = controller.createAttentionCommands({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch,
    clock: h.clock,
    decisions: expiring,
    queue: () => h.queue,
    attention: task => h.reader.read(task),
  })
  const result = await attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: 'dropped' }),
    { kind: 'owner', id: 'owner' },
    meta('expired-abandon'),
  )
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.deepEqual(h.outcome(result.value.artifactId).decisionClosures, [
    { decisionId: 'D-1', outcome: 'expired' },
  ])
  assert.equal(h.decisionStore.getDecision('D-1').state, 'expired')
})

test('abandon closes the live review claim before the task moves', async t => {
  const h = await harness(t, {
    claims: [
      claim({ reviewId: 'R-1', state: 'escalated', escalation: escalation('review-failed') }),
      claim({ reviewId: 'R-2', state: 'reviewing', revision: 1 }),
    ],
  })
  const observations = []
  const graph = h.graph
  const transition = graph.transition.bind(graph)
  graph.transition = async command => {
    observations.push(h.claims.map(entry => entry.state))
    return transition(command)
  }
  const result = await h.attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: 'dropped' }),
    { kind: 'owner', id: 'owner' },
    meta('abandon-review'),
  )
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.deepEqual([...result.value.closed], ['review-cancelled'])
  assert.deepEqual(observations, [['escalated', 'cancelled']])
  assert.equal(h.claims[1].state, 'cancelled')
  assert.equal(h.queue.cancelled.length, 1)
  assert.equal(h.queue.cancelled[0].reviewId, 'R-2')
  assert.equal(h.queue.cancelled[0].reason, 'attention:abandon')
})

test('the same operationId and request replays the recorded answer without a second effect', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const first = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  const second = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.value.replayed, true)
  assert.deepEqual(
    { ...second.value, replayed: false },
    { ...first.value, replayed: false },
  )
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
  assert.equal((await h.taskNow()).revision, 8)
})

test('a replay finds the recorded outcome across a new handler instance (a restart)', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const first = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(first.ok, true)
  // A new controller over the same store and graph: the outcome artifact is the record.
  const restarted = controller.createAttentionCommands({
    store: () => h.state.store,
    graph: () => h.graph,
    currentEpoch: () => h.epoch,
    clock: h.clock,
    decisions: h.humanDecisions,
    queue: () => h.queue,
    attention: task => h.reader.read(task),
  })
  const replayed = await restarted.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(replayed.ok, true)
  assert.equal(replayed.value.replayed, true)
  assert.equal(replayed.value.taskRevision, first.value.taskRevision)
  assert.deepEqual([...replayed.value.closed], [...first.value.closed])
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
})

test('a different request under the same operationId is OPERATION_ID_REUSED and writes nothing', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  assert.equal((await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())).ok, true)
  const reused = await h.attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: 'now I want it gone' }),
    { kind: 'owner', id: 'owner' },
    meta(),
  )
  assert.equal(reused.ok, false)
  assert.equal(reused.error.code, 'OPERATION_ID_REUSED')
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
})

test('a card that is not in needs-attention is refused not-in-attention', async t => {
  const h = await harness(t, { tasks: [graphTask('T-1', 'ready', { revision: 7 })] })
  const result = await h.attention.resolveAttention(request(), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'TASK_CONFLICT')
  assert.equal(result.error.details.refusal, 'not-in-attention')
  assert.equal(result.error.details.state, 'ready')
  assert.deepEqual(h.counts(), { audit: 0, outbox: 0, artifacts: 0 })
})

test('a foreign workspace is SECURITY_DENIED and nothing is written', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const result = await h.attention.resolveAttention(request({ workspaceId: 'W-2', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'SECURITY_DENIED')
  assert.equal(result.error.details.refusal, 'foreign-workspace')
  assert.deepEqual(h.counts(), { audit: 0, outbox: 0, artifacts: 0 })
  assert.equal((await h.taskNow()).state, 'needs-attention')
})

test('a stale revision is STALE_REVISION, and the request is not told why it may be stale', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const result = await h.attention.resolveAttention(request({ expectedRevision: 6, reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'STALE_REVISION')
  assert.equal(result.error.details.currentRevision, 7)
  assert.equal(result.error.details.refusal, undefined)
})

test('the lease is checked after replay: a wrong or absent epoch is LEASE_LOST', async t => {
  const wrong = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const mismatch = await wrong.attention.resolveAttention(request({ controllerEpoch: 4, reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.error.code, 'LEASE_LOST')
  const passive = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })], currentEpoch: () => undefined })
  const absent = await passive.attention.resolveAttention(request({ reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(absent.ok, false)
  assert.equal(absent.error.code, 'LEASE_LOST')
  assert.equal(passive.attention.available(), false)
  assert.equal(wrong.attention.available(), true)
})

test('a note is required for the terminal acts, trimmed for all, and bounded', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const missing = await h.attention.resolveAttention(request({ action: 'abandon', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta('no-note'))
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'REASON_REQUIRED')
  assert.equal(missing.error.details.refusal, 'note-required')
  const tooLong = await h.attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: 'x'.repeat(contracts.ATTENTION_NOTE_MAX_LENGTH + 1) }),
    { kind: 'owner', id: 'owner' },
    meta('long-note'),
  )
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.error.code, 'CONTRACT_MISMATCH')
  const trimmed = await h.attention.resolveAttention(
    request({ action: 'abandon', reason: 'review-failed', note: '  obsolete work  ' }),
    { kind: 'owner', id: 'owner' },
    meta('note'),
  )
  assert.equal(trimmed.ok, true)
  assert.equal(h.outcome(trimmed.value.artifactId).plan.note, 'obsolete work')
})

test('an unrecorded card can only be abandoned, may not name a trigger, and its result says so', async t => {
  const h = await harness(t)
  const retry = await h.attention.resolveAttention(request({ action: 'retry' }), { kind: 'owner', id: 'owner' }, meta('retry'))
  assert.equal(retry.ok, false)
  assert.equal(retry.error.details.refusal, 'evidence-missing')
  assert.deepEqual([...retry.error.details.missing], ['durable-reason'])
  const named = await h.attention.resolveAttention(request({ action: 'abandon', reason: 'attempt-stalled', note: 'stop' }), { kind: 'owner', id: 'owner' }, meta('named'))
  assert.equal(named.ok, false)
  assert.equal(named.error.code, 'CONTRACT_MISMATCH')
  const result = await h.attention.resolveAttention(request({ action: 'abandon', note: 'stop it' }), { kind: 'owner', id: 'owner' }, meta('abandon'))
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.reason, undefined)
  assert.equal(result.value.reasonSource, 'unrecorded')
  assert.equal((await h.taskNow()).state, 'cancelled')
})

test('an integration-bound card cannot be retried or failed, and a recorded commit blocks abandon', async t => {
  const h = await harness(t, {
    operation: { taskId: 'T-1', state: 'needs-attention', attentionReason: 'reconciliation-divergence', landedHeadSha: null, commitSha: null },
  })
  const retry = await h.attention.resolveAttention(request({ action: 'retry', reason: 'reconciliation-divergence' }), { kind: 'owner', id: 'owner' }, meta('retry'))
  assert.equal(retry.ok, false)
  assert.equal(retry.error.details.refusal, 'action-not-allowed')
  assert.deepEqual([...retry.error.details.allowed], ['abandon'])
  const abandon = await h.attention.resolveAttention(
    request({ action: 'abandon', reason: 'reconciliation-divergence', note: 'drop it' }),
    { kind: 'owner', id: 'owner' },
    meta('abandon'),
  )
  assert.equal(abandon.ok, true, abandon.ok ? '' : abandon.error.message)

  const committed = await harness(t, {
    operation: { taskId: 'T-1', state: 'needs-attention', attentionReason: 'reconciliation-divergence', landedHeadSha: 'abc', commitSha: 'abc' },
  })
  const refused = await committed.attention.resolveAttention(
    request({ action: 'abandon', reason: 'reconciliation-divergence', note: 'drop it' }),
    { kind: 'owner', id: 'owner' },
    meta('abandon-committed'),
  )
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.equal(refused.error.details.refusal, 'integration-commit-recorded')
  assert.deepEqual(committed.counts(), { audit: 0, outbox: 0, artifacts: 0 })
})

test('every action the catalogue offers resolves its task to the action’s target', async t => {
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    const row = contracts.ATTENTION_RESOLUTION_CATALOG[reason]
    for (const action of row.actions) {
      const h = await harness(t, { claims: [claim({ reviewId: 'R-1', state: 'escalated', escalation: escalation(reason) })] })
      const result = await h.attention.resolveAttention(
        request({ action: action.action, reason, ...(action.noteRequired ? { note: `why ${action.action}` } : {}) }),
        { kind: 'owner', id: 'owner' },
        meta(`${reason}-${action.action}`),
      )
      assert.equal(result.ok, true, `${reason}.${action.action}: ${result.ok ? '' : result.error.message}`)
      assert.equal(result.value.toState, contracts.ATTENTION_ACTION_TARGET[action.action], `${reason}.${action.action}`)
      assert.equal((await h.taskNow()).state, contracts.ATTENTION_ACTION_TARGET[action.action], `${reason}.${action.action}`)
      assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 }, `${reason}.${action.action}`)
    }
  }
  // The appended delivery reason offers nothing: its remedy is stop-and-cancel.
  const h = await harness(t, { claims: [claim({ escalation: escalation('decision-delivery-unknown') })] })
  const refused = await h.attention.resolveAttention(request({ action: 'abandon', reason: 'decision-delivery-unknown', note: 'x' }), { kind: 'owner', id: 'owner' }, meta('delivery'))
  assert.equal(refused.ok, false)
  assert.equal(refused.error.details.refusal, 'action-not-allowed')
  assert.deepEqual([...refused.error.details.allowed], [])
})

test('a graph transition that writes then throws is observed: the outcome is written and the answer is a replay', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const graph = h.graph
  const transition = graph.transition.bind(graph)
  let thrown = false
  graph.transition = async command => {
    await transition(command)
    if (!thrown) {
      thrown = true
      throw new Error('connection lost after the write')
    }
    return graph.get(command.id)
  }
  const result = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.replayed, true)
  assert.equal((await h.taskNow()).state, 'ready')
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
  const replay = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(replay.ok, true)
  assert.equal(replay.value.replayed, true)
})

test('a graph that fails before writing a transition is an unknown outcome with nothing changed', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const graph = h.graph
  graph.transition = async () => {
    throw new Error('adapter exploded')
  }
  const result = await h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(result.error.details.refusal, 'unknown-outcome')
  assert.equal(result.error.details.stateUnknown, false)
  assert.equal(result.error.details.stateChanged, false)
  assert.deepEqual(h.counts(), { audit: 0, outbox: 0, artifacts: 0 })
})

test('two operators resolving one card: exactly one wins', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const [left, right] = await Promise.all([
    h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta('op-a')),
    h.attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta('op-b')),
  ])
  const winners = [left, right].filter(result => result.ok)
  assert.equal(winners.length, 1, JSON.stringify([left, right]))
  const loser = [left, right].find(result => !result.ok)
  assert.ok(['TASK_CONFLICT', 'STALE_REVISION'].includes(loser.error.code), loser.error.code)
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
})

test('the available() surface is store + graph + lease, and never throws', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  assert.equal(h.attention.available(), true)
  const noStore = controller.createAttentionCommands({
    store: () => undefined,
    graph: () => h.graph,
    currentEpoch: () => 3,
    clock: h.clock,
    decisions: h.humanDecisions,
    queue: () => h.queue,
    attention: task => h.reader.read(task),
  })
  assert.equal(noStore.available(), false)
  const throwing = controller.createAttentionCommands({
    store: () => {
      throw new Error('closed')
    },
    graph: () => h.graph,
    currentEpoch: () => 3,
    clock: h.clock,
    decisions: h.humanDecisions,
    queue: () => h.queue,
    attention: task => h.reader.read(task),
  })
  assert.equal(throwing.available(), false)
})

test('no external call runs inside a store transaction (§10.5)', async t => {
  const h = await harness(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  let graphBusy = false
  const graph = h.graph
  const transition = graph.transition.bind(graph)
  graph.transition = async command => {
    graphBusy = true
    try {
      return await transition(command)
    } finally {
      graphBusy = false
    }
  }
  const store = h.state.store
  const guarded = {
    transaction: body => {
      if (graphBusy) throw new Error('external call inside a store transaction')
      return store.transaction(body)
    },
    read: body => store.read(body),
  }
  const attention = controller.createAttentionCommands({
    store: () => guarded,
    graph: () => graph,
    currentEpoch: () => h.epoch,
    clock: h.clock,
    decisions: h.humanDecisions,
    queue: () => h.queue,
    attention: task => h.reader.read(task),
  })
  const result = await attention.resolveAttention(request({ action: 'retry', reason: 'review-failed' }), { kind: 'owner', id: 'owner' }, meta())
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
})
