/**
 * Decision-delivery contracts (T08-D; plan 24 §T08 `:412`).
 *
 * An answered `HumanDecision` owes its waiting session exactly one continuation
 * prompt. These types are the record of that debt: the state machine the
 * delivery pass drives, and the read model every surface consumes.
 *
 * Three facts about the shape are deliberate:
 *
 * - **An acknowledgement is not a completion.** `accepted` and `queued` are the
 *   Host admitting the message; only a turn end observed above the floor
 *   recorded before the admission makes a delivery `delivered` (plan 24 `:412`).
 * - **`pending` is never re-entered.** A reclaimed claim is an internal column
 *   change of the delivery row, not a state change — so a row that reads
 *   `pending` always means "the Host may not have been asked yet", and
 *   reconciling the Host identity before any retry is what tells the two cases
 *   apart. That is why the vocabulary keeps a separate `unknown`.
 * - **Only `delivered` is a success.** `unknown` and `failed` are terminal
 *   outcomes that require a person; neither is retried blindly.
 *
 * The two derivations of this record — the delivery key and the Host identity a
 * delivery is admitted under — live in the controller
 * (`packages/controller/src/decision-delivery-ids.ts`): this package carries no
 * dependency but its own modules, and `node:crypto` is forbidden here
 * (`tests/boundaries.test.mjs`).
 * @module
 */

import type { AttemptId, ControllerEpoch, EpochMs, Revision, TaskId, WorkspaceId } from './ids.ts'

/**
 * Delivery state of one answered HumanDecision.
 *
 * The first two are the Host's acknowledgement and are what a delivery may claim
 * without watching the turn; `delivered` is *observed consumption*, never "the
 * work is done" (plan 24 §T08, `:412`).
 */
export type DecisionDeliveryState =
  /** Written by the answer transaction; no Host call has been made. */
  | 'pending'
  /** Admitted into an open turn: `prompt(mode:'steer')` answered `accepted:true`. */
  | 'accepted'
  /** Admitted as the next turn: `prompt(mode:'queue')` answered `accepted:true`. */
  | 'queued'
  /** A turn started after the admission and ended: the answer was consumed. */
  | 'delivered'
  /** The Host may or may not hold it; no resend without an operator. */
  | 'unknown'
  /** Definitely not admitted, with a typed reason. */
  | 'failed'

/** Every state, in lifecycle order. */
export const DECISION_DELIVERY_STATES: readonly DecisionDeliveryState[] = Object.freeze([
  'pending',
  'accepted',
  'queued',
  'delivered',
  'unknown',
  'failed',
])

/** States a delivery never leaves. `delivered` is the only success. */
export const DECISION_DELIVERY_TERMINAL_STATES: readonly DecisionDeliveryState[] = Object.freeze([
  'delivered',
  'unknown',
  'failed',
])

/** States after which the turn is watched for consumption. */
export const DECISION_DELIVERY_PROBED_STATES: readonly DecisionDeliveryState[] = Object.freeze([
  'accepted',
  'queued',
])

/** Longest reason a delivery stores. */
export const DECISION_DELIVERY_REASON_MAX_LENGTH = 500

/** One delivery as reads expose it. */
export interface DecisionDelivery {
  /** Stable key of the one delivery this answer is owed. */
  readonly deliveryKey: string
  /** The decision whose answer is owed to the session. */
  readonly decisionId: string
  /** Workspace the decision belongs to. */
  readonly workspaceId: WorkspaceId
  /** Task the decision belongs to. */
  readonly taskId: TaskId
  /** Attempt that asked, and whose session receives the continuation. */
  readonly attemptId: AttemptId
  /** Run whose session receives the continuation; `attemptRunId(bindings.attemptId)`. */
  readonly runId: string
  /** Decision revision the answer produced (2 in this build's lifecycle). */
  readonly revision: Revision
  /** Current state of the delivery. */
  readonly state: DecisionDeliveryState
  /** Mode recorded once the Host accepted; absent before that. */
  readonly mode?: 'queue' | 'steer'
  /** Host identity the admission was made under; absent before the first call. */
  readonly requestId?: string
  /** Highest session-log position at admission time; the floor the probe reads above. */
  readonly deliveredAfterSeq?: number
  /** Durable position of the turn the probe watches, once it opened. */
  readonly turnSeq?: number
  /** Admission attempts the Host was asked about. */
  readonly attempts: number
  /** Why the delivery is `unknown` or `failed`. */
  readonly reason?: string
  /** Digest of the rendered continuation text; the text itself is never stored. */
  readonly promptDigest: string
  /** Epoch of the controller that wrote the last transition. */
  readonly controllerEpoch: ControllerEpoch
  /** Clock reading the row was written at. */
  readonly createdAt: EpochMs
  /** Clock reading of the last transition. */
  readonly updatedAt: EpochMs
}
