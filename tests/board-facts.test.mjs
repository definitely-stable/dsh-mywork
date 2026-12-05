/**
 * T10 / slice C1 acceptance: the batched authoritative facts of the board.
 *
 * The rule under test is that a card's MyWork-side facts are read once per board
 * read, from the stores that own them, bounded like the attention batch, and that
 * one unreadable source costs that source's fields only — the snapshot itself
 * never fails because a fact family failed. Review fix F1 made this a *true*
 * batch: every family is answered by one statement carrying all task ids, so the
 * statement count per snapshot is constant, not proportional to the card count;
 * the fakes below record the calls and the tests assert that structure, not just
 * the values. Session-link truth (C2) has its own suite
 * (`board-session-link.test.mjs`); this one covers the seam shape, the bounds,
 * provenance, family isolation, attention's independent bound and the on-demand
 * evidence reader.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, execution, repoRoot } from './lib/fixtures.mjs'
import { manualClock, memoryGraph, openState, tempDir } from './lib/board-state.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

/** A task the way the graph reports one. */
function task(id, state = 'ready', overrides = {}) {
  return {
    id,
    workspaceId: 'ws',
    title: `title ${id}`,
    description: '',
    state,
    revision: 1,
    dependsOn: [],
    ...overrides,
  }
}

/** An attempt row, as the review queue reports it. */
function attempt(id, taskId, overrides = {}) {
  return {
    id,
    taskId,
    workspaceId: 'ws',
    agentId: 'worker',
    state: 'running',
    revision: 1,
    fence: 1,
    controllerEpoch: 1,
    leaseExpiresAt: 9_000,
    operationId: `op-${id}`,
    createdAt: 100,
    ...overrides,
  }
}

/** A review claim, as the review queue reports it. */
function claim(reviewId, taskId, overrides = {}) {
  return {
    reviewId,
    attemptId: 'A-1',
    taskId,
    workspaceId: 'ws',
    workerAgentId: 'worker',
    headSha: 'a'.repeat(40),
    diffHash: 'b'.repeat(64),
    state: 'approved',
    revision: 2,
    requestedAt: 200,
    updatedAt: 300,
    ...overrides,
  }
}

/** A review evidence package, as the queue hands it to a reviewer. */
function reviewPackage(reviewId, taskId, overrides = {}) {
  const ref = name => ({ artifactId: name, hash: 'c'.repeat(64) })
  return {
    reviewId,
    attemptId: 'A-1',
    taskId,
    reviewed: { headSha: 'a'.repeat(40), diffHash: 'b'.repeat(64) },
    diff: ref('ev-diff'),
    gates: [ref('ev-gate-1'), ref('ev-gate-2')],
    workerReport: ref('ev-report'),
    contextSnapshot: ref('ev-context'),
    assembledAt: 400,
    fingerprint: 'd'.repeat(64),
    ...overrides,
  }
}

/** A decision row, as the decision store reports it. */
function decision(decisionId, overrides = {}) {
  return {
    decisionId,
    workspaceId: 'ws',
    gate: 'integration',
    state: 'pending',
    revision: 1,
    deadlineAt: 5_000,
    createdAt: 250,
    requestOperationId: 'op-decision',
    ...overrides,
  }
}

/** An integration operation, as the ledger reports it. */
function operation(taskId, overrides = {}) {
  return {
    operationId: `op-int-${taskId}`,
    taskId,
    attemptId: 'A-1',
    workspaceId: 'ws',
    state: 'landed',
    strategy: 'merge-no-ff',
    baseSha: '1'.repeat(40),
    approvedHeadSha: '2'.repeat(40),
    approvedDiffHash: '3'.repeat(64),
    landedHeadSha: '4'.repeat(40),
    commitSha: null,
    graphRevision: null,
    gates: null,
    refusal: null,
    attentionReason: null,
    attentionMarker: null,
    decisionMarker: null,
    createdAt: 100,
    updatedAt: 500,
    ...overrides,
  }
}

/**
 * A fake review queue exposing the T10 batched reads and the T08 per-card
 * attention reads. Every batch call records the ids it was handed, so a test can
 * prove the reader batches (one call with all ids) rather than looping per card.
 */
function fakeQueue({ attempts = {}, claims = {}, packages = {}, approvals = {} } = {}) {
  const calls = {
    attemptsForTasks: [],
    latestClaimsForTasks: [],
    evidenceForReviews: [],
    approvalsForReviews: [],
    queueOf: [],
    attemptsOf: [],
  }
  return {
    calls,
    attemptsForTasks(taskIds) {
      calls.attemptsForTasks.push([...taskIds])
      const map = new Map()
      for (const id of taskIds) map.set(id, attempts[id] ?? [])
      return map
    },
    latestClaimsForTasks(taskIds) {
      calls.latestClaimsForTasks.push([...taskIds])
      const map = new Map()
      for (const id of taskIds) {
        const list = claims[id] ?? []
        let latest
        for (const entry of list) if (latest === undefined || entry.updatedAt >= latest.updatedAt) latest = entry
        if (latest !== undefined) map.set(id, latest)
      }
      return map
    },
    evidenceForReviews(reviewIds) {
      calls.evidenceForReviews.push([...reviewIds])
      const map = new Map()
      for (const id of reviewIds) if (packages[id] !== undefined) map.set(id, packages[id])
      return map
    },
    approvalsForReviews(reviewIds) {
      calls.approvalsForReviews.push([...reviewIds])
      const map = new Map()
      for (const id of reviewIds) if (approvals[id] !== undefined) map.set(id, approvals[id])
      return map
    },
    // The T08 attention reader still reads per needs-attention card; those calls
    // are not the C1 batch and are recorded separately.
    queueOf(taskId) {
      calls.queueOf.push(taskId)
      return claims[taskId] ?? []
    },
    attemptsOf(taskId) {
      calls.attemptsOf.push(taskId)
      return attempts[taskId] ?? []
    },
  }
}

/** A fake decision store with the T10 batched read. */
function fakeDecisions(byTask = {}, options = {}) {
  const calls = []
  return {
    calls,
    latestDecisionsForTasks(taskIds) {
      calls.push([...taskIds])
      if (options.throwAll === true) throw new Error('decision store is closed')
      const map = new Map()
      for (const id of taskIds) if (byTask[id] !== undefined) map.set(id, byTask[id])
      return map
    },
  }
}

/** A fake integration ledger with the T10 batched read. */
function fakeIntegration(byTask = {}, options = {}) {
  const calls = []
  return {
    calls,
    operationsForTasks(taskIds) {
      calls.push([...taskIds])
      if (options.throwAll === true) throw new Error('ledger is unreadable')
      const map = new Map()
      for (const id of taskIds) if (byTask[id] !== undefined) map.set(id, byTask[id])
      return map
    },
  }
}

/** A fake binding store (already a batched read in the base). */
function fakeBindings(bindings = []) {
  const calls = []
  return {
    calls,
    openBindings() {
      calls.push(true)
      return bindings
    },
  }
}

/** Create the reader over explicit fakes; each source is a function so a test can swap it. */
function readerOf({ queue, integration, decisions, bindings, liveness, epoch = () => 3, maxTasks } = {}) {
  return controller.createBoardFactsReader({
    queue: () => queue,
    integration: () => integration,
    decisions: () => decisions,
    bindings: () => bindings,
    liveness: () => liveness,
    epoch: () => epoch(),
    ...(maxTasks === undefined ? {} : { maxTasks }),
  })
}

test('C1: one batched read answers every fact family from the store that owns it', () => {
  const queue = fakeQueue({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    claims: { 'T-1': [claim('R-1', 'T-1')] },
    packages: { 'R-1': reviewPackage('R-1', 'T-1') },
  })
  const decisions = fakeDecisions({ 'T-1': decision('D-1', { state: 'pending' }) })
  const integration = fakeIntegration({ 'T-1': operation('T-1') })
  const bindings = fakeBindings([{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }])
  const liveness = { isLive: id => id === 'S-1' }
  const facts = readerOf({ queue, decisions, integration, bindings, liveness }).readMany([task('T-1', 'executing')])

  const entry = facts.get('T-1')
  assert.ok(entry !== undefined, 'the card carries its facts')
  // Review fix F1: ONE batched call per family, carrying the whole id list —
  // never one call per card. (Before the fix this asserted 200 per-card calls.)
  assert.deepEqual(queue.calls.attemptsForTasks, [['T-1']])
  assert.deepEqual(queue.calls.latestClaimsForTasks, [['T-1']])
  assert.deepEqual(queue.calls.evidenceForReviews, [['R-1']])
  assert.deepEqual(queue.calls.approvalsForReviews, [['R-1']])
  assert.deepEqual(decisions.calls, [['T-1']])
  assert.deepEqual(integration.calls, [['T-1']])
  assert.equal(bindings.calls.length, 1)
  assert.equal(entry.attemptCount, 1)
  assert.deepEqual(entry.attempt, { attemptId: 'A-1', state: 'running', live: true, startedAt: 100 })
  assert.deepEqual(entry.review, { reviewId: 'R-1', state: 'approved', revision: 2, requestedAt: 200 })
  assert.deepEqual(entry.decision, { decisionId: 'D-1', state: 'pending', revision: 1, deadlineAt: 5_000 })
  assert.deepEqual(entry.integration, { operationId: 'op-int-T-1', state: 'landed', landedHeadSha: '4'.repeat(40) })
  assert.deepEqual(entry.evidence.map(item => item.label), ['diff', 'gate-result', 'gate-result', 'worker-report', 'context-snapshot'])
  assert.equal(entry.evidence[0].kind, 'diff', 'the display class groups the package role')
  assert.equal(entry.evidence[1].kind, 'gate')
  assert.equal(entry.evidence[0].at, 400, 'the package assembly clock is a stored reading')
  assert.equal(entry.sessions.length, 1)
  assert.equal(entry.sessions[0].active, true)
  assert.equal(entry.sessions[0].activeReason, 'live')
  assert.deepEqual(entry.provenance, {
    attempt: 'review-queue',
    review: 'review-queue',
    decision: 'human-decisions',
    integration: 'integration-ledger',
    evidence: 'review-queue',
    sessions: 'instance-bindings',
  })
})

test('C1 (F1): 200 cards cost one call per family per snapshot, each carrying every id', () => {
  const queue = fakeQueue()
  const decisions = fakeDecisions()
  const integration = fakeIntegration()
  const bindings = fakeBindings()
  const tasks = Array.from({ length: contracts.BOARD_FACTS_MAX_TASKS }, (_, index) => task(`T-${index}`))
  const reader = readerOf({ queue, decisions, integration, bindings, liveness: { isLive: () => false } })
  reader.readMany(tasks)
  reader.readMany(tasks)

  assert.equal(contracts.BOARD_FACTS_MAX_TASKS, 200, 'the bound is the attention batch bound')
  // Two snapshots, one batch each — constant per snapshot, not 200 per snapshot.
  for (const [label, calls] of [
    ['attempts', queue.calls.attemptsForTasks],
    ['reviews', queue.calls.latestClaimsForTasks],
    ['decisions', decisions.calls],
    ['integrations', integration.calls],
  ]) {
    assert.equal(calls.length, 2, `${label}: one call per snapshot, never one per card`)
    for (const ids of calls) assert.equal(ids.length, 200, `${label}: the batch carries every bounded id`)
  }
  assert.equal(queue.calls.queueOf.length, 0, 'no per-card review read on a board with no attention cards')
  assert.equal(queue.calls.attemptsOf.length, 0, 'no per-card attempt read')
  assert.equal(bindings.calls.length, 2)
})

test('C1: the batch is bounded at 200 cards and a card past the bound carries no facts', () => {
  const queue = fakeQueue()
  const tasks = Array.from({ length: contracts.BOARD_FACTS_MAX_TASKS + 1 }, (_, index) => task(`T-${index}`))
  const facts = readerOf({ queue }).readMany(tasks)
  assert.equal(facts.size, contracts.BOARD_FACTS_MAX_TASKS, 'only the bounded cards carry facts')
  assert.equal(facts.has('T-200'), false, 'the 201st card carries nothing, it does not fail the read')
  assert.equal(queue.calls.attemptsForTasks[0].length, contracts.BOARD_FACTS_MAX_TASKS, 'the bound also bounds the batch')
})

test('C1 (F2): a family that cannot be read is unavailable, never "read and empty"', () => {
  const queue = fakeQueue()
  const decisions = fakeDecisions({}, { throwAll: true })
  const integration = fakeIntegration({}, { throwAll: true })
  const facts = readerOf({ queue, decisions, integration }).readMany([task('T-1', 'executing')])
  const entry = facts.get('T-1')
  assert.ok(entry !== undefined, 'the card still carries the families that answered')
  assert.equal(entry.attemptCount, 0, 'the readable queue answered: this task genuinely has no attempt')
  assert.equal(Object.hasOwn(entry, 'decision'), false, 'the failed family contributes no field')
  assert.equal(Object.hasOwn(entry, 'integration'), false)
  assert.equal(entry.provenance.decision, 'unavailable', 'the inspector can tell why the row is missing')
  assert.equal(entry.provenance.integration, 'unavailable')
  assert.equal(entry.provenance.attempt, 'review-queue', 'a readable family keeps its source name')
  // The old per-card catch published `attemptCount: 0` with provenance
  // `review-queue` for a queue that threw. The batched read either answers (and
  // the count is true) or throws (and the family is `unavailable`).
  const throwingQueue = {
    attemptsForTasks() {
      throw new Error('queue is closed')
    },
  }
  const unreadable = readerOf({ queue: throwingQueue }).readMany([task('T-2', 'executing')]).get('T-2')
  assert.equal(unreadable.provenance.attempt, 'unavailable')
  assert.equal(Object.hasOwn(unreadable, 'attemptCount'), false, 'no invented zero for an unread queue')
})

test('C1: provenance distinguishes "read and empty" from "could not read"', () => {
  const facts = readerOf({ queue: fakeQueue() }).readMany([task('T-1')])
  const entry = facts.get('T-1')
  assert.equal(Object.hasOwn(entry, 'attempt'), false, 'the task has no attempt')
  assert.equal(entry.attemptCount, 0, 'but the queue was read, so the true count is zero')
  assert.equal(Object.hasOwn(entry, 'review'), false)
  assert.equal(entry.provenance.attempt, 'review-queue', 'and the card says where that came from')
  assert.equal(entry.provenance.review, 'review-queue')
  assert.equal(entry.provenance.sessions, 'unavailable', 'without a binding store the family is unavailable')
})

test('C1 (N1): evidence is unavailable, not "read and empty", when the reviews could not be read', () => {
  // The evidence family derives its review ids from the review family. An empty
  // claims map must never stand in for "the reviews were not read" (the same
  // honesty rule as F2).
  const queue = {
    attemptsForTasks: taskIds => new Map(taskIds.map(id => [id, []])),
    latestClaimsForTasks() {
      throw new Error('claims unreadable')
    },
    evidenceForReviews: () => new Map([['R-1', reviewPackage('R-1', 'T-1')]]),
    approvalsForReviews: () => new Map(),
    queueOf: () => [],
    attemptsOf: () => [],
  }
  const entry = readerOf({ queue }).readMany([task('T-1', 'reviewing')]).get('T-1')
  assert.equal(entry.provenance.review, 'unavailable')
  assert.equal(entry.provenance.evidence, 'unavailable', 'the evidence family cannot claim a read that did not happen')
  assert.equal(Object.hasOwn(entry, 'evidence'), false, 'and it contributes no field')
})

test('C1: the current attempt is the unsettled one and the count counts every attempt', () => {
  const queue = fakeQueue({
    attempts: {
      'T-1': [
        attempt('A-1', 'T-1', { state: 'completed', settledAt: 150 }),
        attempt('A-2', 'T-1', { state: 'running', createdAt: 200 }),
      ],
      'T-2': [attempt('A-3', 'T-2', { state: 'failed', settledAt: 250, createdAt: 200 })],
    },
  })
  const facts = readerOf({ queue }).readMany([task('T-1', 'executing'), task('T-2', 'failed')])
  assert.equal(facts.get('T-1').attemptCount, 2)
  assert.deepEqual(facts.get('T-1').attempt, { attemptId: 'A-2', state: 'running', live: true, startedAt: 200 })
  assert.equal(facts.get('T-2').attemptCount, 1)
  assert.deepEqual(facts.get('T-2').attempt, { attemptId: 'A-3', state: 'failed', live: false, startedAt: 200, settledAt: 250 })
})

test('C1: the latest review is the row the queue last updated, not the first one', () => {
  const queue = fakeQueue({
    claims: {
      'T-1': [
        claim('R-1', 'T-1', { state: 'rejected', updatedAt: 300 }),
        claim('R-2', 'T-1', { state: 'reviewing', updatedAt: 900 }),
      ],
    },
  })
  const facts = readerOf({ queue }).readMany([task('T-1', 'reviewing')])
  assert.equal(facts.get('T-1').review.reviewId, 'R-2')
  assert.equal(facts.get('T-1').review.state, 'reviewing')
  // Review fix N5: "latest" is last-touched, not last-requested. An escalation on
  // an older claim moves its `updatedAt` past a newer review's `requestedAt`; the
  // claim updated last wins even though it was requested first.
  const divergent = fakeQueue({
    claims: {
      'T-2': [
        claim('R-escalated', 'T-2', { state: 'escalated', requestedAt: 100, updatedAt: 900 }),
        claim('R-newer-request', 'T-2', { state: 'reviewing', requestedAt: 300, updatedAt: 300 }),
      ],
    },
  })
  const divergentFacts = readerOf({ queue: divergent }).readMany([task('T-2', 'needs-attention')])
  assert.equal(divergentFacts.get('T-2').review.reviewId, 'R-escalated', 'updatedAt wins over requestedAt')
  assert.equal(divergentFacts.get('T-2').review.requestedAt, 100, 'the chosen row is the earlier request')
})

test('C1: evidence is bounded and carries reference metadata, never a body', () => {
  const gates = Array.from({ length: 8 }, (_, index) => ({ artifactId: `ev-gate-${index}`, hash: 'c'.repeat(64) }))
  const queue = fakeQueue({
    claims: { 'T-1': [claim('R-1', 'T-1')] },
    packages: { 'R-1': reviewPackage('R-1', 'T-1', { gates }) },
    approvals: { 'R-1': { artifactId: 'ev-approval', hash: 'e'.repeat(64) } },
  })
  const entry = readerOf({ queue }).readMany([task('T-1', 'approved')]).get('T-1')
  assert.equal(entry.evidence.length, contracts.BOARD_CARD_EVIDENCE_MAX, 'the card shows a bounded tail of the package')
  assert.deepEqual(entry.evidence.map(item => item.label), ['diff', 'gate-result', 'gate-result', 'gate-result', 'gate-result'])
  for (const item of entry.evidence) {
    assert.equal(Object.hasOwn(item, 'text'), false, 'a body never enters the snapshot')
    assert.equal(item.available, true, 'the append-only package names it')
  }
})

test('C1: an unknown artifact kind degrades to the honest display class, never a known one', () => {
  assert.equal(contracts.evidenceDisplayKindOf('diff'), 'diff')
  assert.equal(contracts.evidenceDisplayKindOf('gate-result'), 'gate')
  assert.equal(contracts.evidenceDisplayKindOf('design-doc'), 'document', 'the additive T09 kinds display honestly')
  assert.equal(contracts.evidenceDisplayKindOf('command-receipt'), 'receipt')
  assert.equal(contracts.evidenceDisplayKindOf('web-citation'), 'citation')
  assert.equal(contracts.evidenceDisplayKindOf('a-kind-from-the-future'), 'other')
  assert.ok(contracts.EVIDENCE_DISPLAY_KINDS.includes('other'))
})

test('C1: a reader without any source still answers provenance and never throws', () => {
  const facts = readerOf({}).readMany([task('T-1'), task('T-2', 'needs-attention')])
  assert.equal(facts.size, 2, 'every bounded card carries provenance')
  for (const id of ['T-1', 'T-2']) {
    const entry = facts.get(id)
    assert.equal(entry.provenance.attempt, 'unavailable')
    assert.equal(entry.provenance.sessions, 'unavailable')
  }
})

test('C1 (F3): per-card isolation still holds where a card-level read remains — the attention trigger', () => {
  // The C1 families are one statement per family, so their failure mode is
  // family-level (tested above). The attention reader still reads per
  // needs-attention card (its T08 contract), and its per-card isolation must hold:
  // one unreadable card loses its trigger, the other keeps it.
  const escalated = id => claim(`R-${id}`, id, {
    state: 'escalated',
    escalation: { taskId: id, reason: 'review-failed', detail: 'a human must decide', requestedAt: 1_000 },
  })
  const queue = {
    attemptsForTasks: taskIds => new Map(taskIds.map(id => [id, []])),
    latestClaimsForTasks: taskIds => new Map(taskIds.map(id => [id, escalated(id)])),
    evidenceForReviews: () => new Map(),
    approvalsForReviews: () => new Map(),
    queueOf(taskId) {
      if (taskId === 'T-bad') throw new Error('this card row is unreadable')
      return [escalated(taskId)]
    },
    attemptsOf: () => [],
  }
  const facts = readerOf({ queue, epoch: () => 3 }).readMany([task('T-bad', 'needs-attention'), task('T-good', 'needs-attention')])
  assert.equal(facts.get('T-bad').attention, undefined, 'the unreadable card loses its trigger')
  assert.equal(facts.get('T-good').attention.reason, 'review-failed', 'the other card keeps its trigger')
})

test('C1 (F4): a needs-attention card past the facts bound keeps its attention fact and capability', () => {
  // Before the fix the whole task list was cut to 200 before the attention read,
  // so a needs-attention card at position 201 silently lost its resolve
  // capability and the operator command disappeared.
  const attentionId = 'T-attention'
  const queue = fakeQueue({
    claims: { [attentionId]: [claim('R-attn', attentionId, {
      state: 'escalated',
      escalation: { taskId: attentionId, reason: 'review-failed', detail: 'a human must decide', requestedAt: 1_000 },
    })] },
  })
  const tasks = [
    ...Array.from({ length: contracts.BOARD_FACTS_MAX_TASKS }, (_, index) => task(`T-${index}`)),
    task(attentionId, 'needs-attention', { revision: 7 }),
  ]
  const facts = readerOf({ queue, epoch: () => 3 }).readMany(tasks)
  const entry = facts.get(attentionId)
  assert.ok(entry !== undefined, 'the card past the fact bound still carries its attention fact')
  assert.equal(entry.attention.reason, 'review-failed')
  assert.equal(entry.capabilities?.resolveAttention?.reasonSource, 'recorded', 'the resolve capability survives')
  assert.equal(entry.provenance, undefined, 'the per-card fact families were not read past the bound, so no provenance is claimed')
  // The attention reader saw the whole list, not the cut one.
  assert.ok(queue.calls.queueOf.includes(attentionId))
})

test('C1: the facts a read returns are frozen and byte-stable across two reads', () => {
  const queue = fakeQueue({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    claims: { 'T-1': [claim('R-1', 'T-1')] },
    packages: { 'R-1': reviewPackage('R-1', 'T-1') },
  })
  const reader = readerOf({
    queue,
    decisions: fakeDecisions({ 'T-1': decision('D-1') }),
    integration: fakeIntegration({ 'T-1': operation('T-1') }),
    bindings: fakeBindings([{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }]),
    liveness: { isLive: () => true },
  })
  const first = reader.readMany([task('T-1', 'executing')]).get('T-1')
  const second = reader.readMany([task('T-1', 'executing')]).get('T-1')
  assert.ok(Object.isFrozen(first))
  assert.deepEqual(second, first, 'the reader reads no clock, so the same rows give the same facts')
})

/** Canonical JSON of a value (sorted keys, `undefined` dropped), as the queue fingerprints packages. */
function canonical(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

/** SHA-256 of the canonical form: the fingerprint the queue verifies evidence packages against. */
function fingerprintOf(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

test('C1: the batched reads work over the real schema, not only over fakes', async () => {
  // Review fix F1 added new SQL (one `IN (…)` statement per family); the fake
  // stores prove the *seam* batches, this proves the statements run against the
  // real DDL and indexes. Review fix N6 extends it from 2 to all five statements:
  // attempts, integration, review claims, evidence packages + approvals, decisions.
  const state = await openState(tempDir())
  try {
    // ---- attempts + latest integration
    state.store.transaction(tx => {
      execution.insertAttempt(tx, attempt('A-1', 'T-1'))
      execution.insertAttempt(tx, attempt('A-2', 'T-2', { fence: 2, createdAt: 200 }))
      execution.insertIntegrationOperation(tx, operation('T-2', { operationId: 'op-old', updatedAt: 100 }))
      execution.insertIntegrationOperation(tx, operation('T-2', { operationId: 'op-new', updatedAt: 900 }))
    })
    const grouped = state.store.transaction(tx => execution.attemptsForTasks(tx, ['T-1', 'T-2', 'T-3']))
    assert.deepEqual(grouped.get('T-1').map(entry => entry.id), ['A-1'])
    assert.deepEqual(grouped.get('T-2').map(entry => entry.id), ['A-2'])
    assert.deepEqual(grouped.get('T-3'), [], 'a task with no attempt has an empty list')
    const latestOperations = state.store.transaction(tx => execution.latestIntegrationOperationsForTasks(tx, ['T-2', 'T-9']))
    assert.equal(latestOperations.get('T-2').operationId, 'op-new', 'the newest updated_at wins per task')
    assert.equal(latestOperations.has('T-9'), false, 'a task with no operation has no entry')

    // ---- latest review claims + evidence packages + approvals
    const applied = state.store.read(reader => reader.get(
      'SELECT version FROM schema_migrations WHERE name = ?', execution.REVIEW_CLAIM_SCHEMA_NAME,
    ))
    assert.ok(applied !== undefined, 'the review-claim schema is applied in this store')
    const queue = execution.createReviewQueue({
      store: state.store,
      graph: memoryGraph([]),
      clock: manualClock(),
      migration: execution.createReviewClaimMigration({ version: Number(applied.version) }),
    })
    const realPackage = reviewPackage('R-real', 'T-C')
    const { fingerprint, ...packageRest } = realPackage
    const storedPackage = { ...packageRest, fingerprint: fingerprintOf(packageRest) }
    const insertClaim = ({ reviewId, taskId, attemptId, requestedAt, updatedAt, evidence, approval }) => {
      state.store.transaction(tx => tx.run(
        `INSERT INTO ${execution.REVIEW_CLAIM_TABLE}
           (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash, state, revision,
            reviewer_id, evidence, verdict, approval, escalation, handoff, requested_at, settled_at, updated_at)
         VALUES (?, ?, ?, 'ws', 'worker', ?, ?, 'approved', 1, NULL, ?, NULL, ?, NULL, NULL, ?, NULL, ?)`,
        reviewId, attemptId, taskId, 'a'.repeat(40), 'b'.repeat(64),
        evidence === undefined ? null : JSON.stringify(evidence),
        approval === undefined ? null : JSON.stringify(approval),
        requestedAt, updatedAt,
      ))
    }
    insertClaim({
      reviewId: 'R-real', taskId: 'T-C', attemptId: 'A-C1', requestedAt: 200, updatedAt: 900,
      evidence: storedPackage, approval: { artifactId: 'ev-approval', hash: 'e'.repeat(64) },
    })
    // N5 over the real SQL: requested later, touched earlier — the touched-last claim wins.
    insertClaim({ reviewId: 'R-newer-request', taskId: 'T-C', attemptId: 'A-C2', requestedAt: 500, updatedAt: 400 })
    const claimsBatch = queue.latestClaimsForTasks(['T-C'])
    assert.equal(claimsBatch.get('T-C').reviewId, 'R-real', 'updated_at wins over requested_at (N5)')
    const singleLatest = queue.queueOf('T-C').reduce(
      (best, entry) => (best === undefined || entry.updatedAt >= best.updatedAt ? entry : best), undefined,
    )
    assert.deepEqual(claimsBatch.get('T-C'), singleLatest, 'parity with the single-task read')
    const packages = queue.evidenceForReviews(['R-real'])
    assert.deepEqual(packages.get('R-real'), queue.evidenceOf('R-real'), 'the batched package equals the single read')
    const approvals = queue.approvalsForReviews(['R-real'])
    assert.deepEqual(approvals.get('R-real'), queue.approvalOf('R-real'))

    // ---- decisions, incl. N2: an unreadable first row is not replaced by an older one
    const decisions = controller.createHumanDecisionStore({ store: state.store, clock: manualClock(), currentEpoch: () => 3 })
    const insertDecision = ({ decisionId, taskId, state: decisionState, revision, createdAt, closedAt, closeOperationId, document }) => {
      state.store.transaction(tx => tx.run(
        `INSERT INTO ${controller.HUMAN_DECISION_TABLE}
           (decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at, closed_at,
            request_operation_id, request_digest, close_operation_id, close_digest, document)
         VALUES (?, 'ws', ?, NULL, 'dependency-upgrade', ?, ?, ?, ?, ?, ?, 'request-digest', ?, ?, ?)`,
        decisionId, taskId, decisionState, revision, 5_000, createdAt, closedAt ?? null,
        `op-${decisionId}`, closeOperationId ?? null,
        closeOperationId === undefined ? null : 'close-digest', JSON.stringify(document),
      ))
    }
    insertDecision({
      decisionId: 'D-ok', taskId: 'T-OK', state: 'pending', revision: 1, createdAt: 100,
      document: { decisionId: 'D-ok', state: 'pending', revision: 1 },
    })
    // The higher-priority row is unreadable (its document names another decision);
    // the older readable row must NOT be published as latest (review fix N2).
    insertDecision({
      decisionId: 'D-bad', taskId: 'T-BAD', state: 'pending', revision: 1, createdAt: 300,
      document: { decisionId: 'SOMEONE-ELSE', state: 'pending', revision: 1 },
    })
    insertDecision({
      decisionId: 'D-bad-old', taskId: 'T-BAD', state: 'answered', revision: 2, createdAt: 100, closedAt: 150,
      closeOperationId: 'op-close-bad', document: { decisionId: 'D-bad-old', state: 'answered', revision: 2 },
    })
    const decisionsBatch = decisions.latestDecisionsForTasks(['T-OK', 'T-BAD', 'T-NONE'])
    assert.equal(decisionsBatch.get('T-OK').decisionId, 'D-ok')
    assert.equal(decisionsBatch.has('T-BAD'), false, 'an unreadable highest-priority row is not replaced by an older one (N2)')
    assert.equal(decisions.latestDecision('T-BAD'), undefined, 'parity with the single-task read')
    assert.deepEqual(decisionsBatch.get('T-OK'), decisions.latestDecision('T-OK'))
    assert.equal(decisionsBatch.has('T-NONE'), false)
  } finally {
    state.close()
  }
})

// ------------------------------------------------- C4 on-demand evidence body

/** One stored artifact, as the artifact store hands it back. */
function artifact({ artifactId, taskId, workspaceId = 'ws', kind = 'diff', text = 'diff --git a b', contentType = 'text/plain' }) {
  const bytes = new TextEncoder().encode(text)
  return {
    ref: { artifactId, hash: 'f'.repeat(64) },
    metadata: {
      schema: 'mywork.artifact/v1',
      artifactId,
      kind,
      workspaceId,
      correlationId: 'c-1',
      contentType,
      size: bytes.byteLength,
      hash: 'f'.repeat(64),
      createdAt: 100,
      ...(taskId === undefined ? {} : { taskId }),
    },
    bytes,
  }
}

/** An artifact store over a map; a missing id is `undefined`, like the real one. */
function fakeArtifacts(entries) {
  return {
    find(artifactId) {
      return entries.get(artifactId)
    },
  }
}

/** One evidence reader over the fake store. */
function evidenceReader(entries, options = {}) {
  return controller.createBoardEvidenceReader({ artifacts: () => fakeArtifacts(entries), ...options })
}

test('C4: an allowed text artifact of the named task and workspace is served on demand', () => {
  const entries = new Map([['ev-1', artifact({ artifactId: 'ev-1', taskId: 'T-1' })]])
  const outcome = evidenceReader(entries).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-1' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.artifactId, 'ev-1')
  assert.equal(outcome.value.taskId, 'T-1')
  assert.equal(outcome.value.workspaceId, 'ws')
  assert.equal(outcome.value.kind, 'diff')
  assert.equal(outcome.value.text, 'diff --git a b')
})

test('C4: an artifact of another task, another workspace or no task is refused and never served', () => {
  const entries = new Map([
    ['ev-foreign', artifact({ artifactId: 'ev-foreign', taskId: 'T-2' })],
    ['ev-other-ws', artifact({ artifactId: 'ev-other-ws', taskId: 'T-1', workspaceId: 'other-ws' })],
    ['ev-global', artifact({ artifactId: 'ev-global', taskId: undefined })],
  ])
  const reader = evidenceReader(entries)
  assert.equal(reader.read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-foreign' }).code, 'forbidden')
  // Review fix F5: the store is shared per DSH home; a task id alone must not
  // reach another workspace's artifact.
  assert.equal(reader.read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-other-ws' }).code, 'forbidden')
  assert.equal(reader.read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-global' }).code, 'forbidden')
})

test('C4: the kind allowlist refuses a kind the board does not read as text', () => {
  const entries = new Map([['ev-shot', artifact({ artifactId: 'ev-shot', taskId: 'T-1', kind: 'screenshot' })]])
  assert.equal(evidenceReader(entries).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-shot' }).code, 'kind-not-allowed')
})

test('C4: the byte bound refuses a body past it', () => {
  const entries = new Map([['ev-big', artifact({ artifactId: 'ev-big', taskId: 'T-1', text: '0123456789' })]])
  assert.equal(evidenceReader(entries, { maxBytes: 4 }).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-big' }).code, 'payload-too-large')
  assert.equal(evidenceReader(entries, { maxBytes: 10 }).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-big' }).ok, true)
})

test('C4: a missing artifact, an absent store and a non-text body are stable refusals', () => {
  assert.equal(evidenceReader(new Map()).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-none' }).code, 'not-found')
  assert.equal(controller.createBoardEvidenceReader({ artifacts: () => undefined }).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-1' }).code, 'unavailable')
  const binary = {
    ...artifact({ artifactId: 'ev-bin', taskId: 'T-1' }),
    bytes: Uint8Array.from([0xff, 0xfe, 0x00]),
  }
  assert.equal(evidenceReader(new Map([['ev-bin', binary]])).read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-bin' }).code, 'not-text')
})

test('C4: a malformed scope is refused before the store is consulted', () => {
  let finds = 0
  const reader = controller.createBoardEvidenceReader({
    artifacts: () => ({
      find() {
        finds += 1
        return undefined
      },
    }),
  })
  for (const request of [
    { workspaceId: '', taskId: 'T-1', artifactId: 'ev-1' },
    { workspaceId: 'ws', taskId: '', artifactId: 'ev-1' },
    { workspaceId: 'ws', taskId: 'T-1', artifactId: '' },
  ]) {
    assert.equal(reader.read(request).code, 'not-found')
  }
  assert.equal(finds, 0, 'a malformed scope never touches the artifact store')
})

test('C4: a store whose read throws is a refusal, not an exception', () => {
  const reader = controller.createBoardEvidenceReader({
    artifacts: () => ({
      find() {
        throw new Error('hash mismatch')
      },
    }),
  })
  assert.equal(reader.read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-1' }).code, 'not-found')
  const throwing = controller.createBoardEvidenceReader({
    artifacts: () => {
      throw new Error('store closed')
    },
  })
  assert.equal(throwing.read({ workspaceId: 'ws', taskId: 'T-1', artifactId: 'ev-1' }).code, 'unavailable')
})

test('T10/T09: published artifacts from artifact_publish surface in card.evidence with and without review packages', () => {
  let batchCalls = 0
  const published = new Map([
    ['T-1', [
      { artifactId: 'pub-design', kind: 'document', label: 'design-doc', at: 500, available: true },
      { artifactId: 'ev-diff', kind: 'diff', label: 'diff', at: 400, available: true },
    ]],
    ['T-2', [
      { artifactId: 'pub-manual', kind: 'receipt', label: 'manual-receipt', at: 600, available: true },
    ]],
  ])
  const pkg = reviewPackage('R-1', 'T-1')
  const reader = controller.createBoardFactsReader({
    queue: () => ({
      attemptsForTasks: () => new Map([['T-1', [attempt('A-1', 'T-1')]]]),
      latestClaimsForTasks: () => new Map([['T-1', claim('R-1', 'T-1')]]),
      evidenceForReviews: () => new Map([['R-1', pkg]]),
      approvalsForReviews: () => new Map(),
    }),
    integration: () => undefined,
    decisions: () => undefined,
    bindings: () => undefined,
    liveness: () => undefined,
    epoch: () => undefined,
    publications: () => ({
      publicationsForTasks(taskIds) {
        batchCalls += 1
        const out = new Map()
        for (const id of taskIds) {
          const items = published.get(id)
          if (items !== undefined) out.set(id, items)
        }
        return out
      },
    }),
  })

  const result = reader.readMany([task('T-1', 'approved'), task('T-2', 'done')])
  assert.equal(batchCalls, 1, 'published evidence is read in one batched query per snapshot')
  const t1Ids = result.get('T-1').evidence.map(item => item.artifactId)
  assert.equal(t1Ids[0], 'pub-design')
  assert.equal(t1Ids.filter(id => id === 'ev-diff').length, 1, 'duplicate artifact ids are collapsed cleanly')
  assert.deepEqual(
    result.get('T-2').evidence.map(item => ({ id: item.artifactId, kind: item.kind, label: item.label })),
    [{ id: 'pub-manual', kind: 'receipt', label: 'manual-receipt' }],
  )
})
