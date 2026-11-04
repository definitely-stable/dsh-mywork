/**
 * Six visible lanes and the retained closed-history mapping (D02 = C,
 * ADR-030, B-04).
 *
 * The contract keeps nine zones (`packages/contracts/src/board.ts`); the UI
 * groups task states into six visible lanes. Cancelled and superseded tasks
 * retain their `closed` mapping for commands but are not shown on this board.
 * The translation is a pure function of the **exact state**, not of the zone,
 * because exactly one zone splits: `blocked` holds both `blocked` (a task
 * waiting on something — it is still queued work) and `needs-attention` (a task
 * that needs a human — it is an exception). ADR-030 §3 puts `needs-attention`
 * in `error`; that is the rule here.
 *
 * Two dictionaries is the price of the hybrid (ADR-030 risk): a zone is what
 * the server places and revises, a lane is what the person sees.
 * @module
 */

import type { BoardZone, TaskState } from '@dsh-mywork/contracts'

/** A semantic lane, in flow order. */
export type BoardLane = 'queue' | 'ready' | 'active' | 'review' | 'error' | 'done' | 'closed'

/** Visible lanes in reading order; closed history stays outside the board. */
export const BOARD_LANES: readonly BoardLane[] = Object.freeze([
  'queue',
  'ready',
  'active',
  'review',
  'error',
  'done',
])

/**
 * The lane each task state renders in. Total over the sixteen states; the
 * compiler refuses a missing entry.
 */
export const LANE_BY_STATE: Readonly<Record<TaskState, BoardLane>> = Object.freeze({
  draft: 'queue',
  planned: 'queue',
  blocked: 'queue',
  ready: 'ready',
  assigned: 'active',
  executing: 'active',
  'awaiting-review': 'review',
  reviewing: 'review',
  approved: 'review',
  integrating: 'review',
  'changes-requested': 'error',
  failed: 'error',
  'needs-attention': 'error',
  done: 'done',
  cancelled: 'closed',
  superseded: 'closed',
})

/**
 * The lane a state renders in.
 * @param state - the task's exact state.
 */
export function laneOfState(state: TaskState): BoardLane {
  return LANE_BY_STATE[state]
}

/**
 * Zones a lane draws its cards from. Derived from {@link LANE_BY_STATE} and the
 * contract's zone table, so the two dictionaries cannot drift: a lane covers a
 * zone exactly when one of its states renders there.
 * @param lane - the lane.
 * @param zoneOf - the contract's state → zone table.
 */
export function zonesOfLane(lane: BoardLane, zoneOf: Readonly<Record<TaskState, BoardZone>>): readonly BoardZone[] {
  const zones = new Set<BoardZone>()
  for (const state of Object.keys(LANE_BY_STATE) as TaskState[]) {
    if (LANE_BY_STATE[state] === lane) zones.add(zoneOf[state])
  }
  return Object.freeze([...zones])
}

/**
 * The semantic tone each lane takes from the host palette. Names, not colours:
 * the stylesheet resolves a tone to a `--dsw-alias-state-*` token, so the
 * bundle carries no colour literal (B-29).
 */
export type LaneTone = 'idle' | 'info' | 'accent' | 'warn' | 'danger' | 'success' | 'muted'

/** Tone of each lane. */
export const LANE_TONES: Readonly<Record<BoardLane, LaneTone>> = Object.freeze({
  queue: 'idle',
  ready: 'info',
  active: 'accent',
  review: 'warn',
  error: 'danger',
  done: 'success',
  closed: 'muted',
})

/**
 * Lanes that are part of the forward flow, as opposed to its exits. The flow
 * rail draws them as one continuous track and the exits beside it.
 */
export const FLOW_LANES: readonly BoardLane[] = Object.freeze(['queue', 'ready', 'active', 'review', 'done'])

/** Lanes that leave the flow. */
export const EXIT_LANES: readonly BoardLane[] = Object.freeze(['error'])
