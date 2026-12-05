/**
 * D-31-4: the deep-linked task route answers from the snapshot first and from
 * the graph's own archive status second. A graph without a lookup source yields
 * `unknown`, never an invented archive.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

const TASK = { id: 'T-1', workspaceId: 'ws-1', title: 'Task', description: '', state: 'ready', revision: 1, dependsOn: [] }

function boardWith(graph) {
  return controller.createBoardReadService({
    resolveGraph: () => graph,
    clock: { now: () => 1000, sleep: async () => {} },
    epoch: 'e-1',
  })
}

function fakeResponse() {
  const res = new EventEmitter()
  res.chunks = []
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
  }
  res.write = chunk => res.chunks.push(chunk)
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(chunk)
  }
  return res
}

const request = (url, method = 'GET') => Object.assign(new EventEmitter(), { method, url, headers: {} })

test('a task already on the snapshot is present without asking the graph', async () => {
  let lookups = 0
  const board = boardWith({
    async list() { return [TASK] },
    async ready() { return [] },
    async blocked() { return [] },
    async lookup() { lookups += 1; return { taskId: 'T-1', state: 'present' } },
  })
  try {
    await board.snapshot()
    const answer = await board.taskAvailability('T-1')
    assert.deepEqual(answer, { taskId: 'T-1', state: 'present', source: 'snapshot' })
    assert.equal(lookups, 0)
  } finally {
    board.stop()
  }
})

test('the graph distinguishes archived, absent, and unknown', async () => {
  const answers = new Map([
    ['ARCH-1', { taskId: 'ARCH-1', state: 'archived' }],
    ['MISS-1', { taskId: 'MISS-1', state: 'absent' }],
    ['ERR-1', { taskId: 'ERR-1', state: 'unknown', reason: 'graph-error' }],
  ])
  const board = boardWith({
    async list() { return [TASK] },
    async ready() { return [] },
    async blocked() { return [] },
    async lookup(id) {
      if (id === 'THROW-1') throw new Error('backend down')
      return answers.get(id) ?? { taskId: id, state: 'unknown', reason: 'graph-row-unreadable' }
    },
  })
  try {
    assert.equal((await board.taskAvailability('ARCH-1')).state, 'archived')
    assert.equal((await board.taskAvailability('MISS-1')).state, 'absent')
    assert.equal((await board.taskAvailability('ERR-1')).state, 'unknown')
    assert.equal((await board.taskAvailability('THROW-1')).state, 'unknown')
    assert.equal((await board.taskAvailability('UNSEEN-1')).state, 'unknown')
  } finally {
    board.stop()
  }
})

test('a listing backend can prove presence but never archive', async () => {
  const board = boardWith({
    async list() { return [TASK] },
    async ready() { return [] },
    async blocked() { return [] },
  })
  try {
    assert.deepEqual(await board.taskAvailability('T-1'), { taskId: 'T-1', state: 'present', source: 'graph' })
    const absent = await board.taskAvailability('MISSING-1')
    assert.equal(absent.state, 'unknown')
    assert.equal(absent.reason, 'no-archive-source')
  } finally {
    board.stop()
  }
})

test('the HTTP route is fenced, validates one task id, and returns the graph answer', async () => {
  const board = boardWith({
    async list() { return [TASK] },
    async ready() { return [] },
    async blocked() { return [] },
    async lookup(id) { return { taskId: id, state: id === 'ARCH-1' ? 'archived' : 'unknown' } },
  })
  let rejected
  const routes = controller.createBoardRouteSet({
    board,
    connection: { requestRejection() { return rejected } },
  })
  const route = routes.routes.find(entry => entry.path === controller.BOARD_TASK_PATH)
  assert.ok(route !== undefined)
  try {
    const ok = fakeResponse()
    await route.handler(request(`${controller.BOARD_TASK_PATH}?taskId=ARCH-1`), ok)
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(JSON.parse(ok.chunks.join('')), {
      ok: true,
      value: { taskId: 'ARCH-1', state: 'archived', source: 'graph' },
    })

    const missing = fakeResponse()
    await route.handler(request(controller.BOARD_TASK_PATH), missing)
    assert.equal(missing.statusCode, 400)

    const duplicate = fakeResponse()
    await route.handler(request(`${controller.BOARD_TASK_PATH}?taskId=A&taskId=B`), duplicate)
    assert.equal(duplicate.statusCode, 400)

    const wrongMethod = fakeResponse()
    await route.handler(request(`${controller.BOARD_TASK_PATH}?taskId=A`, 'POST'), wrongMethod)
    assert.equal(wrongMethod.statusCode, 405)

    const optionLike = fakeResponse()
    await route.handler(request(`${controller.BOARD_TASK_PATH}?taskId=-evil`), optionLike)
    assert.equal(optionLike.statusCode, 400, 'a task id that looks like a CLI option is refused')

    rejected = 403
    const fenced = fakeResponse()
    await route.handler(request(`${controller.BOARD_TASK_PATH}?taskId=ARCH-1`), fenced)
    assert.equal(fenced.statusCode, 403)
    rejected = undefined
  } finally {
    routes.closeAll()
    board.stop()
  }
})
