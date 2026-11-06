/**
 * The stop-confirmation predicate (`task.stop-and-cancel`, plan 24 §T08, B-37).
 *
 * A stop is a **claim about an observation**, not a request: the owner must say
 * that the run holds no work, and that answer must be readable as a durable turn
 * end above the floor the run started with. This module is that decision, pure:
 * no clock, no store, no id — the port reads the owner's status, stamps
 * `observedAt`, and asks here. `undefined` means "not confirmed", and a stop
 * nobody observed must never release capacity (plan 24 `:407`).
 *
 * The predicate deliberately admits any closed turn-end kind above the floor,
 * including `aborted`: whether the turn was cancelled or completed is the
 * caller's branch (`endKind`), not the confirmation's business. What it refuses
 * is every observation that cannot prove the run stopped: still running, no
 * floor, no end, an end at or below the floor, or an ambiguous end (more than one
 * turn above the floor, so the end cannot be told to be this run's).
 * @module
 */

import {
  isAgentTurnEndKind,
  type AgentTurnEndKind,
  type AttemptRunStopConfirmation,
  type EpochMs,
} from '@dsh-mywork/contracts'

/**
 * What the owner said about one run at one clock reading.
 *
 * This is the port's own observation shape, not the runtime's: it merges the
 * durable status with the handle's `turnFloor`, because the confirmation needs
 * both and the status contract carries only the first.
 */
export interface RunStopObservation {
  /** True while the owner still reports the session as running. */
  readonly running: boolean
  /** Highest turn the session had recorded before the run's prompt. */
  readonly turnFloor?: number
  /** The end of the run's turn, reported only when the owner says it is not running. */
  readonly lastTurnEnd?: {
    readonly turn: number
    readonly kind: AgentTurnEndKind
    readonly detail?: string
  }
  /** Present when more than one turn was opened above the floor: the end is not this run's. */
  readonly turnEndAmbiguous?: true
  /** Clock reading of the observation; carried into the confirmation. */
  readonly observedAt: EpochMs
}

/** Whether a value is a non-negative integer. */
function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Decide whether an owner's answer confirms that this run holds no work.
 *
 * `confirmed` requires all of: the owner reports not running (the adapter's
 * `running` already includes pending inbox input, so a queued prompt is not
 * "stopped"), a readable turn floor, and exactly one unambiguous turn end above
 * it. Every other observation — still running, an unreadable end, a floor the
 * end does not clear, an ambiguous end — is `undefined`: a stop nobody observed
 * must never free a slot or cancel a task (plan 24 `:407`).
 * @param observed - the owner's answer, with the clock reading it was taken at.
 * @returns the boundary that proves the run stopped, or `undefined`.
 */
export function confirmRunStop(observed: RunStopObservation): AttemptRunStopConfirmation | undefined {
  if (typeof observed !== 'object' || observed === null) return undefined
  if (observed.running !== false) return undefined
  if (!counter(observed.turnFloor) || !counter(observed.observedAt)) return undefined
  if (observed.turnEndAmbiguous === true) return undefined
  const end = observed.lastTurnEnd
  if (typeof end !== 'object' || end === null) return undefined
  if (!counter(end.turn) || end.turn <= observed.turnFloor) return undefined
  if (!isAgentTurnEndKind(end.kind)) return undefined
  return Object.freeze({
    turnFloor: observed.turnFloor,
    endTurn: end.turn,
    endKind: end.kind,
    ...(typeof end.detail === 'string' ? { detail: end.detail } : {}),
    observedAt: observed.observedAt,
  })
}
