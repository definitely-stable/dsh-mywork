/**
 * The board's tables (B-12): a migration numbered by the allocator, never by a
 * literal, that opens beside every other migration of the database — and the
 * revisions and order the board keeps in it survive a controller restart.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { repoRoot } from '../lib/fixtures.mjs'
import { boardOver, controller, dropOf, manualClock, memoryGraph, openState, task, tempDir, zoneIds } from '../lib/board-state.mjs'

test('B-12: the canonical database opens with board-projection at the version the allocator handed out', async () => {
  const state = await openState(tempDir())
  try {
    const version = state.allocator.allocate({ key: controller.BOARD_PROJECTION_ALLOCATION_KEY })
    const applied = state.store.migrations
    const row = applied.find(entry => entry.name === controller.BOARD_PROJECTION_SCHEMA_NAME)
    assert.ok(row !== undefined, 'schema_migrations names board-projection')
    assert.equal(row.version, version, 'the journal version is the allocator\'s')
    const versions = state.migrations.map(migration => migration.version)
    assert.equal(new Set(versions).size, versions.length, 'every version of the combined list is unique')
    assert.equal(versions.filter(entry => entry === version).length, 1)

    const tables = state.store.transaction(tx =>
      tx.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'board_%' ORDER BY name").map(entry => entry.name))
    assert.deepEqual(tables, [...controller.BOARD_TABLES].sort())
    // The one invariant SQL can hold.
    assert.throws(() => state.store.transaction(tx => tx.run(
      "INSERT INTO board_placement (view_id, task_id, zone, exact_state, order_key, column_revision, board_revision) VALUES ('v', 't', 'ready', '', 'V', 1, 1)",
    )))
  } finally {
    state.close()
  }
})

test('B-12: no migration version is a literal, here or in the storage kernel', () => {
  const kernel = readFileSync(join(repoRoot, 'packages', 'storage', 'src', 'migrations.ts'), 'utf8')
  assert.equal(kernel.includes('version: 2'), false)
  const schema = readFileSync(join(repoRoot, 'packages', 'controller', 'src', 'board-schema.ts'), 'utf8')
  assert.equal(/version:\s*\d/.test(schema), false, 'the board migration takes its version from the allocator')
  assert.throws(() => controller.createBoardProjectionMigration(0), TypeError)
  assert.throws(() => controller.createBoardProjectionMigration(1.5), TypeError)
})

test('B-12: revisions, cursor and the hand-made order survive a controller restart', async () => {
  const dir = tempDir()
  const graph = memoryGraph([task('T-1'), task('T-2'), task('T-3')])
  const clock = manualClock()
  let first
  let state = await openState(dir)
  try {
    const one = boardOver({ store: state.store, graph, clock, epoch: 'process-one' })
    const before = await one.board.fresh()
    assert.deepEqual(zoneIds(before, 'ready'), ['T-1', 'T-2', 'T-3'])
    const moved = await one.commands.move(dropOf(before, 'T-3', { beforeTaskId: 'T-1' }))
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
    first = await one.board.fresh()
    assert.deepEqual(zoneIds(first, 'ready'), ['T-3', 'T-1', 'T-2'])
    one.board.stop()
  } finally {
    state.close()
  }

  // A new process: another in-memory epoch, the same database.
  state = await openState(dir)
  try {
    const two = boardOver({ store: state.store, graph, clock, epoch: 'process-two' })
    const again = await two.board.fresh()
    assert.equal(again.boardRevision, first.boardRevision, 'the board revision continues, it does not restart')
    assert.equal(again.cursor, first.cursor, 'a client holding the cursor needs no refetch')
    assert.deepEqual(zoneIds(again, 'ready'), ['T-3', 'T-1', 'T-2'], 'the order a person gave survives')
    assert.equal(
      again.zones.find(zone => zone.zone === 'ready').columnRevision,
      first.zones.find(zone => zone.zone === 'ready').columnRevision,
    )
    two.board.stop()
  } finally {
    state.close()
  }
})

test('B-12: a memo that cannot be read back starts new counters under a new epoch', async () => {
  const dir = tempDir()
  const graph = memoryGraph([task('T-1')])
  let state = await openState(dir)
  let cursor
  try {
    const board = boardOver({ store: state.store, graph }).board
    cursor = (await board.fresh()).cursor
    board.stop()
    state.store.transaction(tx => tx.run("UPDATE board_revision SET state_json = '{\"broken\":true}'"))
  } finally {
    state.close()
  }
  state = await openState(dir)
  try {
    const board = boardOver({ store: state.store, graph }).board
    const after = await board.fresh()
    assert.notEqual(after.cursor, cursor, 'restarted counters never repeat a cursor a client holds')
    assert.notEqual(after.cursor.split('.')[0], cursor.split('.')[0], 'the epoch changed')
    board.stop()
  } finally {
    state.close()
  }
})

test('B-12: a stored placement for a zone the task left is ignored, not believed', async () => {
  const state = await openState(tempDir())
  try {
    const graph = memoryGraph([task('T-1'), task('T-2')])
    const { board, persistence } = boardOver({ store: state.store, graph })
    persistence.writePlacements('default', [
      { taskId: 'T-2', zone: 'blocked', exactState: 'blocked', order: '0', reason: 'old', columnRevision: 1, boardRevision: 1 },
    ])
    const snapshot = await board.fresh()
    assert.deepEqual(zoneIds(snapshot, 'ready'), ['T-1', 'T-2'], 'the card renders by its state, in derived order')
    const card = snapshot.zones.flatMap(zone => zone.cards).find(entry => entry.taskId === 'T-2')
    assert.equal(card.moveReason, undefined, 'a reason given for another state is not shown')
    board.stop()
  } finally {
    state.close()
  }
})
