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

import {
  baselineRequire,
  elementsWith,
  fakeClientContext,
  fakeFeed,
  loadClientBundle,
  render,
  repoRoot,
  snapshotWith,
  textOf,
  webDir,
} from './lib/web-bundle.mjs'

const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)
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
  return { draw, feed, moves, env, instance }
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

/**
 * A drag event over a lane whose rendered cards are `order` (top to bottom,
 * 48 px apart, 40 px tall), with the pointer at `y`: what the lane measures the
 * gap from.
 */
function laneEvent(order, y) {
  const event = dragEvent()
  event.clientY = y
  event.currentTarget = {
    querySelectorAll: () => order.map((taskId, index) => ({
      getAttribute: name => (name === 'data-mw-card' ? taskId : null),
      getBoundingClientRect: () => ({ top: index * 48, height: 40 }),
    })),
  }
  return event
}

const laneSections = tree => elementsWith(tree, 'data-mw-lane').filter(node => node.type === 'section')
const laneNamed = (tree, lane) => laneSections(tree).find(node => node.props['data-mw-lane'] === lane)
const cardNode = (tree, taskId) => elementsWith(tree, 'data-mw-card').find(node => node.props['data-mw-card'] === taskId)

for (const outcome of ['moved', 'refused']) {
  test(`GUI review: a late ${outcome} answer cannot replace another card's draft or take its focus`, async () => {
    const snapshot = writable([['T-1', 'ready'], ['T-2', 'ready']])
    const env = fakeEnv()
    let finish
    env.post = () => new Promise(resolve => { finish = resolve })
    const { moves } = page({ link: 'live', now: 1, snapshot }, env)
    const [first, second] = snapshot.zones.flatMap(zone => zone.cards)
    moves.openMenu(first)
    moves.choose('blocked')
    moves.setReason('first request')
    moves.confirm()
    assert.deepEqual(moves.getState().pending, ['T-1'])
    moves.openMenu(second)
    moves.choose('cancelled')
    moves.setReason('keep my second draft')
    finish(outcome === 'moved'
      ? { status: 200, body: { ok: true, value: {} } }
      : { status: 409, body: { ok: false, error: { code: 'TASK_CONFLICT' } } })
    await settle()
    assert.equal(moves.getState().sheet.taskId, 'T-2')
    assert.equal(moves.getState().sheet.reason, 'keep my second draft')
    assert.equal(moves.getState().returnFocus, undefined, 'the active draft keeps keyboard focus')
    moves.stop()
  })
}

test('GUI review: ending a drag before its first animation frame cannot leave lanes dimmed', () => {
  const previous = globalThis.requestAnimationFrame
  let paint
  globalThis.requestAnimationFrame = callback => { paint = callback; return 1 }
  try {
    const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
    const card = cardNode(draw(), 'T-1')
    card.props.onDragStart(dragEvent())
    card.props.onDragEnd()
    paint()
    assert.equal(moves.getState().dragging, undefined)
    moves.stop()
  } finally {
    if (previous === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previous
  }
})

test('GUI review: an earlier refusal stays inside the active move dialog instead of covering its actions', async () => {
  const snapshot = writable([['T-1', 'ready'], ['T-2', 'ready']])
  const { draw, moves } = page({ link: 'live', now: 1, snapshot }, fakeEnv({
    status: 409, body: { ok: false, error: { code: 'TASK_CONFLICT' } },
  }))
  const cards = snapshot.zones.flatMap(zone => zone.cards)
  moves.step(cards[0], cards, 1)
  await settle()
  moves.focusReturned()
  moves.openMenu(cards[1])
  moves.choose('blocked')
  moves.setReason('keep this reason visible')
  const tree = draw()
  const dialog = elementsWith(tree, 'data-mw-move-menu')[0]
  assert.equal(elementsWith(dialog, 'data-mw-refusal').length, 1, 'the notice belongs to the dialog flow while it is open')
  assert.equal(elementsWith(tree, 'data-mw-refusal').length, 1, 'the refusal is shown once')
  assert.equal(moves.getState().sheet.reason, 'keep this reason visible')
  let focused = false
  const close = elementsWith(dialog, 'aria-label').find(node => node.props['aria-label'] === 'Dismiss')
  close.props.onClick({ currentTarget: { closest: selector => {
    assert.equal(selector, '[data-mw-move-menu]')
    return { querySelector: query => query.startsWith('textarea') ? { focus: () => { focused = true } } : null }
  } } })
  assert.equal(focused, true, 'dismissing the nested alert returns focus inside the current form')
  assert.equal(moves.getState().returnFocus, undefined)
  assert.equal(moves.getState().sheet.taskId, 'T-2')
  moves.stop()
})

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
    assert.deepEqual(lit, expected.filter(lane => lanes.BOARD_LANES.includes(lane)), state)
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
  // Pointer above the middle of T-1: the gap before it.
  laneNamed(draw(), 'ready').props.onDrop(laneEvent(['T-1', 'T-2', 'T-3'], 10))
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

test('B-35 (г): cancellation remains available from the menu after removing the closed column', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  moves.openMenu({ taskId: 'T-1', exactState: 'ready', zone: 'ready' })
  elementsWith(draw(), 'data-mw-target').find(node => node.props['data-mw-target'] === 'cancelled').props.onClick()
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
  const dropT2BeforeT1 = async () => {
    moves.beginDrag('T-2')
    laneNamed(draw(), 'ready').props.onDrop(laneEvent(['T-1', 'T-2'], 5))
    await settle()
  }
  await dropT2BeforeT1()
  const alert = elementsWith(draw(), 'data-mw-refusal')[0]
  assert.equal(alert.props['data-mw-refusal'], 'STALE_COLUMN_REVISION')
  assert.equal(alert.props.role, 'alert')
  assert.match(textOf(alert), /board changed/)
  assert.equal(feed.calls.refresh, 1)
  // An unknown code reads as a refusal, never as raw text from the server.
  env.answer = { status: 409, body: { ok: false, error: { code: 'SOMETHING_ELSE', message: '<b>raw</b>' } } }
  await dropT2BeforeT1()
  const other = elementsWith(draw(), 'data-mw-refusal')[0]
  assert.equal(other.props['data-mw-refusal'], 'other')
  assert.equal(textOf(other).includes('raw'), false)
  // No answer at all is "offline", and nothing pretends to have moved.
  env.answer = new Error('network')
  await dropT2BeforeT1()
  assert.equal(elementsWith(draw(), 'data-mw-refusal')[0].props['data-mw-refusal'], 'offline')
  // The host's own refusals are about the session; "cannot serve" is the store
  // or graph away; a 5xx with no typed body never reached the board: unknown.
  const cases = [
    [{ status: 401, body: { ok: false, error: { code: 'unauthorized', message: 'x' } } }, 'auth'],
    [{ status: 403, body: { ok: false, error: { code: 'forbidden', message: 'x' } } }, 'auth'],
    [{ status: 503, body: { ok: false, error: { code: 'unavailable', message: 'x' } } }, 'ADAPTER_UNAVAILABLE'],
    [{ status: 502, body: undefined }, 'offline'],
    [{ status: 409, body: { ok: false, error: { code: 'LEASE_LOST', message: 'x' } } }, 'LEASE_LOST'],
    [{ status: 400, body: { ok: false, error: { code: 'CONTRACT_MISMATCH', message: 'x' } } }, 'CONTRACT_MISMATCH'],
  ]
  for (const [answer, code] of cases) {
    env.answer = answer
    await dropT2BeforeT1()
    const shown = elementsWith(draw(), 'data-mw-refusal')[0]
    assert.equal(shown.props['data-mw-refusal'], code, `HTTP ${String(answer.status)}`)
    assert.doesNotMatch(textOf(shown), /The move was refused\.$/, `${code} has its own words`)
  }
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

test('review M2: in a lane of two zones, the card lands among the cards of its target zone', async () => {
  // The queue lane draws backlog (P-1, P-2) then blocked (B-1, B-2).
  const snapshot = writable([['T-1', 'ready'], ['P-1', 'planned'], ['P-2', 'planned'], ['B-1', 'blocked'], ['B-2', 'blocked']])
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot })
  moves.beginDrag('T-1')
  // Pointer in the gap between B-1 and B-2 (B-1's middle is 116, B-2's 164).
  laneNamed(draw(), 'queue').props.onDrop(laneEvent(['P-1', 'P-2', 'B-1', 'B-2'], 140))
  assert.equal(moves.getState().sheet?.chosen, 'blocked', 'ready → blocked asks for a reason')
  moves.setReason('waits on the vendor')
  moves.confirm()
  await settle()
  const { intent } = env.posts[0].body
  assert.equal(intent.toZone, 'blocked')
  assert.deepEqual({ before: intent.beforeTaskId, after: intent.afterTaskId }, { before: 'B-2', after: 'B-1' }, 'between the two blocked cards')
  // A gap above the backlog cards still names blocked neighbours only.
  moves.beginDrag('T-1')
  laneNamed(draw(), 'queue').props.onDrop(laneEvent(['P-1', 'P-2', 'B-1', 'B-2'], 0))
  moves.setReason('again')
  moves.confirm()
  await settle()
  assert.deepEqual({ before: env.posts[1].body.intent.beforeTaskId, after: env.posts[1].body.intent.afterTaskId }, { before: 'B-1', after: undefined })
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

test('review M2: letting a card go in its own gap is no move at all; a gap elsewhere is exactly that gap', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready'], ['T-3', 'ready']]) })
  // T-2 let go just above T-3's middle (gap after T-1, before T-3): where it was.
  moves.beginDrag('T-2')
  laneNamed(draw(), 'ready').props.onDrop(laneEvent(['T-1', 'T-2', 'T-3'], 60))
  await settle()
  assert.equal(env.posts.length, 0, 'its own place is no move — not "the end of the zone"')
  assert.equal(moves.getState().notice, undefined, 'and nothing is announced')
  assert.equal(moves.getState().dragging, undefined)
  // Below T-3's middle: after T-3, the end — named, not assumed.
  moves.beginDrag('T-2')
  laneNamed(draw(), 'ready').props.onDrop(laneEvent(['T-1', 'T-2', 'T-3'], 130))
  await settle()
  assert.equal(env.posts.length, 1)
  assert.deepEqual({ before: env.posts[0].body.intent.beforeTaskId, after: env.posts[0].body.intent.afterTaskId }, { before: undefined, after: 'T-3' })
})

test('review M2: a card alone in its zone, dropped anywhere in its own lane, stays put', async () => {
  // The error lane draws error (F-1) and blocked's needs-attention (N-1).
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['F-1', 'failed'], ['N-1', 'needs-attention']]) })
  for (const y of [0, 70, 200]) {
    moves.beginDrag('F-1')
    laneNamed(draw(), 'error').props.onDrop(laneEvent(['F-1', 'N-1'], y))
    await settle()
  }
  assert.equal(env.posts.length, 0, 'there is no other place in its zone to go')
})

test('review M3: the gap under the pointer shows an insertion line, and only in a lane that takes the card', () => {
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready'], ['T-3', 'ready'], ['E-1', 'executing']]) })
  moves.beginDrag('T-3')
  laneNamed(draw(), 'ready').props.onDragOver(laneEvent(['T-1', 'T-2', 'T-3'], 50))
  const ready = laneNamed(draw(), 'ready')
  const body = elementsWith(ready, 'role').find(node => node.props.role === 'list').props.children
  const order = body.map(node => (node.props.className === 'mw-drop-line' ? '|' : node.props['data-mw-card']))
  assert.deepEqual(order, ['T-1', '|', 'T-2', 'T-3'], 'the line sits in the gap after T-1')
  // Over a lane that refuses the card, nothing is drawn and the drop is not taken.
  const over = laneEvent(['E-1'], 10)
  laneNamed(draw(), 'active').props.onDragOver(over)
  assert.equal(over.prevented, false)
  assert.equal(moves.getState().hover?.lane, 'ready')
  moves.endDrag()
  assert.equal(moves.getState().hover, undefined, 'the line goes with the drag')
})

test('review m8: with one lane focused, the rail segments of the card\'s targets take the drop', async () => {
  const { draw, moves, env } = page({ link: 'live', now: 1, snapshot: writable([['F-1', 'failed'], ['R-1', 'ready']]) })
  moves.beginDrag('F-1')
  const segments = elementsWith(draw(), 'data-mw-lane').filter(node => node.type === 'button')
  const ready = segments.find(node => node.props['data-mw-lane'] === 'ready')
  const own = segments.find(node => node.props['data-mw-lane'] === 'error')
  assert.equal(ready.props['data-mw-drop'], 'legal')
  assert.equal(own.props['data-mw-drop'], undefined, 'its own lane is not a rail target')
  const over = dragEvent()
  ready.props.onDragOver(over)
  assert.equal(over.prevented, true)
  ready.props.onDrop(dragEvent())
  await settle()
  const { intent } = env.posts[0].body
  assert.deepEqual({ toState: intent.toState, after: intent.afterTaskId }, { toState: 'ready', after: 'R-1' }, 'at the end of the ready zone')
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

test('review m1: M opens the menu by the physical key, so a Russian layout works too', () => {
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  const event = keyEvent('ь', { code: 'KeyM' })
  cardNode(draw(), 'T-1').props.onKeyDown(event)
  assert.equal(event.prevented, true)
  assert.equal(moves.getState().sheet?.taskId, 'T-1')
})

test('review M1: after a keyboard move focus is asked for only once the card is where the board shows it', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }
  const env = fakeEnv()
  const { draw, moves, feed } = page(state, env)
  let refreshed = false
  feed.refresh = async () => {
    // The server's next board: T-1 now below T-2.
    state.snapshot = writable([['T-2', 'ready'], ['T-1', 'ready']])
    refreshed = true
  }
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('ArrowDown', { altKey: true }))
  assert.equal(moves.getState().returnFocus, undefined, 'not while the move is in flight')
  assert.deepEqual(moves.getState().pending, ['T-1'])
  await settle()
  assert.equal(refreshed, true)
  assert.deepEqual(moves.getState().pending, [], 'in flight until the new board is in')
  assert.equal(moves.getState().returnFocus, 'T-1')
  assert.equal(moves.getState().returnTo, 'toggle', 'back to the control the keys were pressed on')
  // And the announcement says where it went, not a state it already had.
  const region = elementsWith(draw(), 'aria-live').find(node => node.props.className === 'mw-visually-hidden')
  assert.match(textOf(region), /position 2 of 2/)
})

test('review m6: an id that cannot be made is an unknown outcome, not a silent nothing', async () => {
  const env = fakeEnv()
  env.operationId = () => {
    throw new TypeError('crypto.randomUUID is not a function')
  }
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'failed']]) }, env)
  moves.beginDrag('T-1')
  laneNamed(draw(), 'ready').props.onDrop(laneEvent([], 0))
  await settle()
  assert.equal(moves.getState().notice?.code, 'offline')
  assert.deepEqual(moves.getState().pending, [])
  assert.match(readFileSync(join(webDir, 'src', 'client', 'moves.ts'), 'utf8'), /getRandomValues/, 'and outside a secure context there is a fallback')
})

test('review m11: a refused sheet move keeps the sheet and the typed reason, and says why inside it', async () => {
  const env = fakeEnv({ status: 409, body: { ok: false, error: { code: 'TASK_CONFLICT', message: 'x' } } })
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) }, env)
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('m'))
  moves.choose('blocked')
  moves.setReason('waits on the vendor')
  moves.confirm()
  await settle()
  const sheet = moves.getState().sheet
  assert.equal(sheet?.reason, 'waits on the vendor', 'the reason is still there')
  assert.equal(sheet?.error, 'TASK_CONFLICT')
  const shown = elementsWith(draw(), 'data-mw-move-menu')[0]
  assert.equal(elementsWith(shown, 'data-mw-refusal')[0].props.role, 'alert')
  assert.equal(elementsWith(draw(), 'className').filter(node => node.props.className === 'mw-notice').length, 0, 'not shown twice')
  // A stale refusal closes it: the board it was decided on is gone.
  env.answer = { status: 409, body: { ok: false, error: { code: 'STALE_COLUMN_REVISION', message: 'x' } } }
  moves.confirm()
  await settle()
  assert.equal(moves.getState().sheet, undefined)
})

test('review m10/m11: a sheet or a drag whose card left the board ends with it', () => {
  const listeners = new Set()
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }
  const feed = { getState: () => state, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) }, refresh: async () => {} }
  const moves = movesModule.createBoardMoves(feed, fakeEnv())
  moves.openMenu(state.snapshot.zones.find(zone => zone.zone === 'ready').cards[0])
  moves.beginDrag('T-2')
  state.snapshot = writable([['T-9', 'ready']])
  for (const listener of listeners) listener()
  assert.equal(moves.getState().sheet, undefined)
  assert.equal(moves.getState().dragging, undefined)
  moves.stop()
  assert.equal(listeners.size, 0, 'stopping stops watching the feed')
})

test('live check: an unknown outcome is settled by the next board — a card that shows its new state did move', async () => {
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) }
  const env = fakeEnv()
  env.answer = new Error('the request timed out')
  const { draw, moves, feed } = page(state, env)
  feed.refresh = async () => {
    // The server finished the move after the client gave up waiting.
    state.snapshot = writable([['T-1', 'blocked', { moveReason: 'waits' }]])
  }
  cardNode(draw(), 'T-1').props.onKeyDown(keyEvent('m'))
  moves.choose('blocked')
  moves.setReason('waits')
  moves.confirm()
  await settle()
  assert.equal(moves.getState().notice?.kind, 'moved', 'not "MyWork did not answer"')
  assert.equal(moves.getState().sheet, undefined, 'and the sheet closes')
  assert.equal(movesModule.MOVE_TIMEOUT_MS >= 30_000, true, 'a deadline above one server-side graph call')
})

test('delta review: "unknown" and "internal" answers are unknown outcomes the next board settles', async () => {
  for (const body of [
    { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'x', details: { stateUnknown: true } } },
    { ok: false, error: { code: 'internal', message: 'x' } },
  ]) {
    const env = fakeEnv({ status: 503, body })
    const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }, env)
    moves.beginDrag('T-2')
    laneNamed(draw(), 'ready').props.onDrop(laneEvent(['T-1', 'T-2'], 5))
    await settle()
    assert.equal(moves.getState().notice?.code, 'offline', body.error.code)
  }
})


test('GUI preview: inspector M opens the selected task move menu', () => {
  const p = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) })
  p.instance.actions.toggleCard('T-1')
  elementsWith(p.draw(), 'data-mw-inspector')[0].props.onKeyDown(keyEvent('m', { code: 'KeyM' }))
  assert.equal(p.moves.getState().sheet?.taskId, 'T-1')
  assert.equal(p.instance.getSnapshot().expandedCardId, null)
  p.moves.stop()
})

test('GUI preview: inspector Alt+Down preserves keyboard reorder', () => {
  const p = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) })
  p.instance.actions.toggleCard('T-1')
  elementsWith(p.draw(), 'data-mw-inspector')[0].props.onKeyDown(keyEvent('ArrowDown', { altKey: true }))
  assert.equal(p.env.posts.length, 1)
  assert.equal(p.env.posts[0].body.intent.taskId, 'T-1')
  assert.equal(p.env.posts[0].body.intent.afterTaskId, 'T-2')
  p.moves.stop()
})

test('GUI preview: a late reorder answer leaves another inspector focused', async () => {
  const snapshot = writable([['T-1', 'ready'], ['T-2', 'ready']])
  const env = fakeEnv()
  let finish
  env.post = () => new Promise(resolve => { finish = resolve })
  const p = page({ link: 'live', now: 1, snapshot }, env)
  const cards = snapshot.zones.flatMap(zone => zone.cards)
  p.moves.step(cards[0], cards, 1)
  p.instance.actions.toggleCard('T-2')
  finish({ status: 200, body: { ok: true, value: {} } })
  await settle()
  const original = globalThis.document
  const focused = []
  globalThis.document = { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [{ getAttribute: () => 'T-1', querySelector: () => ({ focus: () => focused.push('T-1') }) }] }
  try {
    p.draw()
    assert.deepEqual(focused, [])
    assert.equal(p.moves.getState().returnFocus, undefined)
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
    p.moves.stop()
  }
})


test('GUI review: a move out of a focused lane returns focus to all statuses', async () => {
  const env = fakeEnv()
  const state = { link: 'live', now: 1, snapshot: writable([['T-1', 'ready']]) }
  const p = page(state, env)
  p.instance.actions.focusLane('ready')
  const card = p.feed.getState().snapshot.zones.flatMap(zone => zone.cards)[0]
  env.post = async () => {
    state.snapshot = writable([['T-1', 'blocked']], { boardRevision: 2 })
    state.now = 2
    return { status: 200, body: { ok: true, value: {} } }
  }
  p.moves.openMenu(card)
  p.moves.choose('blocked')
  p.moves.setReason('waiting for external input')
  p.moves.confirm()
  await settle()
  assert.equal(p.moves.getState().notice?.kind, 'moved')
  assert.equal(p.moves.getState().returnFocus, 'T-1')
  const original = globalThis.document
  let focused = false
  globalThis.document = { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], querySelector: selector => selector === '[data-mw-all]' ? { focus: () => { focused = true } } : null }
  try {
    p.draw()
    assert.equal(focused, true)
    assert.equal(p.instance.getSnapshot().focusLane, 'ready', 'the chosen lane remains selected')
    assert.equal(p.moves.getState().returnFocus, undefined)
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
    p.moves.stop()
  }
})


test('GUI adoption: a hidden closed inspector does not swallow a visible task focus return', async () => {
  const snapshot = writable([['T-1', 'ready'], ['T-2', 'ready'], ['OLD', 'cancelled']])
  const p = page({ link: 'live', now: 1, snapshot })
  p.instance.actions.toggleCard('OLD')
  const cards = snapshot.zones.flatMap(zone => zone.cards)
  p.moves.step(cards.find(card => card.taskId === 'T-1'), cards, 1)
  await settle()
  assert.equal(p.moves.getState().returnFocus, 'T-1')
  const original = globalThis.document
  let focused = false
  globalThis.document = {
    addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => [{ getAttribute: () => 'T-1', querySelector: () => ({ focus: () => { focused = true } }) }],
  }
  try {
    p.draw()
    assert.equal(focused, true)
    assert.equal(p.moves.getState().returnFocus, undefined)
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
    p.moves.stop()
  }
})


test('motion receipts are pointer-only, server-confirmed and never enter the API intent', async () => {
  for (const [pointer, status] of [[true, 200], [false, 200], [true, 409]]) {
    const env = fakeEnv()
    let finish
    env.post = (_url, body) => {
      assert.equal('motion' in body.intent, false, 'presentation stays out of the API')
      return new Promise(resolve => { finish = resolve })
    }
    const p = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready']]) }, env)
    const cards = p.feed.getState().snapshot.zones.flatMap(zone => zone.cards)
    p.moves.step(cards[0], cards, 1, pointer)
    assert.equal(p.moves.getState().notice, undefined, 'no acknowledgement before the server')
    finish({ status, body: status === 200 ? { ok: true, value: {} } : { ok: false, error: { code: 'TASK_CONFLICT' } } })
    await settle()
    assert.equal(p.moves.getState().notice?.motion === true, pointer && status === 200)
    p.moves.stop()
  }
})


test('drag insertion on a large lane measures a logarithmic number of card rectangles', () => {
  const ids = Array.from({ length: 2000 }, (_, i) => `L-${i}`)
  const snapshot = writable(ids.map(id => [id, 'ready']))
  const { draw, moves } = page({ link: 'live', now: 1, snapshot })
  moves.beginDrag(ids[0])
  let reads = 0
  const event = laneEvent(ids, 1900 * 48 + 25)
  const query = event.currentTarget.querySelectorAll
  event.currentTarget.querySelectorAll = () => query().map(node => ({ ...node,
    getBoundingClientRect() { reads++; return node.getBoundingClientRect() },
  }))
  laneNamed(draw(), 'ready').props.onDragOver(event)
  assert.deepEqual(moves.getState().hover, { lane: 'ready', index: 1900 })
  assert.ok(reads < 20, `dragover measured ${reads} card rectangles`)
})


test('cancelling explains that the task leaves the board instead of promising a closed column', () => {
  const snapshot = writable([['T-1', 'ready']])
  const { draw, moves } = page({ link: 'live', now: 1, snapshot })
  moves.openMenu(snapshot.zones.flatMap(zone => zone.cards)[0])
  const target = elementsWith(draw(), 'data-mw-target').find(node => node.props['data-mw-target'] === 'cancelled')
  assert.ok(target)
  assert.match(textOf(target), /Leaves the board/)
  assert.doesNotMatch(textOf(target), /Closed/)
})
