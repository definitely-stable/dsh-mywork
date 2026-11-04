/**
 * Board layout vocabulary (B-02, B-30): presentation, so it lives in the UI
 * package and not in the contract (D02 = C).
 *
 * The layout follows the **panel** width, not the window: the board sits in
 * the shell's `main` column next to other panes, so the stylesheet switches on
 * a container query over the board root. The thresholds below are the single
 * source the stylesheet is generated from.
 * @module
 */

/** How the lanes are laid out. */
export type BoardLayout = 'columns' | 'strip' | 'list'

/** Every layout, widest first. */
export const BOARD_LAYOUTS: readonly BoardLayout[] = Object.freeze(['columns', 'strip', 'list'])

/**
 * Width, in CSS pixels, below which the lanes become one scrolling strip.
 * ADR018 names 1100 px; at 1099 px the strip is in force, at 1100 px the
 * columns are.
 */
export const BOARD_STRIP_MAX_WIDTH_PX = 1100

/** Width below which the strip itself is too narrow and the lanes stack. */
export const BOARD_LIST_MAX_WIDTH_PX = 640

/** Keep a full-width columns area beside the 360 px inspector. */
export const BOARD_INSPECTOR_MIN_WIDTH_PX = BOARD_STRIP_MAX_WIDTH_PX + 360

/**
 * The layout a given panel width selects.
 * @param width - the board root's inline size in CSS pixels.
 */
export function layoutForWidth(width: number): BoardLayout {
  if (width < BOARD_LIST_MAX_WIDTH_PX) return 'list'
  if (width < BOARD_STRIP_MAX_WIDTH_PX) return 'strip'
  return 'columns'
}
