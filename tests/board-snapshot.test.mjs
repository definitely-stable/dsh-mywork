/**
 * Board snapshot projection (B-11, B-13).
 *
 * The projection is a pure function whose only writer of `boardRevision` is the
 * function itself. What this suite pins down is the rule that makes the live
 * board cheap: a read never moves a revision, a change moves exactly the zone
 * it touched, and nothing ever moves backwards.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts, core } from './lib/fixtures.mjs'

const TASK_ZONES = contracts.BOARD_ZONES.filter(zone => zone !== 'ideas')

/** A task fixture; defaults are a plain ready task. */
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

/** Project with a fixed clock and epoch. */
function project(tasks, rest = {}) {
  return core.projectBoardSnapshot({ viewId: 'default', tasks, at: 1000, epoch: 'e1', ...rest })
}

const zoneOf = (snapshot, zone) => snapshot.zones.find(entry => entry.zone === zone)

test('all 16 states land in their zones, every task zone is present in reading order, ideas is absent', () => {
  const tasks = contracts.TASK_STATES.map((state, index) => task(`T-${String(index).padStart(2, '0')}`, state))
  const { snapshot } = project(tasks)
  assert.deepEqual(snapshot.zones.map(entry => entry.zone), TASK_ZONES)
  assert.equal(snapshot.zones.some(entry => entry.zone === 'ideas'), false)
  let cards = 0
  for (const entry of snapshot.zones) {
    for (const card of entry.cards) {
      cards += 1
      assert.equal(card.zone, entry.zone)
      assert.equal(card.zone, contracts.ZONE_BY_STATE[card.exactState], `${card.exactState} -> ${card.zone}`)
    }
  }
  assert.equal(cards, 16)
  assert.equal(snapshot.panelState, 'ready')
})

test('an empty graph gives every task zone empty and the panel empty, with revisions starting at 1', () => {
  const { snapshot } = project([])
  assert.equal(snapshot.panelState, 'empty')
  assert.equal(snapshot.boardRevision, 1)
  assert.equal(snapshot.cursor, 'e1.1')
  assert.deepEqual(snapshot.zones.map(entry => entry.zone), TASK_ZONES)
  for (const entry of snapshot.zones) {
    assert.equal(entry.cards.length, 0)
    assert.equal(entry.columnRevision, 1)
  }
  assert.equal(snapshot.generatedAt, 1000)
})

test('order inside a zone is most urgent first, no priority last, then task id, and is total', () => {
  const tasks = [
    task('T-d', 'ready'),
    task('T-c', 'ready', { priority: 1 }),
    task('T-b', 'ready', { priority: 4 }),
    task('T-a', 'ready', { priority: 4 }),
    task('T-0', 'ready'),
  ]
  const { snapshot } = project(tasks)
  const cards = zoneOf(snapshot, 'ready').cards
  assert.deepEqual(cards.map(card => card.taskId), ['T-a', 'T-b', 'T-c', 'T-0', 'T-d'])
  // Keys are strictly increasing strings, so the order is total and survives a re-render.
  const keys = cards.map(card => card.order)
  assert.deepEqual([...keys].sort(), keys)
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(keys.every(key => core.isOrderKey(key)))
  // Input order does not matter.
  const shuffled = project([...tasks].reverse()).snapshot
  assert.deepEqual(zoneOf(shuffled, 'ready').cards, cards)
})

test('cards carry the display facts and omit the absent ones', () => {
  const facts = new Map([
    ['T-1', { attemptCount: 2 }],
    ['T-2', { attention: { reason: 'budget-exhausted', originState: 'executing' } }],
    ['T-3', { attention: { reason: 'budget-exhausted' } }],
  ])
  const { snapshot } = project(
    [
      task('T-1', 'executing', {
        priority: 3,
        roleRequirement: 'dev',
        assignee: 'ana',
        activeAttemptId: 'A-1',
        epicId: 'E-1',
        dependsOn: ['T-0'],
      }),
      task('T-2', 'needs-attention'),
      // The attention fact is ignored outside needs-attention (contract: absent elsewhere).
      task('T-3', 'ready', { completedAt: 5 }),
    ],
    { facts },
  )
  const one = zoneOf(snapshot, 'in-progress').cards[0]
  assert.equal(one.title, 'title T-1')
  assert.equal(one.priority, 3)
  assert.equal(one.roleId, 'dev')
  assert.equal(one.assignee, 'ana')
  assert.equal(one.activeAttemptId, 'A-1')
  assert.equal(one.attemptCount, 2)
  assert.deepEqual(one.dependsOn, ['T-0'])
  assert.equal(one.epicId, 'E-1')
  assert.equal(one.viewId, 'default')
  assert.equal(Object.hasOwn(one, 'attention'), false)
  assert.equal(Object.hasOwn(one, 'pinned'), false)
  const two = zoneOf(snapshot, 'blocked').cards[0]
  assert.deepEqual(two.attention, { reason: 'budget-exhausted', originState: 'executing' })
  for (const key of ['priority', 'roleId', 'assignee', 'activeAttemptId', 'attemptCount', 'epicId']) {
    assert.equal(Object.hasOwn(two, key), false, `absent ${key} stays absent`)
  }
  const three = zoneOf(snapshot, 'ready').cards[0]
  assert.equal(Object.hasOwn(three, 'attention'), false)
  assert.equal(three.completedAt, 5)
})

test('the same input gives the same revisions, cursor and snapshot (a read never moves them)', () => {
  const tasks = [task('T-1', 'ready'), task('T-2', 'done'), task('T-3', 'failed')]
  const first = project(tasks)
  const again = project(tasks, { previous: first.state })
  const third = project(tasks, { previous: again.state, at: 9999 })
  assert.equal(again.snapshot.boardRevision, first.snapshot.boardRevision)
  assert.equal(third.snapshot.boardRevision, first.snapshot.boardRevision)
  assert.equal(third.snapshot.cursor, first.snapshot.cursor)
  assert.deepEqual(
    third.snapshot.zones.map(entry => entry.columnRevision),
    first.snapshot.zones.map(entry => entry.columnRevision),
  )
  // Only the clock reading differs.
  assert.deepEqual({ ...again.snapshot, generatedAt: 0 }, { ...first.snapshot, generatedAt: 0 })
  assert.equal(third.snapshot.generatedAt, 9999)
  // And a fresh projection without memory is reproducible byte for byte.
  assert.equal(JSON.stringify(project(tasks).snapshot), JSON.stringify(first.snapshot))
})

test('a change in one zone bumps that zone and the board only', () => {
  const base = [task('T-1', 'ready'), task('T-2', 'done'), task('T-3', 'failed')]
  const first = project(base)
  const second = project([task('T-1', 'ready', { title: 'renamed' }), base[1], base[2]], { previous: first.state })
  assert.equal(second.snapshot.boardRevision, first.snapshot.boardRevision + 1)
  for (const entry of second.snapshot.zones) {
    const before = zoneOf(first.snapshot, entry.zone).columnRevision
    assert.equal(entry.columnRevision, entry.zone === 'ready' ? before + 1 : before, entry.zone)
  }
  // Every card carries the revisions of the snapshot it came from.
  for (const entry of second.snapshot.zones) {
    for (const card of entry.cards) {
      assert.equal(card.columnRevision, entry.columnRevision)
      assert.equal(card.boardRevision, second.snapshot.boardRevision)
    }
  }
  // Moving a task between zones bumps exactly its source and its target.
  const third = project([task('T-1', 'executing', { title: 'renamed' }), base[1], base[2]], { previous: second.state })
  const bumped = third.snapshot.zones
    .filter(entry => entry.columnRevision !== zoneOf(second.snapshot, entry.zone).columnRevision)
    .map(entry => entry.zone)
  assert.deepEqual(bumped, ['ready', 'in-progress'])
  assert.equal(third.snapshot.boardRevision, second.snapshot.boardRevision + 1)
})

test('every displayed fact is part of the zone fingerprint', () => {
  const base = task('T-1', 'executing', { priority: 1 })
  const first = project([base])
  const variants = [
    { change: task('T-1', 'executing', { priority: 2 }) },
    { change: task('T-1', 'executing', { priority: 1, assignee: 'ana' }) },
    { change: task('T-1', 'executing', { priority: 1, dependsOn: ['T-0'] }) },
    { change: base, opts: { facts: new Map([['T-1', { attemptCount: 3 }]]) } },
  ]
  for (const { change, opts } of variants) {
    const next = project([change], { previous: first.state, ...(opts ?? {}) })
    assert.equal(next.snapshot.boardRevision, first.snapshot.boardRevision + 1)
    assert.equal(zoneOf(next.snapshot, 'in-progress').columnRevision, 2)
  }
  // The task's own revision counter is not a displayed fact.
  const quiet = project([task('T-1', 'executing', { priority: 1, revision: 9 })], { previous: first.state })
  assert.equal(quiet.snapshot.boardRevision, first.snapshot.boardRevision)
})

test('revisions are monotonic over five changes and the cursor follows the board revision', () => {
  let previous
  const boardRevisions = []
  const cursors = []
  const columnRevisions = []
  const sequence = [
    [],
    [task('T-1', 'ready')],
    [task('T-1', 'executing')],
    [task('T-1', 'executing'), task('T-2', 'ready')],
    [task('T-1', 'done'), task('T-2', 'ready')],
    [task('T-2', 'ready')],
  ]
  for (const tasks of sequence) {
    const result = project(tasks, { ...(previous === undefined ? {} : { previous }) })
    previous = result.state
    boardRevisions.push(result.snapshot.boardRevision)
    cursors.push(result.snapshot.cursor)
    columnRevisions.push(Object.fromEntries(result.snapshot.zones.map(entry => [entry.zone, entry.columnRevision])))
  }
  assert.deepEqual(boardRevisions, [1, 2, 3, 4, 5, 6])
  assert.deepEqual(cursors, ['e1.1', 'e1.2', 'e1.3', 'e1.4', 'e1.5', 'e1.6'])
  assert.equal(new Set(cursors).size, cursors.length)
  for (let index = 1; index < columnRevisions.length; index += 1) {
    for (const zone of TASK_ZONES) {
      assert.ok(columnRevisions[index][zone] >= columnRevisions[index - 1][zone], `${zone} never goes backwards`)
    }
  }
})

test('a different epoch changes the cursor and nothing else', () => {
  const tasks = [task('T-1')]
  const a = project(tasks, { epoch: 'a' }).snapshot
  const b = project(tasks, { epoch: 'b' }).snapshot
  assert.notEqual(a.cursor, b.cursor)
  assert.equal(a.boardRevision, b.boardRevision)
})

test('a duplicated task id is refused with a typed error', () => {
  assert.throws(
    () => project([task('T-1', 'ready'), task('T-1', 'done')]),
    error => core.isMyWorkError(error) && error.code === 'TASK_CONFLICT' && error.details.taskId === 'T-1',
  )
  assert.throws(
    () => project([task('T-1', 'ready'), task('T-1', 'ready')]),
    error => core.isMyWorkError(error) && error.code === 'TASK_CONFLICT',
  )
})

test('degradation is part of the envelope: it bumps the board once and not the zones', () => {
  const tasks = [task('T-1', 'ready')]
  const first = project(tasks)
  const degraded = {
    reason: 'adapter-unavailable',
    detail: 'task graph read failed',
    snapshotAt: 1000,
    staleZones: TASK_ZONES,
  }
  const second = project(tasks, { previous: first.state, degraded, at: 2000 })
  assert.equal(second.snapshot.panelState, 'degraded')
  assert.deepEqual(second.snapshot.degraded, degraded)
  assert.equal(second.snapshot.boardRevision, first.snapshot.boardRevision + 1)
  assert.deepEqual(
    second.snapshot.zones.map(entry => entry.columnRevision),
    first.snapshot.zones.map(entry => entry.columnRevision),
  )
  // Still failing, same facts: no further movement.
  const third = project(tasks, { previous: second.state, degraded, at: 3000 })
  assert.equal(third.snapshot.boardRevision, second.snapshot.boardRevision)
  // Degraded with zero tasks is degraded, never empty.
  assert.equal(project([], { degraded }).snapshot.panelState, 'degraded')
  // Recovery returns to ready and moves the board again.
  const healed = project(tasks, { previous: third.state })
  assert.equal(healed.snapshot.panelState, 'ready')
  assert.equal(healed.snapshot.boardRevision, third.snapshot.boardRevision + 1)
  assert.equal(Object.hasOwn(healed.snapshot, 'degraded'), false)
  // A partial read is degraded too.
  assert.equal(
    project(tasks, { degraded: { ...degraded, reason: 'partial-read' } }).snapshot.panelState,
    'degraded',
  )
})

test('an unregistered graph has no zones and is unavailable; reconnecting continues the counters', () => {
  const tasks = [task('T-1', 'ready')]
  const first = project(tasks)
  const gone = project([], { previous: first.state, registered: false })
  assert.equal(gone.snapshot.panelState, 'unavailable')
  assert.deepEqual(gone.snapshot.zones, [])
  assert.equal(gone.snapshot.boardRevision, first.snapshot.boardRevision + 1)
  const back = project(tasks, { previous: gone.state })
  assert.equal(back.snapshot.panelState, 'ready')
  assert.equal(back.snapshot.boardRevision, gone.snapshot.boardRevision + 1)
  // The ready zone has the same content as before the outage, so its revision resumed rather than restarted.
  assert.equal(zoneOf(back.snapshot, 'ready').columnRevision, zoneOf(first.snapshot, 'ready').columnRevision)
})

test('recovery and pause banners are carried into the panel state', () => {
  const tasks = [task('T-1')]
  assert.equal(project(tasks, { recovery: true }).snapshot.panelState, 'recovery')
  assert.equal(project(tasks, { paused: true }).snapshot.panelState, 'paused')
})

test('the result is frozen', () => {
  const { snapshot, state } = project([task('T-1')])
  assert.ok(Object.isFrozen(snapshot))
  assert.ok(Object.isFrozen(snapshot.zones))
  assert.ok(Object.isFrozen(snapshot.zones[0]))
  assert.ok(Object.isFrozen(state))
  assert.ok(Object.isFrozen(zoneOf(snapshot, 'ready').cards[0]))
})

/** A capability fixture, the way the controller publishes one. */
const CAPABILITY = Object.freeze({
  reason: 'attempt-stalled',
  reasonSource: 'recorded',
  expectedRevision: 1,
  controllerEpoch: 3,
  actions: Object.freeze([Object.freeze({ action: 'retry', target: 'ready', noteRequired: false })]),
  missing: Object.freeze([]),
})

test('T08-A2: an attention card carries its published capability, and a change of evidence moves the zone', () => {
  const zone = contracts.ZONE_BY_STATE['needs-attention']
  const tasks = [task('T-1', 'needs-attention')]
  const attentionFact = { attention: Object.freeze({ reason: 'attempt-stalled' }) }
  const first = project(tasks, { facts: new Map([['T-1', attentionFact]]) })
  const before = zoneOf(first.snapshot, zone).cards[0]
  assert.deepEqual(before.attention, attentionFact.attention)
  assert.equal(before.capabilities, undefined)

  const second = project(tasks, {
    previous: first.state,
    facts: new Map([['T-1', { ...attentionFact, capabilities: Object.freeze({ resolveAttention: CAPABILITY }) }]]),
  })
  const after = zoneOf(second.snapshot, zone).cards[0]
  assert.deepEqual(after.capabilities, { resolveAttention: CAPABILITY })
  // The affordances changed, so the card's zone (and the board) moved with them.
  assert.equal(second.snapshot.boardRevision, first.snapshot.boardRevision + 1)
  assert.equal(zoneOf(second.snapshot, zone).columnRevision, zoneOf(first.snapshot, zone).columnRevision + 1)

  // The same input again moves nothing: capabilities are part of the fingerprint,
  // not a per-read timestamp.
  const third = project(tasks, {
    previous: second.state,
    facts: new Map([['T-1', { ...attentionFact, capabilities: Object.freeze({ resolveAttention: CAPABILITY }) }]]),
  })
  assert.equal(third.snapshot.boardRevision, second.snapshot.boardRevision)
})

test('T08-A2: attention and capabilities are dropped on a card that is not in needs-attention', () => {
  const facts = new Map([['T-1', {
    attention: Object.freeze({ reason: 'attempt-stalled' }),
    capabilities: Object.freeze({ resolveAttention: CAPABILITY }),
  }]])
  for (const state of ['ready', 'executing', 'done', 'cancelled']) {
    const card = zoneOf(project([task('T-1', state)], { facts }).snapshot, contracts.ZONE_BY_STATE[state]).cards[0]
    assert.equal(card.attention, undefined, state)
    assert.equal(card.capabilities, undefined, state)
  }
})

test('T08-A2: the command surface joins the envelope, is byte-stable, and its appearance moves the board once', () => {
  const tasks = [task('T-1', 'ready')]
  const bare = project(tasks)
  assert.equal(Object.hasOwn(bare.snapshot, 'commands'), false)
  const withCommands = project(tasks, {
    previous: bare.state,
    commands: Object.freeze(['task.resolve-attention']),
  })
  assert.deepEqual(withCommands.snapshot.commands, ['task.resolve-attention'])
  assert.equal(withCommands.snapshot.boardRevision, bare.snapshot.boardRevision + 1)
  const again = project(tasks, { previous: withCommands.state, commands: Object.freeze(['task.resolve-attention']) })
  assert.equal(again.snapshot.boardRevision, withCommands.snapshot.boardRevision)
  // Losing the operator moves the board again: a client holding the old cursor
  // must refetch to learn it may no longer write.
  const cleared = project(tasks, { previous: again.state })
  assert.equal(Object.hasOwn(cleared.snapshot, 'commands'), false)
  assert.equal(cleared.snapshot.boardRevision, again.snapshot.boardRevision + 1)
})

test('T08-A2: the command surface moves the envelope without moving any zone', () => {
  const tasks = [task('T-1', 'ready')]
  const first = project(tasks)
  const second = project(tasks, { previous: first.state, commands: Object.freeze(['task.resolve-attention']) })
  assert.deepEqual(
    second.snapshot.zones.map(entry => entry.columnRevision),
    first.snapshot.zones.map(entry => entry.columnRevision),
  )
})

// ------------------------------------------------------ T10 authoritative facts

/** The facts a batched read hands the projector (T10): display facts in any state. */
const FULL_FACTS = Object.freeze({
  attemptCount: 2,
  attempt: Object.freeze({ attemptId: 'A-2', state: 'running', live: true, startedAt: 100 }),
  review: Object.freeze({ reviewId: 'R-1', state: 'rejected', revision: 3, requestedAt: 200, settledAt: 300 }),
  decision: Object.freeze({ decisionId: 'D-1', state: 'pending', revision: 1, deadlineAt: 5_000 }),
  integration: Object.freeze({ operationId: 'op-1', state: 'landed', landedHeadSha: 'a'.repeat(40) }),
  evidence: Object.freeze([Object.freeze({ artifactId: 'ev-1', kind: 'diff', label: 'diff', at: 400, available: true })]),
  sessions: Object.freeze([Object.freeze({
    sessionId: 'S-1', attemptId: 'A-2', active: true, activeReason: 'live', startedAt: 50,
  })]),
  provenance: Object.freeze({
    attempt: 'review-queue',
    review: 'review-queue',
    decision: 'human-decisions',
    integration: 'integration-ledger',
    evidence: 'review-queue',
    sessions: 'instance-bindings',
  }),
})

test('T10: the batched facts reach the card in any state and keep the contract field names', () => {
  for (const state of ['ready', 'executing', 'reviewing', 'done', 'needs-attention']) {
    const card = zoneOf(project([task('T-1', state)], { facts: new Map([['T-1', FULL_FACTS]]) }).snapshot, contracts.ZONE_BY_STATE[state]).cards[0]
    assert.deepEqual(card.attempt, FULL_FACTS.attempt, state)
    assert.deepEqual(card.review, FULL_FACTS.review, state)
    assert.deepEqual(card.decision, FULL_FACTS.decision, state)
    assert.deepEqual(card.integration, FULL_FACTS.integration, state)
    assert.deepEqual(card.evidence, FULL_FACTS.evidence, state)
    assert.deepEqual(card.sessions, FULL_FACTS.sessions, state)
    assert.deepEqual(card.provenance, FULL_FACTS.provenance, state)
    assert.equal(card.attemptCount, 2, state)
    // T10 review fix F5: the workspace travels with the card, from the task
    // (a stored fact), so the on-demand evidence read can be scoped to it.
    assert.equal(card.workspaceId, 'ws', state)
  }
})

test('T10: a card without a fact family omits its field, exactly as the contract says', () => {
  const facts = new Map([['T-1', { provenance: Object.freeze({ attempt: 'unavailable', sessions: 'unavailable' }) }]])
  const card = zoneOf(project([task('T-1', 'ready')], { facts }).snapshot, 'ready').cards[0]
  for (const key of ['attempt', 'review', 'decision', 'integration', 'evidence', 'sessions', 'attemptCount']) {
    assert.equal(Object.hasOwn(card, key), false, `absent ${key} stays absent`)
  }
  assert.deepEqual(card.provenance, { attempt: 'unavailable', sessions: 'unavailable' })
})

test('T10: a snapshot over stored facts is clock-free and byte-identical across read clocks', () => {
  const facts = new Map([['T-1', FULL_FACTS]])
  const first = project([task('T-1', 'executing')], { facts })
  const second = project([task('T-1', 'executing')], { facts, at: 9_999 })
  // Only the projection's own clock reading differs: every fact timestamp is a
  // stored reading the projector copied, so the revision does not move.
  assert.deepEqual({ ...second.snapshot, generatedAt: 0 }, { ...first.snapshot, generatedAt: 0 })
  assert.equal(second.snapshot.boardRevision, first.snapshot.boardRevision)
  assert.equal(JSON.stringify(project([task('T-1', 'executing')], { facts }).snapshot), JSON.stringify(first.snapshot))
})

test('T10: a change of one fact family moves the card zone once, and the same facts move nothing', () => {
  const tasks = [task('T-1', 'executing')]
  const first = project(tasks, { facts: new Map([['T-1', FULL_FACTS]]) })
  const changed = project(tasks, {
    previous: first.state,
    facts: new Map([['T-1', { ...FULL_FACTS, attemptCount: 3 }]]),
  })
  assert.equal(changed.snapshot.boardRevision, first.snapshot.boardRevision + 1)
  assert.equal(zoneOf(changed.snapshot, 'in-progress').columnRevision, zoneOf(first.snapshot, 'in-progress').columnRevision + 1)
  const again = project(tasks, { previous: changed.state, facts: new Map([['T-1', { ...FULL_FACTS, attemptCount: 3 }]]) })
  assert.equal(again.snapshot.boardRevision, changed.snapshot.boardRevision, 'facts are part of the fingerprint, not a per-read timestamp')
})
