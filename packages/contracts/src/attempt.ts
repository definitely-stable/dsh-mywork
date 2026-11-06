/**
 * Attempt, lease, and fence (architecture §8, §17, §18.2). Every unit of real
 * work runs inside an attempt; the lease names the owner and the fence token
 * makes a late result from an earlier attempt recognisable.
 *
 * A `waiting-human` attempt owns a durable wait checkpoint (ADR-034, plan 24
 * §7.4): the decision it asked, the exact turn boundary it stopped at, and the
 * fence/epoch/deadline the wait is bound to. The checkpoint is what makes the
 * wait survive a restart or a leader change instead of being inferred from
 * in-memory state.
 * @module
 */

import type { AgentTurnEndKind } from './agent-runtime.ts'
import type { ArtifactRef } from './artifact.ts'
import type {
  AgentId,
  AttemptId,
  ControllerEpoch,
  EpochMs,
  FenceToken,
  Revision,
  SessionId,
  TaskId,
  WorkspaceId,
} from './ids.ts'
import type { FrozenRevisions } from './revisions.ts'

/** Attempt states (architecture §18.2). */
export type AttemptState =
  /** Recorded, not yet leased. */
  | 'created'
  /** A lease with a fence token was issued. */
  | 'leased'
  /** The runtime is starting the agent. */
  | 'starting'
  /** The agent is working. */
  | 'running'
  /**
   * The agent asked a person and yielded its turn (ADR-034, plan 24 §7.4). The
   * attempt keeps its task and its lease — it is not settled — but holds no
   * model, tool or pool capacity while the decision is open; the answer
   * continues the same attempt.
   */
  | 'waiting-human'
  /** The agent stopped working; its result is being collected. */
  | 'settling'
  /** Terminal success: the attempt produced a result. */
  | 'completed'
  /** Terminal failure. */
  | 'failed'
  /** Terminal failure: the attempt exceeded its deadline. */
  | 'timed-out'
  /** Terminal: the attempt was cancelled. */
  | 'cancelled'
  /** Terminal: the lease was revoked before the attempt settled. */
  | 'revoked'
  /** Terminal: a newer fence superseded this attempt; its late results are rejected. */
  | 'stale'

/** Every attempt state, in the order the architecture lists them. */
export const ATTEMPT_STATES: readonly AttemptState[] = Object.freeze([
  'created',
  'leased',
  'starting',
  'running',
  'waiting-human',
  'settling',
  'completed',
  'failed',
  'timed-out',
  'cancelled',
  'revoked',
  'stale',
])

/** States in which an attempt still counts against a pool or a concurrency limit (§15). */
export const ATTEMPT_ACTIVE_STATES: readonly AttemptState[] = Object.freeze([
  'created',
  'leased',
  'starting',
  'running',
  'waiting-human',
  'settling',
])

/** States from which no further transition exists. */
export const ATTEMPT_TERMINAL_STATES: readonly AttemptState[] = Object.freeze([
  'completed',
  'failed',
  'timed-out',
  'cancelled',
  'revoked',
  'stale',
])

/** Lease issued to one attempt (architecture §17). */
export interface Lease {
  /** Attempt the lease belongs to. */
  readonly attemptId: AttemptId
  /** Monotonic fence token; every new attempt on a task gets a higher one. */
  readonly fence: FenceToken
  /** Controller epoch that issued the lease (§3). */
  readonly controllerEpoch: ControllerEpoch
  /** Clock reading after which the lease is no longer valid. */
  readonly expiresAt: EpochMs
}

/** Git identity of one attempt's isolated worktree (architecture §19). */
export interface WorktreeRef {
  /** Worktree directory. */
  readonly path: string
  /** Branch created for the attempt. */
  readonly branch: string
  /** Base SHA the attempt started from. */
  readonly baseSha: string
  /** Head SHA the attempt finished on. */
  readonly headSha: string
}

/** One execution attempt of one task. */
export interface Attempt {
  /** Attempt identifier. */
  readonly id: AttemptId
  /** Task the attempt works on. */
  readonly taskId: TaskId
  /** Workspace the attempt may touch. */
  readonly workspaceId: WorkspaceId
  /** Agent identity that performs the work. */
  readonly agentId: AgentId
  /** Current state. */
  readonly state: AttemptState
  /** Aggregate revision; every accepted transition increments it. */
  readonly revision: Revision
  /** Lease and fence token; absent until the attempt is leased. */
  readonly lease?: Lease
  /** Revisions frozen when the attempt was admitted (§35). */
  readonly revisions: FrozenRevisions
  /** Isolated worktree, when the workspace is a git repository. */
  readonly worktree?: WorktreeRef
  /** Clock reading of the transition into `running`. */
  readonly startedAt?: EpochMs
  /** Clock reading of the transition out of `settling`. */
  readonly settledAt?: EpochMs
}

/** Schema identifier of a persisted wait checkpoint. */
export const ATTEMPT_WAIT_SCHEMA = 'mywork.attempt-wait/v1'

/**
 * Lease window a waiting attempt is renewed to (plan 24 §7.4).
 *
 * Longer than the safety tick (60 s) by three orders of magnitude and the same
 * length as the settlement lease (`controller/src/admission-routing.ts`), so a
 * wait survives `wait > lease interval` without a second lease concept. The
 * deadline of the decision — not this lease — is the wait's real bound.
 */
export const ATTEMPT_WAIT_LEASE_MS = 900_000

/** Everything a yield must have persisted before capacity is released. */
export interface AttemptWaitCheckpoint {
  /** Always {@link ATTEMPT_WAIT_SCHEMA}; refuses a document of another version. */
  readonly schema: typeof ATTEMPT_WAIT_SCHEMA
  /** The decision the run asked; the answer continues this attempt. */
  readonly decisionId: string
  /** Attempt that yielded; the wait belongs to this attempt and no other. */
  readonly attemptId: AttemptId
  /** Task the attempt works on; the wait keeps the task's ownership. */
  readonly taskId: TaskId
  /** Workspace the attempt may touch. */
  readonly workspaceId: WorkspaceId
  /** Run identifier of the attempt (`attemptRunId`, `./attempt-run.ts`). */
  readonly runId: string
  /** Real session identity the run executed in; the answer continues it. */
  readonly sessionId: SessionId
  /** Exact turn boundary: the floor the run started above and the end it stopped at. */
  readonly turnFloor: number
  readonly endTurn: number
  readonly endKind: AgentTurnEndKind
  /** Frozen context snapshot the question was asked against (§35). */
  readonly frozenSnapshot: ArtifactRef
  /** Fence/epoch the wait was written under; both must match on resume. */
  readonly fence: FenceToken
  readonly controllerEpoch: ControllerEpoch
  /** The decision's own deadline; the wait's real bound. */
  readonly decisionDeadlineAt: EpochMs
  /** Lease the wait was renewed to; runs on the safety tick keep it ahead. */
  readonly leaseExpiresAt: EpochMs
  /** Clock reading of the confirmed yield. */
  readonly yieldedAt: EpochMs
}

/** How one persisted wait ended. */
export type AttemptWaitState =
  /** The decision is still pending; the attempt is suspended and owned. */
  | 'open'
  /** The answer was delivered and the attempt continues the same run. */
  | 'resumed'
  /** The decision reached its deadline; the attempt is settled `timed-out`. */
  | 'timed-out'
  /** The task, review, or operator withdrew the question; the attempt is settled. */
  | 'cancelled'

/** One wait as stored: the checkpoint plus its lifecycle. */
export interface AttemptWaitRecord extends AttemptWaitCheckpoint {
  /** Lifecycle of the wait; only `open` is renewable and resumable. */
  readonly state: AttemptWaitState
  /** Clock reading the wait closed; absent while `open`. */
  readonly closedAt?: EpochMs
  /** Why the wait closed, as the owner recorded it; absent while `open`. */
  readonly closeReason?: string
}
