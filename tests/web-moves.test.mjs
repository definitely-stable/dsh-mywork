/**
 * Moving cards on the board (B-34 keyboard, B-35 drag-and-drop).
 *
 * The rules pinned here are the acceptance of MW-050 the first slice could not
 * meet: only the targets the server allows are lit; a drop writes nothing in
 * the UI and goes through the resolver as an intent with its own operation id;
 * a move into `blocked` or `cancelled` asks for a reason first; a refusal is
 * shown with its code's words; and every move is reachable without a mouse.
 *
 * The moves store and the decision module run from their TypeScript sources;
 * the page runs from the BUILT bundle, as the page module system loads it. The
 * server's `moves` come from the real core, so the UI is checked against the
 * table the resolver itself uses.
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, core } from './lib/fixtures.mjs'
import {
  baselineRequire,
  elementsWith,
  fakeClientContext,
  fakeFeed,
  loadClientBundle,
  render,
  snapshotWith,
  textOf,
  webDir,
} from './lib/web-bundle.mjs'

const source = path => import(pathToFileURL(join(webDir, 'src', 'client', path)).href)
const lanes = await source('board/lanes.ts')
const decide = await source('board/moves.ts')
const movesModule = await source('moves.ts')

const MOVES = core.boardMoves()

/** A writable snapshot over `[taskId, state, extra?]` triples. */
function writable(states, overrides = {}) {
  return snapshotWith(states, { moves: MOVES, ...overrides })
}

/** A moves environment that records every POST and answers what the test says. */
function fakeEnv(answer = { status: 200, body: { ok: true, value: {} } }) {
  let next = 0
  const env = {
    posts: [],
    timers: [],
    answer,
    async post(url, body) {
      env.posts.push({ url, body })
      if (env.answer instanceof Error) throw env.answer
      return env.answer
    },
    operationId: () => `op-${(next += 1)}`,
    now: () => 5_000_000,
    setTimeout(callback, ms) {
      env.timers.push({ callback, ms })
      return env.timers.length
    },
    clearTimeout() {},
  }
  return env
}

const settle = () => new Promise(resolve => setImmediate(resolve))

/** Mount the built page with a feed state and a real moves store; render on demand. */
function page(state, env = fakeEnv()) {
  const { require } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  const feed = fakeFeed(state)
  const moves = movesModule.createBoardMoves(feed, env)
  exports.mountBoard(context, feed, moves)
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const instance = main.options.store.create()
  const draw = () => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  return { draw, feed, moves, env }
}

/** A drag event stand-in. */
function dragEvent() {
  const event = { prevented: false, stopped: false, dataTransfer: { data: {}, setData(type, value) { this.data[type] = value } } }
  event.preventDefault = () => { event.prevented = true }
  event.stopPropagation = () => { event.stopped = true }
  return event
}

/** A key event stand-in. */
function keyEvent(key, modifiers = {}) {
  const event = { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, prevented: false, ...modifiers }
  event.preventDefault = () => { event.prevented = true }
  return event
}

const laneSections = tree => elementsWith(tree, 'data-mw-lane').filter(node => node.type === 'section')
const cardNode = (tree, taskId) => elementsWith(tree, 'data-mw-card').find(node => node.props['data-mw-card'] === taskId)

// ---------------------------------------------------------------- B-35

test('B-35 (а): while a card is dragged, exactly the lanes the server allows are lit — for all 16 states', () => {
  for (const state of contracts.TASK_STATES) {
    const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', state]]) })
    moves.beginDrag('T-1')
    const tree = draw()
    const lit = laneSections(tree)
      .filter(node => node.props['data-mw-drop'] === 'legal' || node.props['data-mw-drop'] === 'home')
      .map(node => node.props['data-mw-lane'])
      .sort()
    const expected = [...new Set([lanes.laneOfState(state), ...MOVES.rezoneTargets[state].map(lanes.laneOfState)])].sort()
    assert.deepEqual(lit, expected, state)
    // Every other lane refuses, and says why before the card is let go.
    for (const node of laneSections(tree).filter(entry => entry.props['data-mw-drop'] === 'refused')) {
      assert.ok(elementsWith(node, 'className').some(entry => entry.props.className === 'mw-drop-note'), `${state}: refused lane explains`)
    }
    // The decision module agrees with the server's own table.
    assert.deepEqual([...decide.legalLanes({ exactState: state }, MOVES)].sort(), expected)
  }
})

test('B-35 (а): a refused lane takes no drop; a lit one does, and names why a refusal is refused', () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  moves.beginDrag('T-1')
  const tree = draw()
  const active = laneSections(tree).find(node => node.props['data-mw-lane'] === 'active')
  assert.equal(active.props['data-mw-drop'], 'refused')
  assert.match(textOf(active), /admission/, 'ready → in progress is admission, and the lane says so')
  const over = dragEvent()
  active.props.onDragOver(over)
  assert.equal(over.prevented, false, 'the browser keeps showing "no drop" over a refused lane')
  assert.equal(env.posts.length, 0)
})

test('B-35 (б): a drop writes nothing in the UI — it sends one intent and waits for the server', async () => {
  const snapshot = writable([['T-1', 'ready'], ['T-2', 'ready'], ['T-3', 'ready']])
  const { draw, moves, env, feed } = page({ link: 'live', now: 1, snapshot })
  const before = JSON.stringify(snapshot)
  moves.beginDrag('T-3')
  const target = cardNode(draw(), 'T-1')
  const drop = dragEvent()
  target.props.onDrop(drop)
  await settle()
  assert.equal(JSON.stringify(snapshot), before, 'the snapshot the UI holds is untouched')
  assert.equal(env.posts.length, 1)
  assert.equal(env.posts[0].url, 'api/mywork/v1/board/moves')
  const { operationId, intent } = env.posts[0].body
  assert.equal(intent.operationId, operationId)
  assert.deepEqual(
    { taskId: intent.taskId, fromZone: intent.fromZone, toZone: intent.toZone, beforeTaskId: intent.beforeTaskId, expectedColumnRevision: intent.expectedColumnRevision },
    { taskId: 'T-3', fromZone: 'ready', toZone: 'ready', beforeTaskId: 'T-1', expectedColumnRevision: 1 },
  )
  assert.equal(intent.toState, undefined, 'a reorder names no state')
  assert.equal(feed.calls.refresh, 1, 'the board is re-read from the server')
})

test('B-35 (в): a drop into blocked without a reason opens the reason step and sends nothing', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  moves.beginDrag('T-1')
  const queue = laneSections(draw()).find(node => node.props['data-mw-lane'] === 'queue')
  assert.equal(queue.props['data-mw-drop'], 'legal')
  queue.props.onDrop(dragEvent())
  let tree = draw()
  const sheet = elementsWith(tree, 'data-mw-move-menu')[0]
  assert.equal(sheet.props['data-mw-move-menu'], 'reason')
  assert.equal(sheet.props.role, 'dialog')
  // Confirm is disabled and does nothing while the reason is blank.
  moves.setReason('   ')
  moves.confirm()
  await settle()
  assert.equal(env.posts.length, 0, 'no reason, no request')
  tree = draw()
  const confirmButton = elementsWith(tree, 'className').find(node => node.props.className === 'mw-button mw-button-primary')
  assert.equal(confirmButton.props.disabled, true)
})

test('B-35 (г): with a reason the move is sent as a rezone carrying it', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  moves.beginDrag('T-1')
  laneSections(draw()).find(node => node.props['data-mw-lane'] === 'closed').props.onDrop(dragEvent())
  moves.setReason('  duplicate of T-9 ')
  moves.confirm()
  await settle()
  assert.equal(env.posts.length, 1)
  const { intent } = env.posts[0].body
  assert.equal(intent.toState, 'cancelled')
  assert.equal(intent.toZone, 'cancelled')
  assert.equal(intent.reason, 'duplicate of T-9')
  assert.equal(moves.getState().sheet, undefined, 'the sheet closes once the move is sent')
})

test('B-35 (д): two gestures are two operation ids against the same revision — the server keeps one', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'failed']]) })
  for (let gesture = 0; gesture < 2; gesture += 1) {
    moves.beginDrag('T-1')
    laneSections(draw()).find(node => node.props['data-mw-lane'] === 'ready').props.onDrop(dragEvent())
    await settle()
  }
  assert.equal(env.posts.length, 2)
  const [first, second] = env.posts.map(post => post.body.intent)
  assert.notEqual(first.operationId, second.operationId)
  assert.equal(first.expectedColumnRevision, second.expectedColumnRevision, 'the second is stale by revision on the server (B-14 (а))')
})

test('B-35 (е): the UI speaks reorder and rezone; board.move is gone from the package', () => {
  const files = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else files.push(path)
    }
  }
  walk(join(webDir, 'src'))
  for (const file of files) assert.equal(readFileSync(file, 'utf8').includes('board.move'), false, file)
})

test('B-35: a refusal is an alert with its words, and a stale one re-reads the board', async () => {
  const env = fakeEnv({ status: 409, body: { ok: false, error: { code: 'STALE_COLUMN_REVISION', message: 'x' } } })
  const { draw, moves, feed } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }, env)
  moves.beginDrag('T-2')
  cardNode(draw(), 'T-1').props.onDrop(dragEvent())
  await settle()
  const alert = elementsWith(draw(), 'data-mw-refusal')[0]
  assert.equal(alert.props['data-mw-refusal'], 'STALE_COLUMN_REVISION')
  assert.equal(alert.props.role, 'alert')
  assert.match(textOf(alert), /board changed/)
  assert.equal(feed.calls.refresh, 1)
  // An unknown code reads as a refusal, never as raw text from the server.
  env.answer = { status: 409, body: { ok: false, error: { code: 'SOMETHING_ELSE', message: '<b>raw</b>' } } }
  moves.beginDrag('T-2')
  cardNode(draw(), 'T-1').props.onDrop(dragEvent())
  await settle()
  const other = elementsWith(draw(), 'data-mw-refusal')[0]
  assert.equal(other.props['data-mw-refusal'], 'other')
  assert.equal(textOf(other).includes('raw'), false)
  // No answer at all is "offline", and nothing pretends to have moved.
  env.answer = new Error('network')
  moves.beginDrag('T-2')
  cardNode(draw(), 'T-1').props.onDrop(dragEvent())
  await settle()
  assert.equal(elementsWith(draw(), 'data-mw-refusal')[0].props['data-mw-refusal'], 'offline')
})

test('B-35: a card in flight is marked busy and cannot be dragged again', async () => {
  let release
  const env = fakeEnv()
  env.post = (url, body) => {
    env.posts.push({ url, body })
    return new Promise(resolve => { release = () => resolve({ status: 200, body: { ok: true } }) })
  }
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'failed']]) }, env)
  moves.beginDrag('T-1')
  laneSections(draw()).find(node => node.props['data-mw-lane'] === 'ready').props.onDrop(dragEvent())
  const busy = cardNode(draw(), 'T-1')
  assert.equal(busy.props['data-mw-pending'], '')
  assert.equal(busy.props['aria-busy'], 'true')
  assert.equal(busy.props.draggable, undefined)
  release()
  await settle()
  assert.equal(cardNode(draw(), 'T-1').props['data-mw-pending'], undefined)
})

test('B-35: a drop over a card that refuses it falls through to the lane', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['P-1', 'planned']]) })
  moves.beginDrag('T-1')
  const tree = draw()
  const planned = cardNode(tree, 'P-1')
  assert.equal(planned.props['data-mw-drop'], 'refused', 'ready → planned is not an edge')
  const drop = dragEvent()
  planned.props.onDrop(drop)
  assert.equal(drop.stopped, false, 'the event bubbles to the lane')
  assert.equal(moves.getState().notice, undefined, 'and is not reported as a refusal by the card')
  laneSections(tree).find(node => node.props['data-mw-lane'] === 'queue').props.onDrop(drop)
  assert.equal(moves.getState().sheet?.chosen, 'blocked', 'the lane takes it: blocked, which asks for a reason')
  assert.equal(env.posts.length, 0)
})

test('B-35: a read-only board (no moves in the snapshot) offers no drag and no move control', () => {
  const { draw } = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready']]) })
  const card = cardNode(draw(), 'T-1')
  assert.equal(card.props.draggable, undefined)
  assert.equal(elementsWith(card, 'aria-keyshortcuts').length, 0)
})

test('B-35: the queue lane draws two zones, so the card under the pointer names the target state', () => {
  const blocked = { taskId: 'B', exactState: 'blocked', zone: 'blocked' }
  const planned = { taskId: 'P', exactState: 'planned', zone: 'backlog' }
  assert.deepEqual(decide.cardVerdict(blocked, planned, MOVES), { kind: 'rezone', states: ['planned'] })
  assert.deepEqual(decide.cardVerdict(planned, blocked, MOVES), { kind: 'rezone', states: ['blocked'] })
  assert.deepEqual(decide.laneVerdict(blocked, 'queue', MOVES), { kind: 'reorder' })
  assert.deepEqual(decide.laneVerdict({ exactState: 'executing' }, 'ready', MOVES), { kind: 'refused', reason: 'locked' })
  assert.deepEqual(decide.laneVerdict({ exactState: 'ready' }, 'queue', undefined), { kind: 'refused', reason: 'read-only' })
})

// ---------------------------------------------------------------- B-34

test('B-34: M opens the move menu with exactly the server\'s targets; Escape closes it', () => {
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'planned']]) })
  const key = keyEvent('m')
  cardNode(draw(), 'T-1').props.onKeyDown(key)
  assert.equal(key.prevented, true)
  let tree = draw()
  const sheet = elementsWith(tree, 'data-mw-move-menu')[0]
  assert.equal(sheet.props['data-mw-move-menu'], 'menu')
  const targets = elementsWith(sheet, 'data-mw-target').map(node => node.props['data-mw-target'])
  assert.deepEqual(targets, [...MOVES.rezoneTargets.planned])
  assert.equal(elementsWith(sheet, 'data-mw-target')[0].props.autoFocus, true, 'focus lands in the menu')
  sheet.props.onKeyDown(keyEvent('Escape'))
  tree = draw()
  assert.equal(elementsWith(tree, 'data-mw-move-menu').length, 0)
  assert.equal(moves.getState().sheet, undefined)
})

test('B-34: choosing a target that needs no reason sends at once; one that does asks first', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'blocked']]) })
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('M'))
  const ready = elementsWith(draw(), 'data-mw-target').find(node => node.props['data-mw-target'] === 'ready')
  ready.props.onClick()
  await settle()
  assert.equal(env.posts.length, 1)
  assert.equal(env.posts[0].body.intent.toState, 'ready')
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('m'))
  elementsWith(draw(), 'data-mw-target').find(node => node.props['data-mw-target'] === 'cancelled').props.onClick()
  assert.equal(elementsWith(draw(), 'data-mw-move-menu')[0].props['data-mw-move-menu'], 'reason')
  assert.equal(env.posts.length, 1)
})

test('B-34: Alt+ArrowUp / Alt+ArrowDown reorder inside the zone with the right neighbours', async () => {
  const { draw, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready'], ['T-3', 'ready']]) })
  cardNode(draw(), 'T-3').props.onKeyDown(keyEvent('ArrowUp', { altKey: true }))
  await settle()
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('ArrowDown', { altKey: true }))
  await settle()
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('ArrowUp', { altKey: true }))
  await settle()
  const intents = env.posts.map(post => post.body.intent)
  assert.equal(intents.length, 2, 'the top card cannot move up: nothing is sent')
  assert.deepEqual([intents[0].beforeTaskId, intents[0].afterTaskId], ['T-2', 'T-1'])
  assert.deepEqual([intents[1].afterTaskId, intents[1].beforeTaskId], ['T-2', 'T-3'])
})

test('B-34: the reorder steps skip the other zone a lane draws', () => {
  const laneCards = [
    { taskId: 'P1', zone: 'backlog' },
    { taskId: 'P2', zone: 'backlog' },
    { taskId: 'B1', zone: 'blocked' },
    { taskId: 'B2', zone: 'blocked' },
  ]
  assert.equal(decide.stepPoint(laneCards, laneCards[2], -1), undefined, 'the first blocked card is at the top of its zone')
  assert.deepEqual(decide.stepPoint(laneCards, laneCards[1], 1), undefined)
  assert.deepEqual(decide.stepPoint(laneCards, laneCards[3], -1), { beforeTaskId: 'B1' })
})

test('B-34: a card that cannot change state says so in its menu and still offers the order steps', () => {
  const { draw } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'executing', { activeAttemptId: 'A' }], ['T-2', 'executing', { activeAttemptId: 'B' }]]) })
  cardNode(draw(), 'T-2').props.onKeyDown(keyEvent('m'))
  const sheet = elementsWith(draw(), 'data-mw-move-menu')[0]
  assert.equal(elementsWith(sheet, 'data-mw-target').length, 0)
  assert.match(textOf(sheet), /can still be reordered/)
  const up = elementsWith(sheet, 'aria-keyshortcuts').find(node => node.props['aria-keyshortcuts'] === 'Alt+ArrowUp')
  assert.equal(up.props.disabled, false)
})

test('B-34: every move control is a button reachable by Tab, announced with its shortcut', () => {
  const { draw } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  const card = cardNode(draw(), 'T-1')
  const control = elementsWith(card, 'aria-keyshortcuts')[0]
  assert.equal(control.type, 'button')
  assert.equal(control.props['aria-keyshortcuts'], 'M')
  assert.match(control.props['aria-label'], /Move/)
})

// ------------------------------------------------- review findings (slice 2)

test('review M2: letting a card go on itself is no move at all', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) })
  moves.beginDrag('T-1')
  const own = cardNode(draw(), 'T-1')
  const over = dragEvent()
  own.props.onDragOver(over)
  assert.equal(over.stopped, true, 'the lane never sees it, so it cannot read it as "reorder to the end"')
  const drop = dragEvent()
  own.props.onDrop(drop)
  await settle()
  assert.equal(drop.stopped, true)
  assert.equal(env.posts.length, 0)
  assert.equal(moves.getState().dragging, undefined)
})

test('review M2: a refusing card in the dragged card\'s own lane takes nothing and passes nothing on', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['F-1', 'failed'], ['N-1', 'needs-attention']]) })
  moves.beginDrag('F-1')
  const attention = cardNode(draw(), 'N-1')
  assert.equal(attention.props['data-mw-drop'], 'refused')
  const over = dragEvent()
  attention.props.onDragOver(over)
  assert.equal(over.prevented, false, 'the browser shows "no drop"')
  assert.equal(over.stopped, true, 'and the lane does not offer its own "reorder to the end" instead')
  const drop = dragEvent()
  attention.props.onDrop(drop)
  await settle()
  assert.equal(env.posts.length, 0)
})

test('review m6: the revision sent is the one the gesture saw, not the one at confirm time', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) }
  const { draw, moves, env } = page(state)
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('m'))
  elementsWith(draw(), 'data-mw-target').find(node => node.props['data-mw-target'] === 'blocked').props.onClick()
  // The board moves on while the reason is typed.
  state.snapshot = { ...state.snapshot, zones: state.snapshot.zones.map(zone => ({ ...zone, columnRevision: 9 })) }
  moves.setReason('waits on keys')
  moves.confirm()
  await settle()
  assert.equal(env.posts[0].body.intent.expectedColumnRevision, 1, 'the server refuses it as stale instead of moving it against a picture nobody saw')
})

test('review m4: a state change whose place was lost is reported as partial, not as "did not move"', async () => {
  const env = fakeEnv({ status: 503, body: { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'x', details: { stateChanged: true } } } })
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'failed']]) }, env)
  moves.beginDrag('T-1')
  laneSections(draw()).find(node => node.props['data-mw-lane'] === 'ready').props.onDrop(dragEvent())
  await settle()
  const alert = elementsWith(draw(), 'data-mw-refusal')[0]
  assert.equal(alert.props['data-mw-refusal'], 'partial')
  assert.match(textOf(alert), /changed state/)
})

test('review m10: a refusal stays until dismissed; a landed move is announced in a region that is always there', async () => {
  const env = fakeEnv({ status: 409, body: { ok: false, error: { code: 'TASK_CONFLICT', message: 'x' } } })
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'failed'], ['T-2', 'failed']]) }, env)
  const regions = () => elementsWith(draw(), 'aria-live').filter(node => node.props.role === 'status' && node.props.className === 'mw-visually-hidden')
  assert.equal(regions().length, 1, 'the polite region exists before anything was moved')
  moves.beginDrag('T-1')
  laneSections(draw()).find(node => node.props['data-mw-lane'] === 'ready').props.onDrop(dragEvent())
  await settle()
  assert.equal(env.timers.length, 0, 'no timer takes a refusal away')
  env.answer = { status: 200, body: { ok: true, value: {} } }
  moves.beginDrag('T-2')
  laneSections(draw()).find(node => node.props['data-mw-lane'] === 'ready').props.onDrop(dragEvent())
  await settle()
  assert.equal(elementsWith(draw(), 'data-mw-refusal').length, 0, 'the next answer replaces the refusal')
  assert.match(textOf(regions()[0]), /is now Ready/)
  assert.equal(env.timers.length, 1, 'only the announcement expires')
})

test('review m10: closing the sheet asks for focus back on the card', () => {
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('m'))
  moves.closeSheet()
  assert.equal(moves.getState().returnFocus, 'T-1')
  moves.focusReturned()
  assert.equal(moves.getState().returnFocus, undefined)
})

test('review m11: a finished card is told apart from one its run moves', () => {
  const { draw } = page({ link: 'live', now: 1, snapshot: writable([['D-1', 'done']]) })
  cardNode(draw(), 'D-1').props.onKeyDown(keyEvent('m'))
  assert.match(textOf(elementsWith(draw(), 'data-mw-move-menu')[0]), /finished/)
  assert.deepEqual(decide.laneVerdict({ exactState: 'done' }, 'ready', MOVES), { kind: 'refused', reason: 'final' })
  assert.deepEqual(decide.laneVerdict({ exactState: 'executing' }, 'ready', MOVES), { kind: 'refused', reason: 'locked' })
})

test('layout: a lane scrolls its own cards under a fixed header, so a long lane never spills', async () => {
  const { BOARD_CSS } = await source('styles.ts')
  const rule = selector => BOARD_CSS.slice(BOARD_CSS.indexOf(`${selector} {`), BOARD_CSS.indexOf('}', BOARD_CSS.indexOf(`${selector} {`)))
  assert.match(rule('.mw-lane-body'), /overflow-y: auto/)
  assert.match(rule('.mw-lane-body'), /min-height: 0/)
  assert.match(rule('.mw-lanes'), /overflow-y: hidden/)
  assert.match(rule('.mw-lanes'), /grid-template-rows: minmax\(0, 1fr\)/)
  assert.doesNotMatch(rule('.mw-lane-head'), /sticky/, 'the header no longer slides over the cards')
})
