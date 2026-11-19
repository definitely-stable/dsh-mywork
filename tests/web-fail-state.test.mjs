/**
 * P-25/P-28 Tier2: the board panel renders the web fail state instead of a
 * silent empty board, with a retry action (E-03 / plan §6D).
 *
 * The structured fail-state contract and the boot self-check were delivered by
 * P-13, which recorded an honest partial: `BoardPanel` did not render the state
 * yet. This suite pins the visible half:
 *
 *   - each of the six fail states (`notMounted/degraded/unauthorized/forbidden/
 *     locked/timeout`) renders a named block: `data-mw-fail-state` machine word,
 *     `role="status"`, `aria-live="polite"`, human text from the dictionaries and
 *     a real `<button type="button">` retry;
 *   - the dormant skeleton/offline/empty states are suppressed while the fail
 *     state is present; `ready`/`empty` boards are untouched when there is none;
 *   - retry actually re-runs the capability probe (a counting injected stub) and
 *     a successful retry clears the fail state;
 *   - the ru native dictionary and the deliberate en fallback (de/es/fr/ja/pt/zh
 *     share the en object by reference, P-14) are honoured.
 *
 * The panel is driven through the BUILT bundle (the page module system's
 * envelope), the way the page evaluates it; the fail-state contract comes from
 * the built host face (`packages/web/lib/index.js`).
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  baselineRequire,
  fakeClientContext,
  fakeFeed,
  loadClientBundle,
  render,
  repoRoot,
  textOf,
  elementsWith,
  webDir,
} from './lib/web-bundle.mjs'

const contract = await import(pathToFileURL(join(repoRoot, 'packages', 'web', 'lib', 'index.js')).href)
const locales = await import(pathToFileURL(join(webDir, 'src', 'client', 'locales.ts')).href)

const { BOARD_FAIL_STATES, createBoardBootSelfCheck } = contract
const { DICTIONARIES } = locales

/** A settled Promise after a few event-loop turns, so a probe can finish. */
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

/** Mount the built page over a feed state and render it. */
function pageWith(options = {}) {
  const { require, cleanups } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  const feed = fakeFeed(options.feedState ?? { link: 'offline', now: 1_000_000, snapshot: undefined })
  exports.mountBoard(context, feed, undefined, undefined, undefined, undefined, options.selfCheck)
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const instance = main.options.store.create()
  const draw = () => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  return { tree: draw(), draw, feed, context, cleanups }
}

/** A boot self-check double holding one fixed state, counting retries. */
function stubSelfCheck(state) {
  const calls = { retry: 0 }
  return {
    calls,
    state: () => state,
    subscribe: () => () => {},
    retry: () => {
      calls.retry += 1
    },
  }
}

/** A minimal document double: language for the fallback choose + the DOM calls the mount makes. */
function documentStub(language) {
  return {
    documentElement: { lang: language },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    head: { appendChild: () => {} },
    createElement: () => ({ dataset: {}, remove: () => {} }),
  }
}

/** Run `body` with a fake `document.documentElement.lang`, then restore it. */
async function withDocumentLang(language, body) {
  const previous = Object.hasOwn(globalThis, 'document') ? globalThis.document : undefined
  globalThis.document = documentStub(language)
  try {
    return await body()
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

/** The retry button inside one rendered fail block. */
function retryButtonOf(block) {
  return elementsWith(block, 'onClick').find(node => node.type === 'button')
}

for (const state of BOARD_FAIL_STATES) {
  test(`renders a named "${state}" fail state instead of a silent empty board`, () => {
    const selfCheck = stubSelfCheck(state)
    const { tree } = pageWith({ selfCheck })
    const blocks = elementsWith(tree, 'data-mw-fail-state').filter(node => node.props.role === 'status')
    assert.equal(blocks.length, 1, 'exactly one named fail-state block renders')
    const block = blocks[0]
    assert.equal(block.props['data-mw-fail-state'], state, 'the machine word is the state name')
    assert.equal(block.props.role, 'status', 'the block is an assistive status region')
    assert.equal(block.props['aria-live'], 'polite', 'and it announces politely')
    const title = DICTIONARIES.en[`boardFail.${state}.title`]
    const body = DICTIONARIES.en[`boardFail.${state}.body`]
    assert.ok(typeof title === 'string' && title.length > 0, `en title exists for ${state}`)
    assert.ok(textOf(block).includes(title), 'the English title is rendered')
    assert.ok(textOf(block).includes(body), 'the English body is rendered')
    const retry = retryButtonOf(block)
    assert.ok(retry !== undefined, 'retry is a real button')
    assert.equal(retry.props.type, 'button')
    retry.props.onClick()
    assert.equal(selfCheck.calls.retry, 1, 'retry re-runs the capability probe hook')
    // The dormant silent states must not stack under the named one.
    assert.equal(elementsWith(tree, 'data-mw-board-state').length, 0, 'no skeleton/empty/offline block under the fail state')
  })
}

test('the Russian reader gets the native ru fail-state dictionary', async () => {
  await withDocumentLang('ru', () => {
    const { tree } = pageWith({ selfCheck: stubSelfCheck('unauthorized') })
    const block = elementsWith(tree, 'data-mw-fail-state').filter(node => node.props.role === 'status')[0]
    assert.ok(block !== undefined)
    const ruTitle = DICTIONARIES.ru['boardFail.unauthorized.title']
    assert.ok(textOf(block).includes(ruTitle), `renders ${JSON.stringify(ruTitle)}`)
    assert.notEqual(ruTitle, DICTIONARIES.en['boardFail.unauthorized.title'], 'ru is a native dictionary, not the en alias')
  })
})

test('the de/es/fr/ja/pt/zh readers fall back to the English dictionary by reference (P-14)', async () => {
  for (const language of ['de', 'es', 'fr', 'ja', 'pt', 'zh']) {
    assert.equal(DICTIONARIES[language], DICTIONARIES.en, `${language} shares the en dictionary`)
    await withDocumentLang(language, () => {
      const { tree } = pageWith({ selfCheck: stubSelfCheck('timeout') })
      const block = elementsWith(tree, 'data-mw-fail-state').filter(node => node.props.role === 'status')[0]
      assert.ok(block !== undefined)
      assert.ok(textOf(block).includes(DICTIONARIES.en['boardFail.timeout.title']), `${language} renders the en text`)
    })
  }
})

test('ready and empty boards are untouched when the probe has no fail state', () => {
  const ready = pageWith({
    feedState: { link: 'live', now: 2_000_000, snapshot: { viewId: 'default', boardRevision: 7, cursor: 'e.7', panelState: 'ready', zones: [], generatedAt: 1_000_000 } },
  })
  assert.equal(elementsWith(ready.tree, 'data-mw-fail-state').filter(node => node.props.role === 'status').length, 0, 'a ready board without fail state shows no fail block')
  const empty = pageWith({
    feedState: { link: 'live', now: 2_000_000, snapshot: { viewId: 'default', boardRevision: 7, cursor: 'e.7', panelState: 'empty', zones: [], generatedAt: 1_000_000 } },
  })
  assert.equal(elementsWith(empty.tree, 'data-mw-fail-state').filter(node => node.props.role === 'status').length, 0)
  assert.match(textOf(empty.tree), new RegExp(DICTIONARIES.en['state.empty.title'].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the empty success state keeps its own words')
})

test('retry re-runs the real capability probe and a success clears the fail state', async () => {
  let probes = 0
  let status = 401
  const reported = []
  let notified = 0
  const selfCheck = createBoardBootSelfCheck(async () => {
    probes += 1
    return { status }
  }, state => reported.push(state))
  selfCheck.subscribe(() => {
    notified += 1
  })
  selfCheck.start()
  await settle()
  assert.equal(probes, 1, 'the first probe ran')
  assert.equal(selfCheck.state(), 'unauthorized')
  assert.deepEqual(reported, ['unauthorized'])
  assert.equal(notified, 1, 'subscribers were notified about the fail state')

  const { tree, draw } = pageWith({ selfCheck })
  const block = elementsWith(tree, 'data-mw-fail-state').filter(node => node.props.role === 'status')[0]
  assert.equal(block.props['data-mw-fail-state'], 'unauthorized')

  status = 200
  const retry = retryButtonOf(block)
  assert.ok(retry !== undefined)
  retry.props.onClick()
  await settle()
  assert.equal(probes, 2, 'retry actually re-ran the probe')
  assert.equal(reported.at(-1), undefined, 'a successful retry clears the fail state')
  assert.equal(notified, 2, 'subscribers were notified again')
  const after = draw()
  assert.equal(elementsWith(after, 'data-mw-fail-state').filter(node => node.props.role === 'status').length, 0, 'the panel no longer shows the fail state')
  selfCheck.stop()
})
