/**
 * T11: the projection memo is a leader's durable counter, not a shared scratch
 * pad. These tests use the real store and the real projector:
 *
 *   - a save under a stale epoch changes neither `board_revision` nor
 *     `board_view`;
 *   - a follower read still projects the board but writes neither the memo nor
 *     the placement cleanup;
 *   - after takeover the new writer saves normally, and the leader's counters
 *     are the ones the next reader continues from.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { core } from './lib/fixtures.mjs'
import { controller, memoryGraph, openState, task, tempDir } from './lib/board-state.mjs'

const clock = { now: () => 1_000, advance() {}, async sleep() {} }

function stateOf(tasks, at, previous) {
  return core.projectBoardSnapshot({
    viewId: 'default',
    tasks,
    at,
    epoch: 'e1',
    ...(previous === undefined ? {} : { previous }),
  }).state
}

function storedRows(store) {
  return store.read(reader => ({
    revision: reader.get('SELECT epoch, board_revision, state_json FROM board_revision WHERE view_id = ?', 'default'),
    view: reader.get('SELECT board_revision FROM board_view WHERE view_id = ?', 'default'),
  }))
}

function boardOf(store, graph, writer) {
  const persistence = controller.createBoardPersistence(store)
  return controller.createBoardReadService({
    clock,
    epoch: 'mem',
    resolveGraph: () => graph,
    persistence: () => persistence,
    writer,
  })
}

test('T11: a follower on a fresh store creates no view', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const before = storedRows(state.store)
  assert.equal(before.revision, undefined)
  assert.equal(before.view, undefined)
  const graph = memoryGraph([task('T-1')])
  const follower = boardOf(state.store, graph, () => false)
  await follower.snapshot()
  assert.deepEqual(storedRows(state.store), before, 'a follower mints nothing; the leader owns the view row')
})

test('T11: a follower does not reset a memo it cannot read', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'leader-epoch')
  state.store.transaction(tx => tx.run(
    'UPDATE board_revision SET state_json = ? WHERE view_id = ?',
    'not-a-projection',
    'default',
  ))
  const before = storedRows(state.store)
  const graph = memoryGraph([task('T-1')])
  const follower = boardOf(state.store, graph, () => false)
  await follower.snapshot()
  assert.deepEqual(storedRows(state.store), before, 'an unreadable memo is the leader decision, not a follower reset')
})

test('T11: a follower does not tidy placements the leader would remove', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  persistence.writePlacements('default', [{
    taskId: 'GONE',
    zone: 'ready',
    exactState: 'ready',
    order: 'a0',
    columnRevision: 0,
    boardRevision: 0,
  }])
  const count = () => state.store.read(reader => Number(reader.get(
    'SELECT COUNT(*) AS n FROM board_placement WHERE view_id = ?', 'default',
  ).n))
  assert.equal(count(), 1)

  const follower = boardOf(state.store, memoryGraph([]), () => false)
  await follower.snapshot()
  assert.equal(count(), 1, 'a follower leaves the leader placement alone')

  const leader = boardOf(state.store, memoryGraph([]), () => true)
  await leader.snapshot()
  assert.equal(count(), 0, 'the writer performs the complete-read tidy')
})

test('T11: a stale epoch cannot move board_revision or board_view', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  const epoch = persistence.openView('default', () => 'e1').epoch
  const tasks = [task('T-1'), task('T-2', 'blocked')]

  const first = stateOf(tasks, 1_000)
  persistence.saveProjection('default', epoch, first)
  const afterFirst = storedRows(state.store)
  assert.equal(Number(afterFirst.revision.board_revision), first.boardRevision)
  assert.equal(Number(afterFirst.view.board_revision), first.boardRevision)

  const stale = stateOf([task('T-3')], 2_000, first)
  persistence.saveProjection('default', 'another-epoch', stale)
  const afterStale = storedRows(state.store)
  assert.equal(Number(afterStale.revision.board_revision), first.boardRevision, 'memo under another epoch is untouched')
  assert.equal(Number(afterStale.view.board_revision), first.boardRevision, 'the public counter is untouched too')
  assert.equal(afterStale.revision.epoch, epoch)

  const newer = stateOf([task('T-1'), task('T-2', 'blocked'), task('T-3')], 3_000, first)
  persistence.saveProjection('default', epoch, newer)
  const afterNewer = storedRows(state.store)
  assert.equal(Number(afterNewer.revision.board_revision), newer.boardRevision)
  assert.equal(Number(afterNewer.view.board_revision), newer.boardRevision)

  const lower = { ...newer, boardRevision: Math.max(0, newer.boardRevision - 1) }
  assert.equal(persistence.saveProjection('default', epoch, lower), false, 'a lower same-epoch revision is refused')
  assert.deepEqual(storedRows(state.store), afterNewer)
})

test('T11: a follower projects but writes no memo or tidy rows', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const before = storedRows(state.store)
  const graph = memoryGraph([task('T-1'), task('T-2', 'blocked')])

  const follower = boardOf(state.store, graph, () => false)
  const snapshot = await follower.snapshot()
  assert.equal(snapshot.panelState, 'ready', 'a follower still serves the board')
  const afterFollower = storedRows(state.store)
  assert.deepEqual(afterFollower, before, 'a follower changes no durable counter')

  const leader = boardOf(state.store, graph, () => true)
  const leaderSnapshot = await leader.snapshot()
  const afterLeader = storedRows(state.store)
  assert.equal(Number(afterLeader.revision.board_revision), leaderSnapshot.boardRevision)
  assert.equal(Number(afterLeader.view.board_revision), Number(afterLeader.revision.board_revision))
})

test('T11: after takeover the new writer continues from the leader counters', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const graph = memoryGraph([task('T-1')])

  const leader = boardOf(state.store, graph, () => true)
  const first = await leader.snapshot()
  const afterLeader = storedRows(state.store)
  assert.equal(Number(afterLeader.revision.board_revision), first.boardRevision)

  const follower = boardOf(state.store, graph, () => false)
  const stale = await follower.snapshot()
  const afterFollower = storedRows(state.store)
  assert.deepEqual(afterFollower, afterLeader, 'the follower does not move the durable memo')
  assert.equal(stale.boardRevision, first.boardRevision, 'the follower sees the same memo')

  graph.put(task('T-2', 'blocked'))
  const successor = boardOf(state.store, graph, () => true)
  const next = await successor.snapshot()
  const afterSuccessor = storedRows(state.store)
  assert.equal(Number(afterSuccessor.revision.board_revision), next.boardRevision)
  assert.equal(Number(afterSuccessor.view.board_revision), next.boardRevision)
  assert.ok(next.boardRevision > first.boardRevision, 'the new content moves the revision forward')
})

test('T11: the same service does not regress counters when it acquires the lease', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const graph = memoryGraph([task('T-1')])
  let writable = false
  const board = boardOf(state.store, graph, () => writable)
  await board.snapshot()

  // A separate leader advances the memo while this service is a follower.
  const leader = boardOf(state.store, graph, () => true)
  graph.put(task('T-2', 'blocked'))
  await leader.snapshot()
  graph.put(task('T-3', 'blocked'))
  const advanced = await leader.snapshot()

  writable = true
  const resumed = await board.snapshot()
  assert.ok(
    resumed.boardRevision >= advanced.boardRevision,
    `the newly writable service must not project backwards (${String(resumed.boardRevision)} < ${String(advanced.boardRevision)})`,
  )
  const after = storedRows(state.store)
  assert.ok(Number(after.revision.board_revision) >= advanced.boardRevision)
  assert.equal(Number(after.view.board_revision), Number(after.revision.board_revision))
})

test('T11: a follower ahead of the store keeps its lineage on promotion and publishes a frame', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const graph = memoryGraph([task('T-1')])
  const leader = boardOf(state.store, graph, () => true)
  await leader.snapshot()
  graph.put(task('T-2', 'blocked'))
  await leader.snapshot()
  graph.put(task('T-3', 'blocked'))
  await leader.snapshot()

  // The follower sees a change the leader has not saved yet: its projection is
  // ahead of the durable memo (rev 4 vs 3).
  graph.put(task('T-4', 'blocked'))
  let writable = false
  const follower = boardOf(state.store, graph, () => writable)
  const ahead = await follower.snapshot()
  assert.equal(ahead.boardRevision, 4)
  assert.equal(Number(storedRows(state.store).revision.board_revision), 3)

  const frames = []
  const unsubscribe = follower.subscribe(frame => frames.push(frame))
  t.after(() => { unsubscribe(); follower.stop() })
  graph.put(task('T-5', 'blocked'))
  writable = true
  const promoted = await follower.snapshot()
  assert.ok(promoted.boardRevision > ahead.boardRevision, 'promotion continues above the local lineage')
  assert.ok(
    frames.some(frame => frame.boardRevision === promoted.boardRevision),
    'the promoted service publishes the invalidation instead of suppressing an equal cursor',
  )
})

test('T11: a refused save forces the service back to the store memo', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const graph = memoryGraph([task('T-1')])
  const writer = boardOf(state.store, graph, () => true)
  await writer.snapshot()

  const advancedGraph = memoryGraph([task('T-1'), task('T-2', 'blocked'), task('T-3', 'blocked')])
  const advanced = boardOf(state.store, advancedGraph, () => true)
  await advanced.snapshot()
  advancedGraph.put(task('T-4', 'blocked'))
  const advancedSnapshot = await advanced.snapshot()
  assert.ok(advancedSnapshot.boardRevision > 2)

  // The first service tries to save its lower revision, is refused, and must
  // re-open the store's winner on the next read instead of repeating forever.
  graph.put(task('T-2', 'blocked'))
  await writer.snapshot()
  const recovered = await writer.snapshot()
  assert.ok(
    recovered.boardRevision > advancedSnapshot.boardRevision,
    `a refused save must not pin the lower lineage (${String(recovered.boardRevision)} <= ${String(advancedSnapshot.boardRevision)})`,
  )
})

test('T11: a writer predicate returning a non-boolean fails closed', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const before = storedRows(state.store)
  const graph = memoryGraph([task('T-1')])
  const board = controller.createBoardReadService({
    clock,
    epoch: 'mem',
    resolveGraph: () => graph,
    persistence: () => persistence,
    writer: () => undefined,
  })
  await board.snapshot()
  assert.deepEqual(storedRows(state.store), before, 'only an explicit true is writable')
})

test('T11: a throwing writer predicate fails closed and writes nothing', async t => {
  const state = await openState(tempDir())
  t.after(() => state.close())
  const persistence = controller.createBoardPersistence(state.store)
  persistence.openView('default', () => 'e1')
  const before = storedRows(state.store)
  const graph = memoryGraph([task('T-1')])
  const board = controller.createBoardReadService({
    clock,
    epoch: 'mem',
    resolveGraph: () => graph,
    persistence: () => persistence,
    writer: () => {
      throw new Error('lease probe failed')
    },
  })
  await board.snapshot()
  assert.deepEqual(storedRows(state.store), before)
})
