/**
 * Keyboard navigation, roving tabindex, shortcut routing, focus retention,
 * and WCAG 2.2 AA contrast verification helpers for the board surface
 * (T12, B-34, B-39).
 *
 * Pure TypeScript with type-only contract imports so unit tests can import it
 * directly in Node without a bundler or DOM runtime. Contains zero colour
 * literals so the shipped bundle keeps its token-only palette contract (B-29).
 * @module
 */

import type { BoardCard } from '@dsh-mywork/contracts';
import type { BoardLane } from './lanes.ts';

/** Minimal keyboard event shape needed for board shortcut routing. */
export interface BoardKeyInput {
  readonly key: string
  /** Physical key code, independent of keyboard layout (e.g. `KeyM`, `KeyA`, `Slash`). */
  readonly code?: string
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly isComposing?: boolean
  readonly target?: {
    readonly tagName?: string
    readonly isContentEditable?: boolean
    readonly getAttribute?: (name: string) => string | null
  } | null
}

/** A card location in a lane, used for focus restoration. */
export interface FocusTarget {
  readonly lane: BoardLane
  readonly taskId: string
}

/** Minimal lane group slice consumed by roving-focus and fallback helpers. */
export interface LaneGroupSlice {
  readonly lane: BoardLane
  readonly cards: readonly BoardCard[]
}

/** Semantic action produced by board/card keyboard handlers. */
export type BoardKeyAction =
  | { readonly kind: 'focus-card'; readonly lane: BoardLane; readonly taskId: string }
  | { readonly kind: 'toggle-select'; readonly taskId: string; readonly lane: BoardLane }
  | { readonly kind: 'range-select'; readonly taskId: string; readonly lane: BoardLane }
  | { readonly kind: 'select-all-lane'; readonly lane: BoardLane }
  | { readonly kind: 'clear-selection' }
  | { readonly kind: 'open-move'; readonly taskId: string }
  | { readonly kind: 'step-card'; readonly taskId: string; readonly direction: -1 | 1 }
  | { readonly kind: 'open-details'; readonly taskId: string }
  | { readonly kind: 'focus-search' }
  | { readonly kind: 'close-surface' }

/** Context passed to {@link handleCardKeyDown}. */
export interface CardKeyContext {
  readonly lane: BoardLane
  readonly taskId: string
  readonly groups: readonly LaneGroupSlice[]
  readonly hasSelection: boolean
  readonly movable: boolean
}

/** Where focus lands after retention or removal fallback. */
export type ResolvedFocusTarget =
  | { readonly kind: 'card'; readonly lane: BoardLane; readonly taskId: string }
  | { readonly kind: 'lane-header'; readonly lane: BoardLane }
  | { readonly kind: 'all-lanes' }

/** Priority-ordered surface close targets for Escape handling. */
export type EscapeTarget =
  | 'bulk-sheet'
  | 'move-sheet'
  | 'attention-sheet'
  | 'inspector'
  | 'selection'
  | 'bulk-report'
  | 'none'

/** Open surfaces and selection state considered when Escape is pressed. */
export interface EscapeContext {
  readonly hasBulkSheet?: boolean
  readonly hasMoveSheet?: boolean
  readonly hasAttentionSheet?: boolean
  readonly hasInspector?: boolean
  readonly hasSelection?: boolean
  readonly hasBulkReport?: boolean
}

/** Minimum WCAG 2.2 AA contrast ratio for normal text. */
export const WCAG_AA_TEXT_RATIO = 4.5

/** Minimum WCAG 2.2 AA contrast ratio for large text, borders, and focus rings. */
export const WCAG_AA_NON_TEXT_RATIO = 3

/** sRGB color channels in `[0, 255]`. */
export interface RgbColor {
  readonly r: number
  readonly g: number
  readonly b: number
}

/** sRGB color channels with alpha in `[0, 1]`. */
export interface RgbaColor extends RgbColor {
  readonly a: number
}

/**
 * Whether an event target is an editable text control where single-key and
 * editing shortcuts must pass through untouched.
 */
export function isTypingTarget(target: BoardKeyInput['target']): boolean {
  if (target === null || target === undefined) return false
  if (target.isContentEditable === true) return true
  const editable = target.getAttribute?.('contenteditable')
  if (editable !== null && editable !== undefined && editable !== 'false') return true
  const tag = target.tagName?.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/** Layout-independent check for the move-menu shortcut (`M` / `KeyM`). */
export function isMoveKey(e: BoardKeyInput): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false
  return e.code === 'KeyM' || e.key === 'm' || e.key === 'M'
}

/** Layout-independent check for lane select-all (`Ctrl/Meta+A`). */
export function isSelectAllKey(e: BoardKeyInput): boolean {
  if ((!e.ctrlKey && !e.metaKey) || e.altKey || e.shiftKey) return false
  return e.code === 'KeyA' || e.key === 'a' || e.key === 'A'
}

/** Layout-independent check for focusing the search/filter input (`/`). */
export function isSearchKey(e: BoardKeyInput): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false
  return e.key === '/' || (e.code === 'Slash' && !e.shiftKey)
}

/** Roving `tabIndex` for a card: `0` for the active card, `-1` for every other card. */
export function cardTabIndex(taskId: string, activeTaskId: string | null): 0 | -1 {
  return activeTaskId !== null && taskId === activeTaskId ? 0 : -1
}

/**
 * Resolve which visible card currently owns the roving `tabIndex = 0`.
 * Keeps `activeTaskId` if it is still rendered in `groups`; otherwise returns
 * the first card in the first non-empty lane, or `null` when the board is empty.
 */
export function resolveRovingFocus(groups: readonly LaneGroupSlice[], activeTaskId: string | null): string | null {
  if (activeTaskId !== null) {
    for (const group of groups) {
      if (group.cards.some(card => card.taskId === activeTaskId)) return activeTaskId
    }
  }
  for (const group of groups) {
    const first = group.cards[0]
    if (first !== undefined) return first.taskId
  }
  return null
}

/**
 * Deterministic fallback card when `removedTaskId` is no longer present in `groups`:
 * next sibling in `previousLane` -> previous sibling in `previousLane` -> `null`
 * when `previousLane` has no remaining cards.
 */
export function nextFocusAfterRemoval(
  groups: readonly LaneGroupSlice[],
  removedTaskId: string,
  previousLane: BoardLane | null,
  previousIndex: number,
): FocusTarget | null {
  for (const group of groups) {
    if (group.cards.some(card => card.taskId === removedTaskId)) {
      return { lane: group.lane, taskId: removedTaskId }
    }
  }
  if (previousLane === null) return null
  const laneGroup = groups.find(group => group.lane === previousLane)
  if (laneGroup === undefined || laneGroup.cards.length === 0) return null
  const clamped = Math.max(0, Math.min(previousIndex, laneGroup.cards.length - 1))
  const candidate = laneGroup.cards[clamped]
  return candidate === undefined ? null : { lane: laneGroup.lane, taskId: candidate.taskId }
}

/**
 * Resolve where focus should land after a move, rezone, filter, or rerender:
 * keeps focus on `targetTaskId` if still visible, else falls back
 * deterministically to next sibling -> previous sibling -> lane header -> all-lanes control.
 */
export function resolveFocusTarget(
  groups: readonly LaneGroupSlice[],
  targetTaskId: string | null,
  previousLane: BoardLane | null = null,
  previousIndex = 0,
): ResolvedFocusTarget {
  if (targetTaskId !== null) {
    for (const group of groups) {
      if (group.cards.some(card => card.taskId === targetTaskId)) {
        return { kind: 'card', lane: group.lane, taskId: targetTaskId }
      }
    }
    const sibling = nextFocusAfterRemoval(groups, targetTaskId, previousLane, previousIndex)
    if (sibling !== null) {
      return { kind: 'card', lane: sibling.lane, taskId: sibling.taskId }
    }
  }
  if (previousLane !== null && groups.some(group => group.lane === previousLane)) {
    return { kind: 'lane-header', lane: previousLane }
  }
  return { kind: 'all-lanes' }
}

/**
 * Apply a {@link ResolvedFocusTarget} to the rendered DOM without dropping focus
 * to `document.body`. Returns `true` when a matching target node was focused.
 */
export function focusDomTarget(
  root: { querySelectorAll?<T extends Element = HTMLElement>(selector: string): ArrayLike<T>; querySelector?<T extends Element = HTMLElement>(selector: string): T | null } | null | undefined,
  resolved: ResolvedFocusTarget,
  control: 'card' | 'toggle' | 'move' = 'card',
): boolean {
  if (root === null || root === undefined) return false
  const focusNode = (node: { focus?(options?: { preventScroll?: boolean }): void } | null | undefined): boolean => {
    if (node === null || node === undefined || typeof node.focus !== 'function') return false
    node.focus({ preventScroll: true })
    return true
  }
  if (resolved.kind === 'card') {
    const cards = root.querySelectorAll?.<HTMLElement>('[data-mw-card]')
    if (cards !== undefined) {
      for (let i = 0; i < cards.length; i++) {
        const card = cards[i]
        if (card?.getAttribute('data-mw-card') !== resolved.taskId) continue
        if (control === 'move') {
          const moveBtn = card.querySelector<HTMLElement>('.mw-card-move')
          if (focusNode(moveBtn)) return true
        }
        if (control === 'toggle') {
          const toggleBtn = card.querySelector<HTMLElement>('.mw-card-toggle')
          if (focusNode(toggleBtn)) return true
        }
        if (focusNode(card)) return true
        const fallbackBtn = card.querySelector<HTMLElement>('.mw-card-toggle, .mw-card-move')
        if (focusNode(fallbackBtn)) return true
      }
    }
  }
  if (resolved.kind === 'lane-header') {
    const lane = resolved.lane
    if (lane !== undefined) {
      const railSeg = root.querySelectorAll?.<HTMLElement>('button[data-mw-lane]')
      if (railSeg !== undefined) {
        for (let i = 0; i < railSeg.length; i++) {
          const seg = railSeg[i]
          if (seg?.getAttribute('data-mw-lane') === lane && focusNode(seg)) return true
        }
      }
      const sections = root.querySelectorAll?.<HTMLElement>('section[data-mw-lane]')
      if (sections !== undefined) {
        for (let i = 0; i < sections.length; i++) {
          const section = sections[i]
          if (section?.getAttribute('data-mw-lane') === lane) {
            const heading = section.querySelector<HTMLElement>('.mw-lane-head, .mw-lane-label, [tabindex]')
            if (focusNode(heading) || focusNode(section)) return true
          }
        }
      }
    }
  }
  const allControl = root.querySelector?.<HTMLElement>('[data-mw-all]')
  return focusNode(allControl)
}

/**
 * Determine which surface or selection `Escape` should close, in priority order:
 * topmost modal/sheet -> inspector -> active selection -> bulk report.
 */
export function resolveEscapeAction(ctx: EscapeContext): EscapeTarget {
  if (ctx.hasBulkSheet === true) return 'bulk-sheet'
  if (ctx.hasMoveSheet === true) return 'move-sheet'
  if (ctx.hasAttentionSheet === true) return 'attention-sheet'
  if (ctx.hasInspector === true) return 'inspector'
  if (ctx.hasSelection === true) return 'selection'
  if (ctx.hasBulkReport === true) return 'bulk-report'
  return 'none'
}

/**
 * Route keyboard events on a card: roving navigation (`ArrowUp`/`ArrowDown`/
 * `ArrowLeft`/`ArrowRight`/`Home`/`End`), reordering (`Alt+ArrowUp`/`ArrowDown`),
 * selection (`Space`/`Shift+Space`/`Ctrl+A`), `M`, `Enter`, `/`, and `Escape`.
 */
export function handleCardKeyDown(event: BoardKeyInput, ctx: CardKeyContext): BoardKeyAction | undefined {
  if (event.isComposing === true || isTypingTarget(event.target)) return undefined

  const hasMetaOrCtrl = event.ctrlKey || event.metaKey
  if (event.altKey && !hasMetaOrCtrl && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    if (!ctx.movable) return undefined
    return { kind: 'step-card', taskId: ctx.taskId, direction: event.key === 'ArrowUp' ? -1 : 1 }
  }

  if (isSelectAllKey(event)) {
    return { kind: 'select-all-lane', lane: ctx.lane }
  }

  if (isMoveKey(event)) {
    if (!ctx.movable && !ctx.hasSelection) return undefined
    return { kind: 'open-move', taskId: ctx.taskId }
  }

  if (isSearchKey(event)) {
    return { kind: 'focus-search' }
  }

  if (!hasMetaOrCtrl && !event.altKey) {
    if (event.key === ' ' || event.code === 'Space') {
      return event.shiftKey
        ? { kind: 'range-select', taskId: ctx.taskId, lane: ctx.lane }
        : { kind: 'toggle-select', taskId: ctx.taskId, lane: ctx.lane }
    }
    if (!event.shiftKey) {
      if (event.key === 'Enter') {
        return { kind: 'open-details', taskId: ctx.taskId }
      }
      if (event.key === 'Escape') {
        return { kind: 'close-surface' }
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const laneGroup = ctx.groups.find(group => group.lane === ctx.lane)
        if (laneGroup === undefined) return undefined
        const index = laneGroup.cards.findIndex(card => card.taskId === ctx.taskId)
        if (index < 0) return undefined
        const nextIndex = event.key === 'ArrowUp' ? index - 1 : index + 1
        const nextCard = laneGroup.cards[nextIndex]
        return nextCard === undefined ? undefined : { kind: 'focus-card', lane: ctx.lane, taskId: nextCard.taskId }
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const nonEmpty = ctx.groups.filter(group => group.cards.length > 0)
        const laneIndex = nonEmpty.findIndex(group => group.lane === ctx.lane)
        if (laneIndex < 0) return undefined
        const currentIndex = nonEmpty[laneIndex]!.cards.findIndex(card => card.taskId === ctx.taskId)
        const targetLaneIndex = event.key === 'ArrowLeft' ? laneIndex - 1 : laneIndex + 1
        const targetGroup = nonEmpty[targetLaneIndex]
        if (targetGroup === undefined) return undefined
        const targetCardIndex = Math.min(Math.max(0, currentIndex), targetGroup.cards.length - 1)
        const targetCard = targetGroup.cards[targetCardIndex]
        return targetCard === undefined ? undefined : { kind: 'focus-card', lane: targetGroup.lane, taskId: targetCard.taskId }
      }
      if (event.key === 'Home' || event.key === 'End') {
        const laneGroup = ctx.groups.find(group => group.lane === ctx.lane)
        if (laneGroup === undefined || laneGroup.cards.length === 0) return undefined
        const target = event.key === 'Home' ? laneGroup.cards[0] : laneGroup.cards[laneGroup.cards.length - 1]
        return target === undefined ? undefined : { kind: 'focus-card', lane: ctx.lane, taskId: target.taskId }
      }
    }
  }

  if (hasMetaOrCtrl && !event.altKey && !event.shiftKey && (event.key === 'Home' || event.key === 'End')) {
    const nonEmpty = ctx.groups.filter(group => group.cards.length > 0)
    if (nonEmpty.length === 0) return undefined
    if (event.key === 'Home') {
      const firstGroup = nonEmpty[0]!
      const firstCard = firstGroup.cards[0]
      return firstCard === undefined ? undefined : { kind: 'focus-card', lane: firstGroup.lane, taskId: firstCard.taskId }
    }
    const lastGroup = nonEmpty[nonEmpty.length - 1]!
    const lastCard = lastGroup.cards[lastGroup.cards.length - 1]
    return lastCard === undefined ? undefined : { kind: 'focus-card', lane: lastGroup.lane, taskId: lastCard.taskId }
  }

  return undefined
}

/**
 * Route board-level shortcuts (`/` to focus search, `Ctrl/Meta+A` when a lane is
 * active, `Escape` to close open surfaces or clear selection) when focus is on
 * the board panel outside a text input.
 */
export function handleBoardKeyDown(
  event: BoardKeyInput,
  ctx: { readonly activeLane: BoardLane | null; readonly hasSelection: boolean },
): BoardKeyAction | undefined {
  if (event.isComposing === true || isTypingTarget(event.target)) return undefined
  if (isSearchKey(event)) return { kind: 'focus-search' }
  if (isSelectAllKey(event) && ctx.activeLane !== null) {
    return { kind: 'select-all-lane', lane: ctx.activeLane }
  }
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === 'Escape') {
    return { kind: 'close-surface' }
  }
  return undefined
}

/** Linearize one sRGB channel `[0, 255]` per WCAG 2.2 relative luminance spec. */
function linearizeChannel(channel: number): number {
  const c = Math.max(0, Math.min(255, channel)) / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/** WCAG 2.2 relative luminance in `[0, 1]`. */
export function relativeLuminance(color: RgbColor): number {
  const r = linearizeChannel(color.r)
  const g = linearizeChannel(color.g)
  const b = linearizeChannel(color.b)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2.2 contrast ratio in `[1, 21]` between two opaque sRGB colors. */
export function contrastRatio(foreground: RgbColor, background: RgbColor): number {
  const l1 = relativeLuminance(foreground)
  const l2 = relativeLuminance(background)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

/** Alpha-composite `foreground` over an opaque `background`. */
export function compositeOver(foreground: RgbColor & { readonly a?: number }, background: RgbColor): RgbColor {
  const alpha = foreground.a === undefined ? 1 : Math.max(0, Math.min(1, foreground.a))
  return {
    r: foreground.r * alpha + background.r * (1 - alpha),
    g: foreground.g * alpha + background.g * (1 - alpha),
    b: foreground.b * alpha + background.b * (1 - alpha),
  }
}

/** Mix two opaque sRGB colors by `foregroundWeight` in `[0, 1]`. */
export function mixSrgb(foreground: RgbColor, background: RgbColor, foregroundWeight: number): RgbColor {
  const w = Math.max(0, Math.min(1, foregroundWeight))
  return {
    r: foreground.r * w + background.r * (1 - w),
    g: foreground.g * w + background.g * (1 - w),
    b: foreground.b * w + background.b * (1 - w),
  }
}

/** Whether a contrast ratio satisfies WCAG 2.2 AA for the given element role. */
export function meetsWcagAA(ratio: number, kind: 'text' | 'large-text' | 'non-text' | 'focus' = 'text'): boolean {
  if (!Number.isFinite(ratio) || ratio < 1) return false
  const required = kind === 'text' ? WCAG_AA_TEXT_RATIO : WCAG_AA_NON_TEXT_RATIO
  return ratio >= required
}

/**
 * Evaluate WCAG 2.2 AA contrast of a foreground token (optionally translucent)
 * composited over an opaque background token.
 */
export function checkTokenContrast(
  foreground: RgbColor & { readonly a?: number },
  background: RgbColor,
  kind: 'text' | 'large-text' | 'non-text' | 'focus' = 'text',
): {
  readonly ratio: number
  readonly passes: boolean
  readonly required: number
  readonly effectiveForeground: RgbColor
} {
  const effectiveForeground = compositeOver(foreground, background)
  const ratio = contrastRatio(effectiveForeground, background)
  const required = kind === 'text' ? WCAG_AA_TEXT_RATIO : WCAG_AA_NON_TEXT_RATIO
  return {
    ratio,
    passes: ratio >= required,
    required,
    effectiveForeground,
  }
}
