/**
 * T12 / B-34 / B-39: keyboard navigation, roving tabindex, shortcut routing,
 * focus retention/fallback, WCAG 2.2 AA token contrast, reduced-motion,
 * high-contrast, wallpaper opacity, coarse touch targets, and 320px reflow CSS.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { webDir } from './lib/web-bundle.mjs'

const source = path => import(pathToFileURL(join(webDir, 'src', 'client', path)).href)
const kb = await source('board/keyboard.ts')
const styles = await source('styles.ts')

const key = (k, mods = {}) => ({
  key: k,
  code: mods.code,
  altKey: Boolean(mods.altKey),
  ctrlKey: Boolean(mods.ctrlKey),
  metaKey: Boolean(mods.metaKey),
  shiftKey: Boolean(mods.shiftKey),
  isComposing: Boolean(mods.isComposing),
  target: mods.target ?? null,
})

const card = (taskId, exactState = 'ready') => ({ taskId, exactState })

const sampleGroups = () => [
  { lane: 'queue', cards: [card('Q-1', 'planned'), card('Q-2', 'blocked')] },
  { lane: 'ready', cards: [card('R-1', 'ready'), card('R-2', 'ready'), card('R-3', 'ready')] },
  { lane: 'active', cards: [] },
  { lane: 'review', cards: [card('V-1', 'awaiting-review')] },
  { lane: 'error', cards: [] },
  { lane: 'done', cards: [card('D-1', 'done')] },
]

// ------------------------------------------------------------------ Roving tabindex

test('roving tabindex: exactly one active visible card carries tabIndex 0', () => {
  const groups = sampleGroups()
  const active = kb.resolveRovingFocus(groups, 'R-2')
  assert.equal(active, 'R-2')
  assert.equal(kb.cardTabIndex('R-2', active), 0)
  assert.equal(kb.cardTabIndex('R-1', active), -1)
  assert.equal(kb.cardTabIndex('Q-1', active), -1)

  // Missing/filtered active card falls back to the first visible card.
  assert.equal(kb.resolveRovingFocus(groups, 'MISSING'), 'Q-1')
  assert.equal(kb.resolveRovingFocus(groups, null), 'Q-1')
  assert.equal(kb.resolveRovingFocus([{ lane: 'queue', cards: [] }], null), null)
  assert.equal(kb.cardTabIndex('Q-1', null), -1)
})

// ------------------------------------------------------------------ Navigation & shortcuts

test('roving arrow, Home, and End navigation move within and across non-empty lanes', () => {
  const groups = sampleGroups()
  const ctx = (lane, taskId) => ({ lane, taskId, groups, hasSelection: false, movable: true })

  // Vertical within lane
  assert.deepEqual(kb.handleCardKeyDown(key('ArrowDown'), ctx('ready', 'R-1')), { kind: 'focus-card', lane: 'ready', taskId: 'R-2' })
  assert.deepEqual(kb.handleCardKeyDown(key('ArrowUp'), ctx('ready', 'R-2')), { kind: 'focus-card', lane: 'ready', taskId: 'R-1' })
  assert.equal(kb.handleCardKeyDown(key('ArrowUp'), ctx('ready', 'R-1')), undefined, 'clamps at top of lane')
  assert.equal(kb.handleCardKeyDown(key('ArrowDown'), ctx('ready', 'R-3')), undefined, 'clamps at bottom of lane')

  // Horizontal across lanes, skipping empty lanes and clamping row index
  assert.deepEqual(kb.handleCardKeyDown(key('ArrowRight'), ctx('ready', 'R-3')), { kind: 'focus-card', lane: 'review', taskId: 'V-1' })
  assert.deepEqual(kb.handleCardKeyDown(key('ArrowLeft'), ctx('review', 'V-1')), { kind: 'focus-card', lane: 'ready', taskId: 'R-1' })
  assert.equal(kb.handleCardKeyDown(key('ArrowLeft'), ctx('queue', 'Q-1')), undefined, 'clamps at first non-empty lane')
  assert.equal(kb.handleCardKeyDown(key('ArrowRight'), ctx('done', 'D-1')), undefined, 'clamps at last non-empty lane')

  // Home / End in lane and Ctrl+Home / Ctrl+End across board
  assert.deepEqual(kb.handleCardKeyDown(key('Home'), ctx('ready', 'R-2')), { kind: 'focus-card', lane: 'ready', taskId: 'R-1' })
  assert.deepEqual(kb.handleCardKeyDown(key('End'), ctx('ready', 'R-1')), { kind: 'focus-card', lane: 'ready', taskId: 'R-3' })
  assert.deepEqual(kb.handleCardKeyDown(key('Home', { ctrlKey: true }), ctx('review', 'V-1')), { kind: 'focus-card', lane: 'queue', taskId: 'Q-1' })
  assert.deepEqual(kb.handleCardKeyDown(key('End', { metaKey: true }), ctx('queue', 'Q-1')), { kind: 'focus-card', lane: 'done', taskId: 'D-1' })
})

test('shortcut routing covers Space, Shift+Space, Ctrl/Meta+A, M, Alt+Arrows, Enter, /, and Esc', () => {
  const groups = sampleGroups()
  const ctx = { lane: 'ready', taskId: 'R-2', groups, hasSelection: false, movable: true }

  assert.deepEqual(kb.handleCardKeyDown(key(' ', { code: 'Space' }), ctx), { kind: 'toggle-select', taskId: 'R-2', lane: 'ready' })
  assert.deepEqual(kb.handleCardKeyDown(key(' ', { code: 'Space', shiftKey: true }), ctx), { kind: 'range-select', taskId: 'R-2', lane: 'ready' })
  assert.deepEqual(kb.handleCardKeyDown(key('a', { ctrlKey: true }), ctx), { kind: 'select-all-lane', lane: 'ready' })
  assert.deepEqual(kb.handleCardKeyDown(key('ф', { code: 'KeyA', metaKey: true }), ctx), { kind: 'select-all-lane', lane: 'ready' })
  assert.deepEqual(kb.handleCardKeyDown(key('m'), ctx), { kind: 'open-move', taskId: 'R-2' })
  assert.deepEqual(kb.handleCardKeyDown(key('ь', { code: 'KeyM' }), ctx), { kind: 'open-move', taskId: 'R-2' })
  assert.deepEqual(kb.handleCardKeyDown(key('ArrowUp', { altKey: true }), ctx), { kind: 'step-card', taskId: 'R-2', direction: -1 })
  assert.deepEqual(kb.handleCardKeyDown(key('ArrowDown', { altKey: true }), ctx), { kind: 'step-card', taskId: 'R-2', direction: 1 })
  assert.deepEqual(kb.handleCardKeyDown(key('Enter'), ctx), { kind: 'open-details', taskId: 'R-2' })
  assert.deepEqual(kb.handleCardKeyDown(key('/', { code: 'Slash' }), ctx), { kind: 'focus-search' })
  assert.deepEqual(kb.handleCardKeyDown(key('.', { code: 'Slash' }), ctx), { kind: 'focus-search' })
  assert.deepEqual(kb.handleCardKeyDown(key('Escape'), ctx), { kind: 'close-surface' })

  // Unmovable card cannot step or open single move, unless bulk selection is active
  const locked = { lane: 'active', taskId: 'A-1', groups, hasSelection: false, movable: false }
  assert.equal(kb.handleCardKeyDown(key('m'), locked), undefined)
  assert.equal(kb.handleCardKeyDown(key('ArrowUp', { altKey: true }), locked), undefined)
  assert.deepEqual(kb.handleCardKeyDown(key('m'), { ...locked, hasSelection: true }), { kind: 'open-move', taskId: 'A-1' })
})

test('shortcuts are ignored inside input, textarea, select, contenteditable, and IME composition', () => {
  const groups = sampleGroups()
  const ctx = { lane: 'ready', taskId: 'R-1', groups, hasSelection: true, movable: true }
  const typingTargets = [
    { tagName: 'INPUT' },
    { tagName: 'textarea' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
    { tagName: 'DIV', getAttribute: name => (name === 'contenteditable' ? 'true' : null) },
  ]
  for (const target of typingTargets) {
    assert.equal(kb.isTypingTarget(target), true)
    for (const ev of [key(' '), key('m'), key('/'), key('Enter'), key('Escape'), key('a', { ctrlKey: true }), key('ArrowDown')]) {
      assert.equal(kb.handleCardKeyDown({ ...ev, target }, ctx), undefined)
      assert.equal(kb.handleBoardKeyDown({ ...ev, target }, { activeLane: 'ready', hasSelection: true }), undefined)
    }
  }
  assert.equal(kb.handleCardKeyDown(key('m', { isComposing: true }), ctx), undefined)
  assert.equal(kb.isTypingTarget({ tagName: 'DIV', getAttribute: () => 'false' }), false)
  assert.equal(kb.isTypingTarget({ tagName: 'BUTTON' }), false)
})

test('Escape priority closes topmost sheet -> inspector -> selection -> bulk report', () => {
  assert.equal(kb.resolveEscapeAction({ hasBulkSheet: true, hasInspector: true, hasSelection: true }), 'bulk-sheet')
  assert.equal(kb.resolveEscapeAction({ hasMoveSheet: true, hasInspector: true, hasSelection: true }), 'move-sheet')
  assert.equal(kb.resolveEscapeAction({ hasAttentionSheet: true, hasInspector: true, hasSelection: true }), 'attention-sheet')
  assert.equal(kb.resolveEscapeAction({ hasInspector: true, hasSelection: true, hasBulkReport: true }), 'inspector')
  assert.equal(kb.resolveEscapeAction({ hasSelection: true, hasBulkReport: true }), 'selection')
  assert.equal(kb.resolveEscapeAction({ hasBulkReport: true }), 'bulk-report')
  assert.equal(kb.resolveEscapeAction({}), 'none')
})

// ------------------------------------------------------------------ Focus retention & fallback

test('resolveFocusTarget retains focus across rezone/rerender and falls back next -> prev -> lane -> all-lanes', () => {
  // 1. Retained across rezone (R-2 moved from ready to review)
  const rezoned = [
    { lane: 'ready', cards: [card('R-1'), card('R-3')] },
    { lane: 'review', cards: [card('R-2')] },
  ]
  assert.deepEqual(kb.resolveFocusTarget(rezoned, 'R-2', 'ready', 1), { kind: 'card', lane: 'review', taskId: 'R-2' })

  // 2. Removed middle card -> next sibling (R-3 shifted into index 1)
  const middleRemoved = [
    { lane: 'ready', cards: [card('R-1'), card('R-3')] },
    { lane: 'review', cards: [card('V-1')] },
  ]
  assert.deepEqual(kb.resolveFocusTarget(middleRemoved, 'R-2', 'ready', 1), { kind: 'card', lane: 'ready', taskId: 'R-3' })
  assert.deepEqual(kb.nextFocusAfterRemoval(middleRemoved, 'R-2', 'ready', 1), { lane: 'ready', taskId: 'R-3' })

  // 3. Removed last card -> previous sibling (R-2 shifted to last)
  const lastRemoved = [
    { lane: 'ready', cards: [card('R-1'), card('R-2')] },
  ]
  assert.deepEqual(kb.resolveFocusTarget(lastRemoved, 'R-3', 'ready', 2), { kind: 'card', lane: 'ready', taskId: 'R-2' })

  // 4. Removed only card in lane -> lane header if lane still visible
  const laneEmpty = [
    { lane: 'ready', cards: [] },
    { lane: 'review', cards: [card('V-1')] },
  ]
  assert.equal(kb.nextFocusAfterRemoval(laneEmpty, 'R-1', 'ready', 0), null)
  assert.deepEqual(kb.resolveFocusTarget(laneEmpty, 'R-1', 'ready', 0), { kind: 'lane-header', lane: 'ready' })

  // 5. Lane itself hidden/filtered out -> all-lanes control
  const boardEmpty = [{ lane: 'review', cards: [] }]
  assert.deepEqual(kb.resolveFocusTarget(boardEmpty, 'R-1', 'ready', 0), { kind: 'all-lanes' })
})

test('focusDomTarget focuses matching DOM card, lane rail button, or all-lanes control without dropping to body', () => {
  const focused = []
  const makeNode = (attrs = {}, children = {}) => ({
    ...attrs,
    getAttribute: name => attrs[name] ?? null,
    focus: opts => focused.push({ id: attrs['data-mw-card'] ?? attrs['data-mw-lane'] ?? attrs['data-mw-all'] ?? 'btn', opts }),
    querySelector: sel => children[sel] ?? null,
  })
  const toggleBtn = makeNode({ id: 'toggle' })
  const cardEl = makeNode({ 'data-mw-card': 'R-2' }, { '.mw-card-toggle': toggleBtn })
  const laneBtn = makeNode({ 'data-mw-lane': 'ready' })
  const allBtn = makeNode({ 'data-mw-all': '' })
  const root = {
    querySelectorAll: sel => (sel === '[data-mw-card]' ? [cardEl] : sel === 'button[data-mw-lane]' ? [laneBtn] : []),
    querySelector: sel => (sel === '[data-mw-all]' ? allBtn : null),
  }

  assert.equal(kb.focusDomTarget(root, { kind: 'card', lane: 'ready', taskId: 'R-2' }, 'toggle'), true)
  assert.equal(kb.focusDomTarget(root, { kind: 'lane-header', lane: 'ready' }), true)
  assert.equal(kb.focusDomTarget(root, { kind: 'all-lanes' }), true)
  assert.deepEqual(focused.map(entry => entry.id), ['btn', 'ready', ''])
})

// ------------------------------------------------------------------ WCAG Contrast

test('WCAG AA contrast helper verifies >= 4.5:1 text and >= 3:1 borders/focus rings across light, dark, high-contrast, and wallpaper tokens', () => {
  // Representative host theme token sets (mirrors DSH light, dark, high-contrast, and wallpaper opaque surfaces)
  const themes = [
    {
      name: 'light',
      surface: { r: 255, g: 255, b: 255 },
      textPrimary: { r: 24, g: 24, b: 27 },
      textSecondary: { r: 82, g: 82, b: 91 },
      border: { r: 140, g: 140, b: 150 },
      focusRing: { r: 29, g: 78, b: 216 },
    },
    {
      name: 'dark',
      surface: { r: 24, g: 24, b: 27 },
      textPrimary: { r: 244, g: 244, b: 245 },
      textSecondary: { r: 161, g: 161, b: 170 },
      border: { r: 113, g: 113, b: 122 },
      focusRing: { r: 96, g: 165, b: 250 },
    },
    {
      name: 'high-contrast',
      surface: { r: 0, g: 0, b: 0 },
      textPrimary: { r: 255, g: 255, b: 255 },
      textSecondary: { r: 255, g: 255, b: 255 },
      border: { r: 255, g: 255, b: 255 },
      focusRing: { r: 255, g: 255, b: 0 },
    },
    {
      name: 'wallpaper-opaque-surface',
      // Translucent host token composited over opaque Canvas (white in light mode) -> alpha = 1 surface
      surface: kb.compositeOver({ r: 250, g: 250, b: 252, a: 0.85 }, { r: 255, g: 255, b: 255 }),
      textPrimary: { r: 20, g: 20, b: 24 },
      textSecondary: { r: 78, g: 78, b: 86 },
      border: { r: 135, g: 135, b: 145 },
      focusRing: { r: 29, g: 78, b: 216 },
    },
  ]

  for (const theme of themes) {
    const primary = kb.checkTokenContrast(theme.textPrimary, theme.surface, 'text')
    const secondary = kb.checkTokenContrast(theme.textSecondary, theme.surface, 'text')
    const border = kb.checkTokenContrast(theme.border, theme.surface, 'non-text')
    const focus = kb.checkTokenContrast(theme.focusRing, theme.surface, 'focus')

    assert.equal(primary.passes, true, `${theme.name} primary text contrast ${primary.ratio.toFixed(2)} >= 4.5`)
    assert.equal(secondary.passes, true, `${theme.name} secondary text contrast ${secondary.ratio.toFixed(2)} >= 4.5`)
    assert.equal(border.passes, true, `${theme.name} border contrast ${border.ratio.toFixed(2)} >= 3.0`)
    assert.equal(focus.passes, true, `${theme.name} focus ring contrast ${focus.ratio.toFixed(2)} >= 3.0`)
  }

  // Negative check: low-contrast text and focus fail AA
  assert.equal(kb.meetsWcagAA(kb.contrastRatio({ r: 160, g: 160, b: 160 }, { r: 255, g: 255, b: 255 }), 'text'), false)
  assert.equal(kb.meetsWcagAA(kb.contrastRatio({ r: 220, g: 220, b: 220 }, { r: 255, g: 255, b: 255 }), 'focus'), false)
})

// ------------------------------------------------------------------ CSS / Stylesheet invariants

test('styles.ts carries T12 selection, bulk, search, focus-visible, wallpaper, high-contrast, reduced-motion, touch, and 320px reflow rules without color literals', () => {
  const css = styles.BOARD_CSS
  const kbSource = readFileSync(join(webDir, 'src', 'client', 'board', 'keyboard.ts'), 'utf8')

  for (const text of [css, kbSource]) {
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(text), false, 'no hex literals in styles.ts or keyboard.ts')
    assert.equal(/\b(?:rgba?|hsla?)\(/.test(text), false, 'no rgb()/hsl() literals in styles.ts or keyboard.ts')
  }

  // Required T12 selectors
  for (const selector of [
    '.mw-card[data-mw-selected]',
    '.mw-card-select',
    '.mw-bulk-bar',
    '.mw-bulk-scope',
    '.mw-bulk-limit',
    '.mw-bulk-results',
    '.mw-bulk-item',
    '[data-mw-bulk-outcome="succeeded"]',
    '[data-mw-bulk-outcome="refused"]',
    '.mw-search',
    '.mw-search-input',
  ]) {
    assert.ok(css.includes(selector), `${selector} is styled`)
  }

  // Focus ring is present across controls and never removed
  assert.match(css, /\.mw-card:focus-visible/)
  assert.match(css, /\.mw-card-select:focus-visible/)
  assert.match(css, /\[data-mw-panel\] input:focus-visible/)
  assert.match(css, /outline:\s*var\(--mw-focus-width\) solid var\(--mw-focus-color\)/)
  assert.equal(/outline:\s*(?:none|0)\b/.test(css), false, 'focus outline is never removed in any mode')

  // Wallpaper opaque alpha=1 surface backing on text-bearing surfaces
  for (const surface of ['.mw-card {\n', '.mw-sheet {\n', '.mw-inspector { margin:', '.mw-bulk-bar {', '.mw-bulk-results {', '.mw-search-input {']) {
    const normalized = css.replace(/\r\n/g, '\n')
    const start = normalized.indexOf(surface)
    assert.ok(start >= 0, `expected rule ${surface.trim()}`)
    const block = normalized.slice(start, normalized.indexOf('}', start))
    assert.match(block, /Canvas/, `${surface.trim()} backs host tokens with opaque Canvas`)
  }

  // Sticky lane headers in stacked list/reflow mode while keeping top-level .mw-lane-head non-sticky
  const topHeadStart = css.indexOf('.mw-lane-head {')
  const topHeadBlock = css.slice(topHeadStart, css.indexOf('}', topHeadStart))
  assert.doesNotMatch(topHeadBlock, /sticky/, 'top-level .mw-lane-head stays fixed above .mw-lane-body')
  assert.match(css, /@container mw-board \(max-width: 639\.98px\)[\s\S]*\.mw-lane-head\s*\{[^}]*position:\s*sticky/)

  // 320px / 400% zoom reflow & touch targets
  assert.match(css, /@container mw-board \(max-width: 639\.98px\)[\s\S]*overflow-x:\s*hidden/)
  assert.match(css, /@container mw-board \(max-width: 639\.98px\)[\s\S]*\.mw-rail\s*\{[^}]*flex-wrap:\s*wrap/)
  assert.match(css, /@container mw-board \(max-width: 360px\)/)
  assert.match(css, /@media \(any-hover: none\), \(any-pointer: coarse\)[\s\S]*\.mw-card-select\s*\{[^}]*min-width:\s*44px;\s*min-height:\s*44px/)

  // High contrast, forced-colors, and reduced-motion
  assert.match(css, /@media \(prefers-contrast: more\)[\s\S]*--mw-focus-width:\s*3px/)
  assert.match(css, /@media \(forced-colors: active\)[\s\S]*outline:\s*3px solid Highlight/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation:\s*none !important[\s\S]*transition:\s*none !important[\s\S]*scroll-behavior:\s*auto !important/)

  // Preserve B-29 / B-30 / ui-attributes invariants
  assert.equal(/:root\s*\{/.test(css), false, 'tokens must not be declared on :root')
  assert.match(css, /@container mw-board \(max-width: 1099\.98px\)/)
  assert.match(css, /@container mw-board \(max-width: 639\.98px\)/)
  const bridged = [...css.matchAll(/(--mw-[a-z0-9-]+):\s*var\((--dsw-[a-z0-9-]+|--ds-[a-z0-9-]+)([^;]*);/g)]
  assert.ok(bridged.length >= 20)
  for (const [, name, , rest] of bridged) {
    assert.ok(rest.trimStart().startsWith(','), `${name} carries a fallback`)
  }
  const codeOnly = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')
  const allowedAttrs = new Set([
    'data-mw-all', 'data-mw-board', 'data-mw-bulk-bar', 'data-mw-bulk-limit', 'data-mw-bulk-outcome',
    'data-mw-bulk-report', 'data-mw-bulk-scope', 'data-mw-card', 'data-mw-card-expanded', 'data-mw-closing',
    'data-mw-dragging', 'data-mw-drop', 'data-mw-focused', 'data-mw-lane', 'data-mw-live', 'data-mw-panel',
    'data-mw-pending', 'data-mw-search', 'data-mw-select', 'data-mw-selected', 'data-mw-tone', 'data-mw-urgent',
  ])
  for (const text of [css, codeOnly(kbSource)]) {
    assert.equal(text.includes('data-dsh-'), false)
    for (const match of text.matchAll(/\bdata-[a-z0-9-]*[a-z0-9]/g)) {
      assert.ok(allowedAttrs.has(match[0]), `attribute ${match[0]} is in allowlist`)
    }
  }
  assert.match(css, /@media \(forced-colors: active\)[\s\S]*\.mw-button,\s*\.mw-button-primary\s*\{\s*border:\s*1px solid CanvasText;?\s*\}/)
  assert.match(css, /\.mw-chip-label\s*\{[^}]*overflow-wrap:\s*break-word/)
})
