/**
 * Attempt run contracts (architecture §21, §22, §36; MW-022, E-07…E-12).
 *
 * The runtime port (`./agent-runtime.ts`) starts a *session*; this port runs one
 * *attempt*: it is the seam between the worker orchestrator and the runtime, and
 * it exists so the whole admission → worktree → frozen context → session →
 * settle path is exercised on fakes, with no model call and no DSH row.
 *
 * Two deliberate facts about the shape:
 *
 * - **`runId` is caller-owned and derived from the attempt.** A runtime rejects a
 *   duplicate run identifier (§36), and a process rebuilt after a crash has to
 *   find exactly the run the earlier process started — so the identifier is a
 *   deterministic function of the attempt ({@link attemptRunId}), never a fresh
 *   random value.
 * - **The outcome is a closed set.** `completed` means the runtime finished its
 *   work; it says nothing about the task being done — the integrator owns that
 *   (`E-28`). A refusal from the runtime is a `failed` or `cancelled` outcome
 *   with the reason carried alongside, so no caller reads a message to branch.
 * - **An end nobody observed is not an outcome.** When the runtime cannot say
 *   how this run's turn ended, the port answers {@link AttemptRunStateUnknown}
 *   instead of one of the three outcomes: nothing may be settled, released or
 *   reviewed on a guess.
 * - **A yield is not an outcome either.** When the run stopped at a confirmed
 *   boundary because its agent asked a person (ADR-034, plan 24 §7.4), the port
 *   answers {@link AttemptRunYielded}: the attempt keeps its task and its lease
 *   and the person's answer continues it, so nothing may be settled, released or
 *   reviewed on the run.
 * @module
 */

import type { ArtifactRef } from './artifact.ts'
import type { AgentRunScope, AgentTurnEndKind } from './agent-runtime.ts'
import type { AttemptId, EpochMs, SessionId } from './ids.ts'
import type { OperationMeta, Result } from './operation.ts'
import type { FrozenRevisions } from './revisions.ts'
import type { WorktreeRef } from './attempt.ts'

/** How one attempt run ended. */
export type AttemptRunOutcomeKind =
  /** The runtime finished the turn it was given. */
  | 'completed'
  /** The runtime, or the port in front of it, failed. */
  | 'failed'
  /** The run was cancelled by its caller. */
  | 'cancelled'

/** Every outcome, in the order §21 lists them. */
export const ATTEMPT_RUN_OUTCOMES: readonly AttemptRunOutcomeKind[] = Object.freeze([
  'completed',
  'failed',
  'cancelled',
])

/**
 * Whether a value is one of the three outcomes.
 * @param value - the value to test.
 */
export function isAttemptRunOutcomeKind(value: unknown): value is AttemptRunOutcomeKind {
  return typeof value === 'string' && (ATTEMPT_RUN_OUTCOMES as readonly string[]).includes(value)
}

/** Prefix of every run identifier MyWork derives from an attempt. */
export const ATTEMPT_RUN_ID_PREFIX = 'mywork-attempt-'

/**
 * The run identifier of one attempt.
 *
 * Derived, not minted: the same attempt always names the same run, in this
 * process and in the one that resumes after a restart.
 * @param attemptId - attempt the run belongs to.
 * @returns the run identifier.
 */
export function attemptRunId(attemptId: AttemptId): string {
  return `${ATTEMPT_RUN_ID_PREFIX}${attemptId}`
}

/** What one attempt hands the port. */
export interface AttemptRunRequest {
  /** Caller-owned run identifier; {@link attemptRunId} derives it from the attempt. */
  readonly runId: string
  /** Attempt being executed. */
  readonly attemptId: AttemptId
  /** Isolated worktree of the attempt when `execution === 'isolated-session'`; its `path` is the cwd. */
  readonly worktree?: WorktreeRef
  /** Declared workspace directory when running without a worktree (`execution === 'no-worktree'`). */
  readonly workspacePath?: string
  /** Revisions frozen when the attempt was admitted (§35). */
  readonly frozen: FrozenRevisions
  /** Scope the session is composed under: preset, route, permission policy. */
  readonly scope: AgentRunScope
  /** Prompt admitted to the session. */
  readonly prompt: string
}

/** Fields of {@link AttemptRunRequest}; the shape is closed. */
export const ATTEMPT_RUN_REQUEST_FIELDS: readonly string[] = Object.freeze([
  'runId',
  'attemptId',
  'worktree',
  'frozen',
  'scope',
  'prompt',
])

/** Re-attach to a run whose session already exists (§39, process restart). */
export interface AttemptRunResumeRequest {
  /** Run identifier the earlier process recorded for this attempt. */
  readonly runId: string
  /** Attempt being resumed. */
  readonly attemptId: AttemptId
  /** Real session identity the attempt ran in. */
  readonly sessionId: SessionId
  /** Scope to re-assert on the adopted session. */
  readonly scope: AgentRunScope
}

/** How one attempt run ended, with the evidence it produced. */
export interface AttemptRunOutcome {
  /** Run identifier the outcome describes. */
  readonly runId: string
  /** Attempt the run belonged to. */
  readonly attemptId: AttemptId
  /** Which of the three endings happened. */
  readonly outcome: AttemptRunOutcomeKind
  /** Real session identity the run executed in, when the runtime reported one. */
  readonly sessionId?: SessionId
  /** Evidence the run produced, in the order it was written. */
  readonly artifactRefs: readonly ArtifactRef[]
  /** Why a `failed` or `cancelled` run ended that way; absent on `completed`. */
  readonly reason?: string
}

/** Fields of {@link AttemptRunOutcome}; the shape is closed. */
export const ATTEMPT_RUN_OUTCOME_FIELDS: readonly string[] = Object.freeze([
  'runId',
  'attemptId',
  'outcome',
  'sessionId',
  'artifactRefs',
  'reason',
])

/** Discriminant of {@link AttemptRunStateUnknown}. */
export const ATTEMPT_RUN_STATE_UNKNOWN = 'state-unknown'

/**
 * A run whose end the port could not establish.
 *
 * The session stopped running, or could not be read, but no turn end of *this*
 * run says how it ended: the owner recorded none after the run's turn floor, it
 * recorded a kind that does not say (`interrupted`, `forked`, `unknown`), or the
 * status read itself failed. The attempt stays live; the caller escalates it
 * instead of settling it.
 */
export interface AttemptRunStateUnknown {
  /** Run identifier the answer describes. */
  readonly runId: string
  /** Attempt the run belongs to. */
  readonly attemptId: AttemptId
  /** Discriminant: this is not one of the three outcomes. */
  readonly report: typeof ATTEMPT_RUN_STATE_UNKNOWN
  /** Real session identity the run executed in, when one is known. */
  readonly sessionId?: SessionId
  /** Evidence the run produced, in the order it was written. */
  readonly artifactRefs: readonly ArtifactRef[]
  /** Why the end is unknown. */
  readonly reason: string
}

/** Fields of {@link AttemptRunStateUnknown}; the shape is closed. */
export const ATTEMPT_RUN_STATE_UNKNOWN_FIELDS: readonly string[] = Object.freeze([
  'runId',
  'attemptId',
  'report',
  'sessionId',
  'artifactRefs',
  'reason',
])

/** Discriminant of {@link AttemptRunYielded}. */
export const ATTEMPT_RUN_YIELDED = 'yielded'

/** The turn boundary a yielded run stopped at. */
export interface AttemptRunTurnBoundary {
  /** Highest turn the session had recorded before the run's prompt. */
  readonly turnFloor: number
  /** First turn that ended above the floor. */
  readonly endTurn: number
  /** How it ended; only `completed` and `blocked` can be a yield. */
  readonly endKind: AgentTurnEndKind
  /** Short owner code, never a message. */
  readonly detail?: string
  /** Clock reading the owner's answer was observed. */
  readonly observedAt: EpochMs
}

/**
 * A run that stopped at a confirmed boundary because its agent asked a person
 * (ADR-034, plan 24 §7.4). It is **not** an outcome: nothing may be settled,
 * released or reviewed on it — the attempt keeps its task and its lease, and the
 * answer continues this same attempt.
 */
export interface AttemptRunYielded {
  /** Run identifier the answer describes. */
  readonly runId: string
  /** Attempt the run belonged to. */
  readonly attemptId: AttemptId
  /** Discriminant: this is not one of the three outcomes. */
  readonly report: typeof ATTEMPT_RUN_YIELDED
  /** The pending decision the run asked, as it was read back from the store. */
  readonly decisionId: string
  /** Session the run executed in. */
  readonly sessionId: SessionId
  /** The boundary the turn stopped at. */
  readonly boundary: AttemptRunTurnBoundary
  /** Evidence the run produced, in the order it was written. */
  readonly artifactRefs: readonly ArtifactRef[]
}

/** Fields of {@link AttemptRunYielded}; the shape is closed. */
export const ATTEMPT_RUN_YIELDED_FIELDS: readonly string[] = Object.freeze([
  'runId',
  'attemptId',
  'report',
  'decisionId',
  'sessionId',
  'boundary',
  'artifactRefs',
])

/** What a run or resume answers: one of the three outcomes, an unknown end, or a yield. */
export type AttemptRunAnswer = AttemptRunOutcome | AttemptRunStateUnknown | AttemptRunYielded

/**
 * Whether a run answer is an unknown end rather than an outcome.
 * @param value - the answer to test.
 */
export function isAttemptRunStateUnknown(value: AttemptRunAnswer): value is AttemptRunStateUnknown {
  return (value as { readonly report?: unknown }).report === ATTEMPT_RUN_STATE_UNKNOWN
}

/**
 * Whether a run answer is a yield rather than an outcome.
 * @param value - the answer to test.
 */
export function isAttemptRunYielded(value: AttemptRunAnswer): value is AttemptRunYielded {
  return (value as { readonly report?: unknown }).report === ATTEMPT_RUN_YIELDED
}

/**
 * Durable decisions one attempt asked, looked up by attempt (plan 24 §7.4).
 *
 * The probe is a read of durable state, not a question to the model: a yield is
 * recognised from the pending decision bound to the attempt, never from a turn
 * end kind. A port composed without a probe recognises no yield, which is the
 * safe default for every composition that predates the wait lifecycle.
 */
export interface AttemptRunYieldProbe {
  /**
   * The pending decision this attempt asked, or `undefined` when it asked none.
   *
   * The attempt id is the only binding: the decision store keys pending
   * decisions by the attempt that asked them, so the run/turn/session bindings
   * are not needed and are not duplicated here.
   * @throws when the store cannot be read; the port answers `state-unknown` then.
   */
  pendingForAttempt(
    attemptId: AttemptId,
  ): Promise<{ readonly decisionId: string; readonly createdAt: EpochMs } | undefined>
}

/** Observed state of one run. */
export interface AttemptRunStatus {
  /** Run identifier the status describes. */
  readonly runId: string
  /** True while the session owner still reports the session as running. */
  readonly running: boolean
  /** Real session identity the run executes in, when the owner reports one. */
  readonly sessionId?: SessionId
}

/** Caller-owned controls for one port call. */
export interface AttemptRunCallOptions {
  /** Cancellation owned by the caller; an aborted signal ends the run as `cancelled`. */
  readonly signal?: AbortSignal
}

/** Discriminant of {@link AttemptRunStopAnswer}. */
export const ATTEMPT_RUN_STOP = 'stop'

/**
 * Whether a run is confirmed to hold no work.
 *
 * `confirmed` is the only value that may release capacity or cancel a task.
 * `already-terminal` lives on the *command* result (`AttemptStopState` in
 * `./operator.ts`), because a port has no access to MyWork's attempt table: an
 * attempt row that was already terminal is a fact the orchestration knows, not
 * the run.
 */
export type AttemptRunStopState = 'confirmed' | 'unknown'

/** What a caller asks a run to stop. */
export interface AttemptRunStopRequest {
  /** Run identifier {@link attemptRunId} derives from the attempt. */
  readonly runId: string
  /** Attempt the run belongs to. */
  readonly attemptId: AttemptId
  /** Bound on the whole stop, in milliseconds; clamped by the port. */
  readonly timeoutMs?: number
}

/** The boundary that proves the run stopped. */
export interface AttemptRunStopConfirmation {
  /** Highest turn the session had recorded before the run's prompt. */
  readonly turnFloor: number
  /** First turn that ended above the floor. */
  readonly endTurn: number
  /** How the turn ended; a stop confirmation admits any readable end above the floor. */
  readonly endKind: AgentTurnEndKind
  /** Short owner code, never a message. */
  readonly detail?: string
  /** Clock reading the stop was confirmed at. */
  readonly observedAt: EpochMs
}

/** What one stop answered. */
export interface AttemptRunStopAnswer {
  /** Discriminant: this answer is a stop observation, not a run answer. */
  readonly report: typeof ATTEMPT_RUN_STOP
  /** Run identifier the answer describes. */
  readonly runId: string
  /** Attempt the run belonged to. */
  readonly attemptId: AttemptId
  /** Real session identity the run executed in, when the owner reported one. */
  readonly sessionId?: SessionId
  /** Whether the stop is confirmed. */
  readonly state: AttemptRunStopState
  /** Present only on `confirmed`. */
  readonly confirmation?: AttemptRunStopConfirmation
  /**
   * Why the stop is unknown: `stop-timeout`, `stop-aborted`, `session-gone`,
   * `status-unreadable`, `cleanup-signal-aborted`, or an owner refusal.
   */
  readonly reason?: string
}

/**
 * Attempt run port (architecture §21, §22, §36).
 *
 * The worker orchestrator uses it to execute one attempt; the controller mounts
 * the implementation that speaks to the agent runtime. Governance — attempts,
 * leases, fences — lives in `./attempt.ts` and stays with the saga: this port
 * runs a run, it does not decide whether the attempt may exist.
 */
export interface AttemptRunPort {
  /**
   * Execute one attempt: start its session and admit its prompt.
   * @param request - run identity, worktree, frozen revisions, scope, prompt.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns the outcome with the evidence the run produced, an unknown end, or a yield.
   */
  run(
    request: AttemptRunRequest,
    meta: OperationMeta,
    options?: AttemptRunCallOptions,
  ): Promise<Result<AttemptRunAnswer>>
  /**
   * Re-attach to an attempt whose session already exists, re-asserting its scope.
   * @param request - run identity, attempt, real session identity, scope.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns the outcome with the evidence the run produced, an unknown end, or a yield.
   */
  resume(
    request: AttemptRunResumeRequest,
    meta: OperationMeta,
    options?: AttemptRunCallOptions,
  ): Promise<Result<AttemptRunAnswer>>
  /**
   * Read one run's state.
   * @param runId - run identifier returned by {@link run}.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   */
  status(
    runId: string,
    meta: OperationMeta,
    options?: AttemptRunCallOptions,
  ): Promise<Result<AttemptRunStatus>>
  /**
   * Stop this run's work under a cleanup signal the port owns, and confirm it.
   *
   * The port never reuses the observation signal a {@link run} was given: it
   * creates its own controller, links the caller's stop guard to it, and passes
   * only that to the owner. `confirmed` requires the owner to report no running
   * turn *and* a turn end above the run's floor; anything else — a timeout, a
   * vanished session, an unreadable status, an aborted cleanup — is `unknown`,
   * because a stop nobody observed must never free a slot.
   * @param request - run, attempt, and the bound on the whole stop.
   * @param meta - operation identity carried by the result.
   * @param options - the caller's own stop guard (never the run's observation signal).
   */
  stop(
    request: AttemptRunStopRequest,
    meta: OperationMeta,
    options?: AttemptRunCallOptions,
  ): Promise<Result<AttemptRunStopAnswer>>
}
