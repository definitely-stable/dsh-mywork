/**
 * Stage 5, slice 2 — the lead's deep review of the board's write path.
 *
 * Each test pins one finding: a rezone that cannot be finished after its state
 * change landed (F1), records and rows that are never cleaned up (F2, F3, m4),
 * a board that offers moves over unreadable tables (F4), a controller writing
 * without the lease (F8), a graph call that hangs forever, a pin that a move
 * drops, and a batch that cannot finish after a partial failure (F7). They run the real command service over a real SQLite
 * store and an in-memory graph.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { core } from './lib/fixtures.mjs'
import { boardOver, controller, dropOf, manualClock, memoryGraph, openState, task, tempDir, zoneIds } from './lib/board-state.mjs'

/** A wired board over a fresh store; `options` reach `boardOver`. */
async function harness(tasks, options = {}) {
  const state = await openState(tempDir())
  const graph = options.graph ?? memoryGraph(tasks)
  const wired = boardOver({ store: state.store, graph, ...options })
  return { ...wired, state, graph, close: () => { wired.board.stop(); state.close() } }
}

/** A persistence whose `writePlacements` fails the next `times` calls. */
function failingWrites(times) {
  let left = times
  return inner => ({
    ...inner,
    writePlacements(...args) {
      if (left > 0) {
        left -= 1
        throw new Error('disk full')
      }
      return inner.writePlacements(...args)
    },
  })
}

/** A blocked-zone drop with a reason, keyed `op`. */
function blockOf(seen, taskId, op, reason = 'waits on the vendor') {
  return { ...dropOf(seen, taskId, { toZone: 'blocked', toState: 'blocked', reason }), operationId: op }
}

test('F1: a rezone whose place failed to save is finished by a retry, reason included', async () => {
  const h = await harness([task('T-1'), task('T-2')], { wrapPersistence: failingWrites(1) })
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-f1')
    const first = await h.commands.move(intent)
    assert.equal(first.ok, false)
    assert.equal(first.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(first.error.details.stateChanged, true, 'the answer says the state did change')
    assert.equal(h.persistence.operation('op-f1').pending.reason, 'waits on the vendor', 'the reason waits in the pending record')

    const retry = await h.commands.move(intent)
    assert.equal(retry.ok, true, `the retry finishes the move: ${JSON.stringify(retry)}`)
    assert.equal(retry.value.toState, 'blocked')
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }], 'the graph moved once')
    const card = (await h.board.fresh()).zones.find(zone => zone.zone === 'blocked').cards.find(entry => entry.taskId === 'T-1')
    assert.equal(card.moveReason, 'waits on the vendor', 'the reason survived the failure')
    const replay = await h.commands.move(intent)
    assert.equal(replay.ok && replay.value.replayed, true, 'the finished move now replays')
  } finally {
    h.close()
  }
})

test('F1: a transition that failed after it landed is finished, not reported as nothing moved', async () => {
  const graph = memoryGraph([task('T-1')])
  const transition = graph.transition.bind(graph)
  graph.transition = async command => {
    await transition(command)
    throw new Error('bd show failed after bd update')
  }
  const h = await harness([], { graph })
  try {
    const outcome = await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-landed'))
    assert.equal(outcome.ok, true, `the landed state change is finished: ${JSON.stringify(outcome)}`)
    assert.deepEqual(zoneIds(await h.board.fresh(), 'blocked'), ['T-1'])
  } finally {
    h.close()
  }
})

test('F1: a transition that did not land is refused with stateChanged false, and a retry runs it again', async () => {
  const graph = memoryGraph([task('T-1')])
  const transition = graph.transition.bind(graph)
  let fail = true
  graph.transition = async command => {
    if (fail) {
      fail = false
      throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'bd timed out before writing')
    }
    return transition(command)
  }
  const h = await harness([], { graph })
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-retry')
    const first = await h.commands.move(intent)
    assert.equal(first.ok, false)
    assert.equal(first.error.details.stateChanged, false)
    const second = await h.commands.move(intent)
    assert.equal(second.ok, true, `the retry moves the task: ${JSON.stringify(second)}`)
    assert.deepEqual(graph.transitions, [{ id: 'T-1', to: 'blocked' }])
  } finally {
    h.close()
  }
})

test('F1: after a crash between the transition and the write, a new service finishes the pending move', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-crash')
    // What the crashed process left: its pending record, and the graph moved.
    h.persistence.beginOperation('default', {
      fingerprint: (await (async () => {
        // The fingerprint is the service's own; obtain it by letting a twin record it.
        const twin = await harness([task('T-1'), task('T-2')], { wrapPersistence: failingWrites(1) })
        try {
          await twin.commands.move(intent)
          return twin.persistence.operation('op-crash').fingerprint
        } finally {
          twin.close()
        }
      })()),
      pending: { operationId: 'op-crash', taskId: 'T-1', fromState: 'ready', toState: 'blocked', zone: 'blocked', reason: 'waits on the vendor' },
      at: 10_000,
    })
    h.graph.put({ ...task('T-1'), state: 'blocked', revision: 2 })
    const restarted = boardOver({ store: h.state.store, graph: h.graph })
    try {
      const outcome = await restarted.commands.move(intent)
      assert.equal(outcome.ok, true, `the restarted service finishes it: ${JSON.stringify(outcome)}`)
      assert.equal(outcome.value.command, 'board.rezone')
      assert.deepEqual(h.graph.transitions, [], 'the graph is not asked again')
      const card = (await restarted.board.fresh()).zones.find(zone => zone.zone === 'blocked').cards[0]
      assert.equal(card.moveReason, 'waits on the vendor')
    } finally {
      restarted.board.stop()
    }
  } finally {
    h.close()
  }
})

test('F2: move records older than the retention window are pruned', async () => {
  const clock = manualClock()
  const h = await harness([task('T-1'), task('T-2')], { clock, commandOptions: { retentionMs: 1000 } })
  try {
    const seen = await h.board.fresh()
    const first = await h.commands.move({ ...dropOf(seen, 'T-2', { beforeTaskId: 'T-1' }), operationId: 'op-old' })
    assert.equal(first.ok, true)
    assert.ok(h.persistence.operation('op-old') !== undefined)
    clock.advance(3_600_001)
    const again = await h.board.fresh()
    await h.commands.move({ ...dropOf(again, 'T-1', { beforeTaskId: 'T-2' }), operationId: 'op-new' })
    assert.equal(h.persistence.operation('op-old'), undefined, 'the old record is gone')
    assert.ok(h.persistence.operation('op-new') !== undefined, 'the new one stays')
  } finally {
    h.close()
  }
})

test('S5-01: a pending rezone outlives the retention window and a restart, and its replay finishes it once', async () => {
  const clock = manualClock()
  const state = await openState(tempDir())
  const graph = memoryGraph([task('T-1'), task('T-2')])
  const first = boardOver({ store: state.store, graph, clock, wrapPersistence: failingWrites(1) })
  let second
  try {
    const intent = blockOf(await first.board.fresh(), 'T-1', 'op-kept', 'preserve me')
    const failed = await first.commands.move(intent)
    assert.equal(failed.ok, false)
    assert.equal(failed.error.details.stateChanged, true)
    assert.equal((await graph.get('T-1')).state, 'blocked')
    first.board.stop()

    // Past retention, on a new service over the same store (a restart): the prune
    // runs before the replay and must not take the pending record with it.
    clock.advance(controller.BOARD_OPERATION_RETENTION_MS + 1)
    second = boardOver({ store: state.store, graph, clock })
    const replay = await second.commands.move(intent)
    assert.equal(replay.ok, true, `the replay finishes the move: ${JSON.stringify(replay)}`)
    assert.equal(replay.value.replayed, false)
    assert.deepEqual(graph.transitions, [{ id: 'T-1', to: 'blocked' }], 'the graph moved once')
    const card = (await second.board.fresh()).zones.find(zone => zone.zone === 'blocked').cards.find(entry => entry.taskId === 'T-1')
    assert.equal(card.moveReason, 'preserve me', 'the reason survived retention')
    assert.equal(second.persistence.operation('op-kept').pending, undefined, 'the record is finished now')
  } finally {
    second?.board.stop()
    first.board.stop()
    state.close()
  }
})

test('S5-01: retention deletes only finished records; pending and unreadable ones stay for the recovery queue', async () => {
  const clock = manualClock()
  const h = await harness([task('T-1'), task('T-2'), task('T-3')], {
    clock,
    commandOptions: { retentionMs: 1000 },
    wrapPersistence: failingWrites(1),
  })
  try {
    // A pending rezone (its placement write fails), and a finished reorder.
    const seen = await h.board.fresh()
    const pending = await h.commands.move(blockOf(seen, 'T-1', 'op-pending'))
    assert.equal(pending.ok, false)
    const finished = await h.commands.move({ ...dropOf(await h.board.fresh(), 'T-3', { beforeTaskId: 'T-2' }), operationId: 'op-done' })
    assert.equal(finished.ok, true)
    // A row this build cannot read, and one whose pending field is not an object.
    h.state.store.transaction(tx => {
      tx.run(`INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
              VALUES ('op-garbled', 'default', 'T-9', 'f', '{not json', ?)`, clock.now())
      tx.run(`INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
              VALUES ('op-null', 'default', 'T-9', 'f', '{"pending":null,"command":"board.rezone","operationId":"op-null","taskId":"T-9"}', ?)`, clock.now())
    })
    assert.deepEqual(h.commands.unresolved(), [], 'nothing is past the window yet')

    clock.advance(3_600_001)
    // Exactly at the cutoff: a finished record written now minus the window stays.
    h.state.store.transaction(tx => {
      tx.run(`INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
              SELECT 'op-cutoff', view_id, task_id, fingerprint, replace(outcome_json, 'op-done', 'op-cutoff'), ?
              FROM board_operation WHERE operation_id = 'op-done'`, clock.now() - 1000)
    })
    const again = await h.board.fresh()
    const next = await h.commands.move({ ...dropOf(again, 'T-2', { beforeTaskId: 'T-3' }), operationId: 'op-trigger' })
    assert.equal(next.ok, true, JSON.stringify(next))

    assert.equal(h.persistence.operation('op-done'), undefined, 'the old finished record is pruned')
    assert.ok(h.persistence.operation('op-cutoff') !== undefined, 'a record exactly at the cutoff stays')
    assert.equal(h.persistence.operation('op-pending').pending.reason, 'waits on the vendor', 'the pending record stays')
    const kept = h.state.store.read(reader => reader.all('SELECT operation_id FROM board_operation ORDER BY operation_id')).map(row => row.operation_id)
    assert.ok(kept.includes('op-garbled') && kept.includes('op-null'), 'unreadable rows are not deleted silently')

    const queue = h.commands.unresolved()
    assert.deepEqual(queue.map(entry => [entry.operationId, entry.status]).sort(), [
      ['op-garbled', 'unreadable'],
      ['op-null', 'unreadable'],
      ['op-pending', 'pending'],
    ])
    const waiting = queue.find(entry => entry.operationId === 'op-pending')
    assert.equal(waiting.taskId, 'T-1')
    assert.equal(waiting.pending.toState, 'blocked')
  } finally {
    h.close()
  }
})

test('S5-02: a board read stuck inside a move does not outlive the move deadline, and the queue moves on', async () => {
  const graph = memoryGraph([task('H-1'), task('H-2')])
  const h = await harness([], { graph, commandOptions: { graphTimeoutMs: 20 } })
  try {
    const seen = await h.board.fresh()
    const tasks = await graph.list()
    let release
    graph.list = () => new Promise(resolve => {
      release = resolve
    })
    const stuck = await h.commands.move({ ...dropOf(seen, 'H-1', { beforeTaskId: 'H-2' }), operationId: 'op-stuck' })
    assert.equal(stuck.ok, false, 'the move is answered while the read still hangs')
    assert.equal(stuck.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(stuck.error.details.stateChanged, false)
    assert.equal(stuck.error.details.timedOut, true)
    assert.equal(h.persistence.operation('op-stuck'), undefined, 'nothing was recorded for a move that never started')

    const behind = await h.commands.move({ ...dropOf(seen, 'H-1', { beforeTaskId: 'H-2' }), operationId: 'op-behind' })
    assert.equal(behind.ok, false, 'the next move is bounded too, not stuck behind the old read')

    graph.list = async () => tasks
    release(tasks)
    const next = await h.commands.move({ ...dropOf(await h.board.fresh(), 'H-2', { beforeTaskId: 'H-1' }), operationId: 'op-free' })
    assert.equal(next.ok, true, `once the graph answers, moves run again: ${JSON.stringify(next)}`)
  } finally {
    h.close()
  }
})

test('S5-02: moves queued behind a hung transition are answered by their own deadline and never start later', async () => {
  const graph = memoryGraph([task('Q-1'), task('Q-2'), task('Q-3')])
  const transition = graph.transition.bind(graph)
  graph.transition = () => new Promise(() => {})
  const h = await harness([], { graph, commandOptions: { commandTimeoutMs: 60 } })
  try {
    const seen = await h.board.fresh()
    const started = Date.now()
    const [hung, second, third] = await Promise.all([
      h.commands.move(blockOf(seen, 'Q-1', 'op-hung')),
      h.commands.move({ ...dropOf(seen, 'Q-3', { beforeTaskId: 'Q-2' }), operationId: 'op-q2' }),
      h.commands.move({ ...dropOf(seen, 'Q-2', { beforeTaskId: 'Q-1' }), operationId: 'op-q3' }),
    ])
    assert.ok(Date.now() - started < 5_000, 'every answer came within the deadline, not after the hung call')
    assert.equal(hung.ok, false)
    assert.equal(hung.error.details.stateUnknown, true, 'a timed-out transition is unknown, never "not moved"')
    assert.ok(h.persistence.operation('op-hung').pending !== undefined, 'its pending record waits for reconciliation')
    for (const queued of [second, third]) {
      assert.equal(queued.ok, false)
      assert.equal(queued.error.details.stateChanged, false)
      assert.equal(queued.error.details.timedOut, true)
    }

    // Let the queue drain, then check the queued moves never ran after their answer.
    graph.transition = transition
    const after = await h.commands.move({ ...dropOf(await h.board.fresh(), 'Q-3', { beforeTaskId: 'Q-1' }), operationId: 'op-after' })
    assert.equal(after.ok, true, JSON.stringify(after))
    assert.equal(h.persistence.operation('op-q2'), undefined)
    assert.equal(h.persistence.operation('op-q3'), undefined)
    assert.deepEqual(graph.transitions, [], 'the hung transition never landed and nothing else transitioned')
  } finally {
    h.close()
  }
})

test('F3: order keys stay bounded while newcomers keep arriving and cards keep moving', async () => {
  const h = await harness([task('T-0'), task('T-1')])
  try {
    for (let round = 2; round < 40; round += 1) {
      h.graph.put(task(`T-${String(round)}`, 'ready'))
      const seen = await h.board.fresh()
      const ids = zoneIds(seen, 'ready')
      const outcome = await h.commands.move({ ...dropOf(seen, ids.at(-1), { beforeTaskId: ids[1] }), operationId: `op-${String(round)}` })
      assert.equal(outcome.ok, true, JSON.stringify(outcome))
    }
    const longest = Math.max(...[...h.persistence.placements('default').values()].map(row => row.order.length))
    assert.ok(longest <= controller.BOARD_ORDER_KEY_MAX_LENGTH, `keys grew to ${String(longest)} characters`)
  } finally {
    h.close()
  }
})

test('F3 and m4: rows of tasks that left the graph or their zone are dropped, so an old reason never returns', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3')])
  try {
    const blocked = await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-block', 'old reason'))
    assert.equal(blocked.ok, true)
    await h.commands.move({ ...dropOf(await h.board.fresh(), 'T-3', { beforeTaskId: 'T-2' }), operationId: 'op-order' })
    assert.ok(h.persistence.placements('default').has('T-2'))

    // Another writer unblocks T-1 and deletes T-2; a complete read tidies both rows.
    h.graph.put({ ...task('T-1'), state: 'ready', revision: 5 })
    h.graph.remove('T-2')
    await h.board.fresh()
    const rows = h.persistence.placements('default')
    assert.equal(rows.has('T-2'), false, 'the row of a deleted task is gone')
    assert.equal(rows.get('T-1')?.zone === 'blocked', false, 'the stale blocked row is gone')

    // T-1 is blocked again by another path: the old reason must not come back.
    h.graph.put({ ...task('T-1'), state: 'blocked', revision: 6 })
    const card = (await h.board.fresh()).zones.find(zone => zone.zone === 'blocked').cards.find(entry => entry.taskId === 'T-1')
    assert.equal(card.moveReason, undefined)
  } finally {
    h.close()
  }
})

test('F4: a board whose tables cannot be read offers no move and accepts none', async () => {
  let broken = false
  const h = await harness([task('T-1'), task('T-2')], {
    wrapPersistence: inner => ({
      ...inner,
      placements(viewId) {
        if (broken) throw new Error('database is locked')
        return inner.placements(viewId)
      },
    }),
  })
  try {
    assert.ok((await h.board.fresh()).moves !== undefined, 'readable tables: moves offered')
    broken = true
    const seen = await h.board.fresh()
    assert.equal(seen.moves, undefined, 'unreadable tables: read-only')
    const outcome = await h.commands.move({ ...dropOf(seen, 'T-2', { beforeTaskId: 'T-1' }), operationId: 'op-f4' })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.code, 'ADAPTER_UNAVAILABLE')
  } finally {
    h.close()
  }
})

test('F8: a controller that does not hold the lease writes nothing', async () => {
  let leading = false
  const h = await harness([task('T-1')], { commandOptions: { writer: () => leading } })
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-lease')
    const refused = await h.commands.move(intent)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'LEASE_LOST')
    assert.deepEqual(h.graph.transitions, [])
    assert.equal(h.persistence.operation('op-lease'), undefined, 'not even a pending record')
    leading = true
    assert.equal((await h.commands.move(intent)).ok, true)
  } finally {
    h.close()
  }
})

test('a graph call that never answers is refused at the deadline and frees the queue', async () => {
  const graph = memoryGraph([task('T-1'), task('T-2')])
  const get = graph.get.bind(graph)
  let hang = true
  graph.get = id => (hang ? new Promise(() => {}) : get(id))
  const h = await harness([], { graph, commandOptions: { graphTimeoutMs: 50 } })
  try {
    const seen = await h.board.fresh()
    const stuck = await h.commands.move(blockOf(seen, 'T-1', 'op-hang'))
    assert.equal(stuck.ok, false)
    assert.equal(stuck.error.code, 'ADAPTER_UNAVAILABLE')
    hang = false
    const next = await h.commands.move({ ...dropOf(await h.board.fresh(), 'T-2', { beforeTaskId: 'T-1' }), operationId: 'op-after' })
    assert.equal(next.ok, true, 'the next move is not stuck behind the hung one')
  } finally {
    h.close()
  }
})

test('a pinned card keeps its pin when it is moved', async () => {
  const h = await harness([task('T-1'), task('T-2'), task('T-3')])
  try {
    h.persistence.writePlacements('default', [
      { taskId: 'T-1', zone: 'ready', exactState: 'ready', order: '1', pinned: true, columnRevision: 1, boardRevision: 1 },
    ])
    const seen = await h.board.fresh()
    const outcome = await h.commands.move({ ...dropOf(seen, 'T-1', { afterTaskId: zoneIds(seen, 'ready').at(-1) }), operationId: 'op-pin' })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(h.persistence.placements('default').get('T-1')?.pinned, true)
  } finally {
    h.close()
  }
})

test('F7: a batch retried after a partial failure finishes its failed member', async () => {
  const graph = memoryGraph([task('T-1'), task('T-2'), task('T-3')])
  const transition = graph.transition.bind(graph)
  let failT3 = true
  graph.transition = async command => {
    if (command.id === 'T-3' && failT3) {
      failT3 = false
      throw new core.MyWorkError('ADAPTER_UNAVAILABLE', 'bd busy')
    }
    return transition(command)
  }
  const h = await harness([], { graph })
  try {
    const seen = await h.board.fresh()
    const batch = [
      blockOf(seen, 'T-2', 'op-b:0', 'first'),
      blockOf(seen, 'T-3', 'op-b:1', 'second'),
    ]
    const first = await h.commands.moveMany(batch)
    assert.deepEqual(first.map(outcome => outcome.ok), [true, false])
    const retry = await h.commands.moveMany(batch)
    assert.equal(retry[0].ok && retry[0].value.replayed, true, 'the done member replays')
    assert.equal(retry[1].ok, true, `the failed member is finished, not stale: ${JSON.stringify(retry[1])}`)
    assert.deepEqual(zoneIds(await h.board.fresh(), 'blocked').sort(), ['T-2', 'T-3'])
  } finally {
    h.close()
  }
})

test('delta review: a row a move writes between the projection\'s two reads survives the tidy', async () => {
  const h = await harness([task('T-1'), task('T-2')])
  try {
    // A placed row for T-1 in ready, as the projection will read it.
    const placed = await h.commands.move({ ...dropOf(await h.board.fresh(), 'T-1', { afterTaskId: 'T-2' }), operationId: 'op-place' })
    assert.equal(placed.ok, true)
    // The next projection reads the rows first; while it reads the graph, a move
    // lands: T-1 is blocked in the graph and its fresh row says so.
    const list = h.graph.list.bind(h.graph)
    let armed = true
    h.graph.list = async () => {
      if (armed) {
        armed = false
        h.graph.put({ ...task('T-1'), state: 'blocked', revision: 7 })
        h.persistence.writePlacements('default', [
          { taskId: 'T-1', zone: 'blocked', exactState: 'blocked', order: 'V', reason: 'fresh reason', columnRevision: 1, boardRevision: 1 },
        ])
      }
      return list()
    }
    await h.board.fresh()
    const row = h.persistence.placements('default').get('T-1')
    assert.equal(row?.zone, 'blocked', 'the fresh row is still there')
    assert.equal(row?.reason, 'fresh reason')
  } finally {
    h.close()
  }
})

test('delta review: a finished record is never overwritten, by a pending one or by another finish', async () => {
  const h = await harness([task('T-1')])
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-done')
    const done = await h.commands.move(intent)
    assert.equal(done.ok, true)
    const before = h.persistence.operation('op-done')
    h.persistence.beginOperation('default', {
      fingerprint: before.fingerprint,
      pending: { operationId: 'op-done', taskId: 'T-1', fromState: 'ready', toState: 'cancelled', zone: 'cancelled' },
      at: 99,
    })
    h.persistence.writePlacements('default', [], {
      fingerprint: before.fingerprint,
      outcome: { ...before.outcome, toState: 'cancelled', zone: 'cancelled' },
      at: 99,
    })
    assert.deepEqual(h.persistence.operation('op-done').outcome, before.outcome, 'the first finished outcome stays the answer')
    assert.equal(h.persistence.operation('op-done').pending, undefined)
  } finally {
    h.close()
  }
})

test('delta review: a lease lost after the state change keeps the pending record and says the state changed', async () => {
  let leading = true
  const graph = memoryGraph([task('T-1')])
  const transition = graph.transition.bind(graph)
  graph.transition = async command => {
    const moved = await transition(command)
    leading = false
    return moved
  }
  const h = await harness([], { graph, commandOptions: { writer: () => leading } })
  try {
    const outcome = await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-lost'))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.code, 'LEASE_LOST')
    assert.equal(outcome.error.details.stateChanged, true)
    assert.ok(h.persistence.operation('op-lost').pending !== undefined, 'the leader can finish it from the record')
  } finally {
    h.close()
  }
})

test('delta review: a transition that ran out of time is an unknown outcome, never "not moved"', async () => {
  const graph = memoryGraph([task('T-1')])
  graph.transition = () => new Promise(() => {})
  const h = await harness([], { graph, commandOptions: { graphTimeoutMs: 40 } })
  try {
    const outcome = await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-slow'))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.details.stateUnknown, true)
    assert.equal(outcome.error.details.stateChanged, undefined)
  } finally {
    h.close()
  }
})

test('delta review: unreadable move records refuse the move as unknown instead of failing the request', async () => {
  const h = await harness([task('T-1')], {
    wrapPersistence: inner => ({ ...inner, operation() { throw new Error('database is locked') } }),
  })
  try {
    const outcome = await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-locked'))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(outcome.error.details.stateUnknown, true)
    assert.deepEqual(h.graph.transitions, [])
  } finally {
    h.close()
  }
})
