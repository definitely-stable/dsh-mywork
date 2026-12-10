/**
 * What a drop on the board would mean, decided from the server's own `moves`
 * (B-34, B-35).
 *
 * The UI never re-derives the state machine: the snapshot carries, per state,
 * the states a card may be moved to, and the zone each renders in. Everything
 * here is a pure function of the card, the snapshot and the place the pointer
 * (or the keyboard) is at, so the highlighting the person sees and the intent
 * the server receives come from one answer. The server still decides: a
 * highlighted target can be refused (the board moved meanwhile), and the
 * refusal is shown — but a target the server would never accept is never
 * highlighted.
 *
 * Imports are type-only: the bundle carries no contract table.
 * @module
 */

import type { BoardCard, BoardMoves, BoardSnapshot, DropIntent, RezoneTarget } from '@dsh-mywork/contracts'
import { laneOfState, type BoardLane } from './lanes.ts'

/** Why a target refuses the card, in words the dictionary has (`drop.<reason>`). */
export type DropRefusal =
  /** The board cannot write: no store or no task graph behind it. */
  | 'read-only'
  /** `ready → in progress` is starting work, which is admission, not a drag. */
  | 'admission'
  /** The card's state is moved by its run, its review or its attention trigger. */
  | 'locked'
  /** The card is finished (done, cancelled or replaced): nothing moves it any more. */
  | 'final'
  /** The state machine has no such edge from the card's state. */
  | 'illegal'

/** What dropping a card on a target would do. */
export type DropVerdict =
  /** Stay in the zone, at a new position. */
  | { readonly kind: 'reorder' }
  /** Change state; more than one candidate means the person picks. */
  | { readonly kind: 'rezone'; readonly states: readonly RezoneTarget[] }
  /** Not a legal target. */
  | { readonly kind: 'refused'; readonly reason: DropRefusal }

/**
 * The states a card may be moved to, in the server's order.
 * @param card - the card.
 * @param moves - the snapshot's moves, if the board can write.
 */
export function moveTargets(card: BoardCard, moves: BoardMoves | undefined): readonly RezoneTarget[] {
  return moves?.rezoneTargets[card.exactState] ?? []
}

/**
 * Alias of {@link moveTargets} for callers asking for a card's legal drop
 * targets from the server's `moves` table.
 * @param card - the card.
 * @param moves - the snapshot's moves, if the board can write.
 */
export const legalDropTargets = moveTargets

/**
 * Whether a card is finished: its lane is `done` or `closed`, where every state
 * is terminal. Said apart from `locked`, because "its run moves it" would be
 * false for a card nothing moves any more.
 * @param card - the card.
 */
export function isFinal(card: Pick<BoardCard, 'exactState'>): boolean {
  const lane = laneOfState(card.exactState)
  return lane === 'done' || lane === 'closed'
}

/** The refusal for a target that offers the card nothing. */
function refusalFor(card: BoardCard, lane: BoardLane, moves: BoardMoves): DropVerdict {
  if (moveTargets(card, moves).length === 0) return { kind: 'refused', reason: isFinal(card) ? 'final' : 'locked' }
  if (card.exactState === 'ready' && lane === 'active') return { kind: 'refused', reason: 'admission' }
  return { kind: 'refused', reason: 'illegal' }
}

/**
 * Dropping on a lane (its empty space, or the keyboard's "move to lane").
 * The card's own lane is a reorder to the end of its own zone.
 * @param card - the dragged card.
 * @param lane - the lane under the pointer.
 * @param moves - the snapshot's moves.
 */
export function laneVerdict(card: BoardCard, lane: BoardLane, moves: BoardMoves | undefined): DropVerdict {
  if (moves === undefined) return { kind: 'refused', reason: 'read-only' }
  if (lane === laneOfState(card.exactState)) return { kind: 'reorder' }
  const states = moveTargets(card, moves).filter(state => laneOfState(state) === lane)
  return states.length > 0 ? { kind: 'rezone', states } : refusalFor(card, lane, moves)
}

/**
 * Dropping on another card: the card lands before it, in that card's zone. A
 * lane can draw two zones (the queue lane draws backlog and blocked), so the
 * card under the pointer — not the lane — names the zone.
 * @param card - the dragged card.
 * @param target - the card under the pointer.
 * @param moves - the snapshot's moves.
 */
export function cardVerdict(card: BoardCard, target: BoardCard, moves: BoardMoves | undefined): DropVerdict {
  if (moves === undefined) return { kind: 'refused', reason: 'read-only' }
  if (target.zone === card.zone) return { kind: 'reorder' }
  const states = moveTargets(card, moves).filter(state => moves.targetZones[state] === target.zone)
  return states.length > 0 ? { kind: 'rezone', states } : refusalFor(card, laneOfState(target.exactState), moves)
}

/**
 * The lanes a dragged card may be dropped on: its own and its targets'.
 * @param card - the dragged card.
 * @param moves - the snapshot's moves.
 */
export function legalLanes(card: BoardCard, moves: BoardMoves | undefined): ReadonlySet<BoardLane> {
  if (moves === undefined) return new Set()
  return new Set([laneOfState(card.exactState), ...moveTargets(card, moves).map(laneOfState)])
}

/** Where a card lands, named by its neighbours. */
export interface DropPoint {
  /** The card it lands before. */
  readonly beforeTaskId?: string
  /** The card it lands after. */
  readonly afterTaskId?: string
}

/**
 * The drop point one step up (`-1`) or down (`1`) inside the card's own zone,
 * or `undefined` at the edge. Cards of the other zone a lane draws are skipped:
 * a reorder never leaves the zone.
 * @param laneCards - the lane's cards, in board order.
 * @param card - the card to move.
 * @param direction - `-1` up, `1` down.
 */
export function stepPoint(laneCards: readonly BoardCard[], card: BoardCard, direction: -1 | 1): DropPoint | undefined {
  const zone = laneCards.filter(other => other.zone === card.zone)
  const at = zone.findIndex(other => other.taskId === card.taskId)
  if (at < 0) return undefined
  if (direction === -1) {
    const above = zone[at - 1]
    if (above === undefined) return undefined
    const twoAbove = zone[at - 2]
    return { beforeTaskId: above.taskId, ...(twoAbove === undefined ? {} : { afterTaskId: twoAbove.taskId }) }
  }
  const below = zone[at + 1]
  if (below === undefined) return undefined
  const twoBelow = zone[at + 2]
  return { afterTaskId: below.taskId, ...(twoBelow === undefined ? {} : { beforeTaskId: twoBelow.taskId }) }
}

/**
 * Where in a lane a dragged card would land: the gap before the card at
 * `index` of the lane's cards **without** the dragged one (`index` past the end
 * is the end of the lane). A gap, not a card: the pointer is between two cards
 * at least as often as on one, and "before this card" alone cannot say "after
 * the last one".
 */
export interface LaneSlot {
  /** Lane the gap is in. */
  readonly lane: BoardLane
  /** Gap index among the lane's cards other than the dragged one. */
  readonly index: number
}

/**
 * The cards of a lane in board order — zones in the snapshot's order, then each
 * zone's own order — exactly as the lane renders them.
 * @param snapshot - the snapshot.
 * @param lane - the lane.
 */
export function laneCardsOf(snapshot: BoardSnapshot, lane: BoardLane): readonly BoardCard[] {
  return snapshot.zones.flatMap(zone => zone.cards).filter(card => laneOfState(card.exactState) === lane)
}

/**
 * The gap a pointer at `y` is over: the number of cards whose vertical middle
 * is above it. Halves, not edges: over the lower half of a card is after it.
 * @param middles - vertical middles of the lane's cards other than the dragged one, top to bottom.
 * @param y - the pointer's vertical position, in the same coordinates.
 */
export function gapAt(middles: readonly number[], y: number): number {
  let index = 0
  while (index < middles.length && (middles[index] ?? Number.POSITIVE_INFINITY) < y) index += 1
  return index
}

/**
 * The drop point inside `zone` for a gap of a lane. A lane can draw two zones,
 * and the server places a card among the cards of its **target** zone, so the
 * neighbours are the nearest cards of that zone around the gap.
 * @param laneCards - the lane's cards, in board order (the moving card included or not).
 * @param index - the gap among the lane's cards other than the moving one.
 * @param zone - the zone the card lands in.
 * @param movingTaskId - the card being moved.
 */
export function pointInZone(laneCards: readonly BoardCard[], index: number, zone: string, movingTaskId: string): DropPoint {
  const others = laneCards.filter(card => card.taskId !== movingTaskId)
  const before = others.slice(Math.max(0, index)).find(card => card.zone === zone)
  const after = others.slice(0, Math.max(0, index)).reverse().find(card => card.zone === zone)
  return {
    ...(before === undefined ? {} : { beforeTaskId: before.taskId }),
    ...(after === undefined ? {} : { afterTaskId: after.taskId }),
  }
}

/**
 * Whether a reorder to `point` leaves the card exactly where it is: letting it
 * go in its own gap, or just below itself. Such a drop is no move — it is not
 * sent and not announced.
 * @param laneCards - the lane's cards, in board order.
 * @param card - the moving card.
 * @param point - where it would land.
 */
export function isSamePlace(laneCards: readonly BoardCard[], card: BoardCard, point: DropPoint): boolean {
  const zone = laneCards.filter(other => other.zone === card.zone)
  const at = zone.findIndex(other => other.taskId === card.taskId)
  if (at < 0) return false
  return point.beforeTaskId === zone[at + 1]?.taskId && point.afterTaskId === zone[at - 1]?.taskId
}

/** What the person chose, on top of the card and the snapshot. */
export interface MoveChoice extends DropPoint {
  /** Target state; absent for a reorder. */
  readonly toState?: RezoneTarget
  /** Reason, for the targets that need one. */
  readonly reason?: string
}

/**
 * The revision of the zone a card is in, as a snapshot shows it: what a gesture
 * on that snapshot observed.
 * @param snapshot - the snapshot.
 * @param card - the card.
 */
export function zoneRevision(snapshot: BoardSnapshot, card: BoardCard): number {
  return snapshot.zones.find(zone => zone.zone === card.zone)?.columnRevision ?? card.columnRevision
}

/**
 * The intent the server receives. `expectedColumnRevision` is the revision the
 * person's gesture observed: the snapshot's at the drop for a direct move, the
 * one captured when the sheet opened for a move that waited for a choice or a
 * reason — so a board that moved meanwhile is refused as stale instead of being
 * moved against a picture nobody saw.
 * @param snapshot - the snapshot the intent is built from.
 * @param card - the moved card, as that snapshot shows it.
 * @param choice - target state, position and reason.
 * @param operationId - the gesture's idempotency key.
 * @param observed - the zone revision the gesture saw; default: the snapshot's.
 */
export function intentFor(
  snapshot: BoardSnapshot,
  card: BoardCard,
  choice: MoveChoice,
  operationId: string,
  observed?: number,
): DropIntent {
  const revision = observed ?? zoneRevision(snapshot, card)
  const toZone = choice.toState === undefined ? card.zone : (snapshot.moves?.targetZones[choice.toState] ?? card.zone)
  return {
    operationId,
    viewId: snapshot.viewId,
    taskId: card.taskId,
    fromZone: card.zone,
    toZone,
    ...(choice.toState === undefined ? {} : { toState: choice.toState }),
    ...(choice.beforeTaskId === undefined ? {} : { beforeTaskId: choice.beforeTaskId }),
    ...(choice.afterTaskId === undefined ? {} : { afterTaskId: choice.afterTaskId }),
    expectedColumnRevision: revision,
    ...(choice.reason === undefined || choice.reason.trim() === '' ? {} : { reason: choice.reason.trim() }),
  }
}

/**
 * Whether a target needs a reason before it is sent.
 * @param moves - the snapshot's moves.
 * @param state - the target.
 */
export function needsReason(moves: BoardMoves | undefined, state: RezoneTarget): boolean {
  return moves?.reasonRequired.includes(state) === true
}
