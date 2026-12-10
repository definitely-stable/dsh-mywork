/**
 * F-59 / B-27 / B-28 acceptance: the board panel anchors on its OWN
 * data-attribute namespace (`data-mw-*`, D18) and keeps its view state in the
 * slot store rather than in component state.
 *
 * Both claims are checked against the SHIPPED artifact: the prefix scan reads
 * `packages/web/src/**` and the built `lib/client.js` (the plan's own mitigation
 * is "grep the whole bundle, not only src"), and the view-state test loads that
 * bundle the way the page module system does, drives the real store handle and
 * remounts the real component. No live profile and no GUI reload is involved —
 * R-08 forbids a gate that needs either.
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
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
  webDir,
} from './lib/web-bundle.mjs'

/** The panel id the sidebar row and the `main` seat must share (`B-26`). */
const PANEL_ID = 'mywork'

/**
 * The attribute namespace the panel is allowed to use, and the exact set it
 * uses today. Adding an anchor is a deliberate edit here, not a silent pass.
 */
const EXPECTED_ATTRIBUTES = [
  'data-mw-all',
  // P-28 apply-guard: the move sheet marks itself in flight.
  'data-mw-apply',
  'data-mw-attention',
  // Resolve attention (T08-F2): the capability's actions, the evidence still
  // missing, the inferred-trigger hint, the confirmation sheet, its answer, the
  // waiting badge and the card's decision inbox.
  'data-mw-attention-action',
  'data-mw-attention-actions',
  'data-mw-attention-derived',
  'data-mw-attention-dialog',
  'data-mw-attention-missing',
  'data-mw-attention-notice',
  'data-mw-banner',
  'data-mw-board',
  'data-mw-board-state',
  // T12: multiselect bar, batch limit guard, per-card outcomes, and scope.
  'data-mw-bulk-bar',
  'data-mw-bulk-limit',
  'data-mw-bulk-outcome',
  'data-mw-bulk-report',
  'data-mw-bulk-scope',
  'data-mw-card',
  'data-mw-card-expanded',
  // T10: the live-session marker on a card.
  'data-mw-card-session',
  'data-mw-closing',
  // P-28 connection state: the panel root names the link/terminal state.
  'data-mw-connection',
  'data-mw-decision',
  'data-mw-decision-answer',
  // T10/D-31-4: a deep link to a card absent from this snapshot is named honestly,
  // and the graph's answer (archived/absent/unknown) is machine-readable.
  'data-mw-deeplink-missing',
  'data-mw-deeplink-state',
  // Moves (B-34/B-35): the dragged card, a target's verdict, the sheet, the
  // card in flight, the refusal shown, and one target of the sheet.
  'data-mw-dragging',
  'data-mw-drop',
  'data-mw-empty',
  // T10: the on-demand evidence list in the single inspector: one anchor per
  // body, its load control, the loaded text, and the server's refusal.
  'data-mw-evidence',
  // T10: the evidence row's published timestamp.
  'data-mw-evidence-at',
  'data-mw-evidence-body',
  'data-mw-evidence-class',
  'data-mw-evidence-item',
  'data-mw-evidence-kind',
  'data-mw-evidence-load',
  'data-mw-evidence-refused',
  'data-mw-evidence-unavailable',
  // P-28: the panel root names the boot fail state for tests/automation.
  'data-mw-fail-state',
  'data-mw-focus',
  'data-mw-focused',
  'data-mw-inspector',
  'data-mw-inspector-close',
  'data-mw-lane',
  'data-mw-lanes',
  'data-mw-link',
  'data-mw-live',
  'data-mw-move-menu',
  'data-mw-panel',
  'data-mw-panel-state',
  'data-mw-pending',
  // T10: the per-family provenance of a card's facts.
  'data-mw-provenance',
  // P-28 reconnect hint: the non-blocking banner carries the attempt count and
  // the clock reading of the last try.
  'data-mw-reconnect-at',
  'data-mw-reconnect-attempts',
  'data-mw-refusal',
  // T12: search input, per-card selection checkbox, and selected card state.
  'data-mw-search',
  'data-mw-select',
  'data-mw-selected',
  // T10: the guarded session chip: the link, the Host membership state, whether
  // it is live, why, and the disabled reason.
  'data-mw-session',
  'data-mw-session-active',
  'data-mw-session-disabled',
  'data-mw-session-reason',
  'data-mw-session-state',
  'data-mw-stale',
  'data-mw-state',
  'data-mw-target',
  'data-mw-tone',
  'data-mw-urgent',
  'data-mw-waiting',
]

/** Every file under `packages/web/src`, recursively. */
function sourceFiles(dir = join(webDir, 'src'), found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(path, found)
    else found.push(path)
  }
  return found
}

/**
 * Every `data-*` attribute name appearing in one text.
 * @param source - file contents.
 * @returns the unique attribute names, in first-appearance order.
 */
function attributesIn(source) {
  return [...new Set([...source.matchAll(/\bdata-[a-z0-9-]*[a-z0-9]/g)].map(match => match[0]))]
}

/**
 * Drop comments, keeping string literals: an anchor is a string key in the code
 * (`'data-mw-panel': …`), while prose in a doc comment is not an anchor. Line
 * comments are removed only at a line start or after whitespace, so a `//`
 * inside a URL-like string survives.
 * @param source - file contents.
 * @returns the source without comments.
 */
function codeOnly(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')
}

test('every data attribute the panel anchors on lives in the data-mw- namespace', () => {
  const files = sourceFiles()
  assert.ok(files.length >= 3, `expected the package sources, found ${files.length}`)
  const scanned = [
    ...files.map(file => ({ label: file.slice(repoRoot.length + 1), source: readFileSync(file, 'utf8') })),
    { label: 'packages/web/lib/client.js', source: readFileSync(clientBundlePath, 'utf8') },
  ]
  const attributes = new Set()
  for (const { source } of scanned) {
    // The plan's gate is a raw grep over the sources: the foreign prefix must not
    // appear in them at all, prose included.
    assert.equal(source.includes('data-dsh-'), false, 'the platform prefix must not appear in the package sources')
    assert.equal(/dataset\.dsh/.test(source), false, 'the platform prefix must not be written through dataset either')
    for (const name of attributesIn(codeOnly(source))) attributes.add(name)
  }
  // `data-plugin`/`data-plugin-css` tag the injected stylesheet exactly as the
  // platform's own injector does; they are not panel anchors.
  attributes.delete('data-plugin')
  attributes.delete('data-plugin-css')

  // Guard the extraction: a scan that matched nothing would make the two
  // assertions below vacuous.
  assert.ok(attributes.size >= EXPECTED_ATTRIBUTES.length, `expected the anchors, found ${[...attributes].join(', ')}`)
  assert.deepEqual([...attributes].sort(), EXPECTED_ATTRIBUTES, 'the panel anchors, in the data-mw- namespace')
  assert.deepEqual(
    [...attributes].filter(name => !name.startsWith('data-mw-')),
    [],
    'every panel anchor must live in the data-mw- prefix (D18)',
  )
})

test('the view state of the panel lives in the slot store and survives a remount', () => {
  const { require } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  const snapshot = snapshotWith([['T-1', 'executing'], ['T-2', 'reviewing'], ['T-3', 'done']])
  const feed = fakeFeed({ link: 'live', now: 2_000_000, snapshot })
  exports.mountBoard(context, feed)

  assert.deepEqual(context.injectedSeats, ['sidebar.panellist', 'main'], 'both registrations wait for their seats')
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const row = context.registrations.find(entry => entry.options.name === 'sidebar.panellist')
  assert.ok(main !== undefined && row !== undefined, 'one sidebar row and one page')
  assert.equal(main.options.key, PANEL_ID, 'the panel id is the main-seat key (B-26)')
  assert.equal(row.options.id, main.options.key, 'the sidebar row id equals the main-seat key (B-26)')
  assert.equal(typeof row.options.label, 'function', 'the label is resolved on every locale change (B-26)')

  // The seat is what carries the state: a handle with a declared persistence
  // key, not a component-local `useState`.
  const handle = main.options.store
  assert.ok(handle !== undefined && typeof handle.create === 'function', 'the page must be seated with a store handle')
  assert.equal(handle.spec.persist, 'dsh-mywork.web.board-view', 'the view state declares its persistence key')
  assert.deepEqual(handle.spec.init(), { focusLane: null, expandedCardId: null }, 'the view state it owns')

  /** Mount the panel the way the seat does: store snapshot + baked actions + face. */
  const mount = instance => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  const lanesOf = tree => elementsWith(tree, 'data-mw-lane').filter(node => node.type === 'section')

  const instance = handle.create()
  const first = mount(instance)
  assert.equal(first.props['data-mw-panel'], PANEL_ID)
  assert.equal(lanesOf(first).length, 6, 'every visible lane renders when none is focused')
  assert.equal(elementsWith(first, 'data-mw-card').length, 3)
  assert.deepEqual(elementsWith(first, 'data-mw-card-expanded'), [], 'nothing is expanded yet')

  // The user acts through the store's actions...
  instance.actions.focusLane('active')
  instance.actions.toggleCard('T-1')

  // ...and a fresh mount (new element, same store instance — the framework
  // caches one instance per handle and scope) still shows it.
  const second = mount(instance)
  assert.deepEqual(lanesOf(second).map(node => node.props['data-mw-lane']), ['active'], 'the focus survived the unmount')
  const expanded = elementsWith(second, 'data-mw-card-expanded')
  assert.equal(expanded.length, 1, 'the expanded card survived the unmount')
  assert.equal(expanded[0].props['data-mw-card'], 'T-1')

  // The read path is the seat itself: a different snapshot renders differently.
  const third = mount({ getSnapshot: () => ({ focusLane: 'review', expandedCardId: null }), actions: instance.actions })
  assert.deepEqual(elementsWith(third, 'data-mw-card').map(node => node.props['data-mw-card']), ['T-2'])

  assert.equal(elementsWith(second, 'data-mw-inspector')[0].props['data-mw-inspector'], 'T-1', 'the inspector selection survives through the slot store')

  // Transient inspector animation state is local; persisted choices use the slot store.
  const shipped = readFileSync(clientBundlePath, 'utf8')
  assert.equal(/localStorage/.test(shipped), false, 'persistence is the store\'s spec.persist, not hand-written storage')
})
