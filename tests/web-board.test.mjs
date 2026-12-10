/**
 * The read-only board surface of `@dsh-mywork/web` (stage 5, first slice):
 * lanes (B-04/B-05), layout thresholds (B-30), the data feed (B-15 client
 * half), dictionaries and the theme bridge (B-29), cards and banners
 * (B-31/B-33), and the plugin lifecycle (B-26).
 *
 * Pure modules are imported from their TypeScript sources (Node strips the
 * types); the page itself is exercised through the BUILT bundle, loaded the
 * way the page module system loads it.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  baselineRequire,
  clientBundlePath,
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

const source = path => import(pathToFileURL(join(webDir, 'src', 'client', path)).href)
const contracts = await import(pathToFileURL(join(repoRoot, 'packages', 'contracts', 'lib', 'index.js')).href)
const lanes = await source('board/lanes.ts')
const layout = await source('board/layout.ts')
const feedModule = await source('feed.ts')
const locales = await source('locales.ts')
const styles = await source('styles.ts')

// ---------------------------------------------------------------- B-04 / B-05

test('B-04: six visible lanes, with cancelled and superseded kept in the semantic mapping', () => {
  assert.deepEqual([...lanes.BOARD_LANES], ['queue', 'ready', 'active', 'review', 'error', 'done'])
  assert.equal(contracts.TASK_STATES.length, 16, 'guard: the state corpus is the full sixteen')
  assert.deepEqual(Object.keys(lanes.LANE_BY_STATE).sort(), [...contracts.TASK_STATES].sort(), 'the table is total')
  const counts = Object.fromEntries(Object.keys(lanes.LANE_TONES).map(lane => [lane, 0]))
  for (const state of contracts.TASK_STATES) {
    const lane = lanes.laneOfState(state)
    assert.ok(Object.hasOwn(counts, lane), `${state} retains its semantic grouping`)
    counts[lane] += 1
  }
  assert.deepEqual(counts, { queue: 3, ready: 1, active: 2, review: 4, error: 3, done: 1, closed: 2 })
})

test('B-04: needs-attention is an exception and blocked is queued work (ADR-030 §3)', () => {
  assert.equal(lanes.laneOfState('needs-attention'), 'error')
  assert.equal(lanes.laneOfState('blocked'), 'queue')
  // Both share one contract zone; that zone is the only one the lanes split.
  assert.equal(contracts.ZONE_BY_STATE['needs-attention'], contracts.ZONE_BY_STATE.blocked)
  const lanesByZone = new Map()
  for (const state of contracts.TASK_STATES) {
    const zone = contracts.ZONE_BY_STATE[state]
    if (!lanesByZone.has(zone)) lanesByZone.set(zone, new Set())
    lanesByZone.get(zone).add(lanes.laneOfState(state))
  }
  const split = [...lanesByZone].filter(([, set]) => set.size > 1).map(([zone]) => zone)
  assert.deepEqual(split, ['blocked'], 'blocked is the one zone that splits across lanes')
})

test('B-05: visible lanes exclude ideas and the closed history without changing contract zones', () => {
  const covered = new Set(lanes.BOARD_LANES.flatMap(lane => lanes.zonesOfLane(lane, contracts.ZONE_BY_STATE)))
  assert.deepEqual([...covered].sort(), contracts.BOARD_ZONES.filter(zone => zone !== 'ideas' && zone !== 'cancelled').sort())
  assert.equal(covered.has('ideas'), false, 'ideas hold Idea entities, never task cards')
  // Flow and exits partition the lanes.
  assert.deepEqual([...lanes.FLOW_LANES, ...lanes.EXIT_LANES].sort(), [...lanes.BOARD_LANES].sort())
})

// ---------------------------------------------------------------------- B-30

test('B-30: the strip takes over at 1099 px and the list below 640 px', () => {
  assert.equal(layout.BOARD_STRIP_MAX_WIDTH_PX, 1100)
  assert.equal(layout.layoutForWidth(1100), 'columns')
  assert.equal(layout.layoutForWidth(1099), 'strip')
  assert.equal(layout.layoutForWidth(640), 'strip')
  assert.equal(layout.layoutForWidth(639), 'list')
  // The stylesheet is generated from the same thresholds, on the panel's width.
  assert.match(styles.BOARD_CSS, /@container mw-board \(max-width: 1099\.98px\)/)
  assert.match(styles.BOARD_CSS, /@container mw-board \(max-width: 639\.98px\)/)
})

// ---------------------------------------------------------------------- B-29

test('B-29: the bundle carries no colour literal, and every bridged token has a fallback', () => {
  const shipped = readFileSync(clientBundlePath, 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(shipped), false, 'no hex literal in the bundle')
  assert.equal(/\b(?:rgba?|hsla?)\(/.test(shipped), false, 'no rgb()/hsl() literal in the bundle')
  const bridged = [...styles.BOARD_CSS.matchAll(/(--mw-[a-z0-9-]+):\s*var\((--dsw-[a-z0-9-]+|--ds-[a-z0-9-]+)([^;]*);/g)]
  assert.ok(bridged.length >= 20, `expected the host bridge, found ${bridged.length} tokens`)
  for (const [, name, host, rest] of bridged) {
    assert.ok(rest.trimStart().startsWith(','), `${name} must carry a fallback for ${host}`)
  }
  // The bridge sits on the panel root: the host defines its aliases on body.
  assert.equal(/:root\s*\{/.test(styles.BOARD_CSS), false, 'tokens must not be declared on :root')
})

test('B-29: motion and contrast preferences are honoured by the stylesheet', () => {
  assert.match(styles.BOARD_CSS, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important/)
  assert.match(styles.BOARD_CSS, /@media \(prefers-contrast: more\)/)
  assert.match(styles.BOARD_CSS, /@media \(forced-colors: active\)/)
})

test('T11: a 2000-card board contains off-screen cards without a new dependency', () => {
  // The measured cold 2000-card commit was 1.3–1.5 s before containment and
  // ~150 ms after it. The cards stay mounted for focus/drag; the browser skips
  // layout and paint for the ones outside the scrollport.
  assert.match(styles.BOARD_CSS, /\.mw-card \{[\s\S]*?content-visibility: auto;/)
  assert.match(styles.BOARD_CSS, /\.mw-card \{[\s\S]*?contain-intrinsic-size: auto 120px;/)
  const shipped = readFileSync(clientBundlePath, 'utf8')
  assert.match(shipped, /content-visibility:\s*auto/, 'the shipped bundle carries the containment rule')
  assert.match(shipped, /contain-intrinsic-size:\s*auto 120px/, 'the shipped bundle carries the intrinsic size')
})

test('B-29: ru and en dictionaries carry the same closed key set, none empty', () => {
  const { en, ru } = locales.DICTIONARIES
  assert.deepEqual(Object.keys(ru).sort(), Object.keys(en).sort())
  for (const [key, value] of [...Object.entries(en), ...Object.entries(ru)]) {
    assert.ok(typeof value === 'string' && value.trim() !== '', `${key} has words`)
  }
  for (const lane of lanes.BOARD_LANES) assert.ok(`lane.${lane}` in en, `lane ${lane} is named`)
  for (const reason of contracts.NEEDS_ATTENTION_REASONS) assert.ok(`attention.${reason}` in en, `trigger ${reason} is named`)
  // T08-F2: the resolve vocabulary is typed records, so every action, evidence
  // token and refusal discriminant the contract publishes has words in both
  // languages.
  for (const action of contracts.ATTENTION_ACTIONS) {
    assert.ok(`attention.action.${action}` in en && `attention.action.${action}` in ru, `action ${action} is named`)
  }
  const evidence = new Set([
    ...Object.values(contracts.ATTENTION_RESOLUTION_CATALOG).flatMap(policy => policy.actions.flatMap(entry => entry.evidence)),
    ...contracts.ATTENTION_UNRECORDED_POLICY.actions.flatMap(entry => entry.evidence),
    // The integration overlay adds this token at runtime, so the closed
    // contract's eight tokens include it even though no catalog row lists it.
    'integration-not-committed',
  ])
  assert.equal(evidence.size, 8, 'guard: the evidence corpus is the closed eight tokens')
  for (const token of evidence) {
    assert.ok(`attention.missing.${token}` in en && `attention.missing.${token}` in ru, `evidence ${token} is explained`)
  }
  for (const refusal of ['not-in-attention', 'reason-mismatch', 'action-not-allowed', 'evidence-missing', 'note-required', 'integration-commit-recorded', 'foreign-workspace', 'unknown-outcome', 'other']) {
    assert.ok(`attention.refusal.${refusal}` in en && `attention.refusal.${refusal}` in ru, `refusal ${refusal} is worded`)
  }
  const t = locales.staticTranslate('ru-RU')
  assert.equal(t('status.revision', { n: 12 }), 'Ревизия 12')
  assert.equal(locales.staticTranslate('en')('lane.active'), 'In progress')
  assert.equal(locales.staticTranslate('ru-RU')('attention.action.abandon'), 'Отменить работу')
  assert.equal(locales.staticTranslate('en')('attention.missing.no-live-attempt'), 'a finished attempt')
})

// --------------------------------------------------------------- feed (B-15)

/** A scripted browser environment for the feed. */
function scriptedEnvironment(answers) {
  const streams = []
  const timers = []
  const env = {
    fetches: 0,
    streams,
    timers,
    fetch: async () => {
      env.fetches += 1
      const answer = answers.shift() ?? answers.last
      if (answer instanceof Error) throw answer
      return { ok: answer.status === 200, status: answer.status, json: async () => answer.body }
    },
    openStream: url => {
      const stream = { url, readyState: 0, closed: false, onopen: null, onmessage: null, onerror: null, close() { this.closed = true; this.readyState = 2 } }
      streams.push(stream)
      return stream
    },
    now: () => 5_000,
    setInterval: () => 'interval',
    clearInterval: () => {},
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimeout: timer => {
      if (timer !== undefined) timer.cleared = true
    },
  }
  return env
}

/** Let every pending read settle. */
const flush = () => new Promise(done => setTimeout(done, 0))

const envelope = snapshot => ({ status: 200, body: { ok: true, value: snapshot } })

test('feed: a frame with the held cursor never refetches; a new cursor refetches once', async () => {
  const env = scriptedEnvironment([envelope(snapshotWith([['T-1', 'ready']])), envelope(snapshotWith([['T-1', 'executing']], { boardRevision: 8, cursor: 'e.8' }))])
  const feed = feedModule.createBoardFeed(env)
  feed.start()
  await flush()
  assert.equal(env.fetches, 1, 'starting reads once')
  assert.equal(env.streams[0].url, 'api/mywork/v1/events', 'the stream URL is document-relative')
  assert.equal(feed.getState().snapshot.cursor, 'e.7')

  env.streams[0].onmessage({ data: JSON.stringify({ boardRevision: 7, cursor: 'e.7', panelState: 'ready' }) })
  await flush()
  assert.equal(env.fetches, 1, 'the same cursor costs no request')
  assert.equal(feed.getState().link, 'live')

  env.streams[0].onmessage({ data: JSON.stringify({ boardRevision: 8, cursor: 'e.8', panelState: 'ready' }) })
  await flush()
  assert.equal(env.fetches, 2, 'a new cursor costs exactly one request')
  assert.equal(feed.getState().snapshot.boardRevision, 8)
  env.streams[0].onmessage({ data: 'not json' })
  assert.equal(env.fetches, 2, 'garbage frames are ignored')
  feed.stop()
  assert.equal(env.streams[0].closed, true)
})

test('feed: concurrent refreshes coalesce, and a first failure reads as offline', async () => {
  const env = scriptedEnvironment([{ status: 403, body: { ok: false } }, envelope(snapshotWith([]))])
  const feed = feedModule.createBoardFeed(env)
  feed.start()
  await flush()
  assert.equal(feed.getState().link, 'offline', 'no snapshot and a refused read: offline, never an empty board')
  assert.equal(feed.getState().failureStatus, 403)
  await Promise.all([feed.refresh(), feed.refresh(), feed.refresh()])
  assert.equal(env.fetches, 3, 'three overlapping refreshes cost one read plus one follow-up, not three')
  assert.equal(feed.getState().snapshot.panelState, 'empty')
  assert.equal(feed.getState().failureStatus, undefined, 'a good read clears the failure')
  feed.stop()
})

test('feed: the stream stays open for a grace period after the last view unmounts', async () => {
  const env = scriptedEnvironment([envelope(snapshotWith([]))])
  const feed = feedModule.createBoardFeed(env)
  const release = feed.retain()
  assert.equal(env.streams.length, 1, 'mounting opens the stream')
  release()
  release()
  const grace = env.timers.find(timer => timer.ms === feedModule.RELEASE_GRACE_MS)
  assert.ok(grace !== undefined, 'the release schedules a delayed stop, once')
  const again = feed.retain()
  assert.equal(grace.cleared, true, 'remounting within the grace cancels the stop')
  assert.equal(env.streams.length, 1, 'and reuses the open stream')
  again()
  const last = env.timers.filter(timer => timer.ms === feedModule.RELEASE_GRACE_MS).at(-1)
  last.callback()
  assert.equal(env.streams[0].closed, true, 'after the grace the stream closes')
})

test('feed: only a well-formed envelope is a snapshot', () => {
  assert.equal(feedModule.snapshotOf({ ok: false }), undefined)
  assert.equal(feedModule.snapshotOf({ ok: true, value: { boardRevision: '1' } }), undefined)
  assert.ok(feedModule.snapshotOf({ ok: true, value: snapshotWith([]) }) !== undefined)
  assert.equal(feedModule.frameOf('{"cursor":"x"}'), undefined)
  assert.equal(feedModule.deepLinkOf({ ok: false }), undefined)
  assert.equal(feedModule.deepLinkOf({ ok: true, value: { taskId: 'T-1', state: 'present' } }).state, 'present')
  assert.equal(feedModule.deepLinkOf({ ok: true, value: { taskId: 'T-1', state: 'archived' } }).state, 'archived')
  assert.equal(feedModule.deepLinkOf({ ok: true, value: { taskId: 'T-1', state: 'made-up' } }), undefined)
})

test('feed: a deep-linked task outside the snapshot asks the read-only task route', async () => {
  const base = scriptedEnvironment([
    envelope(snapshotWith([['T-1', 'ready']])),
    { status: 200, body: { ok: true, value: { taskId: 'ARCH-1', state: 'archived', source: 'graph' } } },
  ])
  const urls = []
  const env = {
    ...base,
    fetch: async (url, init) => {
      urls.push(url)
      return base.fetch(url, init)
    },
  }
  const feed = feedModule.createBoardFeed(env)
  feed.watchTask('ARCH-1')
  feed.start()
  await flush()
  assert.equal(base.fetches, 2, 'the snapshot and one availability read')
  assert.match(urls[1], /^api\/mywork\/v1\/board\/task\?taskId=ARCH-1$/)
  assert.deepEqual(feed.getState().deepLink, { taskId: 'ARCH-1', state: 'archived', source: 'graph' })
  feed.stop()
})

test('feed: a task already on the snapshot is present without a second request', async () => {
  const base = scriptedEnvironment([envelope(snapshotWith([['T-1', 'ready']]))])
  const env = { ...base, fetch: async (url, init) => base.fetch(url, init) }
  const feed = feedModule.createBoardFeed(env)
  feed.watchTask('T-1')
  feed.start()
  await flush()
  assert.equal(base.fetches, 1, 'the snapshot already answers the deep link')
  assert.deepEqual(feed.getState().deepLink, { taskId: 'T-1', state: 'present' })
  feed.watchTask(null)
  await feed.refresh()
  assert.equal(feed.getState().deepLink, undefined, 'clearing the watched task clears the deep-link state')
  feed.stop()
})

// ------------------------------------------------------- the page (B-31/B-33)

/** Mount the built page over one feed state and render it. */
function page(state, options = {}) {
  const { require, cleanups } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext(options)
  const feed = fakeFeed(state)
  // The T10 evidence store is injectable so a test can answer the body route
  // without a browser; everything else keeps its defaults.
  exports.mountBoard(context, feed, undefined, undefined, undefined, options.evidenceBodies)
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const instance = main.options.store.create()
  const draw = () => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  return { tree: draw(), feed, context, cleanups, instance, redraw: draw }
}

test('B-31: every card renders once, in its lane, with its exact state as a machine word', () => {
  const states = contracts.TASK_STATES.map((state, index) => [`T-${index}`, state])
  const { tree } = page({ link: 'live', now: 2_000_000, snapshot: snapshotWith(states) })
  const cards = elementsWith(tree, 'data-mw-card')
  assert.equal(cards.length, 14)
  assert.equal(new Set(cards.map(card => card.props['data-mw-card'])).size, 14, 'no visible card renders twice')
  assert.ok(cards.every(card => !['cancelled', 'superseded'].includes(card.props['data-mw-state'])))
  for (const laneNode of elementsWith(tree, 'data-mw-lane').filter(node => node.type === 'section')) {
    for (const card of elementsWith(laneNode, 'data-mw-card')) {
      assert.equal(lanes.laneOfState(card.props['data-mw-state']), laneNode.props['data-mw-lane'])
    }
  }
  const live = cards.filter(card => card.props['data-mw-live'] !== undefined).map(card => card.props['data-mw-state']).sort()
  assert.deepEqual(live, ['executing', 'integrating', 'reviewing'], 'only work in motion animates')
})

test('B-31: an attention card names its concrete trigger; others carry none', () => {
  const snapshot = snapshotWith([
    ['T-1', 'needs-attention', { attention: { reason: 'attempt-stalled', originState: 'executing' } }],
    ['T-2', 'blocked'],
  ])
  const { tree } = page({ link: 'live', now: 2_000_000, snapshot })
  const flagged = elementsWith(tree, 'data-mw-attention')
  assert.equal(flagged.length, 1)
  assert.equal(flagged[0].props['data-mw-attention'], 'attempt-stalled')
  assert.match(textOf(flagged[0]), /stopped making progress/)
})

test('B-33: a degraded snapshot shows its age, marks stale lanes and offers a reachable retry', async () => {
  const snapshot = snapshotWith([['T-1', 'ready']], {
    panelState: 'degraded',
    degraded: { reason: 'adapter-unavailable', detail: 'bd exited 1', snapshotAt: 2_000_000 - 14 * 60_000, staleZones: ['ready'] },
  })
  const { tree, feed } = page({ link: 'reconnecting', now: 2_000_000, snapshot })
  const banners = elementsWith(tree, 'data-mw-banner')
  assert.equal(banners.length, 1)
  assert.equal(banners[0].props['data-mw-banner'], 'degraded')
  assert.match(textOf(banners[0]), /14 min ago/, 'the banner says when the cards are from')
  const retry = elementsWith(banners[0], 'onClick').find(node => node.type === 'button')
  assert.ok(retry !== undefined, 'the banner is reachable by Tab through a real button')
  retry.props.onClick()
  assert.equal(feed.calls.refresh, 1)
  const stale = elementsWith(tree, 'data-mw-stale').map(node => node.props['data-mw-lane'])
  assert.deepEqual(stale, ['ready'], 'only the lanes fed by a stale zone are marked')
})

test('B-33: unavailable, offline, empty and loading never look alike', () => {
  const stateOf = feedState => {
    const { tree } = page(feedState)
    return {
      panel: tree.props['data-mw-panel-state'],
      board: elementsWith(tree, 'data-mw-board-state').map(node => node.props['data-mw-board-state'])[0],
      cards: elementsWith(tree, 'data-mw-card').length,
    }
  }
  assert.deepEqual(stateOf({ link: 'live', now: 1, snapshot: snapshotWith([], { panelState: 'unavailable', zones: [] }) }), { panel: 'unavailable', board: 'unavailable', cards: 0 })
  assert.deepEqual(stateOf({ link: 'offline', now: 1 }), { panel: 'offline', board: 'offline', cards: 0 })
  assert.deepEqual(stateOf({ link: 'live', now: 1, snapshot: snapshotWith([]) }), { panel: 'empty', board: 'empty', cards: 0 })
  assert.deepEqual(stateOf({ link: 'connecting', now: 1 }), { panel: 'loading', board: undefined, cards: 0 })
})

test('B-26: the page retains the feed while mounted, and unloading removes every registration', () => {
  const { feed, context, cleanups } = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready']]) })
  assert.equal(feed.calls.retain, 1, 'mounting retains the feed')
  for (const cleanup of cleanups) cleanup()
  assert.equal(feed.calls.release, 1, 'unmounting releases it')
  context.disposeAll()
  assert.ok(context.registrations.every(entry => entry.live === false), 'no registration survives the unload')
  assert.equal(feed.calls.stop, 1, 'the stream closes with the plugin')
})

test('B-29: the locale service supplies the words when the page has one', () => {
  const registered = []
  const locale = {
    register: (ns, dictionaries) => {
      registered.push([ns, Object.keys(dictionaries).sort()])
      return () => {}
    },
    bind: () => key => (key === 'board.title' ? 'Доска' : key),
  }
  const { tree, context } = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready']]) }, { locale })
  // P-14: the registration payload is the eight built-in platform locales; `ru`
  // is native, every other non-English locale deliberately reuses English.
  assert.deepEqual(registered, [['dsh-mywork.web', ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']]])
  assert.equal(tree.props['aria-label'], 'Доска', 'a bound word wins')
  const row = context.registrations.find(entry => entry.options.name === 'sidebar.panellist')
  assert.equal(row.options.label(), 'My Work', 'an unresolved key falls back to the dictionary, never the raw key')
})

test('review M2: a stream the browser closed for good is reopened with backoff, and the board re-read', async () => {
  const env = scriptedEnvironment([envelope(snapshotWith([['T-1', 'ready']])), envelope(snapshotWith([['T-1', 'ready']])), envelope(snapshotWith([['T-1', 'executing']], { boardRevision: 8, cursor: 'e.8' }))])
  const feed = feedModule.createBoardFeed(env)
  feed.start()
  await flush()
  assert.notEqual(feed.getState().link, 'live', 'a read alone never claims a live stream')
  env.streams[0].readyState = 1
  env.streams[0].onopen()
  assert.equal(feed.getState().link, 'live')
  await flush()

  // A 404/401 or an HTML answer: the browser closes the stream for good.
  env.streams[0].readyState = feedModule.STREAM_CLOSED
  env.streams[0].onerror()
  assert.equal(feed.getState().link, 'reconnecting')
  const retry = env.timers.find(timer => timer.ms === feedModule.RETRY_BASE_MS && !timer.cleared)
  assert.ok(retry !== undefined, 'a reopen is scheduled at the base delay')
  retry.callback()
  await flush()
  assert.equal(env.streams.length, 2, 'the stream is reopened')
  assert.equal(env.streams[0].closed, true, 'the dead stream is released')
  assert.equal(feed.getState().snapshot.boardRevision, 8, 'and the board is re-read, since frames may have been missed')
  feed.stop()
})

test('SSE pressure: reopening an existing stream refreshes the snapshot without an invalidate', async () => {
  const initial = snapshotWith([['T-1', 'ready']])
  const latest = snapshotWith([['T-1', 'executing']], { boardRevision: 8, cursor: 'e.8' })
  const env = scriptedEnvironment([envelope(initial), envelope(initial), envelope(latest)])
  const feed = feedModule.createBoardFeed(env)
  feed.start()
  await flush()
  const stream = env.streams[0]
  stream.onopen()
  await flush()
  const before = env.fetches
  stream.onerror()
  stream.onopen()
  assert.equal(env.fetches, before + 1, 'reconnect reads even when the server has not sent an invalidate')
  await flush()
  assert.equal(env.fetches, before + 1, 'one reconnect schedules one snapshot read')
  assert.equal(feed.getState().snapshot.boardRevision, 8)
  stream.onmessage({ data: JSON.stringify({ boardRevision: 8, cursor: 'e.8', panelState: 'ready' }) })
  await flush()
  assert.equal(env.fetches, before + 1, 'the same cursor still does not refetch')
  feed.stop()
})

test('review M2: a failed first read retries on its own, and a stream that opens later fetches', async () => {
  const env = scriptedEnvironment([new Error('timeout'), envelope(snapshotWith([['T-1', 'ready']]))])
  const feed = feedModule.createBoardFeed(env)
  feed.start()
  await flush()
  assert.equal(feed.getState().link, 'offline')
  const retry = env.timers.find(timer => timer.ms === feedModule.RETRY_BASE_MS)
  assert.ok(retry !== undefined, 'the failed read schedules its own retry')
  // The stream opens before the retry fires: with nothing held, it fetches.
  env.streams[0].readyState = 1
  env.streams[0].onopen()
  await flush()
  assert.equal(feed.getState().snapshot.panelState, 'ready')
  assert.equal(feed.getState().link, 'live')
  feed.stop()
  assert.ok(env.timers.filter(timer => timer.ms === feedModule.RETRY_BASE_MS).every(timer => timer.cleared), 'stopping cancels the pending retry')
})

test('review m5: a degraded board that never read anything does not date cards it does not have', () => {
  const snapshot = snapshotWith([], {
    panelState: 'degraded',
    degraded: { reason: 'adapter-unavailable', detail: '', snapshotAt: 1_000, staleZones: ['ready'] },
  })
  const { tree } = page({ link: 'live', now: 2_000_000, snapshot })
  const banner = elementsWith(tree, 'data-mw-banner')[0]
  assert.match(textOf(banner), /nothing has been read/)
  assert.doesNotMatch(textOf(banner), /Cards are as of/)
})

test('review NIT: a persisted focus that names no lane shows every lane', () => {
  const { require } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  exports.mountBoard(context, fakeFeed({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready']]) }))
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const tree = render({
    type: main.component,
    props: { useStore: selector => selector({ focusLane: 'backlog', expandedCardId: null }), actions: {}, ...main.options.inject() },
  })
  assert.equal(elementsWith(tree, 'data-mw-lane').filter(node => node.type === 'section').length, 6)
})


test('GUI preview: all-status control clears a focused lane without changing cards', () => {
  const p = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready'], ['T-2', 'executing']]) })
  p.instance.actions.focusLane('ready')
  const focused = p.redraw()
  const all = elementsWith(focused, 'data-mw-all')[0]
  assert.ok(all, 'all statuses is an explicit control')
  assert.equal(all.props['aria-pressed'], 'false')
  all.props.onClick()
  assert.equal(p.instance.getSnapshot().focusLane, null)
  assert.equal(elementsWith(p.redraw(), 'data-mw-card').length, 2)
})

test('GUI adoption: a persisted closed lane falls back to all visible tasks and honest counts', () => {
  const snapshot = snapshotWith([['T-1', 'ready'], ['T-2', 'cancelled'], ['T-3', 'superseded']])
  const before = JSON.stringify(snapshot)
  const p = page({ link: 'live', now: 1, snapshot })
  p.instance.actions.focusLane('closed')
  p.instance.actions.toggleCard('T-2')
  const tree = p.redraw()
  assert.equal(elementsWith(tree, 'data-mw-lane').filter(node => node.type === 'section').length, 6)
  assert.deepEqual(elementsWith(tree, 'data-mw-card').map(node => node.props['data-mw-card']), ['T-1'])
  const all = elementsWith(tree, 'data-mw-all')[0]
  assert.equal(all.props['aria-pressed'], 'true')
  assert.equal(textOf(all), 'All statuses1')
  assert.equal(elementsWith(tree, 'data-mw-inspector').length, 0)
  assert.equal(JSON.stringify(snapshot), before, 'hidden history stays in the server snapshot')
})

test('GUI adoption: closed-only history shows a board empty state without claiming the graph is empty', () => {
  const { tree } = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'cancelled']]) })
  assert.equal(elementsWith(tree, 'data-mw-board-state')[0]?.props['data-mw-board-state'], 'empty')
  assert.doesNotMatch(textOf(tree), /graph is connected and empty/)
})

test('GUI preview: selected task opens an independent inspector; its close preserves lane focus', () => {
  const p = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready', { assignee: 'Agent One', dependsOn: ['T-2'] }], ['T-2', 'ready']]) })
  p.instance.actions.focusLane('ready')
  p.instance.actions.toggleCard('T-1')
  const tree = p.redraw()
  const inspector = elementsWith(tree, 'data-mw-inspector')[0]
  assert.ok(inspector, 'details have a dedicated inspector')
  assert.match(textOf(inspector), /Agent One/)
  assert.equal(elementsWith(elementsWith(tree, 'data-mw-card')[0], 'data-mw-inspector').length, 0)
  elementsWith(inspector, 'data-mw-inspector-close')[0].props.onClick()
  assert.equal(p.instance.getSnapshot().expandedCardId, null)
  assert.equal(p.instance.getSnapshot().focusLane, 'ready')
})


test('GUI preview: inspector retains the concrete attention trigger', () => {
  const p = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'needs-attention', { attention: { reason: 'attempt-stalled', originState: 'executing' } }]]) })
  p.instance.actions.toggleCard('T-1')
  assert.match(textOf(elementsWith(p.redraw(), 'data-mw-inspector')[0]), /stopped making progress/)
})

// ------------------------------------------------- T08-F2 attention facts

/** A capability as the server publishes it (`ResolveAttentionCapability`). */
const resolveCapability = (overrides = {}) => ({
  reason: 'attempt-stalled',
  reasonSource: 'recorded',
  expectedRevision: 7,
  controllerEpoch: 3,
  actions: [
    { action: 'retry', target: 'ready', noteRequired: false },
    { action: 'abandon', target: 'cancelled', noteRequired: true },
  ],
  missing: [],
  ...overrides,
})

/** A snapshot whose one card is in needs-attention and carries `capability`. */
const attentionSnapshot = (capability, cardExtra = {}, overrides = {}) => snapshotWith([
  ['T-1', 'needs-attention', {
    attention: { reason: capability.reason, originState: 'executing' },
    capabilities: { resolveAttention: capability },
    ...cardExtra,
  }],
], { workspaceId: 'W-1', commands: ['task.resolve-attention'], ...overrides })

test('T08-F2: the card shows the trigger the capability published, its provenance and the waiting badge', () => {
  const derived = resolveCapability({
    reason: 'human-gate-deadline-exceeded',
    reasonSource: 'derived',
    decisionId: 'D-1',
  })
  const { tree } = page({ link: 'live', now: 1, snapshot: attentionSnapshot(derived, { attention: undefined }) })
  const flagged = elementsWith(tree, 'data-mw-attention')
  assert.equal(flagged.length, 1, 'the card names its trigger once')
  assert.equal(flagged[0].props['data-mw-attention'], 'human-gate-deadline-exceeded')
  const hint = elementsWith(tree, 'data-mw-attention-derived')[0]
  assert.equal(hint?.props['data-mw-attention-derived'], 'derived', 'an inferred trigger is marked as such')
  assert.match(textOf(hint), /inferred from the decision.s deadline/)
  const badge = elementsWith(tree, 'data-mw-waiting')[0]
  assert.equal(badge?.props['data-mw-waiting'], 'decision', 'the card waits on a person, as a machine word')
})

test('T08-F2: an unrecorded trigger is shown as not recorded rather than invented', () => {
  const cap = resolveCapability({ reason: undefined, reasonSource: 'unrecorded', actions: [{ action: 'abandon', target: 'cancelled', noteRequired: true }], missing: ['durable-reason'] })
  const { tree } = page({ link: 'live', now: 1, snapshot: attentionSnapshot(cap, { attention: undefined }) })
  const flagged = elementsWith(tree, 'data-mw-attention')
  assert.equal(flagged.length, 1)
  assert.equal(flagged[0].props['data-mw-attention'], 'unrecorded')
  assert.match(textOf(flagged[0]), /did not record why this card needs attention/)
})

test('T08-F2: the inspector footer renders only what the card capability published', () => {
  const cap = resolveCapability({ actions: [{ action: 'abandon', target: 'cancelled', noteRequired: true }], missing: ['no-live-attempt'] })
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(cap) })
  p.instance.actions.toggleCard('T-1')
  const tree = p.redraw()
  const actions = elementsWith(tree, 'data-mw-attention-action').map(node => node.props['data-mw-attention-action'])
  assert.deepEqual(actions, ['abandon'], 'the unpublished retry has no control')
  assert.equal(elementsWith(tree, 'data-mw-attention-missing')[0].props['data-mw-attention-missing'], 'no-live-attempt')
  assert.match(textOf(tree), /Not available yet/)
  // A card the server published no capability for offers no resolve control,
  // however urgent its state looks.
  const back = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-2', 'needs-attention']], { workspaceId: 'W-1', commands: ['task.resolve-attention'] }) })
  back.instance.actions.toggleCard('T-2')
  assert.deepEqual(elementsWith(back.redraw(), 'data-mw-attention-action'), [], 'no capability, no action')
})


test('GUI adoption: an externally removed inspector restores only its own focus', () => {
  for (const inside of [true, false]) {
    const p = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'ready']]) })
    p.instance.actions.toggleCard('T-1')
    const tree = p.redraw()
    const seat = elementsWith(tree, 'className').find(node => node.props.className === 'mw-inspector-seat')
    const control = {}
    seat.props.ref.current = { contains: node => node === control }
    const original = globalThis.document
    let restored = false
    globalThis.document = {
      activeElement: inside ? control : {},
      removeEventListener() {},
      querySelector: selector => selector === '[data-mw-all]' ? { focus: () => { restored = true } } : null,
    }
    try {
      for (const cleanup of [...p.cleanups].reverse()) cleanup()
      assert.equal(restored, inside, 'external removal preserves unrelated focus')
    } finally {
      if (original === undefined) delete globalThis.document
      else globalThis.document = original
    }
  }
})

// ------------------------------------------------ T10 details and evidence

/** The stored facts a card carries from the batched read (T10). */
const cardFacts = () => ({
  // The workspace travels with the card so the evidence read is scoped to task
  // AND workspace (review fix F5).
  workspaceId: 'ws',
  attemptCount: 2,
  attempt: { attemptId: 'A-2', state: 'running', live: true, startedAt: 100 },
  review: { reviewId: 'R-1', state: 'rejected', revision: 3, requestedAt: 200, settledAt: 300 },
  decision: { decisionId: 'D-1', state: 'pending', revision: 1, deadlineAt: 5_000 },
  integration: { operationId: 'op-1', state: 'landed', landedHeadSha: 'a'.repeat(40) },
  evidence: [
    { artifactId: 'ev-1', kind: 'diff', label: 'diff', at: 400, available: true },
    { artifactId: 'ev-2', kind: 'gate', label: 'gate-result', at: 400, available: true },
  ],
  provenance: {
    attempt: 'review-queue',
    review: 'review-queue',
    decision: 'human-decisions',
    integration: 'integration-ledger',
    evidence: 'review-queue',
    sessions: 'unavailable',
  },
})

/** A browser environment answering the evidence route from a queue of bodies. */
function evidenceEnv(bodies) {
  const calls = []
  return {
    calls,
    env: {
      fetch: async url => {
        calls.push(url)
        const body = bodies.shift()
        return { ok: body !== undefined, status: body === undefined ? 500 : 200, json: async () => body }
      },
      openStream: () => ({ readyState: 2, onopen: null, onmessage: null, onerror: null, close() {} }),
      now: () => 1,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
  }
}

/** Let the evidence store's async read settle. */
const settleEvidence = () => new Promise(resolve => setImmediate(resolve))

test('T10: the single inspector renders the batched facts, their provenance and the evidence refs', () => {
  const p = page({ link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'reviewing', cardFacts()]]) })
  p.instance.actions.toggleCard('T-1')
  const tree = p.redraw()
  assert.equal(elementsWith(tree, 'data-mw-inspector').length, 1, 'the inspector is still the only detail panel')
  const inspector = elementsWith(tree, 'data-mw-inspector')[0]
  const text = textOf(inspector)
  assert.match(text, /A-2/, 'the current attempt is shown')
  // Review fix F7: the three attempt rows carry distinct labels instead of three
  // rows all saying "Attempt".
  assert.match(text, /Attempt id/)
  assert.match(text, /Attempt status/)
  assert.match(text, /rejected/, 'the latest review state is shown')
  assert.match(text, /D-1/, 'the latest decision is shown')
  assert.match(text, /op-1/, 'the integration operation is shown')
  const provenance = elementsWith(inspector, 'data-mw-provenance')
  assert.deepEqual(
    provenance.map(node => node.props['data-mw-provenance']),
    ['attempt', 'review', 'decision', 'integration', 'evidence', 'sessions'],
    'every family names where it came from',
  )
  assert.match(textOf(provenance[0]), /review queue/)
  assert.match(textOf(provenance[5]), /unavailable/, 'an unread family is named, not silently absent')
  const evidence = elementsWith(inspector, 'data-mw-evidence-item')
  assert.equal(evidence.length, 2)
  assert.equal(evidence[0].props['data-mw-evidence-kind'], 'diff')
  // Review fix F8 + N4: the display class is worded from the closed locale key
  // set and anchored as a machine word. The `/gate/` regex alone was vacuous —
  // it also matched the raw role `gate-result` in the sibling label — so the test
  // pins the class element itself and its exact localised text.
  const classes = elementsWith(inspector, 'data-mw-evidence-class')
  assert.deepEqual(
    classes.map(node => node.props['data-mw-evidence-class']),
    ['diff', 'gate'],
    'every evidence ref is anchored with its display class',
  )
  assert.equal(textOf(classes[0]), 'diff', 'the locale word is rendered for the diff class')
  assert.equal(textOf(classes[1]), 'gate', 'the locale word is rendered for the gate class')
  assert.match(textOf(evidence[1]), /gate-result/, 'the raw package role stays visible beside it')
})

test('T10: an evidence body is read on demand through the bounded route, never carried in the snapshot', async () => {
  const fake = evidenceEnv([{
    ok: true,
    value: { artifactId: 'ev-1', taskId: 'T-1', workspaceId: 'ws', kind: 'diff', contentType: 'text/plain', size: 4, text: 'DIFF' },
  }])
  const bodies = feedModule.createEvidenceBodies(fake.env)
  const state = { link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'reviewing', cardFacts()]]) }
  const p = page(state, { evidenceBodies: bodies })
  p.instance.actions.toggleCard('T-1')
  assert.equal(JSON.stringify(state.snapshot).includes('DIFF'), false, 'a body never enters the snapshot')
  const load = elementsWith(p.redraw(), 'data-mw-evidence-load')[0]
  assert.equal(load.props['data-mw-evidence-load'], 'ev-1')
  load.props.onClick()
  await settleEvidence()
  const tree = p.redraw()
  assert.equal(fake.calls.length, 1, 'one read per body, on demand')
  assert.match(fake.calls[0], /workspaceId=ws/, 'the read is scoped to the card workspace (review fix F5)')
  assert.match(fake.calls[0], /taskId=T-1/)
  assert.match(fake.calls[0], /artifactId=ev-1/)
  const body = elementsWith(tree, 'data-mw-evidence-body')[0]
  assert.equal(body.props['data-mw-evidence-body'], 'ev-1')
  assert.equal(textOf(body), 'DIFF')
})

test('T10: a refused evidence body is shown as the server code and not retried by itself', async () => {
  const fake = evidenceEnv([{ ok: false, error: { code: 'forbidden' } }])
  const bodies = feedModule.createEvidenceBodies(fake.env)
  const p = page(
    { link: 'live', now: 1, snapshot: snapshotWith([['T-1', 'reviewing', cardFacts()]]) },
    { evidenceBodies: bodies },
  )
  p.instance.actions.toggleCard('T-1')
  elementsWith(p.redraw(), 'data-mw-evidence-load')[0].props.onClick()
  await settleEvidence()
  const tree = p.redraw()
  const refused = elementsWith(tree, 'data-mw-evidence-refused')[0]
  assert.equal(refused.props['data-mw-evidence-refused'], 'forbidden')
  assert.match(textOf(refused), /refused this body/)
  assert.equal(fake.calls.length, 1, 'a refusal is not retried in a loop')
})

// ------------------------------------------------ T12 multiselect, search, a11y, bulk

const WRITABLE_MOVES = {
  rezoneTargets: {
    draft: ['planned', 'cancelled'],
    planned: ['ready', 'blocked', 'cancelled'],
    ready: ['planned', 'blocked', 'cancelled'],
    assigned: [],
    executing: [],
    'awaiting-review': [],
    reviewing: [],
    approved: [],
    integrating: [],
    done: [],
    blocked: ['planned', 'ready', 'cancelled'],
    'changes-requested': ['ready', 'cancelled'],
    failed: ['ready', 'cancelled'],
    cancelled: [],
    superseded: [],
    'needs-attention': ['ready', 'cancelled'],
  },
  reasonRequired: ['blocked', 'cancelled'],
  targetZones: {
    planned: 'backlog',
    ready: 'ready',
    blocked: 'blocked',
    cancelled: 'cancelled',
  },
}

const settleBulk = () => new Promise(resolve => setImmediate(resolve))

function writableBoardPage(state, env) {
  const { require, cleanups } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  const feed = fakeFeed(state)
  let moves
  return source('moves.ts').then(movesModule => {
    moves = movesModule.createBoardMoves(feed, env)
    exports.mountBoard(context, feed, moves)
    const main = context.registrations.find(entry => entry.options.name === 'main')
    const instance = main.options.store.create()
    const draw = () => render({
      type: main.component,
      props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
    })
    return { draw, feed, moves, instance, cleanups }
  })
}

const keyEv = (key, mods = {}) => ({
  key,
  code: mods.code,
  altKey: Boolean(mods.altKey),
  ctrlKey: Boolean(mods.ctrlKey),
  metaKey: Boolean(mods.metaKey),
  shiftKey: Boolean(mods.shiftKey),
  target: mods.target ?? null,
  preventDefault() {},
  stopPropagation() {},
})

test('T12: search input filters cards, / focuses it, and Clear filter restores the board', () => {
  const p = page({
    link: 'live',
    now: 1,
    snapshot: snapshotWith([['T-1', 'ready', { title: 'Alpha task' }], ['T-2', 'executing', { title: 'Beta run' }]]),
  })
  const search = elementsWith(p.tree, 'data-mw-search')[0]
  assert.ok(search, 'search input renders')
  assert.equal(search.props['aria-keyshortcuts'], '/')

  let searchFocused = false
  const original = globalThis.document
  globalThis.document = {
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    querySelector: sel => (sel === '[data-mw-search]' ? { focus: () => { searchFocused = true } } : null),
    querySelectorAll: () => [],
  }
  try {
    const firstCard = elementsWith(p.tree, 'data-mw-card')[0]
    firstCard.props.onKeyDown(keyEv('/', { code: 'Slash' }))
    assert.equal(searchFocused, true, '/ shortcut focuses the search input')
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
  }

  search.props.onChange({ target: { value: 'Beta' } })
  const filtered = p.redraw()
  assert.deepEqual(elementsWith(filtered, 'data-mw-card').map(node => node.props['data-mw-card']), ['T-2'])

  elementsWith(filtered, 'data-mw-search')[0].props.onChange({ target: { value: 'no-match-xyz' } })
  const emptyTree = p.redraw()
  assert.equal(elementsWith(emptyTree, 'data-mw-card').length, 0)
  assert.match(textOf(emptyTree), /No tasks match/)
  const clearBtn = elementsWith(emptyTree, 'className').find(node => node.props.className === 'mw-button' && textOf(node) === 'Clear filter')
  assert.ok(clearBtn, 'Clear filter button recovers from empty search')
  clearBtn.props.onClick()
  assert.equal(elementsWith(p.redraw(), 'data-mw-card').length, 2)
})

test('T12: multiselect supports single-pointer toggle, Space, Shift+Space, Ctrl+A with batch limit guard, and Esc clear', () => {
  const states = [
    ...Array.from({ length: 22 }, (_, i) => [`R-${i + 1}`, 'ready']),
    ['P-1', 'planned'],
  ]
  const p = page({ link: 'live', now: 100, snapshot: snapshotWith(states) })
  const selectBox = (tree, id) => elementsWith(tree, 'data-mw-select').find(node => node.props['data-mw-select'] === id)
  const cardEl = (tree, id) => elementsWith(tree, 'data-mw-card').find(node => node.props['data-mw-card'] === id)

  // Single-pointer checkbox toggles selection without expanding card.
  selectBox(p.tree, 'R-1').props.onClick({ shiftKey: false, stopPropagation() {} })
  let tree = p.redraw()
  assert.equal(cardEl(tree, 'R-1').props['data-mw-selected'], '')
  assert.equal(selectBox(tree, 'R-1').props['aria-checked'], 'true')
  assert.equal(elementsWith(tree, 'data-mw-bulk-scope')[0].props['data-mw-bulk-scope'], 'ready')
  assert.match(textOf(elementsWith(tree, 'data-mw-bulk-bar')[0]), /1 selected/)

  // Adding card from another lane shifts explicit scope to multi.
  selectBox(tree, 'P-1').props.onClick({ shiftKey: false, stopPropagation() {} })
  tree = p.redraw()
  assert.equal(elementsWith(tree, 'data-mw-bulk-scope')[0].props['data-mw-bulk-scope'], 'multi')
  assert.match(textOf(elementsWith(tree, 'data-mw-bulk-bar')[0]), /Multiple lanes/)

  // Escape clears active selection.
  tree.props.onKeyDown(keyEv('Escape'))
  tree = p.redraw()
  assert.equal(elementsWith(tree, 'data-mw-bulk-bar').length, 0)

  // Space + Shift+Space range selection within lane.
  cardEl(tree, 'R-2').props.onKeyDown(keyEv(' ', { code: 'Space' }))
  tree = p.redraw()
  cardEl(tree, 'R-4').props.onKeyDown(keyEv(' ', { code: 'Space', shiftKey: true }))
  tree = p.redraw()
  assert.deepEqual(
    elementsWith(tree, 'data-mw-selected').map(node => node.props['data-mw-card']),
    ['R-2', 'R-3', 'R-4'],
  )

  // Ctrl+A selects at most 20 cards in the active lane and surfaces batch limit guard.
  cardEl(tree, 'R-1').props.onKeyDown(keyEv('a', { ctrlKey: true, code: 'KeyA' }))
  tree = p.redraw()
  assert.equal(elementsWith(tree, 'data-mw-selected').length, 20)
  assert.equal(elementsWith(tree, 'data-mw-bulk-limit').length, 1)
  assert.match(textOf(elementsWith(tree, 'data-mw-bulk-limit')[0]), /20/)
})

test('T12: roving tabindex and arrow/Home/End navigation move focus cleanly', () => {
  const p = page({
    link: 'live',
    now: 1,
    snapshot: snapshotWith([['Q-1', 'planned'], ['R-1', 'ready'], ['R-2', 'ready'], ['D-1', 'done']]),
  })
  const cards = elementsWith(p.tree, 'data-mw-card')
  assert.deepEqual(cards.map(c => [c.props['data-mw-card'], c.props.tabIndex]), [
    ['Q-1', 0],
    ['R-1', -1],
    ['R-2', -1],
    ['D-1', -1],
  ])

  const focusedIds = []
  const fakeCards = ['Q-1', 'R-1', 'R-2', 'D-1'].map(id => ({
    getAttribute: attr => (attr === 'data-mw-card' ? id : null),
    querySelector: () => null,
    focus: () => focusedIds.push(id),
  }))
  const original = globalThis.document
  globalThis.document = {
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: sel => (sel === '[data-mw-card]' ? fakeCards : []),
    querySelector: () => null,
  }
  try {
    cards[0].props.onKeyDown(keyEv('ArrowRight'))
    let tree = p.redraw()
    assert.equal(elementsWith(tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'R-1').props.tabIndex, 0)
    assert.equal(elementsWith(tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'Q-1').props.tabIndex, -1)

    elementsWith(tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'R-1').props.onKeyDown(keyEv('ArrowDown'))
    tree = p.redraw()
    assert.equal(elementsWith(tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'R-2').props.tabIndex, 0)

    elementsWith(tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'R-2').props.onKeyDown(keyEv('Home', { ctrlKey: true }))
    tree = p.redraw()
    assert.equal(elementsWith(tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'Q-1').props.tabIndex, 0)
    assert.deepEqual(focusedIds, ['R-1', 'R-2', 'Q-1'])
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
  }
})

test('T12: BulkBar, intersected move targets, reason picker, mixed results, replay-safe retry, and live announcements', async () => {
  const posts = []
  const answers = [
    {
      status: 200,
      body: {
        ok: true,
        value: {
          results: [
            { ok: true, value: { operationId: 'batch-1:0', command: 'board.rezone', taskId: 'P-1', fromState: 'planned', toState: 'blocked', zone: 'blocked', order: '0', boardRevision: 8, replayed: false } },
            { ok: false, error: { code: 'TASK_CONFLICT', message: 'conflict' } },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        ok: true,
        value: {
          results: [
            { ok: true, value: { operationId: 'batch-1:0', command: 'board.rezone', taskId: 'P-1', fromState: 'planned', toState: 'blocked', zone: 'blocked', order: '0', boardRevision: 8, replayed: true } },
            { ok: true, value: { operationId: 'batch-1:1', command: 'board.rezone', taskId: 'R-1', fromState: 'ready', toState: 'blocked', zone: 'blocked', order: '1', boardRevision: 9, replayed: false } },
          ],
        },
      },
    },
  ]
  let seq = 0
  const env = {
    post: async (url, body) => {
      posts.push({ url, body })
      return answers.shift()
    },
    operationId: () => `batch-${(seq += 1)}`,
    now: () => 50_000,
    setTimeout: () => 1,
    clearTimeout: () => {},
  }
  const state = {
    link: 'live',
    now: 50_000,
    snapshot: snapshotWith([['P-1', 'planned'], ['R-1', 'ready']], { moves: WRITABLE_MOVES }),
  }
  const p = await writableBoardPage(state, env)

  let tree = p.draw()
  elementsWith(tree, 'data-mw-select').find(n => n.props['data-mw-select'] === 'P-1').props.onClick({ shiftKey: false, stopPropagation() {} })
  tree = p.draw()
  elementsWith(tree, 'data-mw-select').find(n => n.props['data-mw-select'] === 'R-1').props.onClick({ shiftKey: false, stopPropagation() {} })
  tree = p.draw()

  // Intersected legal targets for planned + ready are blocked and cancelled.
  const bulkBar = elementsWith(tree, 'data-mw-bulk-bar')[0]
  assert.ok(bulkBar)
  assert.match(textOf(bulkBar), /Blocked/)
  assert.match(textOf(bulkBar), /Cancelled/)
  assert.doesNotMatch(textOf(bulkBar), /\bReady\b/)

  // Open bulk sheet and choose Blocked (needs reason).
  elementsWith(bulkBar, 'className').find(n => n.props.className === 'mw-button mw-button-primary').props.onClick()
  tree = p.draw()
  const sheet = elementsWith(tree, 'data-mw-move-menu')[0]
  assert.equal(sheet.props['data-mw-move-menu'], 'bulk')
  assert.deepEqual(elementsWith(sheet, 'data-mw-target').map(n => n.props['data-mw-target']), ['blocked', 'cancelled'])

  elementsWith(sheet, 'data-mw-target').find(n => n.props['data-mw-target'] === 'blocked').props.onClick()
  tree = p.draw()
  assert.equal(elementsWith(tree, 'data-mw-move-menu')[0].props['data-mw-move-menu'], 'bulk-reason')
  const textarea = elementsWith(tree, 'className').find(n => n.props.className === 'mw-reason')
  textarea.props.onChange({ target: { value: 'needs approval' } })
  tree = p.draw()
  const confirmBtn = elementsWith(elementsWith(tree, 'data-mw-move-menu')[0], 'className')
    .find(n => n.props.className === 'mw-button mw-button-primary')
  confirmBtn.props.onClick()
  await settleBulk()

  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, 'api/mywork/v1/board/moves')
  assert.equal(posts[0].body.operationId, 'batch-1')
  assert.deepEqual(posts[0].body.intents.map(i => [i.operationId, i.taskId, i.toState, i.reason]), [
    ['batch-1:0', 'P-1', 'blocked', 'needs approval'],
    ['batch-1:1', 'R-1', 'blocked', 'needs approval'],
  ])

  tree = p.draw()
  const report = elementsWith(tree, 'data-mw-bulk-report')[0]
  assert.equal(report.props['data-mw-bulk-report'], 'partial')
  assert.deepEqual(
    elementsWith(report, 'data-mw-bulk-outcome').map(n => n.props['data-mw-bulk-outcome']),
    ['succeeded', 'refused'],
  )
  const assertive = elementsWith(tree, 'aria-live').find(n => n.props['aria-live'] === 'assertive')
  assert.match(textOf(assertive), /1 moved.*1 refused/)

  // Retry preserves exact batchOperationId and participant taskIds.
  const retryBtn = elementsWith(report, 'className').find(n => n.props.className === 'mw-button mw-button-primary')
  retryBtn.props.onClick()
  await settleBulk()

  assert.equal(posts.length, 2)
  assert.equal(posts[1].body.operationId, 'batch-1')
  assert.deepEqual(posts[1].body.intents.map(i => [i.operationId, i.taskId]), [
    ['batch-1:0', 'P-1'],
    ['batch-1:1', 'R-1'],
  ])

  tree = p.draw()
  const doneReport = elementsWith(tree, 'data-mw-bulk-report')[0]
  assert.equal(doneReport.props['data-mw-bulk-report'], 'done')
  assert.deepEqual(
    elementsWith(doneReport, 'data-mw-bulk-outcome').map(n => n.props['data-mw-bulk-outcome']),
    ['replayed', 'succeeded'],
  )
  const polite = elementsWith(tree, 'aria-live').find(n => n.props['aria-live'] === 'polite' && n.props.className === 'mw-visually-hidden')
  assert.match(textOf(polite), /1 moved, 1 replayed/)
  p.moves.stop()
})

test('T12: focus retention falls back deterministically to next sibling when active card is removed', () => {
  const state = {
    link: 'live',
    now: 1,
    snapshot: snapshotWith([['R-1', 'ready'], ['R-2', 'ready'], ['R-3', 'ready']]),
  }
  const p = page(state)
  const focused = []
  const fakeCards = idList => idList.map(id => ({
    getAttribute: attr => (attr === 'data-mw-card' ? id : null),
    querySelector: () => null,
    focus: () => focused.push(id),
  }))
  const original = globalThis.document
  globalThis.document = {
    activeElement: { closest: () => null },
    body: null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: sel => (sel === '[data-mw-card]' ? fakeCards(['R-1', 'R-3']) : []),
    querySelector: () => null,
  }
  globalThis.document.body = globalThis.document.activeElement
  try {
    elementsWith(p.tree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'R-2').props.onFocus()
    state.snapshot = snapshotWith([['R-1', 'ready'], ['R-3', 'ready']], { boardRevision: 8 })
    const nextTree = p.redraw()
    assert.deepEqual(focused, ['R-3'], 'focus moved deterministically to next sibling R-3')
    assert.equal(elementsWith(nextTree, 'data-mw-card').find(c => c.props['data-mw-card'] === 'R-3').props.tabIndex, 0)
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
  }
})

test('T12: Announcer announces selection changes even when feed clock lags behind move env.now()', async () => {
  let clock = 50_000
  const env = {
    post: async () => ({
      status: 200,
      body: {
        ok: true,
        value: {
          results: [
            { ok: true, value: { operationId: 'batch-1:0', command: 'board.rezone', taskId: 'P-1', fromState: 'planned', toState: 'blocked', zone: 'blocked', order: '0', boardRevision: 8, replayed: false } },
          ],
        },
      },
    }),
    operationId: () => 'batch-1',
    now: () => (clock += 100),
    setTimeout: () => 1,
    clearTimeout: () => {},
  }
  const state = {
    link: 'live',
    // Feed clock remains frozen at 1_000 while moves.now() advances past 50_000.
    now: 1_000,
    snapshot: snapshotWith([['P-1', 'planned'], ['R-1', 'ready']], { moves: WRITABLE_MOVES }),
  }
  const p = await writableBoardPage(state, env)
  let tree = p.draw()
  elementsWith(tree, 'data-mw-select').find(n => n.props['data-mw-select'] === 'P-1').props.onClick({ shiftKey: false, stopPropagation() {} })
  tree = p.draw()
  const bulkBar = elementsWith(tree, 'data-mw-bulk-bar')[0]
  elementsWith(bulkBar, 'className').find(n => n.props.className === 'mw-button mw-button-primary').props.onClick()
  tree = p.draw()
  const sheet = elementsWith(tree, 'data-mw-move-menu')[0]
  elementsWith(sheet, 'data-mw-target').find(n => n.props['data-mw-target'] === 'blocked').props.onClick()
  tree = p.draw()
  elementsWith(tree, 'className').find(n => n.props.className === 'mw-reason').props.onChange({ target: { value: 'hold' } })
  tree = p.draw()
  elementsWith(elementsWith(tree, 'data-mw-move-menu')[0], 'className').find(n => n.props.className === 'mw-button mw-button-primary').props.onClick()
  await settleBulk()

  // After bulk move completes (at ~50_200), selecting R-1 while state.now is still 1_000 must still announce.
  tree = p.draw()
  elementsWith(tree, 'data-mw-select').find(n => n.props['data-mw-select'] === 'R-1').props.onClick({ shiftKey: false, stopPropagation() {} })
  tree = p.draw()
  const polite = elementsWith(tree, 'aria-live').find(n => n.props['aria-live'] === 'polite' && n.props.className === 'mw-visually-hidden')
  assert.match(textOf(polite), /2 selected \(Multiple lanes\)/)
  p.moves.stop()
})
