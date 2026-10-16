/**
 * The live read-only board service (B-13, B-16): what it reads, and what it says
 * when it cannot read.
 *
 * The rule under test is that a board never lies by omission. No task graph is
 * `unavailable`; a graph that can only answer part of the question is `degraded`
 * with the zones it could not see named; a graph that throws is `degraded` with
 * the time of the last good snapshot — and in no case does a failed read turn
 * into an empty board.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

const TASK_ZONES = contracts.BOARD_ZONES.filter(zone => zone !== 'ideas')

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

/** A clock the test moves by hand. */
function manualClock(start = 1000) {
  let now = start
  return {
    now: () => now,
    advance(ms) {
      now += ms
    },
  }
}

/** A graph with `list()`, whose content and failure the test controls. */
function listGraph(initial = []) {
  const graph = {
    tasks: initial,
    failure: undefined,
    listCalls: 0,
    gate: undefined,
    async list() {
      graph.listCalls += 1
      if (graph.gate !== undefined) await graph.gate
      if (graph.failure !== undefined) throw graph.failure
      return graph.tasks
    },
    async ready() {
      throw new Error('ready must not be used when list() exists')
    },
    async blocked() {
      throw new Error('blocked must not be used when list() exists')
    },
    async get() {
      throw new Error('get must not be used when list() exists')
    },
  }
  return graph
}

/** A graph without `list()`: only `ready`, `blocked` and `get` answer. */
function narrowGraph(tasks) {
  const calls = { ready: 0, blocked: 0, get: [] }
  const byId = new Map(tasks.map(entry => [entry.id, entry]))
  return {
    calls,
    async ready() {
      calls.ready += 1
      return tasks.filter(entry => entry.state === 'ready').map(entry => ({ id: entry.id, state: entry.state }))
    },
    async blocked() {
      calls.blocked += 1
      return tasks
        .filter(entry => entry.state === 'blocked')
        .map(entry => ({ id: entry.id, state: entry.state, blockedBy: [] }))
    },
    async get(id) {
      calls.get.push(id)
      const found = byId.get(id)
      if (found === undefined) throw new Error(`no task ${id}`)
      return found
    },
  }
}

function service(graph, extra = {}) {
  const clock = extra.clock ?? manualClock()
  return {
    clock,
    board: controller.createBoardReadService({
      resolveGraph: () => graph,
      clock,
      epoch: 'e1',
      ...extra,
    }),
  }
}

const zoneOf = (snapshot, zone) => snapshot.zones.find(entry => entry.zone === zone)

test('no task graph registered is unavailable, has no zones, and is never an empty board', async () => {
  const { board } = service(undefined)
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'unavailable')
  assert.deepEqual(snapshot.zones, [])
  assert.equal(Object.hasOwn(snapshot, 'degraded'), false)
  assert.equal(snapshot.boardRevision, 1)
  assert.equal(snapshot.viewId, 'default')
})

test('a graph with list() is read whole: every state lands in its zone and the panel is ready', async () => {
  const graph = listGraph(contracts.TASK_STATES.map((state, index) => task(`T-${String(index).padStart(2, '0')}`, state)))
  const { board, clock } = service(graph)
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'ready')
  assert.equal(Object.hasOwn(snapshot, 'degraded'), false)
  assert.deepEqual(snapshot.zones.map(entry => entry.zone), TASK_ZONES)
  assert.equal(snapshot.generatedAt, clock.now())
  assert.equal(snapshot.workspaceId, 'ws')
  for (const entry of snapshot.zones) {
    for (const card of entry.cards) assert.equal(card.zone, contracts.ZONE_BY_STATE[card.exactState])
  }
  assert.equal(snapshot.zones.reduce((total, entry) => total + entry.cards.length, 0), 16)
  assert.equal(graph.listCalls, 1)
})

test('a healthy graph with no tasks is empty, not unavailable and not degraded', async () => {
  const { board } = service(listGraph([]))
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'empty')
  assert.equal(snapshot.zones.length, TASK_ZONES.length)
})

test('a read never moves the revision; a change does, once', async () => {
  const graph = listGraph([task('T-1')])
  const { board } = service(graph)
  const first = await board.snapshot()
  const second = await board.snapshot()
  const third = await board.snapshot()
  assert.equal(second.boardRevision, first.boardRevision)
  assert.equal(third.cursor, first.cursor)
  assert.equal(graph.listCalls, 3)
  graph.tasks = [task('T-1'), task('T-2', 'done')]
  const changed = await board.snapshot()
  assert.equal(changed.boardRevision, first.boardRevision + 1)
  assert.notEqual(changed.cursor, first.cursor)
})

test('concurrent snapshot() calls share one in-flight read', async () => {
  const graph = listGraph([task('T-1')])
  let release
  graph.gate = new Promise(resolve => {
    release = resolve
  })
  const { board } = service(graph)
  const pending = [board.snapshot(), board.snapshot(), board.snapshot()]
  release()
  const results = await Promise.all(pending)
  assert.equal(graph.listCalls, 1, 'one read served three callers')
  assert.equal(results[0], results[1])
  assert.equal(results[1], results[2])
  // The in-flight slot is freed afterwards.
  await board.snapshot()
  assert.equal(graph.listCalls, 2)
})

test('without list() the board unions ready and blocked, reads each with get(), and is partial-read degraded', async () => {
  const graph = narrowGraph([
    task('T-1', 'ready'),
    task('T-2', 'blocked'),
    task('T-3', 'executing'),
    task('T-4', 'done'),
  ])
  const { board, clock } = service(graph)
  const snapshot = await board.snapshot()
  assert.equal(graph.calls.ready, 1)
  assert.equal(graph.calls.blocked, 1)
  assert.deepEqual([...graph.calls.get].sort(), ['T-1', 'T-2'])
  assert.equal(snapshot.panelState, 'degraded')
  assert.equal(snapshot.degraded.reason, 'partial-read')
  assert.equal(snapshot.degraded.snapshotAt, clock.now())
  // Exactly the zones those two queries cannot see.
  assert.deepEqual(snapshot.degraded.staleZones, ['backlog', 'in-progress', 'review', 'error', 'done', 'cancelled'])
  assert.deepEqual(zoneOf(snapshot, 'ready').cards.map(card => card.taskId), ['T-1'])
  assert.deepEqual(zoneOf(snapshot, 'blocked').cards.map(card => card.taskId), ['T-2'])
  assert.equal(zoneOf(snapshot, 'in-progress').cards.length, 0)
})

test('a ref in both answers is read once', async () => {
  const graph = narrowGraph([task('T-1', 'ready')])
  graph.blocked = async () => [{ id: 'T-1', state: 'ready', blockedBy: [] }]
  const { board } = service(graph)
  const snapshot = await board.snapshot()
  assert.equal(zoneOf(snapshot, 'ready').cards.length, 1)
})

test('a partial read that stays partial does not move the revision on every poll', async () => {
  const graph = narrowGraph([task('T-1', 'ready')])
  const { board, clock } = service(graph)
  const first = await board.snapshot()
  clock.advance(5000)
  const second = await board.snapshot()
  assert.equal(second.boardRevision, first.boardRevision)
  assert.equal(second.degraded.snapshotAt, first.degraded.snapshotAt)
  assert.equal(second.generatedAt, first.generatedAt + 5000)
})

test('a throwing read is degraded and never empty, even before any good read', async () => {
  const graph = listGraph([])
  const failure = Object.assign(new Error('secret /home/user/.dsh path'), { code: 'ADAPTER_UNAVAILABLE' })
  graph.failure = failure
  const { board, clock } = service(graph)
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'degraded')
  assert.equal(snapshot.degraded.reason, 'adapter-unavailable')
  assert.equal(snapshot.degraded.snapshotAt, clock.now(), 'no good read yet: now')
  assert.deepEqual(snapshot.degraded.staleZones, TASK_ZONES)
  assert.deepEqual(snapshot.zones.map(entry => entry.zone), TASK_ZONES)
  assert.ok(snapshot.zones.every(entry => entry.cards.length === 0))
  // The detail names the code and nothing else: no message, path or stack.
  assert.match(snapshot.degraded.detail, /ADAPTER_UNAVAILABLE/)
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|\.dsh|\bat\s/)
})

test('after a good read, a failure keeps the last good cards and the time of that read', async () => {
  const graph = listGraph([task('T-1', 'ready'), task('T-2', 'done')])
  const { board, clock } = service(graph)
  const good = await board.snapshot()
  const goodAt = clock.now()
  clock.advance(60_000)
  graph.failure = new Error('bd is down')
  const down = await board.snapshot()
  assert.equal(down.panelState, 'degraded')
  assert.equal(down.degraded.reason, 'adapter-unavailable')
  assert.equal(down.degraded.snapshotAt, goodAt)
  assert.equal(down.generatedAt, clock.now())
  assert.deepEqual(down.degraded.staleZones, TASK_ZONES)
  assert.deepEqual(zoneOf(down, 'ready').cards.map(card => card.taskId), ['T-1'])
  assert.deepEqual(zoneOf(down, 'done').cards.map(card => card.taskId), ['T-2'])
  // Zone contents did not change, only the envelope did.
  assert.deepEqual(
    down.zones.map(entry => entry.columnRevision),
    good.zones.map(entry => entry.columnRevision),
  )
  assert.equal(down.boardRevision, good.boardRevision + 1)

  // Still down: nothing moves, however long it stays down.
  clock.advance(60_000)
  const stillDown = await board.snapshot()
  assert.equal(stillDown.boardRevision, down.boardRevision)
  assert.equal(stillDown.cursor, down.cursor)
  assert.equal(stillDown.degraded.snapshotAt, goodAt)

  // Back up: ready again, degradation gone, revision moves forward.
  graph.failure = undefined
  const healed = await board.snapshot()
  assert.equal(healed.panelState, 'ready')
  assert.equal(Object.hasOwn(healed, 'degraded'), false)
  assert.equal(healed.boardRevision, down.boardRevision + 1)
})

test('a failure to resolve the graph is a failed read too', async () => {
  const clock = manualClock()
  const board = controller.createBoardReadService({
    resolveGraph: () => {
      throw new Error('registry exploded')
    },
    clock,
    epoch: 'e1',
  })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'degraded')
  assert.equal(snapshot.degraded.reason, 'adapter-unavailable')
})

test('a graph that answers a duplicated task id is degraded, keeps the last good cards, and does not throw', async () => {
  const graph = listGraph([task('T-1', 'ready')])
  const { board } = service(graph)
  const good = await board.snapshot()
  graph.tasks = [task('T-1', 'ready'), task('T-1', 'done')]
  const bad = await board.snapshot()
  assert.equal(bad.panelState, 'degraded')
  assert.equal(bad.degraded.reason, 'reconciliation-pending')
  assert.match(bad.degraded.detail, /TASK_CONFLICT/)
  assert.deepEqual(zoneOf(bad, 'ready').cards.map(card => card.taskId), ['T-1'])
  assert.equal(zoneOf(bad, 'done').cards.length, 0)
  assert.equal(bad.boardRevision, good.boardRevision + 1)
})

test('losing and regaining the adapter walks unavailable then ready and continues the revisions', async () => {
  const graph = listGraph([task('T-1')])
  let present = true
  const clock = manualClock()
  const board = controller.createBoardReadService({
    resolveGraph: () => (present ? graph : undefined),
    clock,
    epoch: 'e1',
  })
  const first = await board.snapshot()
  present = false
  const gone = await board.snapshot()
  assert.equal(gone.panelState, 'unavailable')
  assert.equal(gone.boardRevision, first.boardRevision + 1)
  present = true
  const back = await board.snapshot()
  assert.equal(back.panelState, 'ready')
  assert.equal(back.boardRevision, gone.boardRevision + 1)
  assert.equal(zoneOf(back, 'ready').columnRevision, zoneOf(first, 'ready').columnRevision)
})

test('attempt counts come from attemptsOf, and a failing lookup only drops that card count', async () => {
  const graph = listGraph([task('T-1', 'executing'), task('T-2', 'failed'), task('T-3', 'ready')])
  const { board } = service(graph, {
    attemptsOf: async id => {
      if (id === 'T-2') throw new Error('records unreadable')
      if (id === 'T-3') return -4
      return 3
    },
  })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'ready')
  assert.equal(zoneOf(snapshot, 'in-progress').cards[0].attemptCount, 3)
  assert.equal(Object.hasOwn(zoneOf(snapshot, 'error').cards[0], 'attemptCount'), false)
  assert.equal(Object.hasOwn(zoneOf(snapshot, 'ready').cards[0], 'attemptCount'), false)
})

test('the snapshot is JSON-serialisable and survives a round trip unchanged', async () => {
  const { board } = service(listGraph([task('T-1', 'ready', { priority: 2 }), task('T-2', 'done', { completedAt: 7 })]))
  const snapshot = await board.snapshot()
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot)
})

test('the board service refuses a blank epoch and a non-positive poll interval', () => {
  const base = { resolveGraph: () => undefined, clock: manualClock() }
  assert.throws(() => controller.createBoardReadService({ ...base, epoch: '' }), TypeError)
  assert.throws(() => controller.createBoardReadService({ ...base, epoch: 'e', pollIntervalMs: 0 }), TypeError)
  assert.throws(() => controller.createBoardReadService({ ...base, epoch: 'e', pollIntervalMs: 1.5 }), TypeError)
  assert.equal(controller.BOARD_POLL_INTERVAL_MS, 4000)
})

test('creating the service reads nothing', () => {
  let resolved = 0
  controller.createBoardReadService({
    resolveGraph: () => {
      resolved += 1
      return undefined
    },
    clock: manualClock(),
    epoch: 'e',
  })
  assert.equal(resolved, 0)
})

test('a graph that has never been readable keeps one degradation, however long the clock runs', async () => {
  const graph = listGraph([])
  graph.failure = new Error('never up')
  const { board, clock } = service(graph)
  const first = await board.snapshot()
  clock.advance(120_000)
  const second = await board.snapshot()
  assert.equal(second.degraded.snapshotAt, first.degraded.snapshotAt)
  assert.equal(second.boardRevision, first.boardRevision)
  assert.equal(second.cursor, first.cursor)
})

test('review m4: within freshMs a snapshot request is served without a new backend read', async () => {
  const graph = listGraph([task('T-1')])
  const { board, clock } = service(graph, { freshMs: 1000 })
  await board.snapshot()
  await board.snapshot()
  assert.equal(graph.listCalls, 1, 'a burst of requests costs one read')
  clock.advance(1000)
  await board.snapshot()
  assert.equal(graph.listCalls, 2, 'past the window the graph is read again')
  const { board: plain } = service(listGraph([task('T-1')]))
  await plain.snapshot()
  await plain.snapshot()
  assert.equal(controller.BOARD_FRESH_MS, 1000, 'the controller wires a one-second window')
})

test('review M1: stopping the board ends every subscription it still holds, once', async () => {
  const { board } = service(listGraph([task('T-1')]))
  const ended = []
  board.subscribe(() => {}, () => ended.push('a'))
  const unsubscribe = board.subscribe(() => {}, () => ended.push('b'))
  board.subscribe(() => {}, () => {
    ended.push('c')
    throw new Error('a broken end callback')
  })
  board.subscribe(() => {}, () => ended.push('d'))
  unsubscribe()
  board.stop()
  board.stop()
  assert.deepEqual(ended, ['a', 'c', 'd'], 'an unsubscribed listener is not ended; a throwing one does not stop the rest')
  const late = []
  board.subscribe(() => {}, () => late.push('late'))
  assert.deepEqual(late, ['late'], 'subscribing to a stopped board ends immediately')
})
