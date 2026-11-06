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

test('T10: the batched facts seam is called once with every card, and its facts reach the cards', async () => {
  const graph = listGraph([task('T-1', 'executing'), task('T-2', 'failed'), task('T-3', 'ready')])
  const calls = []
  const { board } = service(graph, {
    factsOf: tasks => {
      calls.push(tasks.map(entry => entry.id))
      // One batched answer for the whole read; the seam itself bounds and
      // isolates its families (covered by tests/board-facts.test.mjs).
      return new Map([
        ['T-1', { attemptCount: 3, attempt: { attemptId: 'A-1', state: 'running', live: true, startedAt: 100 } }],
        ['T-2', { attemptCount: 1 }],
        ['T-3', { attemptCount: 0 }],
      ])
    },
  })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'ready')
  assert.deepEqual(calls, [['T-1', 'T-2', 'T-3']], 'one call for the whole read, never one per card')
  assert.equal(zoneOf(snapshot, 'in-progress').cards[0].attemptCount, 3)
  assert.equal(zoneOf(snapshot, 'in-progress').cards[0].attempt.attemptId, 'A-1')
  assert.equal(zoneOf(snapshot, 'error').cards[0].attemptCount, 1)
  assert.equal(zoneOf(snapshot, 'ready').cards[0].attemptCount, 0)
  board.stop()
})

test('T10: a throwing facts seam leaves the board readable without facts, never a failed read', async () => {
  const graph = listGraph([task('T-1', 'executing')])
  const { board } = service(graph, {
    factsOf: () => {
      throw new Error('facts store exploded')
    },
  })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'ready')
  const card = zoneOf(snapshot, 'in-progress').cards[0]
  assert.equal(Object.hasOwn(card, 'attemptCount'), false)
  assert.equal(Object.hasOwn(card, 'provenance'), false)
  board.stop()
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

/** Timers whose one-shot callbacks the test fires by hand: the read deadline without real time. */
function manualTimers() {
  const pending = new Set()
  return {
    setInterval: () => ({}),
    clearInterval() {},
    setTimeout(callback, ms) {
      const handle = { callback, ms }
      pending.add(handle)
      return handle
    },
    clearTimeout(handle) {
      pending.delete(handle)
    },
    /** Run every armed one-shot callback, as if its time had come. */
    fire() {
      for (const handle of [...pending]) {
        pending.delete(handle)
        handle.callback()
      }
    },
    get armed() {
      return pending.size
    },
  }
}

/** A persistence double that records every write the read service makes. */
function recordingPersistence(placements = new Map()) {
  const writes = []
  return {
    writes,
    openView: () => ({ epoch: 'stored' }),
    placements: () => placements,
    saveProjection: (...args) => writes.push(['saveProjection', ...args]),
    forgetPlacements: (...args) => writes.push(['forgetPlacements', ...args]),
    clearReasons: (...args) => writes.push(['clearReasons', ...args]),
  }
}

test('S5-02: a read that outlives its budget is answered degraded, keeps the last good cards, and its late answer is dropped', async () => {
  const graph = listGraph([task('T-1'), task('T-2', 'blocked')])
  const timers = manualTimers()
  const { board } = service(graph, { timers, readTimeoutMs: 25 })
  const good = await board.snapshot()
  assert.equal(good.panelState, 'ready')
  assert.equal(timers.armed, 0, 'a finished read leaves no deadline armed')

  const frames = []
  board.subscribe(frame => frames.push(frame))
  let release
  graph.gate = new Promise(resolve => {
    release = resolve
  })
  graph.tasks = [task('T-1', 'done')]
  const pending = board.refresh()
  await Promise.resolve()
  assert.equal(timers.armed, 1, 'the read runs under a deadline')
  timers.fire()
  await pending
  const timedOut = board.current()
  assert.equal(timedOut.panelState, 'degraded')
  assert.equal(timedOut.degraded.reason, 'adapter-unavailable')
  assert.match(timedOut.degraded.detail, /READ_TIMEOUT/)
  assert.equal(timedOut.degraded.snapshotAt, good.generatedAt, 'the degradation names the last good read')
  const stale = await board.snapshot().catch(() => undefined)
  assert.ok(stale !== undefined)

  // The backend answers late: nothing it says reaches the board.
  const framesBefore = frames.length
  const revisionBefore = board.current().boardRevision
  graph.gate = undefined
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(board.current().boardRevision, revisionBefore, 'the late answer moves no revision')
  assert.equal(frames.length, framesBefore, 'the late answer publishes no frame')
  board.stop()
})

test('S5-02: while a timed-out read is still running in the backend, the graph is not asked again', async () => {
  const graph = listGraph([task('T-1')])
  const timers = manualTimers()
  const { board } = service(graph, { timers, readTimeoutMs: 25 })
  let release
  graph.gate = new Promise(resolve => {
    release = resolve
  })
  const first = board.snapshot()
  await Promise.resolve()
  timers.fire()
  assert.equal((await first).panelState, 'degraded')
  assert.equal(graph.listCalls, 1)

  for (let poll = 0; poll < 5; poll += 1) {
    const again = await board.snapshot()
    assert.equal(again.panelState, 'degraded')
    assert.match(again.degraded.detail, /READ_PENDING/)
  }
  assert.equal(graph.listCalls, 1, 'five reads behind a hung one cost the backend no new call')
  assert.equal(timers.armed, 0, 'refused reads arm no deadline')

  graph.gate = undefined
  release()
  await new Promise(resolve => setImmediate(resolve))
  const recovered = await board.snapshot()
  assert.equal(recovered.panelState, 'ready', 'once the backend settles, reads resume')
  assert.equal(graph.listCalls, 2)
  board.stop()
})

test('S5-02: a timed-out or partial read leaves stored placements alone; only a complete read tidies', async () => {
  const graph = listGraph([task('T-1')])
  const timers = manualTimers()
  const placements = new Map([['GONE', { zone: 'ready', exactState: 'ready', order: 'a0' }]])
  const persistence = recordingPersistence(placements)
  const { board } = service(graph, { timers, readTimeoutMs: 25, persistence: () => persistence })
  let release
  graph.gate = new Promise(resolve => {
    release = resolve
  })
  const first = board.snapshot()
  await Promise.resolve()
  timers.fire()
  await first
  graph.gate = undefined
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(persistence.writes.filter(([name]) => name === 'forgetPlacements').length, 0, 'the timed-out read tidied nothing')
  await board.snapshot()
  assert.equal(persistence.writes.filter(([name]) => name === 'forgetPlacements').length, 1, 'the complete read does')
  board.stop()
})

test('S5-02: a read still running when the board stops saves no memo and tidies nothing', async () => {
  const graph = listGraph([task('T-1')])
  const persistence = recordingPersistence(new Map([['GONE', { zone: 'ready', exactState: 'ready', order: 'a0' }]]))
  const { board } = service(graph, { timers: manualTimers(), persistence: () => persistence })
  let release
  graph.gate = new Promise(resolve => {
    release = resolve
  })
  const reading = board.snapshot()
  await Promise.resolve()
  board.stop()
  graph.gate = undefined
  release()
  const answered = await reading
  assert.equal(answered.panelState, 'ready', 'its own caller still gets the board it read')
  assert.deepEqual(persistence.writes, [], 'nothing was written for a stopped board')
})

test('S5-02: read deadline options are validated', () => {
  const base = { resolveGraph: () => undefined, clock: manualClock(), epoch: 'e' }
  assert.throws(() => controller.createBoardReadService({ ...base, readTimeoutMs: 0 }), TypeError)
  assert.throws(() => controller.createBoardReadService({ ...base, maxDetachedReads: 0 }), TypeError)
  assert.equal(controller.BOARD_READ_TIMEOUT_MS, 30_000)
  assert.equal(controller.BOARD_MAX_DETACHED_READS, 1)
})

test('S5-02: a narrow graph whose blocked() fails at once still counts the ready() call left hanging', async () => {
  let readyCalls = 0
  const graph = {
    ready() {
      readyCalls += 1
      return new Promise(() => {})
    },
    async blocked() {
      throw Object.assign(new Error('bd blocked failed'), { code: 'ADAPTER_UNAVAILABLE' })
    },
    async get() {
      throw new Error('unused')
    },
  }
  const timers = manualTimers()
  const { board } = service(graph, { timers, readTimeoutMs: 25 })
  const first = board.snapshot()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(timers.armed, 1, 'the early failure does not end the read while ready() still runs')
  timers.fire()
  assert.match((await first).degraded.detail, /READ_TIMEOUT/)
  for (let poll = 0; poll < 4; poll += 1) {
    assert.match((await board.snapshot()).degraded.detail, /READ_PENDING/)
  }
  assert.equal(readyCalls, 1, 'the hung ready() is counted, so polls do not pile up new ones')
  board.stop()
})

test('S5-02: a hung adapter does not keep its replacement from being read', async () => {
  const hung = listGraph([task('T-1')])
  hung.gate = new Promise(() => {})
  const healthy = listGraph([task('T-2')])
  let graph = hung
  const timers = manualTimers()
  const board = controller.createBoardReadService({ resolveGraph: () => graph, clock: manualClock(), epoch: 'e1', timers, readTimeoutMs: 25 })
  const first = board.snapshot()
  await Promise.resolve()
  timers.fire()
  assert.equal((await first).panelState, 'degraded')
  assert.match((await board.snapshot()).degraded.detail, /READ_PENDING/)
  graph = healthy
  const replaced = await board.snapshot()
  assert.equal(replaced.panelState, 'ready', 'the new adapter is asked even though the old one never answered')
  assert.deepEqual(zoneOf(replaced, 'ready').cards.map(card => card.taskId), ['T-2'])
  board.stop()
})

test('S5-02: a partial read never tidies stored placements', async () => {
  const graph = narrowGraph([task('T-1')])
  const persistence = recordingPersistence(new Map([['GONE', { zone: 'ready', exactState: 'ready', order: 'a0' }]]))
  const { board } = service(graph, { timers: manualTimers(), persistence: () => persistence })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.degraded.reason, 'partial-read')
  assert.equal(persistence.writes.filter(([name]) => name === 'forgetPlacements' || name === 'clearReasons').length, 0)
  board.stop()
})

test('S5-02: polls behind a hung read move no revision and send no frame', async () => {
  const graph = listGraph([task('T-1')])
  const timers = manualTimers()
  const { board } = service(graph, { timers, readTimeoutMs: 25 })
  await board.snapshot()
  graph.gate = new Promise(() => {})
  const frames = []
  board.subscribe(frame => frames.push(frame))
  const timedOut = board.refresh()
  await Promise.resolve()
  timers.fire()
  await timedOut
  await board.refresh()
  const settled = { revision: board.current().boardRevision, frames: frames.length }
  for (let poll = 0; poll < 5; poll += 1) await board.refresh()
  assert.equal(board.current().boardRevision, settled.revision, 'READ_PENDING repeated does not tick the revision')
  assert.equal(frames.length, settled.frames, 'and notifies nobody')
  board.stop()
})

test('S5-02: a late answer saves no memo and leaves the last good cards in place', async () => {
  const graph = listGraph([task('T-1')])
  const timers = manualTimers()
  const persistence = recordingPersistence()
  const { board } = service(graph, { timers, readTimeoutMs: 25, persistence: () => persistence })
  await board.snapshot()
  let release
  graph.gate = new Promise(resolve => {
    release = resolve
  })
  graph.tasks = [task('T-1', 'done'), task('T-LATE')]
  const pending = board.refresh()
  await Promise.resolve()
  timers.fire()
  await pending
  const saves = persistence.writes.filter(([name]) => name === 'saveProjection').length
  graph.gate = undefined
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(persistence.writes.filter(([name]) => name === 'saveProjection').length, saves, 'the late answer saved nothing')
  // Fail the next read: the cards shown are the last good ones, not the late ones.
  graph.failure = Object.assign(new Error('down'), { code: 'ADAPTER_UNAVAILABLE' })
  const failed = await board.snapshot()
  assert.deepEqual(failed.zones.flatMap(zone => zone.cards.map(card => card.taskId)), ['T-1'])
  board.stop()
})

test('S5-02: the row config boardReadTimeoutMs is validated before any timer sees it', () => {
  assert.equal(controller.boardReadTimeoutOf(undefined), controller.BOARD_READ_TIMEOUT_MS)
  assert.equal(controller.boardReadTimeoutOf({ boardReadTimeoutMs: 5_000 }), 5_000)
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5000', 2 ** 31]) {
    assert.throws(() => controller.boardReadTimeoutOf({ boardReadTimeoutMs: bad }), TypeError, `boardReadTimeoutMs ${String(bad)}`)
  }
  const base = { resolveGraph: () => undefined, clock: manualClock(), epoch: 'e' }
  assert.throws(() => controller.createBoardReadService({ ...base, readTimeoutMs: 2 ** 31 }), TypeError)
})

/** A capability fixture, the way the controller publishes one. */
const ATTENTION_CAPABILITY = Object.freeze({
  reason: 'attempt-stalled',
  reasonSource: 'recorded',
  expectedRevision: 1,
  controllerEpoch: 3,
  actions: Object.freeze([Object.freeze({ action: 'retry', target: 'ready', noteRequired: false })]),
  missing: Object.freeze([]),
})

test('T10: the one facts seam carries the attention trigger and capability with the attempt facts', async () => {
  const graph = listGraph([task('T-1', 'needs-attention'), task('T-2', 'ready')])
  const calls = []
  const { board } = service(graph, {
    factsOf: tasks => {
      calls.push(tasks.map(entry => entry.id))
      return new Map([
        ['T-1', Object.freeze({
          attemptCount: 2,
          attention: Object.freeze({ reason: 'attempt-stalled' }),
          capabilities: Object.freeze({ resolveAttention: ATTENTION_CAPABILITY }),
        })],
        ['T-2', Object.freeze({ attemptCount: 2 })],
      ])
    },
  })
  const snapshot = await board.snapshot()
  // One seam, one call: the reader itself decides which family belongs to which
  // card (T10 replaced the per-family seams, so this seam sees every card).
  assert.deepEqual(calls, [['T-1', 'T-2']])
  const zone = contracts.ZONE_BY_STATE['needs-attention']
  const card = zoneOf(snapshot, zone).cards.find(entry => entry.taskId === 'T-1')
  assert.equal(card.attemptCount, 2)
  assert.deepEqual(card.attention, { reason: 'attempt-stalled' })
  assert.deepEqual(card.capabilities, { resolveAttention: ATTENTION_CAPABILITY })
  const readyCard = zoneOf(snapshot, 'ready').cards.find(entry => entry.taskId === 'T-2')
  assert.equal(readyCard.attemptCount, 2)
  assert.equal(readyCard.attention, undefined)
  assert.equal(readyCard.capabilities, undefined)
  board.stop()
})

test('T10: a throwing facts seam leaves the card without facts, never the board read failed', async () => {
  const graph = listGraph([task('T-1', 'needs-attention')])
  const { board } = service(graph, {
    factsOf: () => {
      throw new Error('facts store exploded')
    },
  })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'ready')
  const card = zoneOf(snapshot, contracts.ZONE_BY_STATE['needs-attention']).cards[0]
  assert.equal(card.attention, undefined)
  assert.equal(card.capabilities, undefined)
  board.stop()
})

test('T08-A2: the deployment command surface rides the snapshot once and is part of its revision', async () => {
  const graph = listGraph([task('T-1', 'ready')])
  let commands
  const { board } = service(graph, { commands: () => commands })
  const bare = await board.snapshot()
  assert.equal(Object.hasOwn(bare, 'commands'), false)
  commands = Object.freeze(['task.resolve-attention'])
  const withCommands = await board.snapshot()
  assert.deepEqual(withCommands.commands, ['task.resolve-attention'])
  assert.equal(withCommands.boardRevision, bare.boardRevision + 1)
  const again = await board.snapshot()
  assert.equal(again.boardRevision, withCommands.boardRevision)
  commands = undefined
  const cleared = await board.snapshot()
  assert.equal(Object.hasOwn(cleared, 'commands'), false)
  assert.equal(cleared.boardRevision, again.boardRevision + 1)
  board.stop()
})

test('T08-A2: a throwing command surface reads as no surface, like a throwing moves seam', async () => {
  const graph = listGraph([task('T-1', 'ready')])
  const { board } = service(graph, {
    commands: () => {
      throw new Error('no operator')
    },
  })
  const snapshot = await board.snapshot()
  assert.equal(snapshot.panelState, 'ready')
  assert.equal(Object.hasOwn(snapshot, 'commands'), false)
  board.stop()
})

test('T08-A2: a degraded board publishes no command surface, and keeps the cards it last read', async () => {
  const graph = listGraph([task('T-1', 'ready')])
  const { board } = service(graph, { commands: () => Object.freeze(['task.resolve-attention']) })
  assert.deepEqual((await board.snapshot()).commands, ['task.resolve-attention'])
  graph.failure = Object.assign(new Error('down'), { code: 'ADAPTER_UNAVAILABLE' })
  const degraded = await board.snapshot()
  assert.equal(degraded.panelState, 'degraded')
  assert.equal(Object.hasOwn(degraded, 'commands'), false)
  assert.equal(Object.hasOwn(degraded, 'moves'), false)
  assert.deepEqual(zoneOf(degraded, 'ready').cards.map(card => card.taskId), ['T-1'])
  board.stop()
})