/**
 * Capacity reacquisition for an answered decision's continuation (T08-D, decision
 * D-25; plan 24 §7.4 `:250-254`).
 *
 * A `waiting-human` attempt holds `activeAttempt` and **no pool slot**
 * (`contracts/src/scheduler.ts:105-117`): the worker's slot was given back when it
 * yielded. Delivering the answer into that session resumes real work, so the pool
 * charge has to be re-taken — or the continuation would run outside every limit.
 *
 * The seam is a port, and its absence is a defined outcome, not a failure:
 *
 * - A deployment that composes no capacity port leaves every `waiting-human`
 *   delivery **deferred** (`capacity-seam-missing`), never failed. Failing it would
 *   throw away a human's answer; resuming without it would break §14/§15 limits.
 * - A refusal from the port defers with the scheduler's own reason
 *   (`pool-capacity`, `workspace-capacity`, `llm-limit`, …), the vocabulary the
 *   tick already speaks, so the row can explain itself.
 *
 * The concrete implementation belongs to the composition root: it needs the same
 * scheduler observation the tick reads, the workspace's `pools`/`roles` limits,
 * and the instance-binding store — none of which this delivery pass may duplicate
 * (§10.1, one authority per table). The port can ship before its implementation
 * (DE-design R8); a deployment without it is honest about being unable to resume
 * waiting work.
 * @module
 */

import type {
  AttemptId,
  ControllerEpoch,
  Result,
  TaskId,
  WorkspaceId,
} from '@dsh-mywork/contracts'

/** One re-acquired charge, and the seam that proves it. */
export interface DecisionDeliveryLease {
  /** Identity of the reservation (or binding) that now holds the charge. */
  readonly bindingId: string
  /** Epoch of the controller that took it. */
  readonly epoch: ControllerEpoch
}

/** What a reacquisition is asked about. */
export interface DecisionDeliveryCapacityRequest {
  /** Workspace the attempt belongs to; its pool limits decide. */
  readonly workspaceId: WorkspaceId
  /** Task the attempt serves. */
  readonly taskId: TaskId
  /** Attempt whose work resumes. */
  readonly attemptId: AttemptId
  /** Run the attempt's session executes under. */
  readonly runId: string
  /** Whether new admission is open; a hold defers the reacquisition. */
  readonly admitting: boolean
}

/** Where a waiting attempt's capacity comes back from (T07/T08 wiring). */
export interface DecisionDeliveryCapacityPort {
  /**
   * Re-take the charge of a waiting attempt, or refuse with the scheduler's reason.
   * @param request - the attempt, its workspace and the task it serves.
   * @returns the lease the caller must release if the delivery does not happen.
   */
  reacquire(request: DecisionDeliveryCapacityRequest): Promise<Result<DecisionDeliveryLease>>
  /** Give the charge back when the delivery did not happen. */
  release(lease: DecisionDeliveryLease): void
}
