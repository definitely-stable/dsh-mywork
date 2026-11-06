/**
 * The wait-specific guards of the human-yield lifecycle (ADR-034, plan 24 §7.4).
 *
 * `running ⇄ waiting-human` is already in the attempt transition table
 * (`./attempt.ts`), and the transition itself keeps `startedAt` and never stamps
 * `settledAt` for a non-terminal target. What T08 adds here is the pair of
 * decisions the edge needs around it: may this run's boundary be a *yield*, and
 * may this answer *resume* the wait.
 *
 * Both are pure: no clock, no store, no identifier generator. At the moment a
 * run reports its boundary the worker already holds the attempt record, the
 * decision record and the answer the port produced, so whether that answer may
 * suspend the attempt is a function of those values alone.
 *
 * **The binding is the attempt, not the run or the turn** (MASTER D-19). The
 * durable decision carries only the `attemptId` binding; the run/session/turn
 * bindings were deliberately not added to `HumanDecision`. The cost is named in
 * `decision-below-floor`: a decision whose `createdAt` precedes the attempt's
 * own creation cannot be the question this attempt yielded to, so that is the
 * floor the guard can still check after the request-turn binding was dropped.
 * @module
 */

import type {
  AttemptRecord,
  AttemptRunTurnBoundary,
  AttemptWaitRecord,
  EpochMs,
  HumanDecision,
  Revision,
} from '@dsh-mywork/contracts'

/**
 * Why a run's boundary may not suspend its attempt.
 *
 * - `attempt-not-running` — only a `running` attempt may yield; a terminal or
 *   already-suspended one is not this run's to suspend.
 * - `boundary-invalid` — the reported turn boundary is not a usable one: the
 *   turns are not integers with `end > floor`, or the kind is not one a yield
 *   can end on (`completed` or `blocked`; an abort is a stop, never a yield).
 * - `decision-not-pending` — the decision was answered, expired or withdrawn
 *   between the question and the run's end: there is nothing to wait for.
 * - `decision-foreign` — the pending decision is bound to another attempt.
 * - `decision-below-floor` — the decision predates this attempt, so it cannot be
 *   the question this run asked (the D-19 substitute for "asked at/below turn").
 * - `decision-expired` — the decision's own deadline has already passed; the
 *   expiry path owns the attempt then, and a yield would keep it alive.
 */
export type AttemptYieldRefusal =
  | 'attempt-not-running'
  | 'boundary-invalid'
  | 'decision-not-pending'
  | 'decision-foreign'
  | 'decision-below-floor'
  | 'decision-expired'

/** What the yield guard reads. */
export interface AttemptYieldGuardInput {
  /** The attempt the run belongs to, as its row was read. */
  readonly attempt: AttemptRecord
  /** The pending decision the port read back for this attempt. */
  readonly decision: HumanDecision
  /** The turn boundary the run reported. */
  readonly boundary: AttemptRunTurnBoundary
  /** Clock reading of the decision. */
  readonly at: EpochMs
}

/** Whether the boundary reported above the attempt's run is a turn a yield can end on. */
function isYieldTurnBoundary(boundary: AttemptRunTurnBoundary): boolean {
  return Number.isSafeInteger(boundary.turnFloor)
    && Number.isSafeInteger(boundary.endTurn)
    && boundary.endTurn > boundary.turnFloor
    && (boundary.endKind === 'completed' || boundary.endKind === 'blocked')
}

/**
 * Whether an attempt may yield at the boundary a run reported.
 *
 * Guards, in order: the attempt is live and unsettled; the boundary is a real
 * turn end above its floor; the decision is pending, bound to this attempt, not
 * older than the attempt, and its deadline has not passed.
 *
 * "Live" is `running` **or** `leased`: the worker's durable row stays `leased`
 * for the whole of a run (the claim leaves it leased and the settlement is the
 * only state write on the ordinary path), so a guard that demanded `running`
 * would refuse every yield a real worker makes. `running` stays admitted for a
 * composition that marks the phase itself.
 * @param input - the attempt, the decision, the run's boundary, and the clock reading.
 * @returns `undefined` when the yield is admissible, or the reason it is not.
 */
export function attemptYieldRefusal(input: AttemptYieldGuardInput): AttemptYieldRefusal | undefined {
  const { attempt, decision, boundary, at } = input
  const live = attempt.state === 'running' || attempt.state === 'leased'
  if (!live || attempt.settledAt !== undefined) return 'attempt-not-running'
  if (!isYieldTurnBoundary(boundary)) return 'boundary-invalid'
  if (decision.state !== 'pending') return 'decision-not-pending'
  if (decision.bindings.attemptId !== attempt.id) return 'decision-foreign'
  // The degraded floor of D-19: without the request-turn binding, the strongest
  // durable statement left is that the question cannot predate the attempt.
  if (decision.createdAt < attempt.createdAt) return 'decision-below-floor'
  if (decision.deadlineAt <= at) return 'decision-expired'
  return undefined
}

/**
 * Why a waiting attempt may not resume on an answer.
 *
 * - `attempt-not-waiting` — the attempt is not `waiting-human`; the delivery
 *   path, not this one, decides what a running attempt does with an answer.
 * - `wait-closed` — the wait record is not `open` (already resumed, timed out or
 *   withdrawn): an answer never reopens a closed wait.
 * - `decision-not-answered` — the decision has no recorded answer yet.
 * - `decision-moved` — the decision is answered, but not at the revision the
 *   delivery recorded; the caller is carrying a stale verdict.
 * - `wrong-decision` — the open wait belongs to a different decision, or the
 *   decision is bound to a different attempt.
 */
export type AttemptResumeRefusal =
  | 'attempt-not-waiting'
  | 'wait-closed'
  | 'decision-not-answered'
  | 'decision-moved'
  | 'wrong-decision'

/** What the resume guard reads. */
export interface AttemptResumeGuardInput {
  /** The attempt the answer continues, as its row was read. */
  readonly attempt: AttemptRecord
  /** The durable wait the attempt is suspended under. */
  readonly wait: AttemptWaitRecord
  /** The answered decision. */
  readonly decision: HumanDecision
  /** Decision revision the delivery recorded. */
  readonly decisionRevision: Revision
}

/**
 * Whether a waiting attempt may resume on this answer.
 *
 * Requires the attempt to be `waiting-human`, the wait to be `open`, the decision
 * to be `answered` at the revision the delivery recorded, and the wait and the
 * decision to name each other and this attempt.
 * @param input - the attempt, its wait, the decision, and the recorded revision.
 * @returns `undefined` when the resume is admissible, or the reason it is not.
 */
export function attemptResumeRefusal(input: AttemptResumeGuardInput): AttemptResumeRefusal | undefined {
  const { attempt, wait, decision, decisionRevision } = input
  if (attempt.state !== 'waiting-human' || attempt.settledAt !== undefined) return 'attempt-not-waiting'
  if (wait.state !== 'open') return 'wait-closed'
  if (decision.state !== 'answered') return 'decision-not-answered'
  if (decision.revision !== decisionRevision) return 'decision-moved'
  if (wait.decisionId !== decision.decisionId) return 'wrong-decision'
  if (decision.bindings.attemptId !== attempt.id) return 'wrong-decision'
  return undefined
}
