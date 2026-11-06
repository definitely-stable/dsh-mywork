/**
 * Composed attention acceptance (T08-A1/A2/F, plan 24 §T08:406-408, :413).
 *
 * One real MyWork SQLite store, one real decision store, one in-memory task
 * graph, the real attention reader/commands/route and the real board read; only
 * the review queue and the integration ledger are fakes, because building those
 * two owners here would test their suites, not this one.
 *
 * The scenarios are the card's own acceptance list: a recorded trigger resolves
 * over HTTP and every durable effect is written once; an unrecorded card is
 * honest and cancel-only; open work is closed before the task moves; a lost
 * response replays; the board publishes the swapped capability; and two
 * operators cannot both win.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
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

const ATTENTION_PATH = '/api/mywork/v1/board/attention/resolve'

/** A request against the composed card. */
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
const meta = (operationId = 'op-1') => core.defineOperationMeta({ operationId, correlationId: 'attention-composed' })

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

/** The escalation the queue records. */
const escalation = reason => ({ taskId: 'T-1', reason, detail: 'a human must decide', requestedAt: 1_000 })

/** A review queue fake with a truthful cancel CAS. */
function queueOf(claims, attempts = []) {
  const queue = {
    claims,
    attempts,
    cancelled: [],
    queueOf: () => claims,
    attemptsOf: () => attempts,
    reviewOf: reviewId => claims.find(entry => entry.reviewId === reviewId),
    cancelReview(command) {
      const found = claims.find(entry => entry.reviewId === command.reviewId)
      if (found === undefined || found.state === 'approved') {
        return { ok: false, error: { code: 'TASK_CONFLICT', message: 'refused' }, meta: command.meta }
      }
      if (found.revision !== command.expectedRevision) {
        return { ok: false, error: { code: 'STALE_REVISION', message: 'moved' }, meta: command.meta }
      }
      queue.cancelled.push(command)
      found.state = 'cancelled'
      found.revision += 1
      return { ok: true, value: found, meta: command.meta }
    },
  }
  return queue
}

/**
 * One composed deployment: store, graph, decisions, reader, commands, board and
 * the real route.
 * @param options - claims/operation/task overrides.
 */
async function compose(t, options = {}) {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const clock = manualClock()
  const epoch = 3
  const currentEpoch = () => epoch
  const tasks = (options.tasks ?? [graphTask('T-1', 'needs-attention', { revision: 7 })]).map(entry => ({ ...entry }))
  const graph = options.graph ?? memoryGraph(tasks)
  const claims = (options.claims ?? []).map(entry => ({ ...entry }))
  const queue = queueOf(claims, (options.attempts ?? []).map(entry => ({ ...entry })))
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
  const persistence = controller.createBoardPersistence(state.store)
  const board = controller.createBoardReadService({
    resolveGraph: () => graph,
    clock,
    epoch: 'e1',
    persistence: () => persistence,
    // T10 replaced the per-family seams with the one batched `factsOf` seam; the
    // attention adapter still answers it (and only needs-attention cards carry a
    // trigger or a capability).
    factsOf: controller.attentionFactsOf(reader, currentEpoch),
    commands: () => (attention.available() ? Object.freeze(['task.resolve-attention']) : undefined),
  })
  t.after(() => board.stop())
  const routes = controller.createAttentionRoutes({ connection: { requestRejection: () => undefined }, attention })
  const route = routes.find(candidate => candidate.path === ATTENTION_PATH)

  /** One HTTP call against the real route, as a browser would make it. */
  async function post(body, { raw, headers } = {}) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: ATTENTION_PATH,
      headers: { 'content-type': 'application/json', ...headers },
    })
    req.pause = () => {}
    req.resume = () => {}
    req.destroy = () => {}
    const res = new EventEmitter()
    res.writeHead = (status, responseHeaders) => {
      res.status = status
      res.headers = responseHeaders
    }
    res.end = chunk => {
      res.body = chunk === undefined ? undefined : JSON.parse(chunk)
    }
    const work = route.handler(req, res)
    req.emit('data', Buffer.from(raw ?? JSON.stringify(body)))
    req.emit('end')
    await work
    return res
  }

  /** The composed snapshot, freshly read. */
  const snapshot = () => board.fresh()
  /** The card of one task in a snapshot. */
  const cardOf = (snapshotValue, taskId = 'T-1') =>
    snapshotValue.zones.flatMap(zone => zone.cards).find(card => card.taskId === taskId)
  /** Durable rows of one resolved outcome. */
  const counts = () => state.store.read(sql => ({
    audit: sql.get("SELECT count(*) AS n FROM audit_events WHERE type = 'human.override'").n,
    outbox: sql.get('SELECT count(*) AS n FROM outbox').n,
    artifacts: sql.get('SELECT count(*) AS n FROM artifacts').n,
  }))
  return { state, clock, graph, claims, queue, decisionStore, humanDecisions, reader, attention, board, route, post, snapshot, cardOf, counts }
}

test('composed: a recorded review failure publishes retry, resolves over HTTP, and every effect is written once', async t => {
  const h = await compose(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const before = await h.snapshot()
  const card = h.cardOf(before)
  assert.deepEqual(card.capabilities.resolveAttention.actions.map(action => action.action), ['retry', 'abandon'])
  assert.equal(card.capabilities.resolveAttention.reason, 'review-failed')
  assert.equal(card.capabilities.resolveAttention.expectedRevision, 7)
  assert.equal(card.capabilities.resolveAttention.controllerEpoch, 3)
  assert.deepEqual(before.commands, ['task.resolve-attention'])

  const accepted = await h.post({ operationId: 'mw-1', command: request({ action: 'retry', reason: 'review-failed' }) })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.body.value.toState, 'ready')
  assert.equal(accepted.body.value.taskRevision, 8)
  assert.equal(accepted.body.value.replayed, false)
  assert.equal((await h.graph.get('T-1')).state, 'ready')
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })

  const after = await h.snapshot()
  const resolved = h.cardOf(after)
  assert.equal(resolved.exactState, 'ready')
  assert.equal(resolved.capabilities, undefined)
  assert.equal(resolved.attention, undefined)
  // The board moved once for the resolution: the card changed zone.
  assert.equal(after.boardRevision > before.boardRevision, true)
})

test('composed: a lost response replays the recorded answer and writes nothing twice', async t => {
  const h = await compose(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const first = await h.post({ operationId: 'mw-replay', command: request({ action: 'retry', reason: 'review-failed' }) })
  const second = await h.post({ operationId: 'mw-replay', command: request({ action: 'retry', reason: 'review-failed' }) })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(second.body.value.replayed, true)
  assert.deepEqual({ ...second.body.value, replayed: false }, { ...first.body.value, replayed: false })
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
  // A different action under the same key is a reuse, and it changes nothing.
  const reused = await h.post({ operationId: 'mw-replay', command: request({ action: 'abandon', reason: 'review-failed', note: 'x' }) })
  assert.equal(reused.status, 409)
  assert.equal(reused.body.error.code, 'OPERATION_ID_REUSED')
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
})

test('composed: an unrecorded card is honest on the board and offers only cancel over HTTP', async t => {
  const h = await compose(t)
  const card = h.cardOf(await h.snapshot())
  assert.equal(card.attention, undefined)
  assert.equal(card.capabilities.resolveAttention.reason, undefined)
  assert.equal(card.capabilities.resolveAttention.reasonSource, 'unrecorded')
  assert.deepEqual(card.capabilities.resolveAttention.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...card.capabilities.resolveAttention.missing], ['durable-reason'])

  const retried = await h.post({ operationId: 'mw-retry', command: request({ action: 'retry' }) })
  assert.equal(retried.status, 409)
  assert.equal(retried.body.error.details.refusal, 'evidence-missing')
  const named = await h.post({ operationId: 'mw-named', command: request({ action: 'abandon', reason: 'attempt-stalled', note: 'stop' }) })
  assert.equal(named.status, 400)
  assert.equal(named.body.error.code, 'CONTRACT_MISMATCH')
  const cancelled = await h.post({ operationId: 'mw-abandon', command: request({ action: 'abandon', note: 'obsolete' }) })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
  assert.equal(cancelled.body.value.reason, undefined)
  assert.equal(cancelled.body.value.reasonSource, 'unrecorded')
  assert.equal((await h.graph.get('T-1')).state, 'cancelled')
})

test('composed: abandon closes the pending decision first, and the answer is refused afterwards', async t => {
  const h = await compose(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const filed = h.humanDecisions.request({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Accept?',
    choices: ['approve', 'reject'],
    deadlineAt: 20_000,
    bindings: { taskId: 'T-1' },
  }, meta('open'))
  assert.equal(filed.ok, true)
  // The board names the decision on the card.
  assert.equal(h.cardOf(await h.snapshot()).capabilities.resolveAttention.decisionId, 'D-1')

  const cancelled = await h.post({ operationId: 'mw-close', command: request({ action: 'abandon', reason: 'review-failed', note: 'dropped' }) })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
  assert.deepEqual([...cancelled.body.value.closed], ['decision-cancelled'])
  assert.equal(h.decisionStore.getDecision('D-1').state, 'cancelled')
  const late = await h.humanDecisions.answer({
    decisionId: 'D-1',
    workspaceId: 'W-1',
    expectedRevision: 2,
    controllerEpoch: 3,
    answer: { choice: 'reject' },
  }, { kind: 'owner', id: 'owner' }, meta('late-answer'))
  assert.equal(late.ok, false)
  assert.ok(['GATE_CANCELLED', 'STALE_REVISION'].includes(late.error.code), late.error.code)
})

test('composed: abandon closes the live review claim before the task moves', async t => {
  const h = await compose(t, {
    claims: [
      claim({ reviewId: 'R-1', state: 'escalated', escalation: escalation('review-failed') }),
      claim({ reviewId: 'R-2', state: 'reviewing', revision: 1 }),
    ],
  })
  const cancelled = await h.post({ operationId: 'mw-review', command: request({ action: 'abandon', reason: 'review-failed', note: 'dropped' }) })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
  assert.deepEqual([...cancelled.body.value.closed], ['review-cancelled'])
  assert.equal(h.claims[1].state, 'cancelled')
  assert.equal((await h.graph.get('T-1')).state, 'cancelled')
})

test('composed: an integration-bound card cannot retry, and a recorded commit refuses abandon', async t => {
  const h = await compose(t, {
    operation: { taskId: 'T-1', state: 'needs-attention', attentionReason: 'reconciliation-divergence', landedHeadSha: null, commitSha: null },
  })
  const card = h.cardOf(await h.snapshot())
  assert.deepEqual(card.capabilities.resolveAttention.actions.map(action => action.action), ['abandon'])
  const retry = await h.post({ operationId: 'mw-retry', command: request({ action: 'retry', reason: 'reconciliation-divergence' }) })
  assert.equal(retry.status, 409)
  assert.equal(retry.body.error.details.refusal, 'action-not-allowed')

  const committed = await compose(t, {
    operation: { taskId: 'T-1', state: 'needs-attention', attentionReason: 'reconciliation-divergence', landedHeadSha: 'sha', commitSha: 'sha' },
  })
  const refused = await committed.post({
    operationId: 'mw-abandon',
    command: request({ action: 'abandon', reason: 'reconciliation-divergence', note: 'drop' }),
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.details.refusal, 'integration-commit-recorded')
  assert.deepEqual(committed.counts(), { audit: 0, outbox: 0, artifacts: 0 })
})

test('composed: an expired decision is the derived gate-deadline trigger, and retry resolves it', async t => {
  const h = await compose(t, { tasks: [graphTask('T-1', 'needs-attention', { revision: 7 })] })
  const filed = h.humanDecisions.request({
    decisionId: 'D-expired',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Accept?',
    choices: ['approve', 'reject'],
    deadlineAt: h.clock.now() + 10,
    bindings: { taskId: 'T-1' },
  }, meta('open-expired'))
  assert.equal(filed.ok, true, filed.ok ? '' : filed.error.message)
  // The deadline passes: the sweep records `expired`, which *is* the catalogue's
  // condition for `human-gate-deadline-exceeded`.
  h.clock.advance(20)
  const expired = h.decisionStore.expireDueDecisions('attention-composed')
  assert.equal(expired.length, 1)
  assert.equal(expired[0].state, 'expired')

  const card = h.cardOf(await h.snapshot())
  assert.equal(card.attention.reason, 'human-gate-deadline-exceeded')
  assert.equal(card.capabilities.resolveAttention.reasonSource, 'derived')
  assert.deepEqual(card.capabilities.resolveAttention.actions.map(action => action.action), ['retry', 'abandon'])

  const accepted = await h.post({ operationId: 'mw-expired', command: request({ action: 'retry', reason: 'human-gate-deadline-exceeded' }) })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.body.value.reasonSource, 'derived')
  assert.equal(accepted.body.value.toState, 'ready')
})

test('composed: a graph that writes then throws is observed and answered as a replay; a later retry still replays', async t => {
  const h = await compose(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const graph = h.graph
  const transition = graph.transition.bind(graph)
  let thrown = false
  graph.transition = async command => {
    await transition(command)
    if (!thrown) {
      thrown = true
      throw new Error('socket closed')
    }
    return graph.get(command.id)
  }
  const accepted = await h.post({ operationId: 'mw-lost', command: request({ action: 'retry', reason: 'review-failed' }) })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.body.value.replayed, true)
  assert.equal((await h.graph.get('T-1')).state, 'ready')
  assert.deepEqual(h.counts(), { audit: 1, outbox: 1, artifacts: 1 })
  const replay = await h.post({ operationId: 'mw-lost', command: request({ action: 'retry', reason: 'review-failed' }) })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.value.replayed, true)
})

test('composed: two operators, two keys — exactly one accepted and one outcome recorded', async t => {
  const h = await compose(t, { claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })] })
  const [left, right] = await Promise.all([
    h.post({ operationId: 'mw-a', command: request({ action: 'retry', reason: 'review-failed' }) }),
    h.post({ operationId: 'mw-b', command: request({ action: 'retry', reason: 'review-failed' }) }),
  ])
  const accepted = [left, right].filter(response => response.status === 200)
  assert.equal(accepted.length, 1, JSON.stringify([left.body, right.body]))
  assert.equal((await h.graph.get('T-1')).state, 'ready')
  assert.equal(h.counts().audit, 1)
})

test('composed: a read that changes nothing keeps the board revision; morphing the capability moves it', async t => {
  const h = await compose(t)
  const first = await h.snapshot()
  const second = await h.snapshot()
  assert.equal(second.boardRevision, first.boardRevision)
  // Close the only open decision-like fact: the capability's `missing` changes.
  // (Here: an unrecorded card gains a live attempt by writing one through the
  // queue fake, which is the seam the reader reads.)
  h.queue.attemptsOf = () => [{ id: 'A-1', taskId: 'T-1', state: 'leased', revision: 1 }]
  const third = await h.snapshot()
  assert.equal(third.boardRevision, first.boardRevision + 1)
  const card = h.cardOf(third)
  assert.deepEqual(card.capabilities.resolveAttention.actions, [])
  assert.deepEqual([...card.capabilities.resolveAttention.missing], ['durable-reason', 'no-live-attempt'])
})

test('composed: the board capability is what the handler accepts — a retry the card withholds is refused', async t => {
  const h = await compose(t, {
    claims: [claim({ state: 'escalated', escalation: escalation('review-failed') })],
    attempts: [{ id: 'A-1', taskId: 'T-1', state: 'leased', revision: 1 }],
  })
  const card = h.cardOf(await h.snapshot())
  // A live attempt withholds retry and abandon's own predicates are met.
  assert.deepEqual(card.capabilities.resolveAttention.actions.map(action => action.action), ['abandon'])
  const retried = await h.post({ operationId: 'mw-1', command: request({ action: 'retry', reason: 'review-failed' }) })
  assert.equal(retried.status, 409)
  assert.equal(retried.body.error.details.refusal, 'evidence-missing')
  assert.deepEqual([...retried.body.error.details.missing], ['no-live-attempt'])
  assert.deepEqual(h.counts(), { audit: 0, outbox: 0, artifacts: 0 })
})

test('composed: a card whose trigger is not recorded does not pretend it can retry even with quiet facts', async t => {
  const h = await compose(t)
  const card = h.cardOf(await h.snapshot())
  for (const action of ['retry', 'fail']) {
    const response = await h.post({ operationId: `mw-${action}`, command: request({ action, note: 'x' }) })
    assert.equal(response.status, 409, action)
    assert.equal(response.body.error.details.refusal, 'evidence-missing', action)
  }
  // The board never published those actions, so the UI could not have offered them.
  assert.deepEqual(card.capabilities.resolveAttention.actions.map(action => action.action), ['abandon'])
  assert.deepEqual(contracts.MYWORK_ERROR_CODES.includes('OPERATION_ID_REUSED'), true)
})

test('composed: the real application boots with a non-vacuous attention facts surface', async t => {
  // The real composition root over an isolated home, exactly as
  // `tests/app-lifecycle.test.mjs` composes it: no adapters and no scheduler
  // sources, so startup only opens this test's own database and takes its lease.
  //
  // What this proves is the app surface itself: `app.attention` exists and
  // reports unsupported/unavailable before the lease and available after it, and
  // `app.boardFacts` is the wired production seam (T10 replaced `attentionFacts`
  // with the one batched reader): before the lease every family is `unavailable`
  // provenance and no capability exists; after it the same card carries the real
  // capability. The board's `commands: ['task.resolve-attention']` wiring lives
  // in `controller/src/index.ts` (the plugin body, not reachable from
  // `MyWorkApplication`); it is covered by the Lead's composed harness, so this
  // case deliberately does not re-derive that expression here.
  const home = tempDir()
  const app = controller.createMyWorkApplication({ dshHome: home, clock: manualClock(10_000) })
  t.after(async () => {
    try {
      await app.stop()
    } catch {
      // A stop after a failed start is idempotent by contract; the suite must not
      // fail over it.
    }
  })
  /** A card the app's facts seam can answer for without any task graph. */
  const attentionCard = [{
    id: 'T-boot',
    workspaceId: 'W-1',
    title: 'boot card',
    description: '',
    state: 'needs-attention',
    revision: 3,
    dependsOn: [],
  }]
  // Before the controller leads there is no store and no lease: the surface is
  // unavailable, and the facts seam answers the bounded card's provenance with
  // every family named `unavailable` — a fact answer, never a throw.
  assert.equal(app.store, undefined)
  assert.equal(app.attention.available(), false)
  const factsBefore = app.boardFacts(attentionCard)
  assert.equal(factsBefore instanceof Map, true)
  assert.equal(factsBefore.size, 1, 'the seam answers for the bounded card even with no store')
  assert.deepEqual(factsBefore.get('T-boot').provenance, {
    attempt: 'unavailable',
    review: 'unavailable',
    decision: 'unavailable',
    integration: 'unavailable',
    evidence: 'unavailable',
    sessions: 'unavailable',
  })
  assert.equal(factsBefore.get('T-boot').capabilities, undefined, 'no lease, no capability')

  await app.start()
  assert.notEqual(app.store, undefined)
  assert.equal(app.attention.available(), true)
  // Non-vacuous: the app publishes the card's capability from its own reader,
  // decision store and lease epoch — an unrecorded card is cancel-only.
  const factsAfter = app.boardFacts(attentionCard)
  assert.equal(factsAfter instanceof Map, true)
  assert.equal(factsAfter.size, 1)
  const capability = factsAfter.get('T-boot').capabilities.resolveAttention
  assert.equal(capability.reasonSource, 'unrecorded')
  assert.deepEqual(capability.actions.map(action => action.action), ['abandon'])
  assert.equal(capability.expectedRevision, 3)
  assert.equal(factsAfter.get('T-boot').provenance.review, 'review-queue', 'the open store answers the review family')
  // An empty batch stays empty and does not throw either.
  assert.equal(app.boardFacts([]).size, 0)
})
