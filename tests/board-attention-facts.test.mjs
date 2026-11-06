/**
 * The board's attention facts (T08-A2, plan 24 §T08:406-408).
 *
 * The reader is the one place a card's trigger and evidence are joined from the
 * three owner stores. What this suite pins: the precedence (integration ledger →
 * review escalation → the single derivation), that every fact comes from the
 * owning store and nowhere else (the dead `board_placement.attention_json` is not
 * a source), that the batch is bounded and a source failure costs one card's fact
 * and never the read, and that the published capability is computed from those
 * facts alone.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts, core, controller } from './lib/attention-fixtures.mjs'

/** A task fixture, `needs-attention` by default. */
function task(id = 'T-1', state = 'needs-attention', revision = 7) {
  return { id, workspaceId: 'W-1', title: `title ${id}`, description: '', state, revision, dependsOn: [] }
}

/** A word-for-word `AttentionRequest`, as the review queue records it. */
function escalation(reason, taskId = 'T-1') {
  return { taskId, reason, detail: 'a human must decide', requestedAt: 1_000 }
}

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

/** An attempt fixture; `settledAt` absent means live. */
function attempt(overrides = {}) {
  return { id: 'A-1', taskId: 'T-1', state: 'leased', revision: 2, ...overrides }
}

/** An integration ledger row fixture (only the fields the reader reads). */
function operation(overrides = {}) {
  return {
    operationId: 'I-1',
    taskId: 'T-1',
    state: 'needs-attention',
    attentionReason: null,
    landedHeadSha: null,
    commitSha: null,
    ...overrides,
  }
}

/** The three owner-store fakes the reader joins. */
function sources({ claims = [], attempts = [], operation: op, latestDecision } = {}) {
  const calls = { claims: [], attempts: [], operation: [], decision: [] }
  const queue = {
    queueOf(taskId) {
      calls.claims.push(taskId)
      return claims
    },
    attemptsOf(taskId) {
      calls.attempts.push(taskId)
      return attempts
    },
  }
  const integration = {
    operationForTask(taskId) {
      calls.operation.push(taskId)
      return op
    },
  }
  const decisions = {
    latestDecision(taskId) {
      calls.decision.push(taskId)
      return latestDecision
    },
  }
  return { queue, integration, decisions, calls }
}

/** A reader over fakes, with the batch bound the test chooses. */
function readerOf(fakes, extra = {}) {
  return controller.createAttentionReader({
    queue: () => fakes.queue,
    integration: () => fakes.integration,
    decisions: () => fakes.decisions,
    ...extra,
  })
}

/** A quiet card: nothing open, nothing running. */
const QUIET = {
  liveAttempts: 0,
  liveReviews: 0,
  openIntegration: false,
  integrationCommitted: false,
  integration: false,
}

test('a card off needs-attention costs no store read and carries the quiet facts', () => {
  const fakes = sources({})
  const reader = readerOf(fakes)
  const read = reader.read(task('T-1', 'ready'))
  assert.deepEqual(read, { facts: QUIET })
  assert.deepEqual(fakes.calls, { claims: [], attempts: [], operation: [], decision: [] })
})

test('an integration ledger escalation is the recorded trigger, and marks the provenance', () => {
  const fakes = sources({
    operation: operation({ attentionReason: 'reconciliation-divergence', state: 'needs-attention' }),
    latestDecision: { decisionId: 'D-1', state: 'pending', revision: 2 },
  })
  const read = readerOf(fakes).read(task())
  assert.deepEqual(read.recorded, { reason: 'reconciliation-divergence', decisionId: 'D-1' })
  assert.equal(read.source, 'recorded')
  assert.equal(read.facts.integration, true)
  assert.deepEqual(read.facts.decision, { decisionId: 'D-1', state: 'pending', revision: 2 })
})

test('a review escalation is the recorded trigger, with the review the trigger names', () => {
  const escalated = claim({ state: 'escalated', escalation: escalation('review-failed') })
  const read = readerOf(sources({ claims: [escalated] })).read(task())
  assert.deepEqual(read.recorded, { reason: 'review-failed' })
  assert.equal(read.source, 'recorded')
  assert.equal(read.facts.integration, false)
  assert.deepEqual(read.facts.review, { reviewId: 'R-1', state: 'escalated', revision: 3 })
  assert.equal(read.facts.liveReviews, 0)
})

test('the loop-limit escalation is read from the rejected claim that recorded it', () => {
  // The retry-budget escalation writes its request on the claim the loop limit
  // rejected; a reader that only looked at `escalated` claims would lose it.
  const rejected = claim({ state: 'rejected', escalation: escalation('retry-budget-exhausted') })
  const read = readerOf(sources({ claims: [rejected] })).read(task())
  assert.deepEqual(read.recorded, { reason: 'retry-budget-exhausted' })
  assert.equal(read.source, 'recorded')
})

test('the latest recorded escalation wins, so an older one cannot photograph a newer state', () => {
  const older = claim({ reviewId: 'R-1', state: 'rejected', revision: 2, escalation: escalation('retry-budget-exhausted') })
  const newer = claim({ reviewId: 'R-2', state: 'escalated', revision: 4, escalation: escalation('review-escalated') })
  const read = readerOf(sources({ claims: [older, newer] })).read(task())
  assert.deepEqual(read.recorded, { reason: 'review-escalated' })
  assert.deepEqual(read.facts.review, { reviewId: 'R-2', state: 'escalated', revision: 4 })
})

test('an expired decision is derived as the gate-deadline trigger, and nothing else is invented', () => {
  const derived = readerOf(sources({
    latestDecision: { decisionId: 'D-2', state: 'expired', revision: 3 },
  })).read(task())
  assert.deepEqual(derived.recorded, { reason: 'human-gate-deadline-exceeded', decisionId: 'D-2' })
  assert.equal(derived.source, 'derived')

  const nothing = readerOf(sources({ latestDecision: { decisionId: 'D-3', state: 'answered', revision: 2 } })).read(task())
  assert.equal(nothing.recorded, undefined)
  assert.equal(nothing.source, undefined)
  assert.equal(nothing.facts.integration, false)
})

test('the evidence facts count live attempts and reviews, and read the integration state and commit', () => {
  const read = readerOf(sources({
    claims: [claim({ state: 'queued' }), claim({ reviewId: 'R-2', state: 'reviewing' }), claim({ reviewId: 'R-3', state: 'approved' })],
    attempts: [attempt({ settledAt: undefined }), attempt({ id: 'A-2', settledAt: 5_000 })],
    operation: operation({ state: 'landing', commitSha: 'abc123' }),
  })).read(task())
  assert.equal(read.facts.liveAttempts, 1)
  assert.equal(read.facts.liveReviews, 2)
  assert.equal(read.facts.openIntegration, true)
  assert.equal(read.facts.integrationCommitted, true)
})

test('a terminal integration row is not open, and one without a landing or commit is not committed', () => {
  for (const state of ['done', 'cancelled', 'needs-attention']) {
    const read = readerOf(sources({ operation: operation({ state }) })).read(task())
    assert.equal(read.facts.openIntegration, false, state)
    assert.equal(read.facts.integrationCommitted, false, state)
  }
  for (const field of ['landedHeadSha', 'commitSha']) {
    const read = readerOf(sources({ operation: operation({ state: 'needs-attention', [field]: 'sha' }) })).read(task())
    assert.equal(read.facts.integrationCommitted, true, field)
  }
})

test('a store that answers undefined is a card with no trigger, not an error', () => {
  const reader = controller.createAttentionReader({
    queue: () => undefined,
    integration: () => undefined,
    decisions: () => undefined,
  })
  const read = reader.read(task())
  assert.equal(read.recorded, undefined)
  assert.deepEqual(read.facts, QUIET)
})

test('a batch reads only needs-attention cards, respects the bound, and one failing card costs only its own fact', () => {
  const fakes = {
    calls: [],
    queue: {
      queueOf(taskId) {
        if (taskId === 'T-2') throw new Error('unreadable')
        return []
      },
      attemptsOf() {
        return []
      },
    },
    integration: { operationForTask: () => undefined },
    decisions: { latestDecision: () => undefined },
  }
  const reader = readerOf(fakes, { maxTasks: 2 })
  const reads = reader.readMany([
    task('T-1'),
    task('T-2'),
    task('T-3'),
    task('T-4', 'ready'),
    task('T-5'),
  ])
  assert.deepEqual([...reads.keys()], ['T-1', 'T-3'])
  assert.deepEqual(reads.get('T-1'), { facts: QUIET })
})

test('a batch that reads fewer cards than its bound reads them all', () => {
  const reader = readerOf(sources({}))
  const reads = reader.readMany([task('T-1'), task('T-2')])
  assert.deepEqual([...reads.keys()], ['T-1', 'T-2'])
})

test('attentionFactsOf publishes the trigger and the capability per card, and nothing for other cards', () => {
  const fakes = sources({
    operation: operation({ attentionReason: 'reconciliation-divergence' }),
  })
  const reader = readerOf(fakes)
  const attentionFacts = controller.attentionFactsOf(reader, () => 3)
  const facts = attentionFacts([task('T-1'), task('T-2', 'ready')])
  assert.deepEqual([...facts.keys()], ['T-1'])
  const entry = facts.get('T-1')
  assert.deepEqual(entry.attention, { reason: 'reconciliation-divergence' })
  assert.equal(entry.capabilities.resolveAttention.reason, 'reconciliation-divergence')
  assert.equal(entry.capabilities.resolveAttention.reasonSource, 'recorded')
  assert.equal(entry.capabilities.resolveAttention.expectedRevision, 7)
  assert.equal(entry.capabilities.resolveAttention.controllerEpoch, 3)
  // Integration provenance: the overlay removes retry before the capability is published.
  assert.deepEqual(entry.capabilities.resolveAttention.actions.map(action => action.action), ['abandon'])
  // The capability is the same one the pure layer computes from those facts.
  const read = reader.read(task())
  assert.deepEqual(
    entry.capabilities.resolveAttention,
    core.attentionCapability({ task: task(), ...(read.recorded === undefined ? {} : { recorded: read.recorded }), facts: read.facts, epoch: 3 }),
  )
})

test('a controller holding no lease publishes the trigger but no capability', () => {
  const reader = readerOf(sources({
    operation: operation({ attentionReason: 'attempt-stalled' }),
  }))
  const facts = controller.attentionFactsOf(reader, () => undefined)([task()])
  const entry = facts.get('T-1')
  assert.deepEqual(entry.attention, { reason: 'attempt-stalled' })
  assert.equal(entry.capabilities, undefined)
})

test('an unrecorded card publishes no trigger and the cancel-only capability', () => {
  const reader = readerOf(sources({}))
  const entry = controller.attentionFactsOf(reader, () => 3)([task()]).get('T-1')
  assert.equal(entry.attention, undefined)
  assert.equal(entry.capabilities.resolveAttention.reasonSource, 'unrecorded')
  assert.deepEqual(entry.capabilities.resolveAttention.actions.map(action => action.action), ['abandon'])
  assert.deepEqual([...entry.capabilities.resolveAttention.missing], ['durable-reason'])
})

test('the published capability is a function of the reader’s facts alone: no other source can produce a trigger', () => {
  // The seam has no store, no placement and no clock: a fourth source cannot be
  // read here, which is exactly what the acceptance's mutation checks.
  const fakes = sources({})
  const reader = readerOf(fakes)
  const read = reader.read(task())
  const capability = core.attentionCapability({ task: task(), facts: read.facts, epoch: 3 })
  assert.equal(capability.reason, undefined)
  assert.deepEqual(capability.actions.map(action => action.action), ['abandon'])
})

test('the reader is data, not policy: every closed reason a durable row names is read back unchanged', () => {
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) {
    const byLedger = readerOf(sources({ operation: operation({ attentionReason: reason }) })).read(task())
    assert.deepEqual(byLedger.recorded, { reason })
    assert.equal(byLedger.source, 'recorded')
    const byReview = readerOf(sources({ claims: [claim({ escalation: escalation(reason) })] })).read(task())
    assert.deepEqual(byReview.recorded, { reason })
  }
  // With no durable trigger at all, the card is honestly unrecorded; the nine
  // reasons this build does not record must show that, not guess a reason.
  const unrecorded = readerOf(sources({})).read(task())
  assert.equal(unrecorded.recorded, undefined)
  assert.equal(unrecorded.source, undefined)
  assert.equal(unrecorded.facts.integration, false)
})

test('the production facts seam is bounded: at most ATTENTION_FACTS_MAX_TASKS cards are read and published', () => {
  assert.equal(contracts.ATTENTION_FACTS_MAX_TASKS, 200)
  const calls = { claims: 0, attempts: 0 }
  const reader = controller.createAttentionReader({
    queue: () => ({
      queueOf() {
        calls.claims += 1
        return []
      },
      attemptsOf() {
        calls.attempts += 1
        return []
      },
    }),
    integration: () => ({ operationForTask: () => undefined }),
    decisions: () => ({ latestDecision: () => undefined }),
  })
  const tasks = Array.from({ length: 250 }, (_, index) => task(`T-${String(index).padStart(3, '0')}`))
  const facts = controller.attentionFactsOf(reader, () => 3)(tasks)
  // The seam — the one wired into the board read — applies the design bound
  // itself: 200 cards are read and given a capability, the rest carry no fact.
  assert.equal(calls.claims, 200)
  assert.equal(calls.attempts, 200)
  assert.equal(facts.size, 200)
  assert.deepEqual([...facts.keys()].slice(0, 3), ['T-000', 'T-001', 'T-002'])
  assert.equal(facts.has('T-199'), true)
  assert.equal(facts.has('T-200'), false)
  assert.equal(facts.has('T-249'), false)
  // The overflow degrades honestly: no fact, no capability, and no throw — the
  // snapshot still reads for those cards (they keep their lane and state chip).
  assert.equal(facts.get('T-000').capabilities.resolveAttention.reasonSource, 'unrecorded')
})

test('the production facts seam counts only needs-attention cards against the bound', () => {
  const reader = controller.createAttentionReader({
    queue: () => ({ queueOf: () => [], attemptsOf: () => [] }),
    integration: () => ({ operationForTask: () => undefined }),
    decisions: () => ({ latestDecision: () => undefined }),
  })
  // 250 ready cards mixed around 5 attention cards: the bound is about attention
  // cards, so every attention card is read.
  const tasks = []
  for (let index = 0; index < 250; index += 1) {
    tasks.push(task(`T-ready-${String(index)}`, 'ready'))
    if (index < 5) tasks.push(task(`T-attention-${String(index)}`))
  }
  const facts = controller.attentionFactsOf(reader, () => 3)(tasks)
  assert.equal(facts.size, 5)
  assert.equal([...facts.keys()].every(id => id.startsWith('T-attention-')), true)
})
