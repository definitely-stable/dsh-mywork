/**
 * The operator command that stops one task's work and cancels the task
 * (plan 24 §T08, B-37). One application handler; HTTP/CLI/UI adapters sit in
 * front of it and never reimplement the order.
 *
 * The request names no actor: the adapter stamps the owner the server
 * established, exactly as the human-decision commands do (ADR-034, Q-14).
 * @module
 */

import type { AttemptId, ControllerEpoch, OperationId, Revision, TaskId, WorkspaceId } from './ids.ts'
import type { AttemptState } from './attempt.ts'
import type { TaskState } from './task.ts'

/** Wire name of the command. */
export const TASK_STOP_AND_CANCEL = 'task.stop-and-cancel'

/** Longest reason the command stores. */
export const TASK_STOP_REASON_MAX_LENGTH = 500

/** What the caller asks. It names no actor: the server stamps the owner. */
export interface TaskStopAndCancelRequest {
  /** Identity of this operation; repeated delivery keeps the same value. */
  readonly operationId: OperationId
  /** Workspace the caller acts in; a task of another workspace is not reachable. */
  readonly workspaceId: WorkspaceId
  /** Task whose work is being stopped and which is being cancelled. */
  readonly taskId: TaskId
  /** Revision the operator saw; a mismatch is `STALE_REVISION`. */
  readonly expectedRevision: Revision
  /** Controller epoch the operator's view came from; a mismatch is `LEASE_LOST`. */
  readonly expectedControllerEpoch?: ControllerEpoch
  /** Attempt the operator believes is live, when the surface showed one. */
  readonly expectedAttemptId?: AttemptId
  /** Why; required, bounded (`REASON_REQUIRED` when blank). */
  readonly reason: string
}

/** Whether the stop reached the owner, as the command established it. */
export type AttemptStopState =
  /** The owner confirmed no running turn and a turn end above the floor. */
  | 'confirmed'
  /** The attempt row was already terminal before the stop began. */
  | 'already-terminal'
  /** No confirmation (timeout, vanished session, unreadable status). */
  | 'unknown'

/** What the task ended as. */
export type TaskStopOutcome =
  /** The task reached `cancelled`. */
  | 'cancelled'
  /** The task was terminal before the call; nothing was rewritten. */
  | 'already-terminal'
  /** The stop was recorded and owned, but not yet confirmed; recovery will finish it. */
  | 'pending-stop'
  /** An integration commit had landed; the real result was finished instead of cancelled. */
  | 'already-completed'

/** Result of one accepted request. */
export interface TaskStopAndCancelResult {
  /** Operation this result answers. */
  readonly operationId: OperationId
  /** What the task ended as. */
  readonly outcome: TaskStopOutcome
  /** Task the command acted on. */
  readonly taskId: TaskId
  /** Task state before any move of this command. */
  readonly fromState: TaskState
  /** Task state after the command settled (unchanged when `already-terminal`). */
  readonly taskState: TaskState
  /** Task revision after the command settled. */
  readonly taskRevision: Revision
  /** Attempt the stop addressed, when one was bound. */
  readonly attemptId?: AttemptId
  /** Attempt state as the command last read it. */
  readonly attemptState?: AttemptState
  /** Whether the stop reached the owner. */
  readonly stop: AttemptStopState
  /** The gate the stop closed, when one was open. */
  readonly decisionId?: string
  /** The integration operation whose ledger row was reconciled. */
  readonly integrationOperationId?: string
  /** Reason the outcome is `pending-stop`, or the attention it escalated to. */
  readonly reason?: string
  /**
   * True when this answer replays a recorded one: the request that produced it
   * had already landed and the caller is seeing its result again, so no owner
   * stop, transition or audit row was written by this call.
   */
  readonly replayed?: boolean
}
