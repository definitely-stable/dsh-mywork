/**
 * Board invalidation stream (B-15): frames, polling, and listener hygiene.
 *
 * A frame is an invalidation, never data: revision, cursor, panel state and
 * degradation. The tests pin the three economies that keep a live board cheap —
 * no polling without a listener, no frame without a change, no card in a frame —
 * and the one robustness rule a shared stream needs: a listener that throws must
 * not take the others down.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

const FORBIDDEN_KEYS = ['tasks', 'placements', 'cards', 'zones']

function task(id, state = 'ready') {
  return { id, workspaceId: 'ws', title: `title ${id}`, description: '', state, revision: 1, dependsOn: [] }
}

/** A graph the test mutates; counts its reads. */
function graph(tasks = []) {
  const value = {
    tasks,
    failure: undefined,
    reads: 0,
    async list() {
      value.reads += 1
      if (value.failure !== undefined) throw value.failure
      return value.tasks
    },
  }
  return value
}

/** Timers the test fires by hand; `active` shows what is currently scheduled. */
function fakeTimers() {
  const active = new Map()
  let next = 1
  return {
    active,
    setInterval(callback, ms) {
      const handle = next++
      active.set(handle, { callback, ms })
      return handle
    },
    clearInterval(handle) {
      active.delete(handle)
    },
    fire() {
      for (const { callback } of [...active.values()]) callback()
    },
  }
}

/** Let promise chains settle. */
const settle = () => new Promise(resolve => setImmediate(resolve))

function setup(tasks = []) {
  const source = graph(tasks)
  const timers = fakeTimers()
  const board = controller.createBoardReadService({
    resolveGraph: () => source,
    clock: { now: () => 1000 },
    epoch: 'e1',
    pollIntervalMs: 4000,
    timers,
  })
  return { source, timers, board }
}

/** Every key anywhere in a value. */
function keysOf(value, found = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, found)
  } else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      found.add(key)
      keysOf(inner, found)
    }
  }
  return found
}

test('no read and no timer exist until someone subscribes', async () => {
  const { source, timers, board } = setup([task('T-1')])
  assert.equal(board.current(), undefined)
  assert.equal(source.reads, 0)
  assert.equal(timers.active.size, 0)
})

test('the first subscriber starts one poll timer and triggers the first read and frame', async () => {
  const { source, timers, board } = setup([task('T-1')])
  const frames = []
  board.subscribe(frame => frames.push(frame))
  assert.equal(timers.active.size, 1)
  assert.equal([...timers.active.values()][0].ms, 4000)
  await settle()
  assert.equal(source.reads, 1)
  assert.equal(frames.length, 1)
  assert.deepEqual(Object.keys(frames[0]).sort(), ['boardRevision', 'cursor', 'panelState'])
  assert.equal(frames[0].boardRevision, 1)
  assert.equal(frames[0].cursor, 'e1.1')
  assert.equal(frames[0].panelState, 'ready')
  assert.deepEqual(board.current(), frames[0])
})

test('a second subscriber shares the timer; the timer stops with the last unsubscribe', async () => {
  const { timers, board } = setup([task('T-1')])
  const offA = board.subscribe(() => undefined)
  const offB = board.subscribe(() => undefined)
  assert.equal(timers.active.size, 1)
  offA()
  assert.equal(timers.active.size, 1, 'one listener left')
  offB()
  assert.equal(timers.active.size, 0, 'no listener, no poll')
  // Unsubscribing twice is harmless and does not stop another subscriber's timer.
  const offC = board.subscribe(() => undefined)
  offA()
  offB()
  assert.equal(timers.active.size, 1)
  offC()
  assert.equal(timers.active.size, 0)
})

test('a poll with no change notifies nobody; a change notifies everybody once', async () => {
  const { source, timers, board } = setup([task('T-1')])
  const a = []
  const b = []
  board.subscribe(frame => a.push(frame))
  board.subscribe(frame => b.push(frame))
  await settle()
  assert.equal(a.length, 1)

  timers.fire()
  await settle()
  timers.fire()
  await settle()
  assert.equal(source.reads, 3, 'each tick reads the graph')
  assert.equal(a.length, 1, 'but an unchanged board sends no frame')

  source.tasks = [task('T-1'), task('T-2', 'done')]
  timers.fire()
  await settle()
  assert.equal(a.length, 2)
  assert.equal(b.length, 2)
  assert.equal(a[1].boardRevision, 2)
  assert.equal(a[1].cursor, 'e1.2')
  assert.deepEqual(a[1], b[1])
})

test('revisions in successive frames are strictly increasing over several changes', async () => {
  const { source, timers, board } = setup([])
  const frames = []
  board.subscribe(frame => frames.push(frame))
  await settle()
  for (const tasks of [
    [task('T-1')],
    [task('T-1', 'executing')],
    [task('T-1', 'executing'), task('T-2')],
    [task('T-1', 'done'), task('T-2')],
  ]) {
    source.tasks = tasks
    timers.fire()
    await settle()
  }
  assert.deepEqual(frames.map(frame => frame.boardRevision), [1, 2, 3, 4, 5])
  assert.equal(new Set(frames.map(frame => frame.cursor)).size, frames.length)
})

test('a frame never carries card data, at any depth, whatever the panel state', async () => {
  const { source, timers, board } = setup([task('T-1'), task('T-2', 'blocked')])
  const frames = []
  board.subscribe(frame => frames.push(frame))
  await settle()
  source.failure = new Error('down')
  timers.fire()
  await settle()
  assert.equal(frames.length, 2)
  assert.equal(frames[1].panelState, 'degraded')
  assert.equal(frames[1].degraded.reason, 'adapter-unavailable')
  for (const frame of [...frames, board.current()]) {
    const keys = keysOf(frame)
    for (const forbidden of FORBIDDEN_KEYS) {
      assert.equal(keys.has(forbidden), false, `frame must not carry "${forbidden}": ${JSON.stringify(frame)}`)
    }
  }
  // `degraded.staleZones` is a list of zone *names*, not zones with cards.
  assert.ok(frames[1].degraded.staleZones.every(zone => typeof zone === 'string'))
})

test('a failing graph yields one degraded frame, not one per poll', async () => {
  const { source, timers, board } = setup([task('T-1')])
  const frames = []
  board.subscribe(frame => frames.push(frame))
  await settle()
  source.failure = new Error('down')
  for (let index = 0; index < 4; index += 1) {
    timers.fire()
    await settle()
  }
  assert.equal(frames.length, 2)
  assert.deepEqual(frames.map(frame => frame.panelState), ['ready', 'degraded'])
})

test('a listener that throws does not stop the others or the stream', async () => {
  const { source, timers, board } = setup([task('T-1')])
  const received = []
  board.subscribe(() => {
    throw new Error('closed socket')
  })
  board.subscribe(frame => received.push(frame))
  await settle()
  source.tasks = [task('T-1'), task('T-2')]
  timers.fire()
  await settle()
  assert.equal(received.length, 2)
  assert.equal(timers.active.size, 1, 'the poll is still running')
})

test('a poll that fails never becomes an unhandled rejection', async () => {
  const timers = fakeTimers()
  const board = controller.createBoardReadService({
    resolveGraph: () => {
      throw new Error('registry down')
    },
    clock: { now: () => 1 },
    epoch: 'e1',
    timers,
  })
  const seen = []
  const onRejection = reason => seen.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    board.subscribe(() => undefined)
    timers.fire()
    await settle()
    await settle()
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  assert.deepEqual(seen, [])
})

test('refresh() notifies on change and is silent otherwise', async () => {
  const { source, board } = setup([task('T-1')])
  const frames = []
  board.subscribe(frame => frames.push(frame))
  await settle()
  await board.refresh()
  assert.equal(frames.length, 1)
  source.tasks = []
  await board.refresh()
  assert.equal(frames.length, 2)
  assert.equal(frames[1].panelState, 'empty')
})

test('stop() drops listeners and the timer, and later subscriptions are inert', async () => {
  const { source, timers, board } = setup([task('T-1')])
  const frames = []
  board.subscribe(frame => frames.push(frame))
  await settle()
  board.stop()
  board.stop()
  assert.equal(timers.active.size, 0)
  source.tasks = [task('T-1'), task('T-2')]
  await board.refresh()
  assert.equal(frames.length, 1, 'a stopped board notifies nobody')
  const off = board.subscribe(() => frames.push('late'))
  off()
  assert.equal(timers.active.size, 0)
  // Reads still work after stop: only the live push is gone.
  assert.equal((await board.snapshot()).boardRevision, 2)
})

test('current() reflects the last projection and carries the degradation', async () => {
  const { source, board } = setup([task('T-1')])
  await board.snapshot()
  assert.equal(board.current().panelState, 'ready')
  source.failure = new Error('down')
  await board.snapshot()
  const frame = board.current()
  assert.equal(frame.panelState, 'degraded')
  assert.equal(frame.degraded.reason, 'adapter-unavailable')
  assert.ok(Object.isFrozen(frame))
})
