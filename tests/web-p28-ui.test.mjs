/**
 * P-28 remainder (Tier2 UI borrows): the visible reconnect/terminal distinction,
 * the semantic root attributes, and the apply-guard on a move in flight.
 *
 * The suite drives the BUILT page bundle (the page module system's envelope), as
 * the other web suites do. The moves store and its decision module run from their
 * TypeScript sources; the feed is the test double from `tests/lib/web-bundle.mjs`.
 *
 * Pinned here:
 *   - a dropped events stream is a NON-BLOCKING `reconnecting` state: the last
 *     board still renders, the banner names the attempt count and the last try,
 *     and `data-mw-connection` says `reconnecting`;
 *   - a permanent 4xx answer is a distinct terminal `error` state
 *     (`data-mw-connection="error"`, a named error block) with retry, never a
 *     silent freeze and never the reconnecting banner;
 *   - the panel root carries `data-mw-state` / `data-mw-connection` /
 *     `data-mw-fail-state` for tests and automation;
 *   - the apply-guard: while one move is in flight the sheet is `aria-busy`,
 *     every action is disabled, a second confirm sends nothing, and the pending
 *     state is restored after the answer.
 */

import assert from 'node:assert/strict'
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

const core = await import(pathToFileURL(join(repoRoot, 'packages', 'core', 'lib', 'index.js')).href)
const movesModule = await import(pathToFileURL(join(webDir, 'src', 'client', 'moves.ts')).href)
const locales = await import(pathToFileURL(join(webDir, 'src', 'client', 'locales.ts')).href)

const MOVES = core.boardMoves()
const { DICTIONARIES } = locales
const settle = () => new Promise(resolve => setImmediate(resolve))

const writable = (states, overrides = {}) => snapshotWith(states, { moves: MOVES, ...overrides })

/** Mount the built page with a feed state and a real moves store; render on demand. */
function page(state, env) {
  const { require } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  const feed = fakeFeed(state)
  const moves = movesModule.createBoardMoves(feed, env ?? movesModule.browserMovesEnvironment())
  exports.mountBoard(context, feed, moves)
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const instance = main.options.store.create()
  const draw = () => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  return { draw, feed, moves, instance }
}

test('T10: the inspector shows published evidence timestamps, and a deep-linked card absent from the snapshot gets an honest notice', () => {
  const evidenceItem = {
    artifactId: 'pub-design',
    kind: 'document',
    label: 'design-doc',
    at: 999_000,
    available: true,
  }
  const { draw, instance } = page({
    link: 'live',
    now: 1_000_000,
    snapshot: writable([['T-1', 'ready', { evidence: [evidenceItem] }]]),
  })
  instance.actions.toggleCard('T-1')
  let tree = draw()
  const stamp = elementsWith(tree, 'data-mw-evidence-at')[0]
  assert.ok(stamp, 'the evidence row carries a timestamp')
  assert.equal(stamp.props['data-mw-evidence-at'], '999000')
  assert.equal(stamp.props.dateTime, new Date(999_000).toISOString())
  assert.match(textOf(stamp), /just now/, 'the age uses the board clock, not wall time')
  assert.match(textOf(tree), /design-doc/)

  instance.actions.toggleCard('T-1')
  instance.actions.toggleCard('T-missing')
  tree = draw()
  const notice = elementsWith(tree, 'data-mw-deeplink-missing')[0]
  assert.ok(notice, 'a missing deep-linked card is named, not silently ignored')
  assert.equal(notice.props['data-mw-deeplink-missing'], 'T-missing')
  assert.match(textOf(tree), /not on this board snapshot/)
  assert.equal(elementsWith(tree, 'data-mw-deeplink-missing').length, 1)

  const empty = page({ link: 'live', now: 1_000_000, snapshot: writable([]) })
  empty.instance.actions.toggleCard('T-missing')
  const emptyTree = empty.draw()
  assert.ok(elementsWith(emptyTree, 'data-mw-deeplink-missing')[0], 'an empty board still names the missing deep link')
})

test('P-28: a dropped stream is a non-blocking reconnecting state with attempt count', () => {
  const { draw } = page({
    link: 'reconnecting',
    reconnectAttempts: 3,
    lastAttemptAt: 940_000,
    now: 1_000_000,
    snapshot: writable([['T-1', 'ready']]),
  })
  const tree = draw()
  const root = elementsWith(tree, 'data-mw-panel')[0]
  assert.equal(root.props['data-mw-connection'], 'reconnecting', 'the root names the connection state')
  assert.equal(root.props['data-mw-state'], 'ready', 'the board state itself is unchanged')
  const banner = elementsWith(tree, 'data-mw-banner').find(node => node.props['data-mw-banner'] === 'reconnecting')
  assert.ok(banner, 'a reconnecting banner is rendered')
  assert.equal(banner.props.role, 'status', 'the banner is an assistive status region')
  assert.equal(banner.props['aria-live'], 'polite', 'and announces politely')
  assert.equal(banner.props['data-mw-reconnect-attempts'], '3')
  const text = textOf(tree)
  assert.match(text, /Reconnecting/, 'the state is named, not a silent freeze')
  assert.match(text, /attempt 3/, 'the attempt count is visible')
  assert.match(text, /last try/, 'the last attempt time is visible')
  assert.ok(elementsWith(tree, 'data-mw-lane').length > 0, 'the last board still renders while the stream reconnects')
})

test('P-28: a permanent answer is a terminal error state, distinct from reconnecting', () => {
  const { draw } = page({ link: 'offline', terminal: true, failureStatus: 403, now: 1_000_000, snapshot: undefined })
  const tree = draw()
  const root = elementsWith(tree, 'data-mw-panel')[0]
  assert.equal(root.props['data-mw-connection'], 'error', 'the root names the terminal error')
  const block = elementsWith(tree, 'data-mw-board-state').find(node => node.props['data-mw-board-state'] === 'error')
  assert.ok(block, 'a named terminal error block renders instead of a silent skeleton')
  assert.equal(
    elementsWith(tree, 'data-mw-banner').filter(node => node.props['data-mw-banner'] === 'reconnecting').length,
    0,
    'a terminal error is never shown as a retrying reconnect',
  )
  assert.equal(DICTIONARIES.en['state.error.title'], 'MyWork refused the board request')
  assert.equal(DICTIONARIES.ru['state.error.title'], 'MyWork отклонил запрос доски')
})

/** A moves environment whose one POST can be held open by the test. */
function deferredEnv() {
  let next = 0
  let release
  const env = {
    posts: [],
    operationId: () => `op-${(next += 1)}`,
    now: () => 5_000_000,
    setTimeout: () => 0,
    clearTimeout: () => {},
    answer: undefined,
    release: answer => {
      release = answer
      return answer
    },
    post(url, body) {
      env.posts.push({ url, body })
      return new Promise(resolve => {
        release = () => resolve(env.answer ?? { status: 200, body: { ok: true, value: {} } })
      })
    },
    finish() {
      release?.()
    },
  }
  return env
}

test('P-28: the apply-guard disables the in-flight move and sends it once', async () => {
  const env = deferredEnv()
  const { draw, moves } = page({ link: 'live', now: 1, snapshot: writable([['T-1', 'ready'], ['T-2', 'ready'], ['T-3', 'ready']]) }, env)
  const laneNamed = tree => elementsWith(tree, 'data-mw-lane').find(node => node.type === 'section' && node.props['data-mw-lane'] === 'ready')
  moves.beginDrag('T-3')
  const laneEvent = () => {
    const event = {
      clientY: 10,
      prevented: false,
      stopped: false,
      dataTransfer: { data: {}, setData(type, value) { this.data[type] = value } },
      currentTarget: { querySelectorAll: () => ['T-1', 'T-2', 'T-3'].map((taskId, index) => ({
        getAttribute: name => (name === 'data-mw-card' ? taskId : null),
        getBoundingClientRect: () => ({ top: index * 48, height: 40 }),
      })) },
    }
    event.preventDefault = () => { event.prevented = true }
    event.stopPropagation = () => { event.stopped = true }
    return event
  }
  laneNamed(draw()).props.onDrop(laneEvent())
  await settle()
  assert.equal(env.posts.length, 1, 'one move is sent')
  laneNamed(draw()).props.onDrop(laneEvent())
  await settle()
  assert.equal(env.posts.length, 1, 'a second drop while the first is in flight sends nothing')
  const card = elementsWith(draw(), 'data-mw-card').find(node => node.props['data-mw-card'] === 'T-3')
  assert.equal(card.props['aria-busy'], 'true', 'the in-flight card announces busy')
  assert.ok(card.props['data-mw-pending'] !== undefined, 'the in-flight card carries the pending marker')
  env.finish()
  await settle()
  await settle()
  assert.equal(moves.getState().pending.length, 0, 'the pending state is restored after the answer')
})

test('T10: parseDeepLinkTaskId extracts ?task= / #task= and view store selects the deep-linked card', () => {
  const { require } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  assert.equal(exports.parseDeepLinkTaskId('?task=MW-12', ''), 'MW-12')
  assert.equal(exports.parseDeepLinkTaskId('', '#task=MW-34'), 'MW-34')
  assert.equal(exports.parseDeepLinkTaskId('', '#?task=MW-56'), 'MW-56')
  assert.equal(exports.parseDeepLinkTaskId('?task=%20%20', ''), null)
  const store = exports.createBoardViewStore('MW-77')
  assert.equal(store.spec.persist, 'dsh-mywork.web.board-view:deeplink:MW-77')
  assert.notEqual(
    exports.createBoardViewStore('MW-78').spec.persist,
    store.spec.persist,
    'different deep links do not share hydrated state',
  )
  const instance = store.create()
  assert.equal(instance.getSnapshot().expandedCardId, 'MW-77')
  instance.actions.selectCard('MW-88')
  assert.equal(instance.getSnapshot().expandedCardId, 'MW-88')
  instance.actions.selectCard(null)
  assert.equal(instance.getSnapshot().expandedCardId, null)
})
