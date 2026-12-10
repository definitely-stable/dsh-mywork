/**
 * Pure multiselect state and batch-move intent builder (T12, B-34).
 *
 * Selection stays transient (never persisted into the slot store) and bounded
 * by {@link BOARD_MOVE_BATCH_MAX}, matching the server's batch route limit.
 * Legal bulk targets are the exact intersection of {@link legalDropTargets}
 * across all selected cards — the UI never re-implements the state machine.
 *
 * Imports from `@dsh-mywork/contracts` are type-only: the client bundle
 * carries no contract table.
 * @module
 */

import type {
  BoardCard,
  BoardMoves,
  BoardSnapshot,
  BoardZone,
  DropIntent,
  RezoneTarget,
} from '@dsh-mywork/contracts'
import { laneOfState, type BoardLane } from './lanes.ts'
import { intentFor, legalDropTargets, zoneRevision } from './moves.ts'

/**
 * Most moves one batch request may carry (`packages/contracts/src/api.ts`).
 * Mirrored here as a pure constant because client modules keep contract
 * imports type-only.
 */
export const BOARD_MOVE_BATCH_MAX = 20

/**
 * Maximum length of a batch `operationId`, leaving room for the longest
 * `:<index>` suffix (`API_OPERATION_ID_MAX_LENGTH - 3` in `web-routes.ts`).
 */
export const BATCH_OPERATION_ID_MAX_LENGTH = 125

/** Transient multiselect state on the board. */
export interface SelectionState {
  /** Selected task ids, unique and bounded by {@link BOARD_MOVE_BATCH_MAX}. */
  readonly selectedIds: readonly string[]
  /** Anchor card id for `Shift+Space` range selection within a lane, or `null`. */
  readonly anchorId: string | null
  /** Explicit lane scope of the selection, or `null` when empty or spanning multiple lanes. */
  readonly scopeLane: BoardLane | null
}

/** Empty selection singleton. */
export const EMPTY_SELECTION: SelectionState = Object.freeze({
  selectedIds: Object.freeze([]),
  anchorId: null,
  scopeLane: null,
})

/** Result of selecting all cards in a lane. */
export interface SelectAllResult {
  readonly state: SelectionState
  /** True when the lane holds more cards than `max` and the selection was sliced. */
  readonly truncated: boolean
  /** Total cards present in the lane before capping. */
  readonly totalInLane: number
}

/**
 * Whether adding another card would exceed `max` (`BOARD_MOVE_BATCH_MAX`).
 * @param state - current selection state.
 * @param max - batch cap; defaults to {@link BOARD_MOVE_BATCH_MAX}.
 */
export function isSelectionAtLimit(state: SelectionState, max: number = BOARD_MOVE_BATCH_MAX): boolean {
  return state.selectedIds.length >= Math.max(0, max)
}

/**
 * Toggle a single card in or out of the selection (keyboard `Space` or
 * single-pointer checkbox). Refuses to add past `max`.
 * @param state - current selection.
 * @param taskId - card id to toggle.
 * @param lane - lane the card currently renders in.
 * @param max - maximum selection size; defaults to {@link BOARD_MOVE_BATCH_MAX}.
 */
export function toggleSelect(
  state: SelectionState,
  taskId: string,
  lane: BoardLane,
  max: number = BOARD_MOVE_BATCH_MAX,
): SelectionState {
  if (state.selectedIds.includes(taskId)) {
    const remaining = state.selectedIds.filter(id => id !== taskId)
    if (remaining.length === 0) return EMPTY_SELECTION
    const anchorId = state.anchorId === taskId ? (remaining[remaining.length - 1] ?? null) : state.anchorId
    return Object.freeze({
      selectedIds: Object.freeze(remaining),
      anchorId,
      scopeLane: state.scopeLane,
    })
  }
  const cap = Math.max(0, max)
  if (state.selectedIds.length >= cap) return state
  const scopeLane: BoardLane | null = state.selectedIds.length === 0
    ? lane
    : state.scopeLane === lane
      ? lane
      : null
  return Object.freeze({
    selectedIds: Object.freeze([...state.selectedIds, taskId]),
    anchorId: taskId,
    scopeLane,
  })
}

/**
 * Range-select cards within `laneCards` between the current anchor and
 * `toTaskId` (`Shift+Space`). If no valid anchor exists in `laneCards`, selects
 * `toTaskId` alone and anchors on it. Capped at `max`.
 * @param state - current selection.
 * @param laneCards - visible cards of `lane` in board order.
 * @param toTaskId - target card id at the end of the range.
 * @param lane - lane scope of the range gesture.
 * @param max - maximum selection size; defaults to {@link BOARD_MOVE_BATCH_MAX}.
 */
export function rangeSelect(
  state: SelectionState,
  laneCards: readonly BoardCard[],
  toTaskId: string,
  lane: BoardLane,
  max: number = BOARD_MOVE_BATCH_MAX,
): SelectionState {
  const toIndex = laneCards.findIndex(card => card.taskId === toTaskId)
  if (toIndex < 0) return state
  const cap = Math.max(0, max)
  if (cap === 0) return EMPTY_SELECTION

  const anchorIndex = state.anchorId === null
    ? -1
    : laneCards.findIndex(card => card.taskId === state.anchorId)

  if (anchorIndex < 0) {
    return Object.freeze({
      selectedIds: Object.freeze([toTaskId]),
      anchorId: toTaskId,
      scopeLane: lane,
    })
  }

  // Walk from anchor towards target so capping preserves the anchor end of the range.
  const step = anchorIndex <= toIndex ? 1 : -1
  const rangeIndices: number[] = []
  for (let i = anchorIndex; ; i += step) {
    rangeIndices.push(i)
    if (i === toIndex) break
  }

  const sameLaneExisting = state.scopeLane === lane
    ? state.selectedIds.filter(id => laneCards.some(card => card.taskId === id))
    : []
  const merged = new Set<string>(sameLaneExisting)
  for (const idx of rangeIndices) {
    if (merged.size >= cap) break
    const card = laneCards[idx]
    if (card !== undefined) merged.add(card.taskId)
  }

  // Present selectedIds in lane order for deterministic batch execution.
  const ordered = laneCards.filter(card => merged.has(card.taskId)).map(card => card.taskId)
  return Object.freeze({
    selectedIds: Object.freeze(ordered),
    anchorId: state.anchorId,
    scopeLane: lane,
  })
}

/**
 * Select all visible cards in `laneCards` (`Ctrl+A`), capped cleanly at `max`
 * so the selection never exceeds the server batch limit.
 * @param laneCards - visible cards of `lane` in board order.
 * @param lane - explicit lane scope.
 * @param max - maximum selection size; defaults to {@link BOARD_MOVE_BATCH_MAX}.
 */
export function selectAllInLane(
  laneCards: readonly BoardCard[],
  lane: BoardLane,
  max: number = BOARD_MOVE_BATCH_MAX,
): SelectAllResult {
  const seen = new Set<string>()
  const unique: BoardCard[] = []
  for (const card of laneCards) {
    if (!seen.has(card.taskId)) {
      seen.add(card.taskId)
      unique.push(card)
    }
  }
  const totalInLane = unique.length
  if (totalInLane === 0) {
    return Object.freeze({ state: EMPTY_SELECTION, truncated: false, totalInLane: 0 })
  }
  const cap = Math.max(0, max)
  const capped = unique.slice(0, cap)
  const selectedIds = Object.freeze(capped.map(card => card.taskId))
  return Object.freeze({
    state: Object.freeze({
      selectedIds,
      anchorId: selectedIds[0] ?? null,
      scopeLane: lane,
    }),
    truncated: totalInLane > capped.length,
    totalInLane,
  })
}

/**
 * Clear all selected cards (`Esc` or explicit clear action).
 */
export function clearSelection(): SelectionState {
  return EMPTY_SELECTION
}

/**
 * Reconcile selection against the latest board snapshot: drops cards that left
 * the snapshot or moved into `closed` history, and recomputes `scopeLane`.
 * @param state - current selection.
 * @param snapshot - latest board snapshot.
 */
export function reconcileSelection(
  state: SelectionState,
  snapshot: BoardSnapshot | undefined,
): SelectionState {
  if (state.selectedIds.length === 0) {
    return state.anchorId === null && state.scopeLane === null ? state : EMPTY_SELECTION
  }
  if (snapshot === undefined) return state

  const visible = new Map<string, BoardCard>()
  for (const zone of snapshot.zones) {
    for (const card of zone.cards) {
      if (laneOfState(card.exactState) !== 'closed') {
        visible.set(card.taskId, card)
      }
    }
  }

  const kept = state.selectedIds.filter(id => visible.has(id))
  if (kept.length === 0) return EMPTY_SELECTION

  const keptSet = new Set(kept)
  const lanes = new Set<BoardLane>()
  for (const id of kept) {
    const card = visible.get(id)
    if (card !== undefined) lanes.add(laneOfState(card.exactState))
  }
  const scopeLane: BoardLane | null = lanes.size === 1 ? ([...lanes][0] ?? null) : null
  const anchorId = state.anchorId !== null && keptSet.has(state.anchorId)
    ? state.anchorId
    : (kept[kept.length - 1] ?? null)

  if (
    kept.length === state.selectedIds.length
    && anchorId === state.anchorId
    && scopeLane === state.scopeLane
  ) {
    return state
  }

  return Object.freeze({
    selectedIds: Object.freeze(kept),
    anchorId,
    scopeLane,
  })
}

/**
 * Resolve selected `BoardCard` records from `snapshot` in selection order.
 * @param snapshot - latest board snapshot.
 * @param state - current selection.
 */
export function selectedCardsOf(
  snapshot: BoardSnapshot | undefined,
  state: SelectionState,
): readonly BoardCard[] {
  if (snapshot === undefined || state.selectedIds.length === 0) return Object.freeze([])
  const byId = new Map<string, BoardCard>()
  for (const zone of snapshot.zones) {
    for (const card of zone.cards) {
      if (laneOfState(card.exactState) !== 'closed') {
        byId.set(card.taskId, card)
      }
    }
  }
  const cards: BoardCard[] = []
  for (const id of state.selectedIds) {
    const card = byId.get(id)
    if (card !== undefined) cards.push(card)
  }
  return Object.freeze(cards)
}

/**
 * Capture each source zone's observed `columnRevision` for a set of cards.
 * @param snapshot - snapshot observed when opening the bulk move sheet.
 * @param cards - selected cards.
 */
export function observedZonesOf(
  snapshot: BoardSnapshot,
  cards: readonly BoardCard[],
): ReadonlyMap<BoardZone, number> {
  const observed = new Map<BoardZone, number>()
  for (const card of cards) {
    if (!observed.has(card.zone)) {
      observed.set(card.zone, zoneRevision(snapshot, card))
    }
  }
  return observed
}

/**
 * Exact intersection of {@link legalDropTargets} across all `cards`, preserving
 * the server's target order. Returns empty on read-only boards or empty selection.
 * @param cards - selected cards.
 * @param moves - snapshot's `moves` table, if writable.
 */
export function bulkLegalTargets(
  cards: readonly BoardCard[],
  moves: BoardMoves | undefined,
): readonly RezoneTarget[] {
  if (moves === undefined || cards.length === 0) return Object.freeze([])
  const [first, ...rest] = cards
  if (first === undefined) return Object.freeze([])
  let allowed: readonly RezoneTarget[] = legalDropTargets(first, moves)
  if (allowed.length === 0) return Object.freeze([])
  for (const card of rest) {
    const targets = new Set(legalDropTargets(card, moves))
    allowed = allowed.filter(target => targets.has(target))
    if (allowed.length === 0) return Object.freeze([])
  }
  return Object.freeze([...allowed])
}

/**
 * Build the batch of {@link DropIntent}s for a bulk move, keyed
 * `${batchOperationId}:${index}` and landing at the end of `toZone`.
 * Slices cleanly at {@link BOARD_MOVE_BATCH_MAX}.
 * @param snapshot - snapshot the batch was decided against.
 * @param cards - participant cards in deterministic order.
 * @param choice - target state and optional reason.
 * @param batchOperationId - shared request idempotency key.
 * @param observedByZone - zone revisions captured when the bulk sheet opened.
 */
export function bulkIntentsFor(
  snapshot: BoardSnapshot,
  cards: readonly BoardCard[],
  choice: { readonly toState: RezoneTarget; readonly reason?: string },
  batchOperationId: string,
  observedByZone?: ReadonlyMap<BoardZone, number>,
): readonly DropIntent[] {
  const capped = cards.slice(0, BOARD_MOVE_BATCH_MAX)
  const intents: DropIntent[] = capped.map((card, index) =>
    intentFor(
      snapshot,
      card,
      {
        toState: choice.toState,
        ...(choice.reason === undefined ? {} : { reason: choice.reason }),
      },
      `${batchOperationId}:${String(index)}`,
      observedByZone?.get(card.zone),
    ),
  )
  return Object.freeze(intents)
}
