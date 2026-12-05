/**
 * T11 slow-client proof over a real HTTP server.
 *
 * The route set is mounted on `node:http`, the client pauses its response, and
 * the board emits far more invalidations than the socket can hold. The test
 * asserts three things the unit tests cannot:
 *
 *   - the server stops writing after the first backpressure signal and keeps at
 *     most one latest invalidation, so its own queue does not grow with the
 *     number of frames;
 *   - once the client drains, it receives the *latest* frame, not a backlog;
 *   - a stream that never drains is ended at the stall bound, and a reconnect
 *     receives the current snapshot/frame.
 */

import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const EVENTS_PATH = '/api/mywork/v1/events'
const FRAME = Object.freeze({ boardRevision: 1, cursor: 'e.1', panelState: 'ready' })

/** A board double whose frame the test advances by hand. */
function frameBoard() {
  let frame = FRAME
  const listeners = new Set()
  return {
    current: () => frame,
    async snapshot() {
      return { viewId: 'default', ...frame, zones: [], generatedAt: 1 }
    },
    subscribe(listener) {
      listeners.add(listener)
      listener(frame)
      return () => listeners.delete(listener)
    },
    emit(next) {
      frame = next
      for (const listener of [...listeners]) listener(frame)
    },
    get listeners() {
      return listeners
    },
  }
}

/** Start one route set on a real HTTP server; resolves with the port and stop. */
async function serve(options = {}) {
  const board = options.board ?? frameBoard()
  const set = controller.createBoardRouteSet({
    board,
    connection: { requestRejection: () => undefined },
    ...(options.maxStallMs === undefined ? {} : { maxStallMs: options.maxStallMs }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
  })
  const events = set.routes.find(route => route.path === EVENTS_PATH)
  const stats = { writes: 0, blocked: 0, maxBuffered: 0, lastChunk: '' }
  const server = createServer((req, res) => {
    if (!req.url?.startsWith(EVENTS_PATH)) {
      res.writeHead(404).end()
      return
    }
    const originalWrite = res.write.bind(res)
    res.write = chunk => {
      stats.writes += 1
      const accepted = originalWrite(chunk)
      stats.maxBuffered = Math.max(stats.maxBuffered, res.writableLength)
      stats.lastChunk = String(chunk)
      if (!accepted) stats.blocked += 1
      return accepted
    }
    void events.handler(req, res)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    board,
    set,
    stats,
    port: server.address().port,
    async stop() {
      set.closeAll()
      await new Promise(done => server.close(done))
    },
  }
}

/** A client that receives but does not read until `resume()` is called. */
function connect(port) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: EVENTS_PATH,
      headers: { accept: 'text/event-stream' },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(String(chunk)))
      res.pause()
      resolve({
        req,
        res,
        chunks,
        text: () => chunks.join(''),
        resume() {
          res.resume()
        },
        close() {
          req.destroy()
          res.destroy()
        },
      })
    })
    req.on('error', error => {
      if (error.code !== 'ECONNRESET') reject(error)
    })
    req.end()
  })
}

/** Poll a predicate without depending on one implementation's event timing. */
async function until(predicate, label, timeoutMs = 5_000) {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(done => setTimeout(done, 25))
  }
}

test('T11: a slow client receives one latest invalidation, not a growing queue', async t => {
  const server = await serve()
  t.after(() => server.stop())
  const client = await connect(server.port)
  t.after(() => client.close())

  // Force the socket into backpressure, then emit far more frames than the
  // socket could hold. The route must stop writing after the first `false`.
  const writesAtConnect = server.stats.writes
  for (let revision = 2; revision <= 5_000; revision += 1) {
    server.board.emit({ ...FRAME, boardRevision: revision, cursor: `e.${revision}` })
  }
  await until(() => server.stats.blocked > 0, 'the slow client to report backpressure')
  const writesAtBlock = server.stats.writes
  for (let revision = 5_001; revision <= 10_000; revision += 1) {
    server.board.emit({ ...FRAME, boardRevision: revision, cursor: `e.${revision}` })
  }
  assert.equal(server.stats.writes, writesAtBlock, 'no frame is written while the stream is blocked')
  assert.ok(server.stats.maxBuffered <= 64 * 1024, `server buffer bounded, got ${String(server.stats.maxBuffered)} bytes`)
  assert.ok(writesAtBlock - writesAtConnect < 500, 'only the buffered prefix is written')

  // Drain: the pending latest frame is delivered, not the 5 000 skipped ones.
  client.resume()
  await until(() => client.text().includes('e.10000'), 'the latest frame after drain')
  assert.equal(server.set.openStreams(), 1, 'the stream stays open after a normal drain')
  assert.equal(server.board.listeners.size, 1)
})

test('T11: a stream that never drains is ended at the stall bound, and reconnect gets the current frame', async t => {
  const server = await serve({ maxStallMs: 150 })
  t.after(() => server.stop())
  const first = await connect(server.port)
  t.after(() => first.close())

  let revision = 1
  const pump = setInterval(() => {
    for (let burst = 0; burst < 100; burst += 1) {
      revision += 1
      server.board.emit({ ...FRAME, boardRevision: revision, cursor: `e.${revision}` })
    }
  }, 1)
  t.after(() => clearInterval(pump))
  await until(() => server.stats.blocked > 0, 'the slow client to report backpressure')
  await until(() => server.set.openStreams() === 0, 'the stalled stream to end at the bound', 5_000)
  clearInterval(pump)
  first.resume()
  await until(
    () => first.res.destroyed || first.req.destroyed || first.res.readableEnded,
    'the stalled client socket to be released',
  )
  assert.equal(server.board.listeners.size, 0)

  // A fresh connection is served from the board's current frame, which is the
  // latest revision the slow client missed.
  const second = await connect(server.port)
  t.after(() => second.close())
  second.resume()
  await until(() => second.text().includes(`e.${revision}`), 'the reconnected current frame')
  assert.equal(server.set.openStreams(), 1)
})

test('T11: closing the client clears the stream, its listener and its stall timer', async t => {
  const server = await serve({ maxStallMs: 10_000 })
  t.after(() => server.stop())
  const client = await connect(server.port)
  assert.equal(server.set.openStreams(), 1)
  assert.equal(server.board.listeners.size, 1)
  client.close()
  await until(() => server.set.openStreams() === 0, 'the client close to release the stream')
  assert.equal(server.board.listeners.size, 0)
  // No later frame reaches a closed response.
  const writes = server.stats.writes
  server.board.emit({ ...FRAME, boardRevision: 9, cursor: 'e.9' })
  assert.equal(server.stats.writes, writes)
})
