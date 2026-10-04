/**
 * The production `AttemptRunPort`: one attempt's run over the agent runtime
 * (architecture §21, §22, §36, §39; step 6, slot W-RUN).
 *
 * The worker orchestrator owns the *order* of an attempt — claim, worktree,
 * frozen context, run, settle (`packages/execution/src/worker.ts:494`) — and this
 * module owns one step of it: turning "run this prompt in this worktree under this
 * scope" into the single vocabulary the settlement reads. It is the seam between
 * the worker and the platform runtime (`packages/contracts/src/agent-runtime.ts`),
 * and it exists so the whole path is exercisable on fakes with no model call.
 *
 * Four facts about the shape are deliberate:
 *
 * - **The run identifier is the request's, never minted here.** §36 rejects a
 *   duplicate run, and §39 makes the identifier the only handle a process rebuilt
 *   after a crash has, so it is a deterministic function of the attempt
 *   (`attemptRunId`, `packages/contracts/src/attempt-run.ts:65`). A port that
 *   invented one would make a resumed attempt a second, unrelated run.
 * - **An outcome exists only when the run is over.** `completed` means the owner
 *   stopped reporting the session as running; `cancelled` means the caller's
 *   signal aborted. There is no timeout: a turn that never ends leaves the call
 *   pending, because a timer that declared `completed` would fabricate the one
 *   fact the settlement cannot recover from. See {@link ATTEMPT_RUN_POLL_MS} and
 *   the module note on the criterion's weak spot below.
 * - **A refusal is an outcome, not an exception.** The runtime's refusals become
 *   `failed` (or `cancelled`, when the owner says the call was cancelled) with the
 *   reason carried, so the worker settles an attempt instead of unwinding on a
 *   thrown string — and no caller has to read a message to branch.
 * - **The port stops at the run boundary.** It never stops the owner, never reads
 *   the session log, and contributes no artifacts: the agent-runtime port exposes
 *   no artifact channel (§8 keeps raw session events with the owner, and
 *   `SessionEvent` carries position, type, and time and nothing else), so
 *   `artifactRefs` is the empty list the contract allows rather than a value this
 *   layer invented. Evidence of an attempt is the worker's report and the gates'
 *   verdicts.
 *
 * **How "the turn ended" is decided, and its weak spot.** The port reads
 * `runtime.status(handle)`, waits {@link ATTEMPT_RUN_POLL_MS} on the injected
 * clock, and repeats; the run is `completed` at the first answer with
 * `running === false`. The platform's answer is roster-level: DSH reports
 * `running` as "a live agent for this session has status `running`"
 * (`packages/api/session-controller/src/list.ts:114`), and a session with no live
 * agent reports `false` (`list.ts:146-153`). So a status read taken while the
 * admitted turn is still queued — a wake latched behind maintenance or an aborted
 * activity (`packages/core/agent-loop/src/agent.ts:214-234`) — reads `false` and
 * the port would call the run `completed` before its first model step. In the
 * ordinary path the phase flips to `running` synchronously inside `prompt`
 * (`agent.ts:225-233`), which is why the window is narrow; it is not zero, and no
 * policy in this step closes it.
 *
 * **And its second limit.** `resume` must hand the owner the workspace it adopts
 * (`AgentResumeRequest.workspacePath`, `agent-runtime.ts:87-96`), but
 * `AttemptRunResumeRequest` carries no worktree (`attempt-run.ts:96-105`). This
 * port therefore re-asserts the workspace of the run *it* started, and refuses an
 * adoption it cannot place with `SESSION_NOT_FOUND` instead of inventing a path.
 * A deployment that rebuilds a process has to seed the port with the workspace of
 * each attempt it adopts; that seeding is not in this step, and it is named in the
 * report rather than hidden behind a guess.
 * @module
 */

import type {
  AgentCallOptions,
  AgentRuntimeHandle,
  AgentRuntimePort,
  AgentRuntimeStatus,
  ArtifactRef,
  AttemptId,
  AttemptRunCallOptions,
  AttemptRunOutcome,
  AttemptRunOutcomeKind,
  AttemptRunPort,
  AttemptRunRequest,
  AttemptRunResumeRequest,
  AttemptRunStatus,
  ClockPort,
  MyWorkErrorCode,
  OperationMeta,
  Result,
  SessionId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok, systemClock } from '@dsh-mywork/core'

/**
 * How long the port waits between two reads of the owner's state.
 *
 * This is the *only* time constant in the module and it never ends a run: it paces
 * the observation and nothing else. A turn that never ends keeps the call pending
 * for as long as the caller tolerates it, and the caller's signal — not this
 * number — is what ends it.
 */
export const ATTEMPT_RUN_POLL_MS = 1_000

/** Options accepted by {@link createAttemptRunPort}. */
export interface AttemptRunPortOptions {
  /** Runtime that owns sessions and runs; the one port this module speaks to. */
  readonly runtime: AgentRuntimePort
  /**
   * Time source of the observation loop. Absent means the system clock; a test
   * passes the SDK's `FakeClock` so "the turn was observed to end" is a
   * deterministic fact rather than a sleep.
   */
  readonly clock?: ClockPort
}

/**
 * What the port remembers about one run it started.
 *
 * The handle is the owner's own reference, and the workspace path is the one the
 * caller handed to `run`: `AttemptRunResumeRequest` carries no worktree, and the
 * owner refuses an adoption that contradicts the workspace it was created for.
 */
interface KnownRun {
  /** Handle returned by the owner; what `status` and `resume` are addressed with. */
  readonly handle: AgentRuntimeHandle
  /** Workspace path the run was started with, re-asserted on resume. */
  readonly workspacePath: string
}

/** Every attempt run contributes no artifact of its own; one frozen empty list serves them all. */
const NO_ARTIFACTS: readonly ArtifactRef[] = Object.freeze([])

/** Describe a thrown value without ever throwing on the way. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether the caller has already aborted.
 *
 * It is a call rather than an inline `signal?.aborted === true` because
 * `AbortSignal.aborted` is readonly, and TypeScript keeps a narrowing of a
 * readonly property across the calls this loop makes — which would make the later
 * checks of the same flag read as unreachable.
 * @param signal - the caller's signal, when it stated one.
 */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Whether the owner named its own refusal as a cancellation. */
function ownerCancelled(error: unknown): boolean {
  return (error as { readonly code?: unknown } | null | undefined)?.code === 'cancelled'
}

/**
 * The MyWork code an adapter refusal maps to (§42 closes the vocabulary).
 *
 * The mapping is structural on purpose: the runtime's codes belong to the adapter
 * SDK, which this layer does not depend on. A cancellation has no canonical code
 * of its own — §42 lists none — so it is reported as the call not having been
 * served, which is what the caller can act on.
 * @param error - the refusal the owner raised.
 */
function codeOf(error: unknown): MyWorkErrorCode {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  if (code === 'invalid-ref') return 'SESSION_NOT_FOUND'
  if (code === 'conflict') return 'TASK_CONFLICT'
  if (code === 'version-mismatch') return 'CONTRACT_MISMATCH'
  return 'ADAPTER_UNAVAILABLE'
}

/** The cancellation one port call carries; absent when the caller stated none. */
function callOptions(signal: AbortSignal | undefined): AgentCallOptions | undefined {
  return signal === undefined ? undefined : { signal }
}

/** Why a run ended as `cancelled` when the caller aborted it. */
function cancelledReason(runId: string): string {
  return `dsh-mywork: the caller cancelled run "${runId}"`
}

/** The refusal of a run this process cannot place, in the vocabulary §42 offers. */
function unknownRun(runId: string, detail: string, meta: OperationMeta): Result<never> {
  return fail(
    new MyWorkError(
      'SESSION_NOT_FOUND',
      `dsh-mywork: run "${runId}" ${detail}`,
      { details: { runId, reason: 'run-not-known-to-this-process' } },
    ),
    meta,
  )
}

/**
 * Build the attempt-run port over one agent runtime.
 *
 * @param options - the runtime that owns runs, and the clock of the observation loop.
 * @returns the port, frozen.
 * @throws {TypeError} when no runtime is given or the value cannot start a run:
 *   a port over an unusable owner would answer nothing at all, which is worse
 *   than refusing to be built.
 */
export function createAttemptRunPort(options: AttemptRunPortOptions): AttemptRunPort {
  const runtime: unknown = options?.runtime
  if (runtime === null || typeof runtime !== 'object' || typeof (runtime as AgentRuntimePort).start !== 'function') {
    throw new TypeError('dsh-mywork: the attempt-run port needs a runtime with start(request)')
  }
  if (
    typeof (runtime as AgentRuntimePort).status !== 'function'
    || typeof (runtime as AgentRuntimePort).resume !== 'function'
  ) {
    throw new TypeError('dsh-mywork: the attempt-run port needs a runtime with resume(request) and status(handle)')
  }
  const owner = runtime as AgentRuntimePort
  const clock = options.clock ?? systemClock
  /** Runs this process started, by the identifier the owner answered with. */
  const known = new Map<string, KnownRun>()

  /**
   * One outcome value, with only the fields the run actually has.
   *
   * A refusal that never reached the owner has no session; a refusal raised while
   * reading a started run does, and it travels as evidence.
   */
  function outcomeOf(input: {
    readonly runId: string
    readonly attemptId: AttemptId
    readonly outcome: AttemptRunOutcomeKind
    readonly sessionId?: SessionId
    readonly reason?: string
  }): AttemptRunOutcome {
    return Object.freeze({
      runId: input.runId,
      attemptId: input.attemptId,
      outcome: input.outcome,
      artifactRefs: NO_ARTIFACTS,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    })
  }

  /**
   * The outcome of a refusal: `cancelled` when the caller aborted or the owner
   * said so, `failed` otherwise. Never a thrown error, never a silent success.
   */
  function faultOf(input: {
    readonly runId: string
    readonly attemptId: AttemptId
    readonly sessionId?: SessionId
    readonly error: unknown
    readonly signal: AbortSignal | undefined
  }): AttemptRunOutcome {
    if (aborted(input.signal)) {
      return outcomeOf({
        runId: input.runId,
        attemptId: input.attemptId,
        outcome: 'cancelled',
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        reason: cancelledReason(input.runId),
      })
    }
    return outcomeOf({
      runId: input.runId,
      attemptId: input.attemptId,
      outcome: ownerCancelled(input.error) ? 'cancelled' : 'failed',
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      reason: describe(input.error),
    })
  }

  /** The outcome of a cancellation the caller owns. */
  function cancelledOf(input: {
    readonly runId: string
    readonly attemptId: AttemptId
    readonly sessionId?: SessionId
  }): AttemptRunOutcome {
    return outcomeOf({
      runId: input.runId,
      attemptId: input.attemptId,
      outcome: 'cancelled',
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      reason: cancelledReason(input.runId),
    })
  }

  /**
   * Observe one started run until the owner reports it settled, or the caller
   * aborts.
   *
   * Only these two facts end the wait. A status read that refuses ends it as
   * `failed`: without an answer the run's end is unknown, and "unknown" must not
   * be rounded to `completed`. A clock that refuses to pace the wait ends it the
   * same way, because a loop with no wait would hammer the owner instead.
   */
  async function awaitTurnEnd(
    handle: AgentRuntimeHandle,
    attemptId: AttemptId,
    meta: OperationMeta,
    signal: AbortSignal | undefined,
  ): Promise<Result<AttemptRunOutcome>> {
    for (;;) {
      let observed: AgentRuntimeStatus
      try {
        observed = await owner.status(handle, callOptions(signal))
      } catch (error) {
        return ok(faultOf({ runId: handle.runId, attemptId, sessionId: handle.sessionId, error, signal }), meta)
      }
      if (observed.running === false) {
        return ok(
          outcomeOf({
            runId: handle.runId,
            attemptId,
            outcome: 'completed',
            sessionId: observed.sessionId,
          }),
          meta,
        )
      }
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: handle.runId, attemptId, sessionId: handle.sessionId }), meta)
      }
      try {
        await clock.sleep(ATTEMPT_RUN_POLL_MS, signal)
      } catch (error) {
        // A cancelled wait is the caller's cancellation, reported below; any
        // other refusal means the wait itself cannot be paced.
        if (!aborted(signal)) {
          return ok(faultOf({ runId: handle.runId, attemptId, sessionId: handle.sessionId, error, signal }), meta)
        }
      }
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: handle.runId, attemptId, sessionId: handle.sessionId }), meta)
      }
    }
  }

  return Object.freeze({
    async run(
      request: AttemptRunRequest,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunOutcome>> {
      const signal = call.signal
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: request.runId, attemptId: request.attemptId }), meta)
      }
      let handle: AgentRuntimeHandle
      try {
        handle = await owner.start(
          {
            runId: request.runId,
            workspacePath: request.worktree.path,
            prompt: request.prompt,
            scope: request.scope,
          },
          callOptions(signal),
        )
      } catch (error) {
        return ok(faultOf({ runId: request.runId, attemptId: request.attemptId, error, signal }), meta)
      }
      known.set(handle.runId, { handle, workspacePath: request.worktree.path })
      return await awaitTurnEnd(handle, request.attemptId, meta, signal)
    },

    async resume(
      request: AttemptRunResumeRequest,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunOutcome>> {
      const signal = call.signal
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: request.runId, attemptId: request.attemptId }), meta)
      }
      const placed = known.get(request.runId)
      if (placed === undefined) {
        return unknownRun(
          request.runId,
          `has no workspace in this process, so session "${request.sessionId}" cannot be adopted`,
          meta,
        )
      }
      let handle: AgentRuntimeHandle
      try {
        handle = await owner.resume(
          {
            runId: request.runId,
            sessionId: request.sessionId,
            workspacePath: placed.workspacePath,
            scope: request.scope,
          },
          callOptions(signal),
        )
      } catch (error) {
        return ok(
          faultOf({ runId: request.runId, attemptId: request.attemptId, sessionId: request.sessionId, error, signal }),
          meta,
        )
      }
      known.set(handle.runId, { handle, workspacePath: placed.workspacePath })
      return await awaitTurnEnd(handle, request.attemptId, meta, signal)
    },

    async status(
      runId: string,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunStatus>> {
      const placed = known.get(runId)
      if (placed === undefined) {
        return unknownRun(runId, 'was not started by this port, so its session cannot be read', meta)
      }
      let observed: AgentRuntimeStatus
      try {
        observed = await owner.status(placed.handle, callOptions(call.signal))
      } catch (error) {
        return fail(
          new MyWorkError(codeOf(error), describe(error), {
            details: { runId, sessionId: placed.handle.sessionId },
            cause: error,
          }),
          meta,
        )
      }
      return ok(
        Object.freeze({ runId, running: observed.running, sessionId: observed.sessionId }),
        meta,
      )
    },
  })
}
