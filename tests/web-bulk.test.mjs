/**
 * Client multiselect and batch-move engine (T12, B-34, B-35).
 *
 * Covers:
 * - transient multiselect state (toggle, lane-scoped range, lane select-all,
 *   clear, snapshot reconciliation, and batch-limit capping <= BOARD_MOVE_BATCH_MAX);
 * - legal bulk target intersection reusing `board/moves.ts` and `core.boardMoves()`;
 * - batch intent construction (`${batchOperationId}:${index}`, multi-zone revisions);
 * - single-POST batch execution, reason prompt flow, partial/mixed per-card results,
 *   replay-safe `retryBulk()` preserving `batchOperationId` and participant `taskId`s,
 *   and envelope/timeout settlement.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { fakeFeed, repoRoot, snapshotWith, webDir } from './lib/web-bundle.mjs'

const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)
const source = path => import(pathToFileURL(join(webDir, 'src', 'client', path)).href)

const boardMoves = await source('board/moves.ts')
const selection = await source('board/selection.ts')
const movesModule = await source('moves.ts')

const MOVES = core.boardMoves()

function writable(states, overrides = {}) {
  return snapshotWith(states, { moves: MOVES, ...overrides })
}

function fakeEnv(answer = { status: 200, body: { ok: true, value: { results: [] } } }) {
  let next = 0
  const env = {
    posts: [],
    timers: [],
    clearedTimers: [],
    answer,
    async post(url, body) {
      env.posts.push({ url, body })
      if (env.answer instanceof Error) throw env.answer
      return typeof env.answer === 'function' ? env.answer(url, body) : env.answer
    },
    operationId: () => `batch-${(next += 1)}`,
    now: () => 9_000_000,
    setTimeout(callback, ms) {
      const handle = env.timers.length + 1
      env.timers.push({ handle, callback, ms })
      return handle
    },
    clearTimeout(handle) {
      env.clearedTimers.push(handle)
    },
  }
  return env
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('batch constants mirror server contracts without runtime contract imports', () => {
  assert.equal(selection.BOARD_MOVE_BATCH_MAX, contracts.BOARD_MOVE_BATCH_MAX)
  assert.equal(selection.BATCH_OPERATION_ID_MAX_LENGTH, contracts.API_OPERATION_ID_MAX_LENGTH - 3)
})

test('toggleSelect, clearSelection, and cross-lane scope tracking', () => {
  let s = selection.EMPTY_SELECTION
  assert.deepEqual(s, { selectedIds: [], anchorId: null, scopeLane: null })

  s = selection.toggleSelect(s, 'T-1', 'ready')
  assert.deepEqual(s, { selectedIds: ['T-1'], anchorId: 'T-1', scopeLane: 'ready' })

  s = selection.toggleSelect(s, 'T-2', 'ready')
  assert.deepEqual(s, { selectedIds: ['T-1', 'T-2'], anchorId: 'T-2', scopeLane: 'ready' })

  // Toggling in another lane switches scopeLane to null (board-wide).
  s = selection.toggleSelect(s, 'Q-1', 'queue')
  assert.deepEqual(s, { selectedIds: ['T-1', 'T-2', 'Q-1'], anchorId: 'Q-1', scopeLane: null })

  // Removing anchor moves anchor to last remaining card.
  s = selection.toggleSelect(s, 'Q-1', 'queue')
  assert.deepEqual(s.selectedIds, ['T-1', 'T-2'])
  assert.equal(s.anchorId, 'T-2')

  // Removing last card yields EMPTY_SELECTION.
  s = selection.toggleSelect(s, 'T-1', 'ready')
  s = selection.toggleSelect(s, 'T-2', 'ready')
  assert.equal(s, selection.EMPTY_SELECTION)

  // clearSelection always returns EMPTY_SELECTION.
  s = selection.toggleSelect(s, 'T-1', 'ready')
  assert.equal(selection.clearSelection(), selection.EMPTY_SELECTION)
})

test('toggleSelect refuses additions past BOARD_MOVE_BATCH_MAX', () => {
  let s = selection.EMPTY_SELECTION
  for (let i = 1; i <= selection.BOARD_MOVE_BATCH_MAX; i += 1) {
    s = selection.toggleSelect(s, `T-${i}`, 'ready')
  }
  assert.equal(s.selectedIds.length, selection.BOARD_MOVE_BATCH_MAX)
  assert.equal(selection.isSelectionAtLimit(s), true)

  const capped = selection.toggleSelect(s, 'T-overflow', 'ready')
  assert.equal(capped, s, '21st card is refused')
  assert.equal(capped.selectedIds.includes('T-overflow'), false)

  // Deselecting still works at the cap.
  const removed = selection.toggleSelect(capped, 'T-1', 'ready')
  assert.equal(removed.selectedIds.length, selection.BOARD_MOVE_BATCH_MAX - 1)
  assert.equal(selection.isSelectionAtLimit(removed), false)
})

test('rangeSelect selects contiguous cards in lane scope forward and backward, bounded by max', () => {
  const snapshot = writable([
    ['T-1', 'ready'],
    ['T-2', 'ready'],
    ['T-3', 'ready'],
    ['T-4', 'ready'],
    ['T-5', 'ready'],
    ['Q-1', 'planned'],
  ])
  const readyCards = snapshot.zones.find(z => z.zone === 'ready').cards

  // No anchor yet -> selects target only and anchors on it.
  let s = selection.rangeSelect(selection.EMPTY_SELECTION, readyCards, 'T-2', 'ready')
  assert.deepEqual(s, { selectedIds: ['T-2'], anchorId: 'T-2', scopeLane: 'ready' })

  // Forward range T-2..T-4.
  s = selection.rangeSelect(s, readyCards, 'T-4', 'ready')
  assert.deepEqual(s, { selectedIds: ['T-2', 'T-3', 'T-4'], anchorId: 'T-2', scopeLane: 'ready' })

  // Backward range from T-4 anchor to T-1.
  let back = selection.toggleSelect(selection.EMPTY_SELECTION, 'T-4', 'ready')
  back = selection.rangeSelect(back, readyCards, 'T-1', 'ready')
  assert.deepEqual(back, { selectedIds: ['T-1', 'T-2', 'T-3', 'T-4'], anchorId: 'T-4', scopeLane: 'ready' })

  // Anchor in a different lane does not bleed across lanes.
  const qAnchor = selection.toggleSelect(selection.EMPTY_SELECTION, 'Q-1', 'queue')
  const switched = selection.rangeSelect(qAnchor, readyCards, 'T-3', 'ready')
  assert.deepEqual(switched, { selectedIds: ['T-3'], anchorId: 'T-3', scopeLane: 'ready' })

  // Caps at BOARD_MOVE_BATCH_MAX.
  const many = Array.from({ length: 25 }, (_, i) => ({ taskId: `M-${i + 1}`, exactState: 'ready', zone: 'ready' }))
  const first = selection.toggleSelect(selection.EMPTY_SELECTION, 'M-1', 'ready')
  const ranged = selection.rangeSelect(first, many, 'M-25', 'ready')
  assert.equal(ranged.selectedIds.length, selection.BOARD_MOVE_BATCH_MAX)
  assert.equal(ranged.selectedIds[0], 'M-1')
  assert.equal(ranged.selectedIds[19], 'M-20')
})

test('selectAllInLane sets explicit lane scope and slices cleanly past BOARD_MOVE_BATCH_MAX', () => {
  const small = [{ taskId: 'A-1' }, { taskId: 'A-2' }, { taskId: 'A-1' }]
  const resSmall = selection.selectAllInLane(small, 'queue')
  assert.deepEqual(resSmall, {
    state: { selectedIds: ['A-1', 'A-2'], anchorId: 'A-1', scopeLane: 'queue' },
    truncated: false,
    totalInLane: 2,
  })

  const emptyRes = selection.selectAllInLane([], 'ready')
  assert.equal(emptyRes.state, selection.EMPTY_SELECTION)
  assert.equal(emptyRes.truncated, false)
  assert.equal(emptyRes.totalInLane, 0)

  const big = Array.from({ length: 25 }, (_, i) => ({ taskId: `B-${i + 1}` }))
  const resBig = selection.selectAllInLane(big, 'ready')
  assert.equal(resBig.truncated, true)
  assert.equal(resBig.totalInLane, 25)
  assert.equal(resBig.state.selectedIds.length, selection.BOARD_MOVE_BATCH_MAX)
  assert.equal(resBig.state.scopeLane, 'ready')
  assert.equal(resBig.state.anchorId, 'B-1')
})

test('reconcileSelection prunes vanished and closed cards and recomputes scopeLane', () => {
  let s = selection.toggleSelect(selection.EMPTY_SELECTION, 'R-1', 'ready')
  s = selection.toggleSelect(s, 'R-2', 'ready')
  s = selection.toggleSelect(s, 'Q-1', 'queue')
  assert.equal(s.scopeLane, null)

  // Q-1 moves to cancelled (closed history), R-2 disappears from snapshot.
  const nextSnap = writable([['R-1', 'ready'], ['Q-1', 'cancelled']])
  const reconciled = selection.reconcileSelection(s, nextSnap)
  assert.deepEqual(reconciled, { selectedIds: ['R-1'], anchorId: 'R-1', scopeLane: 'ready' })

  // Unchanged snapshot preserves reference identity.
  assert.equal(selection.reconcileSelection(reconciled, nextSnap), reconciled)

  // All selected cards removed -> EMPTY_SELECTION.
  assert.equal(selection.reconcileSelection(reconciled, writable([])), selection.EMPTY_SELECTION)
})

test('bulkLegalTargets computes exact intersection of legalDropTargets across selected cards', () => {
  const ready = { taskId: 'R-1', exactState: 'ready', zone: 'ready' }
  const planned = { taskId: 'P-1', exactState: 'planned', zone: 'backlog' }
  const blocked = { taskId: 'B-1', exactState: 'blocked', zone: 'blocked' }
  const executing = { taskId: 'E-1', exactState: 'executing', zone: 'in-progress' }
  const done = { taskId: 'D-1', exactState: 'done', zone: 'done' }

  assert.deepEqual(selection.bulkLegalTargets([ready], MOVES), boardMoves.legalDropTargets(ready, MOVES))
  // planned -> ['ready', 'blocked', 'cancelled'], ready -> ['planned', 'blocked', 'cancelled']
  assert.deepEqual(selection.bulkLegalTargets([planned, ready], MOVES), ['blocked', 'cancelled'])
  // planned + ready + blocked -> ['cancelled']
  assert.deepEqual(selection.bulkLegalTargets([planned, ready, blocked], MOVES), ['cancelled'])
  // Adding locked or final card collapses intersection to []
  assert.deepEqual(selection.bulkLegalTargets([ready, executing], MOVES), [])
  assert.deepEqual(selection.bulkLegalTargets([ready, done], MOVES), [])
  // Read-only board -> []
  assert.deepEqual(selection.bulkLegalTargets([ready], undefined), [])
  assert.deepEqual(selection.bulkLegalTargets([], MOVES), [])
})

test('bulkIntentsFor builds indexed DropIntents with per-zone observed revisions and max cap', () => {
  const snapshot = writable([['P-1', 'planned'], ['B-1', 'blocked']])
  snapshot.zones = snapshot.zones.map(z => (z.zone === 'blocked' ? { ...z, columnRevision: 4 } : z))
  const cards = selection.selectedCardsOf(snapshot, {
    selectedIds: ['P-1', 'B-1'],
    anchorId: 'P-1',
    scopeLane: 'queue',
  })
  const observed = selection.observedZonesOf(snapshot, cards)
  assert.equal(observed.get('backlog'), 1)
  assert.equal(observed.get('blocked'), 4)

  const intents = selection.bulkIntentsFor(
    snapshot,
    cards,
    { toState: 'cancelled', reason: '  obsolete  ' },
    'op-77',
    observed,
  )
  assert.deepEqual(intents, [
    {
      operationId: 'op-77:0',
      viewId: 'default',
      taskId: 'P-1',
      fromZone: 'backlog',
      toZone: 'cancelled',
      toState: 'cancelled',
      expectedColumnRevision: 1,
      reason: 'obsolete',
    },
    {
      operationId: 'op-77:1',
      viewId: 'default',
      taskId: 'B-1',
      fromZone: 'blocked',
      toZone: 'cancelled',
      toState: 'cancelled',
      expectedColumnRevision: 4,
      reason: 'obsolete',
    },
  ])
})

test('openBulkMenu slices > BOARD_MOVE_BATCH_MAX cleanly and records truncation metadata', () => {
  const pairs = Array.from({ length: 24 }, (_, i) => [`T-${i + 1}`, 'ready'])
  const feed = fakeFeed({ link: 'live', now: 1, snapshot: writable(pairs) })
  const moves = movesModule.createBoardMoves(feed, fakeEnv())
  const cards = feed.getState().snapshot.zones.flatMap(z => z.cards)

  moves.openBulkMenu(cards)
  const sheet = moves.getState().bulkSheet
  assert.equal(sheet.taskIds.length, selection.BOARD_MOVE_BATCH_MAX)
  assert.deepEqual(sheet.truncated, { max: selection.BOARD_MOVE_BATCH_MAX, total: 24 })
  assert.deepEqual(sheet.states, [...MOVES.rezoneTargets.ready])

  moves.closeBulkSheet()
  assert.equal(moves.getState().bulkSheet, undefined)
  moves.stop()
})

test('bulk move without reason sends single batch POST, tracks pending until refresh, and expires notice', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['B-1', 'blocked'], ['F-1', 'failed']]) }
  const env = fakeEnv({
    status: 200,
    body: {
      ok: true,
      value: {
        results: [
          { ok: true, value: { operationId: 'batch-1:0', command: 'board.rezone', taskId: 'B-1', fromState: 'blocked', toState: 'ready', zone: 'ready', order: '1', boardRevision: 8, replayed: false } },
          { ok: true, value: { operationId: 'batch-1:1', command: 'board.rezone', taskId: 'F-1', fromState: 'failed', toState: 'ready', zone: 'ready', order: '2', boardRevision: 8, replayed: false } },
        ],
      },
    },
  })
  let releasePost
  env.post = (url, body) => {
    env.posts.push({ url, body })
    return new Promise(resolve => { releasePost = () => resolve(env.answer) })
  }
  const feed = fakeFeed(state)
  const moves = movesModule.createBoardMoves(feed, env)
  const cards = state.snapshot.zones.flatMap(z => z.cards)

  moves.openBulkMenu(cards)
  assert.deepEqual(moves.getState().bulkSheet.states, ['ready', 'cancelled'])
  moves.chooseBulk('ready')

  assert.deepEqual(moves.getState().pending, ['B-1', 'F-1'])
  assert.equal(moves.getState().bulkSheet.sending, true)
  moves.closeBulkSheet()
  assert.ok(moves.getState().bulkSheet, 'sheet cannot close while sending')

  assert.equal(env.posts.length, 1)
  assert.equal(env.posts[0].url, 'api/mywork/v1/board/moves')
  assert.equal(env.posts[0].body.operationId, 'batch-1')
  assert.equal(env.posts[0].body.intents.length, 2)
  assert.deepEqual(
    env.posts[0].body.intents.map(i => [i.operationId, i.taskId, i.toState]),
    [['batch-1:0', 'B-1', 'ready'], ['batch-1:1', 'F-1', 'ready']],
  )

  releasePost()
  await settle()

  assert.deepEqual(moves.getState().pending, [])
  assert.equal(moves.getState().bulkSheet, undefined)
  assert.equal(feed.calls.refresh, 1)
  assert.equal(moves.getState().bulkReport.canRetry, false)
  assert.deepEqual(moves.getState().bulkReport.outcomes.map(o => o.status), ['succeeded', 'succeeded'])
  assert.deepEqual(moves.getState().bulkNotice, {
    succeeded: 2, replayed: 0, refused: 0, unknown: 0, total: 2, target: 'ready', at: 9_000_000,
  })
  assert.equal(env.timers.length, 1, 'all-succeeded bulkNotice auto-expires')
  env.timers[0].callback()
  assert.equal(moves.getState().bulkNotice, undefined)

  moves.stop()
})

test('bulk move into blocked/cancelled requires non-blank reason and sends trimmed reason', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }
  const env = fakeEnv({
    status: 200,
    body: {
      ok: true,
      value: {
        results: [
          { ok: true, value: { replayed: false } },
          { ok: true, value: { replayed: false } },
        ],
      },
    },
  })
  const feed = fakeFeed(state)
  const moves = movesModule.createBoardMoves(feed, env)
  const cards = state.snapshot.zones.flatMap(z => z.cards)

  moves.openBulkMenu(cards)
  moves.chooseBulk('blocked')
  assert.equal(moves.getState().bulkSheet.chosen, 'blocked')
  assert.equal(env.posts.length, 0)

  moves.setBulkReason('   ')
  moves.confirmBulk()
  await settle()
  assert.equal(env.posts.length, 0, 'blank reason sends nothing')

  moves.setBulkReason('  waiting on review  ')
  moves.confirmBulk()
  await settle()
  assert.equal(env.posts.length, 1)
  assert.deepEqual(
    env.posts[0].body.intents.map(i => i.reason),
    ['waiting on review', 'waiting on review'],
  )
  moves.stop()
})

test('mixed per-card results preserve succeeded/refused/unknown and retryBulk reuses batchOperationId and intents', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready'], ['T-3', 'ready']]) }
  const env = fakeEnv({
    status: 200,
    body: {
      ok: true,
      value: {
        results: [
          { ok: true, value: { operationId: 'batch-1:0', command: 'board.rezone', taskId: 'T-1', fromState: 'ready', toState: 'blocked', zone: 'blocked', order: '1', boardRevision: 8, replayed: false } },
          { ok: false, error: { code: 'TASK_CONFLICT', message: 'busy' } },
          { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'timeout', details: { stateUnknown: true } } },
        ],
      },
    },
  })
  const feed = fakeFeed(state)
  feed.refresh = async () => {
    feed.calls.refresh += 1
    // T-1 succeeded and moved to blocked (revision bumped to 2); T-2 & T-3 remained in ready.
    state.snapshot = writable([['T-1', 'blocked'], ['T-2', 'ready'], ['T-3', 'ready']], { boardRevision: 8 })
    state.snapshot.zones = state.snapshot.zones.map(z => (z.zone === 'ready' ? { ...z, columnRevision: 2 } : z))
  }
  const moves = movesModule.createBoardMoves(feed, env)
  const cards = state.snapshot.zones.flatMap(z => z.cards)

  moves.openBulkMenu(cards)
  moves.chooseBulk('blocked')
  moves.setBulkReason('shared blocker')
  moves.confirmBulk()
  await settle()

  assert.equal(env.posts.length, 1)
  const firstPost = env.posts[0].body
  const report = moves.getState().bulkReport
  assert.equal(report.batchOperationId, 'batch-1')
  assert.equal(report.canRetry, true)
  assert.deepEqual(
    report.outcomes.map(o => [o.taskId, o.status, o.code]),
    [
      ['T-1', 'succeeded', undefined],
      ['T-2', 'refused', 'TASK_CONFLICT'],
      ['T-3', 'unknown', 'offline'],
    ],
  )
  assert.deepEqual(moves.getState().bulkNotice, {
    succeeded: 1, replayed: 0, refused: 1, unknown: 1, total: 3, target: 'blocked', at: 9_000_000,
  })
  assert.equal(env.timers.length, 0, 'partial/failed bulkNotice does not auto-expire')
  assert.equal(moves.getState().notice, undefined, 'single-card notice stays untouched')

  // Retry: must send the exact same batchOperationId and all 3 original intents!
  env.answer = {
    status: 200,
    body: {
      ok: true,
      value: {
        results: [
          { ok: true, value: { operationId: 'batch-1:0', replayed: true } },
          { ok: true, value: { operationId: 'batch-1:1', replayed: false } },
          { ok: true, value: { operationId: 'batch-1:2', replayed: false } },
        ],
      },
    },
  }
  moves.retryBulk()
  await settle()

  assert.equal(env.posts.length, 2)
  assert.equal(env.posts[1].body.operationId, firstPost.operationId)
  assert.deepEqual(env.posts[1].body.intents, firstPost.intents, 'retry preserves all participant taskIds, keys, and revisions')

  const retried = moves.getState().bulkReport
  assert.equal(retried.canRetry, false)
  assert.deepEqual(
    retried.outcomes.map(o => [o.taskId, o.status]),
    [['T-1', 'replayed'], ['T-2', 'succeeded'], ['T-3', 'succeeded']],
  )
  assert.deepEqual(moves.getState().bulkNotice, {
    succeeded: 2, replayed: 1, refused: 0, unknown: 0, total: 3, target: 'blocked', at: 9_000_000,
  })

  moves.dismissBulkReport()
  assert.equal(moves.getState().bulkReport, undefined)
  assert.equal(moves.getState().bulkNotice, undefined)
  moves.stop()
})

test('network failure marks cards unknown and settles any card the refreshed snapshot shows moved', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }
  const env = fakeEnv(new Error('network timeout'))
  const feed = fakeFeed(state)
  feed.refresh = async () => {
    feed.calls.refresh += 1
    // T-1 actually landed on the server before the timeout; T-2 did not.
    state.snapshot = writable([['T-1', 'cancelled'], ['T-2', 'ready']])
  }
  const moves = movesModule.createBoardMoves(feed, env)
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  moves.chooseBulk('cancelled')
  moves.setBulkReason('drop obsolete')
  moves.confirmBulk()
  await settle()

  const report = moves.getState().bulkReport
  assert.equal(report.error, 'offline')
  assert.equal(report.canRetry, true)
  assert.deepEqual(
    report.outcomes.map(o => [o.taskId, o.status, o.code]),
    [['T-1', 'succeeded', undefined], ['T-2', 'unknown', 'offline']],
  )
  moves.stop()
})

test('envelope refusal (503 unavailable) marks all participants refused and allows retry', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }
  const env = fakeEnv({ status: 503, body: { ok: false, error: { code: 'unavailable', message: 'busy' } } })
  const feed = fakeFeed(state)
  const moves = movesModule.createBoardMoves(feed, env)
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  moves.chooseBulk('blocked')
  moves.setBulkReason('wait')
  moves.confirmBulk()
  await settle()

  const report = moves.getState().bulkReport
  assert.equal(report.error, 'ADAPTER_UNAVAILABLE')
  assert.equal(report.canRetry, true)
  assert.deepEqual(
    report.outcomes.map(o => [o.taskId, o.status, o.code]),
    [['T-1', 'refused', 'ADAPTER_UNAVAILABLE'], ['T-2', 'refused', 'ADAPTER_UNAVAILABLE']],
  )
  moves.stop()
})

test('openBulkMenu sheet prunes vanished/closed cards on snapshot updates', () => {
  const listeners = new Set()
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'planned']]) }
  const feed = {
    getState: () => state,
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh: async () => {},
  }
  const moves = movesModule.createBoardMoves(feed, fakeEnv())
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  assert.deepEqual(moves.getState().bulkSheet.taskIds, ['T-2', 'T-1'])
  // Intersection of ready and planned is ['blocked', 'cancelled'].
  assert.deepEqual(moves.getState().bulkSheet.states, ['blocked', 'cancelled'])

  // T-2 moves to cancelled -> pruned from bulkSheet, remaining T-1 gets ready's targets.
  state.snapshot = writable([['T-1', 'ready'], ['T-2', 'cancelled']])
  for (const listener of listeners) listener()
  assert.deepEqual(moves.getState().bulkSheet.taskIds, ['T-1'])
  assert.deepEqual(moves.getState().bulkSheet.states, [...MOVES.rezoneTargets.ready])

  // T-1 leaves snapshot -> bulkSheet closes.
  state.snapshot = writable([])
  for (const listener of listeners) listener()
  assert.equal(moves.getState().bulkSheet, undefined)
  moves.stop()
})

test('operationId throwing in sendBulk produces non-retryable offline report without leaving cards pending', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }
  const env = fakeEnv()
  env.operationId = () => {
    throw new TypeError('crypto unavailable')
  }
  const moves = movesModule.createBoardMoves(fakeFeed(state), env)
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  moves.chooseBulk('blocked')
  moves.setBulkReason('reason')
  moves.confirmBulk()
  await settle()

  assert.deepEqual(moves.getState().pending, [])
  assert.equal(moves.getState().bulkSheet, undefined)
  assert.equal(moves.getState().bulkReport.canRetry, false)
  assert.equal(moves.getState().bulkReport.error, 'offline')
  assert.deepEqual(moves.getState().bulkReport.outcomes.map(o => o.status), ['unknown', 'unknown'])
  moves.stop()
})

test('closeBulkSheet, dismissBulkReport, in-place state change recomputation, and pending guard', async () => {
  const listeners = new Set()
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'planned']]) }
  const feed = {
    getState: () => state,
    subscribe: l => { listeners.add(l); return () => listeners.delete(l) },
    refresh: async () => {},
  }
  const env = fakeEnv({
    status: 200,
    body: {
      ok: true,
      value: {
        results: [
          { ok: true, value: { operationId: 'batch-1:0', command: 'board.rezone', taskId: 'T-1', fromState: 'ready', toState: 'blocked', zone: 'blocked', order: '0', boardRevision: 8, replayed: false } },
          { ok: false, error: { code: 'TASK_CONFLICT', message: 'busy' } },
        ],
      },
    },
  })
  const moves = movesModule.createBoardMoves(feed, env)

  // closeBulkSheet sets returnFocus to first participant with returnTo: 'card'.
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  assert.deepEqual(moves.getState().bulkSheet.states, ['blocked', 'cancelled'])
  moves.closeBulkSheet()
  assert.equal(moves.getState().bulkSheet, undefined)
  assert.equal(moves.getState().returnFocus, 'T-2')
  assert.equal(moves.getState().returnTo, 'card')
  moves.focusReturned()

  // In-place exactState change on T-2 (planned -> executing) recomputes bulkSheet.states even when length is unchanged.
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  state.snapshot = writable([['T-1', 'ready'], ['T-2', 'executing']])
  for (const listener of listeners) listener()
  assert.deepEqual(moves.getState().bulkSheet.taskIds, ['T-2', 'T-1'])
  assert.deepEqual(moves.getState().bulkSheet.states, [])
  moves.closeBulkSheet()
  moves.focusReturned()

  // dismissBulkReport sets returnFocus to first participant.
  state.snapshot = writable([['T-1', 'ready'], ['T-2', 'ready']])
  moves.openBulkMenu(state.snapshot.zones.flatMap(z => z.cards))
  moves.chooseBulk('blocked')
  moves.setBulkReason('check')
  moves.confirmBulk()
  await settle()
  assert.equal(moves.getState().returnFocus, 'T-1')
  moves.focusReturned()
  moves.dismissBulkReport()
  assert.equal(moves.getState().bulkReport, undefined)
  assert.equal(moves.getState().returnFocus, 'T-1')
  assert.equal(moves.getState().returnTo, 'card')
  moves.stop()
})
