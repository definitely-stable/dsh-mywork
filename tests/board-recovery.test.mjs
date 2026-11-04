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

import { core, storage } from './lib/fixtures.mjs'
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
    h.state.store.transaction(tx => {
      tx.outbox.markDelivered('board.placement:op-old')
      storage.pruneOutbox(tx, { olderThan: Number.MAX_SAFE_INTEGER })
    })
    const again = await h.board.fresh()
    await h.commands.move({ ...dropOf(again, 'T-1', { beforeTaskId: 'T-2' }), operationId: 'op-new' })
    assert.equal(h.persistence.operation('op-old'), undefined, 'the old record is gone')
    assert.ok(h.persistence.operation('op-new') !== undefined, 'the new one stays')
  } finally {
    h.close()
  }
})

test('board events: an expired move key stays reserved while its outbox event exists', async () => {
  const clock = manualClock()
  const h = await harness([task('T-1')], { clock, commandOptions: { retentionMs: 1000 } })
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-reserved')
    const first = await h.commands.move(intent)
    assert.equal(first.ok, true)
    h.graph.put(task('T-1', 'ready', { revision: 3 }))
    clock.advance(3_600_001)
    const changed = blockOf(await h.board.fresh(), 'T-1', 'op-reserved', 'another reason')
    const reused = await h.commands.move(changed)
    assert.equal(reused.ok, false, 'a retained event must not suppress a newly accepted state change')
    assert.equal(reused.error.code, 'idempotency-key-reused')
    const replay = await h.commands.move(intent)
    assert.equal(replay.ok && replay.value.replayed, true, 'the event keeps its original replay record')
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }])
    assert.equal((await h.graph.get('T-1')).state, 'ready')
    assert.equal(h.state.store.outbox.pending().length, 1)
  } finally {
    h.close()
  }
})

/** Move deadlines the test moves by hand: `advance` fires what is due and lets the promises run. */
function commandTimers() {
  let now = 0
  const armed = new Set()
  return {
    now: () => now,
    setTimeout(callback, ms) {
      const handle = { callback, at: now + ms }
      armed.add(handle)
      return handle
    },
    clearTimeout(handle) {
      armed.delete(handle)
    },
    async advance(ms) {
      now += ms
      for (let round = 0; round < 20; round += 1) {
        for (const handle of [...armed].filter(entry => entry.at <= now).sort((a, b) => a.at - b.at)) {
          armed.delete(handle)
          handle.callback()
        }
        await new Promise(resolve => setImmediate(resolve))
      }
    },
  }
}

/** Let queued work run as far as it can without any time passing. */
async function settled() {
  for (let round = 0; round < 20; round += 1) await new Promise(resolve => setImmediate(resolve))
}

/** Insert a raw `board_operation` row, as a crash, a repair or another build could leave it. */
function rawRecord(store, operationId, json, at, fingerprint = 'f') {
  store.transaction(tx => {
    tx.run(`INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
            VALUES (?, 'default', 'T-9', ?, ?, ?)`, operationId, fingerprint, json, at)
  })
}

/** Ids of every stored move record, read straight from the table. */
function storedIds(store) {
  return store.read(reader => reader.all('SELECT operation_id FROM board_operation ORDER BY operation_id')).map(row => row.operation_id)
}

test('S5-01: a pending rezone outlives the retention window and a closed and reopened store, and its replay finishes it once', async () => {
  const clock = manualClock()
  const dir = tempDir()
  let state = await openState(dir)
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
    state.close()

    // Past retention, after a cold restart: the prune runs before the replay and
    // must not take the pending record with it.
    clock.advance(controller.BOARD_OPERATION_RETENTION_MS + 1)
    state = await openState(dir)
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
    // Rows this build cannot read: malformed JSON, a pending field that is not an
    // object, JSON that is not an object, and objects missing an outcome's fields
    // (a NULL from a missing field must not leave a row neither pruned nor listed).
    const unreadable = {
      'op-garbled': '{not json',
      'op-null': '{"pending":null,"command":"board.rezone","operationId":"op-null","taskId":"T-9"}',
      'op-empty': '{}',
      'op-partial': '{"command":"board.rezone"}',
      'op-nocommand': '{"command":null,"operationId":"x","taskId":"y"}',
      'op-array': '[]',
      'op-text': '"x"',
      'op-number': '123',
      'op-jsonnull': 'null',
    }
    for (const [id, json] of Object.entries(unreadable)) rawRecord(h.state.store, id, json, clock.now())
    assert.deepEqual(h.commands.unresolved(), [], 'nothing is past the window yet')

    clock.advance(3_600_001)
    h.state.store.transaction(tx => {
      tx.outbox.markDelivered('board.placement:op-done')
      storage.pruneOutbox(tx, { olderThan: Number.MAX_SAFE_INTEGER })
    })
    // Exactly at the cutoff: a finished record written now minus the window stays.
    h.state.store.transaction(tx => {
      tx.run(`INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
              SELECT 'op-cutoff', view_id, task_id, fingerprint, replace(outcome_json, 'op-done', 'op-cutoff'), ?
              FROM board_operation WHERE operation_id = 'op-done'`, clock.now() - 1000)
    })
    const again = await h.board.fresh()
    const next = await h.commands.move({ ...dropOf(again, 'T-2', { beforeTaskId: 'T-3' }), operationId: 'op-trigger' })
    assert.equal(next.ok, true, JSON.stringify(next))

    const kept = storedIds(h.state.store)
    assert.equal(kept.includes('op-done'), false, 'the old finished record is deleted, not merely unreadable')
    assert.ok(kept.includes('op-cutoff'), 'a record exactly at the cutoff stays')
    assert.equal(h.persistence.operation('op-pending').pending.reason, 'waits on the vendor', 'the pending record stays')
    for (const id of Object.keys(unreadable)) assert.ok(kept.includes(id), `${id} is not deleted silently`)

    const queue = h.commands.unresolved()
    assert.deepEqual(queue.map(entry => [entry.operationId, entry.status]).sort(), [
      ...Object.keys(unreadable).map(id => [id, 'unreadable']),
      ['op-pending', 'pending'],
    ].sort())
    const waiting = queue.find(entry => entry.operationId === 'op-pending')
    assert.equal(waiting.taskId, 'T-1')
    assert.equal(waiting.pending.toState, 'blocked')
    assert.match(waiting.fingerprint, /^[0-9a-f]{32}$/)
  } finally {
    h.close()
  }
})

test('S5-01: the recovery queue pages through every record without loss or overlap', async () => {
  const clock = manualClock()
  const h = await harness([task('T-1')], { clock, commandOptions: { retentionMs: 1000 } })
  try {
    for (let index = 0; index < 105; index += 1) {
      rawRecord(h.state.store, `op-${String(index).padStart(3, '0')}`, '{}', clock.now() + (index % 7))
    }
    clock.advance(10_000)
    const first = h.commands.unresolved()
    assert.equal(first.length, 100)
    const rest = h.commands.unresolved({ after: first.at(-1) })
    assert.equal(rest.length, 5)
    const all = [...first, ...rest].map(entry => entry.operationId)
    assert.equal(new Set(all).size, 105, 'no record is listed twice, none is missed')
    assert.deepEqual(h.commands.unresolved({ limit: 3 }).map(entry => entry.operationId), all.slice(0, 3))
  } finally {
    h.close()
  }
})

test('S5-01: an unreadable recovery queue is a typed failure, never an empty one', () => {
  const base = { board: { fresh: async () => { throw new Error('unused') } }, resolveGraph: () => undefined, clock: manualClock() }
  const throwing = controller.createBoardCommandService({ ...base, persistence: () => { throw new Error('store locked') } })
  assert.throws(() => throwing.unresolved(), error => error.code === 'ADAPTER_UNAVAILABLE')
  const failingRead = controller.createBoardCommandService({
    ...base,
    persistence: () => ({ unresolvedOperations: () => { throw new Error('SQLITE_BUSY') } }),
  })
  assert.throws(() => failingRead.unresolved(), error => error.code === 'ADAPTER_UNAVAILABLE')
  const none = controller.createBoardCommandService({ ...base, persistence: () => undefined })
  assert.deepEqual(none.unresolved(), [], 'no tables at all is an empty queue')
})

test('S5-01: a transition the graph refused leaves no pending record behind', async () => {
  const graph = memoryGraph([task('T-1')])
  graph.transition = async () => {
    throw new core.MyWorkError('STALE_REVISION', 'task T-1 moved on')
  }
  const h = await harness([], { graph })
  try {
    const outcome = await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-refused'))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.details.stateChanged, false)
    assert.equal(h.persistence.operation('op-refused'), undefined, 'a move that provably did not start leaves nothing to finish')
  } finally {
    h.close()
  }
})

test('S5-01: a pending move another writer overtook is refused once and its record dropped', async () => {
  const h = await harness([task('T-1'), task('T-2')], { wrapPersistence: failingWrites(1) })
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-overtaken')
    assert.equal((await h.commands.move(intent)).ok, false)
    h.graph.put(task('T-1', 'cancelled', { revision: 3 }))
    const retry = await h.commands.move(intent)
    assert.equal(retry.ok, false)
    assert.equal(retry.error.code, 'STALE_COLUMN_REVISION')
    assert.equal(h.persistence.operation('op-overtaken'), undefined, 'the record no longer waits for a retry that is always stale')
  } finally {
    h.close()
  }
})

test('S5-01: an operator finishes or discards what the recovery queue lists', async () => {
  const clock = manualClock()
  const h = await harness([task('T-1'), task('T-2'), task('T-3')], {
    clock,
    commandOptions: { retentionMs: 1000 },
    wrapPersistence: failingWrites(1),
  })
  try {
    assert.equal((await h.commands.move(blockOf(await h.board.fresh(), 'T-1', 'op-landed', 'vendor'))).ok, false)
    // A pending record whose state change never landed (the task is still ready).
    h.persistence.beginOperation('default', {
      fingerprint: 'fp-never',
      pending: { operationId: 'op-never', taskId: 'T-2', fromState: 'ready', toState: 'blocked', zone: 'blocked', reason: 'never' },
      at: clock.now(),
    })
    rawRecord(h.state.store, 'op-bad', '{}', clock.now(), 'fp-bad')
    clock.advance(5_000)
    const queue = Object.fromEntries(h.commands.unresolved().map(entry => [entry.operationId, entry]))
    assert.deepEqual(Object.keys(queue).sort(), ['op-bad', 'op-landed', 'op-never'])

    const wrong = await h.commands.resolve({ operationId: 'op-landed', fingerprint: 'not-it', decision: 'finish' })
    assert.equal(wrong.ok, false)
    assert.equal(wrong.error.code, 'TASK_CONFLICT', 'a decision about another version of the record is refused')

    const finished = await h.commands.resolve({ operationId: 'op-landed', fingerprint: queue['op-landed'].fingerprint, decision: 'finish' })
    assert.equal(finished.ok, true, JSON.stringify(finished))
    assert.equal(finished.value.decision, 'finished')
    assert.equal(finished.value.move.toState, 'blocked')
    const card = (await h.board.fresh()).zones.find(zone => zone.zone === 'blocked').cards.find(entry => entry.taskId === 'T-1')
    assert.equal(card.moveReason, 'vendor', 'the stored reason lands with the card')
    assert.ok(h.persistence.operation('op-landed').outcome !== undefined)
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }], 'finishing moved nothing in the graph')

    const never = await h.commands.resolve({ operationId: 'op-never', fingerprint: 'fp-never', decision: 'finish' })
    assert.equal(never.ok, false)
    assert.equal(never.error.details.stateChanged, false, 'a move that never landed is not "finished"')
    const dropped = await h.commands.resolve({ operationId: 'op-never', fingerprint: 'fp-never', decision: 'discard' })
    assert.equal(dropped.ok && dropped.value.decision, 'discarded')

    const bad = await h.commands.resolve({ operationId: 'op-bad', fingerprint: 'fp-bad', decision: 'discard' })
    assert.equal(bad.ok, true)
    assert.equal(storedIds(h.state.store).includes('op-bad'), false)

    const done = await h.commands.resolve({ operationId: 'op-landed', fingerprint: queue['op-landed'].fingerprint, decision: 'discard' })
    assert.equal(done.ok, false, 'a finished record is a retry\'s answer, never discarded')
    assert.deepEqual(h.commands.unresolved(), [])
  } finally {
    h.close()
  }
})

test('S5-01: writing over a corrupt record of the same key fails no statement and overwrites nothing', async () => {
  const h = await harness([task('T-1')])
  try {
    rawRecord(h.state.store, 'op-corrupt', '{not json', 1, 'fp-same')
    const outcome = {
      operationId: 'op-corrupt', command: 'board.reorder', taskId: 'T-1', fromState: 'ready', toState: 'ready',
      zone: 'ready', order: 'a0', boardRevision: 1, replayed: false,
    }
    // Same fingerprint, so the upsert's own guard is what meets the malformed JSON.
    h.persistence.writePlacements('default', [], { fingerprint: 'fp-same', outcome, at: 2 })
    h.persistence.updateOperation(outcome)
    const raw = h.state.store.read(reader => reader.get("SELECT outcome_json FROM board_operation WHERE operation_id = 'op-corrupt'"))
    assert.equal(raw.outcome_json, '{not json', 'the corrupt row is left for the operator, not overwritten')
  } finally {
    h.close()
  }
})

test('board events: an unreadable operation blocks a move until the operator discards it', async () => {
  const h = await harness([task('T-1')])
  try {
    rawRecord(h.state.store, 'op-unreadable', '{not json', 1, 'old-fingerprint')
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-unreadable')
    const refused = await h.commands.move(intent)
    assert.equal(refused.ok, false, 'an unreadable record is not an unused key')
    assert.deepEqual(h.graph.transitions, [], 'nothing changes before the unreadable record is resolved')
    assert.equal(h.persistence.placements('default').size, 0)
    assert.equal(h.state.store.outbox.pending().length, 0)
    const raw = h.state.store.read(reader => reader.get("SELECT outcome_json FROM board_operation WHERE operation_id = 'op-unreadable'"))
    assert.equal(raw.outcome_json, '{not json')
    const discarded = await h.commands.resolve({ operationId: 'op-unreadable', fingerprint: 'old-fingerprint', decision: 'discard' })
    assert.equal(discarded.ok && discarded.value.decision, 'discarded')
    const moved = await h.commands.move(intent)
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }])
    assert.equal(h.state.store.outbox.pending().length, 1)
  } finally {
    h.close()
  }
})

test('board events: a corrupt result blocks an exact retry even with its original fingerprint', async () => {
  const h = await harness([task('T-1')])
  try {
    const intent = blockOf(await h.board.fresh(), 'T-1', 'op-corrupt-result')
    assert.equal((await h.commands.move(intent)).ok, true)
    h.graph.put(task('T-1', 'ready', { revision: 3 }))
    h.state.store.transaction(tx => tx.run(
      'UPDATE board_operation SET outcome_json = ? WHERE operation_id = ?',
      '{not json', intent.operationId,
    ))
    const refused = await h.commands.move(intent)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(refused.error.details.stateUnknown, true)
    assert.deepEqual(h.graph.transitions, [{ id: 'T-1', to: 'blocked' }], 'the corrupt result cannot be mistaken for a new request')
    assert.equal((await h.graph.get('T-1')).state, 'ready')
    const fingerprint = h.persistence.operation(intent.operationId).fingerprint
    const discarded = await h.commands.resolve({ operationId: intent.operationId, fingerprint, decision: 'discard' })
    assert.equal(discarded.ok, false, 'an existing event must keep its key reserved even when the result is corrupt')
    assert.ok(h.persistence.operation(intent.operationId) !== undefined)
    h.state.store.transaction(tx => {
      tx.outbox.markDelivered('board.placement:op-corrupt-result')
      storage.pruneOutbox(tx, { olderThan: Number.MAX_SAFE_INTEGER })
    })
    assert.equal((await h.commands.resolve({ operationId: intent.operationId, fingerprint, decision: 'discard' })).ok, true)
  } finally {
    h.close()
  }
})

test('S5-02: move budgets are validated, so a typo cannot turn every deadline into "now"', () => {
  const base = { board: { fresh: async () => { throw new Error('unused') } }, resolveGraph: () => undefined, persistence: () => undefined, clock: manualClock() }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
    assert.throws(() => controller.createBoardCommandService({ ...base, commandTimeoutMs: bad }), TypeError, `commandTimeoutMs ${String(bad)}`)
    assert.throws(() => controller.createBoardCommandService({ ...base, graphTimeoutMs: bad }), TypeError, `graphTimeoutMs ${String(bad)}`)
  }
  assert.throws(() => controller.createBoardCommandService({ ...base, retentionMs: Number.NaN }), TypeError)
  assert.equal(controller.BOARD_TIMER_MAX_MS, 2 ** 31 - 1)
})

test('S5-02: a board read stuck inside a move is bounded by the move deadline, not by the graph budget', async () => {
  const graph = memoryGraph([task('H-1'), task('H-2')])
  const timers = commandTimers()
  const h = await harness([], { graph, commandOptions: { commandTimeoutMs: 40, graphTimeoutMs: 60_000, timers } })
  try {
    const seen = await h.board.fresh()
    const tasks = await graph.list()
    let release
    graph.list = () => new Promise(resolve => {
      release = resolve
    })
    const stuck = h.commands.move({ ...dropOf(seen, 'H-1', { beforeTaskId: 'H-2' }), operationId: 'op-stuck' })
    await settled()
    await timers.advance(40)
    const answer = await stuck
    assert.equal(answer.ok, false, 'the move is answered while the read still hangs')
    assert.equal(answer.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(answer.error.details.stateChanged, false)
    assert.equal(answer.error.details.timedOut, true)
    assert.equal(h.persistence.operation('op-stuck'), undefined, 'nothing was recorded for a move that never started')

    const behind = h.commands.move({ ...dropOf(seen, 'H-1', { beforeTaskId: 'H-2' }), operationId: 'op-behind' })
    await settled()
    await timers.advance(40)
    assert.equal((await behind).ok, false, 'the next move is bounded too, not stuck behind the old read')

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
  const timers = commandTimers()
  const h = await harness([], { graph, commandOptions: { commandTimeoutMs: 60, timers } })
  try {
    const seen = await h.board.fresh()
    const answers = Promise.all([
      h.commands.move(blockOf(seen, 'Q-1', 'op-hung')),
      h.commands.move({ ...dropOf(seen, 'Q-3', { beforeTaskId: 'Q-2' }), operationId: 'op-q2' }),
      h.commands.move({ ...dropOf(seen, 'Q-2', { beforeTaskId: 'Q-1' }), operationId: 'op-q3' }),
    ])
    await settled()
    await timers.advance(60)
    const [hung, second, third] = await answers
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

test('S5-02: a retry that expires in the queue answers the outcome already recorded under its key', async () => {
  const graph = memoryGraph([task('R-1'), task('R-2'), task('R-3')])
  const transition = graph.transition.bind(graph)
  const timers = commandTimers()
  const h = await harness([], { graph, commandOptions: { commandTimeoutMs: 50, timers } })
  try {
    const intent = { ...dropOf(await h.board.fresh(), 'R-2', { beforeTaskId: 'R-1' }), operationId: 'op-once' }
    const first = await h.commands.move(intent)
    assert.equal(first.ok, true)

    graph.transition = () => new Promise(() => {})
    const ahead = h.commands.move(blockOf(await h.board.fresh(), 'R-3', 'op-ahead'))
    const retry = h.commands.move(intent)
    await settled()
    await timers.advance(50)
    const replayed = await retry
    assert.equal(replayed.ok, true, `the lost answer is replayed, not denied: ${JSON.stringify(replayed)}`)
    assert.equal(replayed.value.replayed, true)
    assert.equal(replayed.value.order, first.value.order)
    await ahead
    graph.transition = transition
  } finally {
    h.close()
  }
})

test('S5-02: a retry of a pending move that times out before asking the graph is unknown, not "not moved"', async () => {
  const graph = memoryGraph([task('P-1'), task('P-2')])
  const timers = commandTimers()
  const h = await harness([], { graph, commandOptions: { commandTimeoutMs: 40, graphTimeoutMs: 60_000, timers }, wrapPersistence: failingWrites(1) })
  try {
    const intent = blockOf(await h.board.fresh(), 'P-1', 'op-p')
    assert.equal((await h.commands.move(intent)).error.details.stateChanged, true)
    let release
    const tasks = await graph.list()
    graph.list = () => new Promise(resolve => {
      release = resolve
    })
    const retry = h.commands.move(intent)
    await settled()
    await timers.advance(40)
    const answer = await retry
    assert.equal(answer.ok, false)
    assert.equal(answer.error.details.stateUnknown, true)
    assert.equal(answer.error.details.stateChanged, undefined)
    release(tasks)
  } finally {
    h.close()
  }
})

test('S5-02: a move whose follow-up read is degraded keeps the revision it was decided against', async () => {
  const graph = memoryGraph([task('D-1'), task('D-2')])
  const h = await harness([], {
    graph,
    wrapPersistence: inner => ({
      ...inner,
      writePlacements(...args) {
        inner.writePlacements(...args)
        graph.failList = new Error('bd went away')
      },
    }),
  })
  try {
    const seen = await h.board.fresh()
    const outcome = await h.commands.move({ ...dropOf(seen, 'D-2', { beforeTaskId: 'D-1' }), operationId: 'op-degraded' })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.value.boardRevision, seen.boardRevision, 'no revision of a degraded picture is reported as the move\'s')
    assert.equal(h.persistence.operation('op-degraded').columns, undefined, 'no zone change is recorded from a degraded read')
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
    const placement = h.persistence.placements('default').get('T-1')
    h.persistence.beginOperation('default', {
      fingerprint: before.fingerprint,
      pending: { operationId: 'op-done', taskId: 'T-1', fromState: 'ready', toState: 'cancelled', zone: 'cancelled' },
      at: 99,
    })
    h.persistence.writePlacements('default', [{
      taskId: 'T-1', zone: 'cancelled', exactState: 'cancelled', order: 'changed',
      columnRevision: 99, boardRevision: 99,
    }], {
      fingerprint: before.fingerprint,
      outcome: { ...before.outcome, toState: 'cancelled', zone: 'cancelled' },
      at: 99,
    })
    assert.deepEqual(h.persistence.operation('op-done').outcome, before.outcome, 'the first finished outcome stays the answer')
    assert.equal(h.persistence.operation('op-done').pending, undefined)
    assert.deepEqual(h.persistence.placements('default').get('T-1'), placement, 'a rejected duplicate finish cannot rewrite the placement')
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
