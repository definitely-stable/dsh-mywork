/**
 * The panel's glyphs: inline SVG on `currentColor`, one 16-unit grid, one
 * stroke weight, so a glyph takes its colour from the lane tone around it and
 * the bundle carries no icon font and no colour.
 * @module
 */

import { createElement, type ReactElement } from 'react'
import type { BoardLane } from './board/lanes.ts'

/** Glyph names the panel draws. */
export type GlyphName = BoardLane | 'board' | 'refresh' | 'alert' | 'plug' | 'inbox' | 'attempt' | 'role' | 'clock' | 'link' | 'move' | 'close'

/** Path data per glyph, on a 16×16 grid. */
const PATHS: Readonly<Record<GlyphName, readonly string[]>> = Object.freeze({
  queue: ['M3 4.5h10', 'M3 8h10', 'M3 11.5h6'],
  ready: ['M5.5 3.8v8.4L12 8z'],
  active: ['M8 2.5a5.5 5.5 0 1 1-5.5 5.5', 'M8 5v3l2 1.5'],
  review: ['M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8 11.9 12.2 8 12.2 1.8 8 1.8 8z', 'M8 9.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z'],
  error: ['M8 2.6 14 13H2z', 'M8 6.6v2.8', 'M8 11.2v.1'],
  done: ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M5.4 8.2l1.8 1.8 3.4-3.6'],
  closed: ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M3.8 12.2l8.4-8.4'],
  board: ['M2.5 13.5v-4', 'M5.5 13.5v-7', 'M8.5 13.5V3', 'M11.5 13.5v-6', 'M14 13.5V11'],
  refresh: ['M13.2 7A5.3 5.3 0 0 0 3.3 5.2', 'M2.8 9a5.3 5.3 0 0 0 9.9 1.8', 'M3 2.6v2.8h2.8', 'M13 13.4v-2.8h-2.8'],
  alert: ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M8 4.8v3.8', 'M8 10.9v.1'],
  plug: ['M6 2v3', 'M10 2v3', 'M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0z', 'M8 11v3'],
  inbox: ['M2 9.5 3.8 3.5h8.4L14 9.5v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z', 'M2 9.5h3.5l1 1.5h3l1-1.5H14'],
  attempt: ['M3 8a5 5 0 0 1 8.5-3.5', 'M13 8a5 5 0 0 1-8.5 3.5', 'M11.5 2.5v2h-2', 'M4.5 13.5v-2h2'],
  role: ['M8 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M3 13.5a5 5 0 0 1 10 0'],
  clock: ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M8 4.8V8l2.2 1.4'],
  link: ['M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.6.6', 'M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.6-.6'],
  move: ['M8 2v12', 'M2 8h12', 'M6.2 3.8 8 2l1.8 1.8', 'M6.2 12.2 8 14l1.8-1.8', 'M3.8 6.2 2 8l1.8 1.8', 'M12.2 6.2 14 8l-1.8 1.8'],
  close: ['M4 4l8 8', 'M12 4l-8 8'],
})

/**
 * One decorative glyph. Always `aria-hidden`: the text next to it carries the
 * meaning, so a screen reader never reads a shape name.
 * @param name - which glyph.
 * @param size - edge length in CSS pixels.
 */
export function glyph(name: GlyphName, size = 16): ReactElement {
  return createElement(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    ...(PATHS[name] ?? []).map((d, index) => createElement('path', { key: index, d })),
  )
}
