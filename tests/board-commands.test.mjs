/**
 * The board's command service (B-14): compare-and-set on the zone revision,
 * idempotency by `operationId`, the graph moved before the placement, per-move
 * outcomes for a batch, and no move on a board that is not current.
 *
 * Real store, real migrations, real resolver; the task graph is an in-memory
 * one whose transitions run the domain's own state machine.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts } from './lib/fixtures.mjs'
import { boardOver, controller, dropOf, manualClock, memoryGraph, openState, task, tempDir, zoneIds } from './lib/board-state.mjs'

/** A fresh board over a fresh database. */
async function harness(tasks) {
  const state = await openState(tempDir())
  const graph = memoryGraph(tasks)
  const wired = boardOver({ store: state.store, graph })
  return {
    ...wired,
    graph,
    state,
    persistence: wired.persistence,
    placementRows: () => state.store.transaction(tx => tx.all('SELECT task_id, zone, exact_state, order_key, reason FROM board_placement ORDER BY task_id')),
    close() {
      wired.board.stop()
      state.close()
    },
  }
}

test('B-14 (а): two moves decided against the same zone revision leave exactly one winner', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3')])
  try {
    const seen = await h.board.fresh()
    const [first, second] = await Promise.all([
      h.commands.move(dropOf(seen, 'T-3', { beforeTaskId: 'T-1' })),
      h.commands.move(dropOf(seen, 'T-2', { beforeTaskId: 'T-1' })),
    ])
    assert.equal(first.ok, true, first.ok ? '' : first.error.message)
    assert.equal(second.ok, false)
    assert.equal(second.error.code, 'STALE_COLUMN_REVISION')
    const after = await h.board.fresh()
    assert.deepEqual(zoneIds(after, 'ready'), ['T-3', 'T-1', 'T-2'], 'only the winner moved')
    // The zone was written once: the winner's order, the others kept as they were.
    const rows = h.placementRows()
    assert.deepEqual(rows.map(row => row.task_id), ['T-1', 'T-2', 'T-3'])
    assert.ok(rows.find(row => row.task_id === 'T-3').order_key < rows.find(row => row.task_id === 'T-1').order_key)
  } finally {
    h.close()
  }
})

test('B-14 (б): a retry with the same operationId answers the first outcome and changes nothing', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const drop = dropOf(seen, 'T-2', { beforeTaskId: 'T-1', operationId: 'op-retry' })
    const first = await h.commands.move(drop)
    assert.equal(first.ok, true)
    assert.equal(first.value.replayed, false)
    const revision = (await h.board.fresh()).zones.find(zone => zone.zone === 'ready').columnRevision
    const again = await h.commands.move(drop)
    assert.equal(again.ok, true)
    assert.equal(again.value.replayed, true)
    assert.deepEqual({ ...again.value, replayed: false }, { ...first.value })
    const now = await h.board.fresh()
    assert.equal(now.zones.find(zone => zone.zone === 'ready').columnRevision, revision, 'the zone revision did not move')
    // The same key for another move is a reused key, never a retry.
    const reused = await h.commands.move({ ...drop, beforeTaskId: undefined, afterTaskId: 'T-1' })
    assert.equal(reused.ok, false)
    assert.equal(reused.error.code, 'idempotency-key-reused')
  } finally {
    h.close()
  }
})

test('B-14 (в): resolve → command → apply: the stored zone is the zone of the new state', async () => {
  const h = await harness([task('T-1'), task('T-2', 'planned')])
  try {
    const seen = await h.board.fresh()
    const moved = await h.commands.move(dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'waiting on the API key' }))
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
    assert.equal(moved.value.command, 'board.rezone')
    assert.equal(moved.value.toState, 'blocked')
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }], 'the graph moved, with its own state machine')
    const row = h.placementRows().find(entry => entry.task_id === 'T-1')
    assert.equal(row.zone, contracts.ZONE_BY_STATE[row.exact_state])
    assert.equal(row.zone, 'blocked')
    const after = await h.board.fresh()
    const card = after.zones.flatMap(zone => zone.cards).find(entry => entry.taskId === 'T-1')
    assert.equal(card.exactState, 'blocked')
    assert.equal(card.moveReason, 'waiting on the API key', 'the reason is shown while the state holds')
  } finally {
    h.close()
  }
})

test('B-14 (г): a batch of N moves answers N outcomes, and one refusal does not undo the others', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3'), task('T-4'), task('T-5')])
  try {
    let seen = await h.board.fresh()
    const intents = [
      dropOf(seen, 'T-1', { toZone: 'cancelled', reason: 'duplicate' }),
      dropOf(seen, 'T-2', { toZone: 'in-progress' }),
      dropOf(seen, 'T-3', { toZone: 'blocked', reason: 'waits' }),
    ]
    const outcomes = await h.commands.moveMany(intents)
    assert.equal(outcomes.length, 3)
    assert.equal(outcomes[0].ok, true)
    assert.equal(outcomes[1].ok, false)
    assert.equal(outcomes[1].error.code, 'ADMISSION_REQUIRED')
    // All three were built against one snapshot; the first moved the ready
    // zone, and that change is the batch's own, so the third still applies.
    assert.equal(outcomes[2].ok, true, outcomes[2].ok ? '' : outcomes[2].error.message)
    seen = await h.board.fresh()
    const stateOf = id => seen.zones.flatMap(zone => zone.cards).find(card => card.taskId === id).exactState
    assert.deepEqual(['T-1', 'T-2', 'T-3'].map(stateOf), ['cancelled', 'ready', 'blocked'])
  } finally {
    h.close()
  }
})

test('B-34: a batch does not rebase over a zone somebody else changed in between', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3')])
  try {
    const seen = await h.board.fresh()
    // Another writer moves the ready zone before the batch runs.
    const other = await h.commands.move(dropOf(seen, 'T-3', { beforeTaskId: 'T-1' }))
    assert.equal(other.ok, true)
    const outcomes = await h.commands.moveMany([
      dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'x' }),
      dropOf(seen, 'T-2', { toZone: 'blocked', reason: 'y' }),
    ])
    assert.deepEqual(outcomes.map(outcome => (outcome.ok ? 'ok' : outcome.error.code)), ['STALE_COLUMN_REVISION', 'STALE_COLUMN_REVISION'])
    assert.deepEqual(h.graph.transitions, [])
  } finally {
    h.close()
  }
})

test('B-14 (д): a board that is not current refuses before anything is written', async () => {
  const h = await harness([task('T-1')])
  try {
    const seen = await h.board.fresh()
    h.graph.failList = Object.assign(new Error('bd is gone'), { code: 'BD_GONE' })
    const refused = await h.commands.move(dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'x' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
    assert.deepEqual(h.graph.transitions, [], 'the graph was not touched')
    assert.deepEqual(h.placementRows(), [], 'no placement was written')
  } finally {
    h.close()
  }
})

test('B-14: a task another writer moved first is stale, and the graph is not moved over it', async () => {
  const h = await harness([task('T-1')])
  try {
    const seen = await h.board.fresh()
    // The card the person sees is `ready`; meanwhile somebody blocked it.
    h.graph.put(task('T-1', 'blocked', { revision: 2 }))
    const refused = await h.commands.move(dropOf(seen, 'T-1', { toZone: 'cancelled', reason: 'x' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'STALE_COLUMN_REVISION')
    assert.deepEqual(h.graph.transitions, [])
  } finally {
    h.close()
  }
})

test('B-14: a running card is reordered but never dragged out of its run', async () => {
  const h = await harness([task('T-1', 'executing', { activeAttemptId: 'A-1' }), task('T-2', 'executing', { activeAttemptId: 'A-2' })])
  try {
    const seen = await h.board.fresh()
    assert.deepEqual([...seen.moves.rezoneTargets.executing], [])
    const out = await h.commands.move(dropOf(seen, 'T-2', { toZone: 'ready' }))
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'TASK_CONFLICT')
    const reorder = await h.commands.move(dropOf(seen, 'T-2', { beforeTaskId: 'T-1' }))
    assert.equal(reorder.ok, true, reorder.ok ? '' : reorder.error.message)
    assert.deepEqual(zoneIds(await h.board.fresh(), 'in-progress'), ['T-2', 'T-1'])
    assert.deepEqual(h.graph.transitions, [])
  } finally {
    h.close()
  }
})

test('B-14: a reorder against neighbours that are no longer adjacent is stale', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3')])
  try {
    const seen = await h.board.fresh()
    const refused = await h.commands.move(dropOf(seen, 'T-3', { afterTaskId: 'T-2', beforeTaskId: 'T-1' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'STALE_COLUMN_REVISION')
  } finally {
    h.close()
  }
})

test('B-14: many reorders at one spot keep a total order, renumbering when the gap runs out', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3')])
  try {
    // Shuttle T-3 to the front and back again many times: every move writes one
    // key, and a gap that cannot be split is renumbered instead of colliding.
    for (let round = 0; round < 40; round += 1) {
      const seen = await h.board.fresh()
      const ids = zoneIds(seen, 'ready')
      const mover = ids[ids.length - 1]
      const moved = await h.commands.move(dropOf(seen, mover, { beforeTaskId: ids[0] }))
      assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
    }
    const final = zoneIds(await h.board.fresh(), 'ready')
    assert.equal(new Set(final).size, 3)
    const keys = h.placementRows().map(row => row.order_key)
    assert.equal(new Set(keys).size, 3, 'no two cards share a key')
  } finally {
    h.close()
  }
})

test('B-14: without a store or a graph the service is unavailable and the snapshot is read-only', async () => {
  const { controller, manualClock } = await import('./lib/board-state.mjs')
  const graph = memoryGraph([task('T-1')])
  const board = controller.createBoardReadService({ clock: manualClock(), epoch: 'e', resolveGraph: () => graph })
  const commands = controller.createBoardCommandService({
    board,
    resolveGraph: () => graph,
    persistence: () => undefined,
    clock: manualClock(),
  })
  assert.equal(commands.available(), false)
  const snapshot = await board.fresh()
  assert.equal(snapshot.moves, undefined, 'no moves are offered by a board that cannot write')
  const refused = await commands.move(dropOf(snapshot, 'T-1', { toZone: 'blocked', reason: 'x' }))
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
  board.stop()
})

// ------------------------------------------------- review findings (slice 2)

test('review m4: a state change whose placement write failed says the state changed', async () => {
  const h = await harness([task('T-1')])
  try {
    const seen = await h.board.fresh()
    const failing = { ...h.persistence, writePlacements() { throw new Error('disk full') } }
    const commands = controller.createBoardCommandService({
      board: h.board,
      resolveGraph: () => h.graph,
      persistence: () => failing,
      clock: manualClock(),
    })
    const out = await commands.move(dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'x' }))
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(out.error.details.stateChanged, true)
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }], 'the graph did move')
  } finally {
    h.close()
  }
})

test('review m5: the record lands with the rows, so a retry after a restart is replayed', async () => {
  const dir = tempDir()
  const graph = memoryGraph([task('T-1'), task('T-2')])
  let first
  let drop
  let state = await openState(dir)
  try {
    const one = boardOver({ store: state.store, graph })
    drop = dropOf(await one.board.fresh(), 'T-2', { beforeTaskId: 'T-1', operationId: 'op-across-restart' })
    first = await one.commands.move(drop)
    assert.equal(first.ok, true)
    const row = state.store.read(reader => reader.get('SELECT outcome_json FROM board_operation WHERE operation_id = ?', 'op-across-restart'))
    assert.equal(JSON.parse(row.outcome_json).boardRevision, first.value.boardRevision, 'the record carries the projected revision')
    one.board.stop()
  } finally {
    state.close()
  }
  state = await openState(dir)
  try {
    const two = boardOver({ store: state.store, graph })
    const again = await two.commands.move(drop)
    assert.equal(again.ok, true)
    assert.equal(again.value.replayed, true)
    assert.equal(again.value.order, first.value.order)
    two.board.stop()
  } finally {
    state.close()
  }
})

test('review gap: the service\'s own guard refuses a task that moved between the read and the transition', async () => {
  const h = await harness([task('T-1')])
  try {
    const seen = await h.board.fresh()
    const get = h.graph.get
    // The projection still says `ready`; the graph answers `blocked` to the
    // service's own read, after the resolver has already accepted the drop.
    h.graph.get = async id => ({ ...(await get(id)), state: 'blocked', revision: 2 })
    const out = await h.commands.move(dropOf(seen, 'T-1', { toZone: 'cancelled', reason: 'x' }))
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'STALE_COLUMN_REVISION')
    assert.deepEqual(h.graph.transitions, [])
  } finally {
    h.close()
  }
})

test('review M1: the board reads without the write lock', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    await h.commands.move(dropOf(seen, 'T-2', { beforeTaskId: 'T-1', operationId: 'op-read' }))
    // A backend whose writer is held by someone else: every transaction fails,
    // reads still answer.
    const locked = controller.createBoardPersistence({
      transaction() { throw new Error('database is locked') },
      read: body => h.state.store.read(body),
    })
    assert.equal(locked.placements('default').size, 2)
    assert.equal(locked.operation('op-read').outcome.taskId, 'T-2')
    assert.ok(locked.openView('default', () => 'never').epoch !== 'never', 'a known view opens without writing')
  } finally {
    h.close()
  }
})

test('review m8: a memo that failed to save is saved on the next read', async () => {
  const state = await openState(tempDir())
  try {
    const graph = memoryGraph([task('T-1')])
    const real = controller.createBoardPersistence(state.store)
    let failures = 1
    const flaky = { ...real, saveProjection(...args) { if (failures > 0) { failures -= 1; throw new Error('busy') } return real.saveProjection(...args) } }
    const board = controller.createBoardReadService({ clock: manualClock(), epoch: 'e', resolveGraph: () => graph, persistence: () => flaky })
    await board.fresh()
    const memo = () => state.store.read(reader => reader.get("SELECT state_json FROM board_revision WHERE view_id = 'default'")).state_json
    assert.equal(memo(), null, 'the first save failed')
    await board.fresh()
    assert.notEqual(memo(), null, 'the unchanged memo was saved on the next read')
    board.stop()
  } finally {
    state.close()
  }
})

/** Every key of a value, recursively, so a payload can be checked for what it must never carry. */
function keysOf(value, found = new Set()) {
  if (value === null || typeof value !== 'object') return found
  for (const [key, inner] of Object.entries(value)) {
    found.add(key)
    keysOf(inner, found)
  }
  return found
}

/** The events the outbox holds, oldest first. */
function queued(h) {
  return h.state.store.outbox.pending().map(record => record.envelope)
}

test('B-14 (е/ж): a reorder queues one board.placement.changed in its workspace, with zones and order only', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const moved = await h.commands.move(dropOf(seen, 'T-2', { beforeTaskId: 'T-1', operationId: 'op-event' }))
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
    const events = queued(h)
    assert.deepEqual(events.map(event => event.type), ['board.placement.changed'], 'one event, and no board.view.revised: a move does not revise the view')
    const [event] = events
    assert.equal(event.eventId, 'board.placement:op-event', 'the event is findable by the move\'s key')
    assert.equal(event.workspaceId, 'ws')
    assert.equal(event.correlationId, `board:${seen.viewId}`)
    assert.deepEqual(event.payload, {
      viewId: seen.viewId,
      operationId: 'op-event',
      command: 'board.reorder',
      taskId: 'T-2',
      fromZone: 'ready',
      toZone: 'ready',
      order: moved.value.order,
    })
    const keys = keysOf(event.payload)
    for (const forbidden of ['exactState', 'fromState', 'toState', 'title', 'description', 'reason', 'tasks', 'cards']) {
      assert.equal(keys.has(forbidden), false, `the payload must not carry "${forbidden}"`)
    }
  } finally {
    h.close()
  }
})

test('B-14 (е/ж): a rezone names both zones, and its replay queues nothing more', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const drop = dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'waiting on the API key', operationId: 'op-rezone' })
    const moved = await h.commands.move(drop)
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
    const again = await h.commands.move(drop)
    assert.equal(again.ok, true)
    assert.equal(again.value.replayed, true)
    const events = queued(h)
    assert.equal(events.length, 1, 'a replay answers the record and announces nothing')
    assert.equal(events[0].payload.command, 'board.rezone')
    assert.equal(events[0].payload.fromZone, 'ready')
    assert.equal(events[0].payload.toZone, 'blocked')
    assert.equal(JSON.stringify(events[0].payload).includes('API key'), false, 'the reason stays in MyWork\'s record, not in the event')
  } finally {
    h.close()
  }
})

test('B-14 (е): the event and the rows commit together — a failed append leaves neither', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const before = h.placementRows()
    // An event already queued under the id this move would use, with other
    // content: the outbox refuses the append, and the transaction with it.
    h.state.store.transaction(tx => tx.outbox.append({
      event: { type: 'board.placement.changed', payload: { taken: true } },
      workspaceId: 'ws',
      correlationId: 'elsewhere',
      eventId: 'board.placement:op-collide',
    }))
    const moved = await h.commands.move(dropOf(seen, 'T-2', { beforeTaskId: 'T-1', operationId: 'op-collide' }))
    assert.equal(moved.ok, false)
    assert.equal(moved.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(moved.error.details.stateChanged, false)
    assert.deepEqual(h.placementRows(), before, 'no placement row landed without its event')
    assert.equal(h.persistence.operation('op-collide'), undefined, 'and no record claims the move finished')
    assert.equal(queued(h).length, 1, 'only the earlier event is queued')
  } finally {
    h.close()
  }
})

test('B-14 (е): on a board of several workspaces the event joins the moved task\'s own stream', async () => {
  const h = await harness([task('T-1'), task('T-2', 'ready', { workspaceId: 'other' })])
  try {
    const seen = await h.board.fresh()
    assert.equal(seen.workspaceId, undefined, 'the snapshot names no common workspace')
    const moved = await h.commands.move(dropOf(seen, 'T-2', { beforeTaskId: 'T-1' }))
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
    assert.deepEqual(queued(h).map(event => event.workspaceId), ['other'])
  } finally {
    h.close()
  }
})

test('B-14 (е): a rezone finished by its retry is announced once, by the write that finished it', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const seen = await h.board.fresh()
    const drop = dropOf(seen, 'T-1', { toZone: 'blocked', reason: 'x', operationId: 'op-finish-later' })
    const failing = { ...h.persistence, writePlacements() { throw new Error('disk full') } }
    const first = await controller.createBoardCommandService({
      board: h.board,
      resolveGraph: () => h.graph,
      persistence: () => failing,
      clock: manualClock(),
    }).move(drop)
    assert.equal(first.ok, false)
    assert.equal(first.error.details.stateChanged, true)
    assert.equal(queued(h).length, 0, 'the state changed, but no place landed, so nothing is announced yet')
    const retry = await h.commands.move(drop)
    assert.equal(retry.ok, true, retry.ok ? '' : retry.error.message)
    const events = queued(h)
    assert.equal(events.length, 1)
    assert.equal(events[0].eventId, 'board.placement:op-finish-later')
    assert.deepEqual([events[0].payload.fromZone, events[0].payload.toZone], ['ready', 'blocked'])
  } finally {
    h.close()
  }
})
