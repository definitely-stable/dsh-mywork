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
 * - **An outcome exists only when the run is over and its end is known.**
 *   `completed` means the owner stopped reporting the session as running *and*
 *   recorded a `completed` end for a turn of this run; `cancelled` means the
 *   caller's signal aborted. There is no timeout: a turn that never ends leaves
 *   the call pending, because a timer that declared `completed` would fabricate
 *   the one fact the settlement cannot recover from. See
 *   {@link ATTEMPT_RUN_POLL_MS}.
 * - **A refusal is an outcome, not an exception.** The runtime's refusals become
 *   `failed` (or `cancelled`, when the owner says the call was cancelled) with the
 *   reason carried, so the worker settles an attempt instead of unwinding on a
 *   thrown string — and no caller has to read a message to branch.
 * - **The port stops at the run boundary.** It never reads
 *   the session log, and contributes no run artifacts: the agent-runtime port exposes
 *   no artifact channel (§8 keeps raw session events with the owner, and
 *   `SessionEvent` carries position, type, and time and nothing else), so
 *   `artifactRefs` is the empty list the contract allows rather than a value this
 *   layer invented. Evidence of an attempt is the worker's report and the gates'
 *   verdicts.
 *
 * **How "the turn ended" is decided.** The port reads
 * `runtime.status(handle)`, waits {@link ATTEMPT_RUN_POLL_MS} on the injected
 * clock, and repeats until an answer with `running === false`. The DSH adapter
 * includes pending inbox input in that answer: a prompt queued behind
 * maintenance is still unfinished work. That answer's `lastTurnEnd` then says
 * how the run ended, and it answers for this run only when its turn lies above
 * the handle's `turnFloor` — the highest turn the session had before the prompt
 * (T05-B). `completed` completes; `max-tokens`, `error` and `blocked` fail;
 * `aborted` cancels. Everything else — no floor, no end above it, an
 * `interrupted`, `forked` or `unknown` end, a status read that refuses — is
 * {@link AttemptRunStateUnknown}: the attempt is not settled on a guess.
 *
 * **Restart identity.** Before scope/prompt admission the production composition saves the handle,
 * workspace, attempt and scope as immutable checkpoint evidence. A new process
 * adopts that exact session before reading its status; it never starts a replacement
 * when a checkpoint is missing. A failed pre-prompt checkpoint prevents admission;
 * a runtime without the hook is checkpointed on return and stopped if that fails.
 * shortcut: runtimes that omit beforePrompt still have a start-to-checkpoint crash window; upgrade those adapters to the pre-prompt hook.
 * @module
 */

import type {
  AgentCallOptions,
  AgentRuntimeHandle,
  AgentRuntimePort,
  AgentRuntimeStatus,
  AgentRunScope,
  ArtifactRef,
  AttemptId,
  AttemptRunAnswer,
  AttemptRunCallOptions,
  AttemptRunOutcome,
  AttemptRunOutcomeKind,
  AttemptRunStateUnknown,
  AttemptRunPort,
  AttemptRunRequest,
  AttemptRunResumeRequest,
  AttemptRunStatus,
  AttemptRunStopAnswer,
  AttemptRunStopConfirmation,
  AttemptRunStopRequest,
  AttemptRunYieldProbe,
  ClockPort,
  MyWorkErrorCode,
  OperationMeta,
  Result,
  SessionId,
} from '@dsh-mywork/contracts'
import { isDeepStrictEqual } from 'node:util'
import {
  AGENT_TURN_END_DETAIL_MAX_LENGTH,
  ATTEMPT_RUN_STATE_UNKNOWN,
  ATTEMPT_RUN_STOP,
  ATTEMPT_RUN_YIELDED,
  HARNESS_POLICIES,
  isAgentTurnEndKind,
  type AttemptRunTurnBoundary,
} from '@dsh-mywork/contracts'
import { MyWorkError, confirmRunStop, fail, ok, systemClock } from '@dsh-mywork/core'
import { evidenceIdentifier, getArtifact, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore } from '@dsh-mywork/storage'

/**
 * How long the port waits between two reads of the owner's state.
 *
 * This is the *only* time constant in the module and it never ends a run: it paces
 * the observation and nothing else. A turn that never ends keeps the call pending
 * for as long as the caller tolerates it, and the caller's signal — not this
 * number — is what ends it.
 */
export const ATTEMPT_RUN_POLL_MS = 1_000

/**
 * Default bound on one stop call, in milliseconds.
 *
 * A stop is a bounded question to the owner — unlike {@link run}'s observation,
 * which waits for the turn to end — because a caller that cannot get an answer
 * must go to recovery instead of holding a request open. The bound is clamped to
 * [{@link ATTEMPT_STOP_TIMEOUT_MIN_MS}, {@link ATTEMPT_STOP_TIMEOUT_MAX_MS}].
 */
export const ATTEMPT_STOP_TIMEOUT_MS = 30_000

/** Pacing between two status reads inside a bounded stop, in milliseconds. */
export const ATTEMPT_STOP_POLL_MS = 250

/** Smallest stop bound a caller may ask for, in milliseconds. */
export const ATTEMPT_STOP_TIMEOUT_MIN_MS = 1_000

/** Largest stop bound a caller may ask for, in milliseconds. */
export const ATTEMPT_STOP_TIMEOUT_MAX_MS = 300_000

/** The bound one stop runs with, clamped to what the port promises. */
function stopTimeoutOf(requested: number | undefined): number {
  if (typeof requested !== 'number' || !Number.isSafeInteger(requested)) return ATTEMPT_STOP_TIMEOUT_MS
  return Math.min(ATTEMPT_STOP_TIMEOUT_MAX_MS, Math.max(ATTEMPT_STOP_TIMEOUT_MIN_MS, requested))
}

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
  /** Durable started handles; a configured store must save successfully before observation begins. */
  readonly checkpoints?: AttemptRunCheckpointStore
  /**
   * Book of the sessions MyWork attempts run in (T05-C). When present, a started
   * session is registered to its attempt before its prompt is admitted, so the
   * per-request budget guard sees the run's first model request; a registration
   * that fails refuses the start before any request is made.
   */
  readonly sessions?: AttemptRunSessionBook
  /**
   * Durable decisions read back by attempt (T08-C, plan 24 §7.4).
   *
   * The probe is what tells a yield from a completion: a run whose turn ended
   * `completed` or `blocked` while a pending decision of this attempt exists is a
   * run that stopped for a person, not a settled attempt. Absent means no run is
   * ever recognised as a yield — the safe default for every composition that
   * predates the wait lifecycle.
   */
  readonly yields?: AttemptRunYieldProbe
}

/** Where a started session is bound to the attempt it runs. */
export interface AttemptRunSessionBook {
  /** Bind the session to the attempt; throws when it cannot be bound. */
  register(sessionId: SessionId, attemptId: AttemptId): void | Promise<void>
}

/**
 * What the port remembers about one run it started.
 *
 * The handle is the owner's own reference, and the workspace path is the one the
 * caller handed to `run`: `AttemptRunResumeRequest` carries no worktree, and the
 * owner refuses an adoption that contradicts the workspace it was created for.
 */
export interface AttemptRunCheckpoint {
  /** Handle returned by the owner; what `status` and `resume` are addressed with. */
  readonly handle: AgentRuntimeHandle
  /** Workspace path the run was started with, re-asserted on resume. */
  readonly workspacePath: string
  readonly attemptId: AttemptId
  readonly scope: AgentRunScope
}

/** Persistence of an admitted run; absence never authorizes a replacement session. */
export interface AttemptRunCheckpointStore {
  load(runId: string): AttemptRunCheckpoint | undefined
  save(runId: string, checkpoint: AttemptRunCheckpoint, meta: OperationMeta): void
}

/** Check checkpoint scope before it is allowed to reconfigure an adopted session. */
function isRunScope(value: unknown): value is AgentRunScope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const scope = value as Record<string, unknown>
  if (typeof scope['agentPreset'] !== 'string' || scope['agentPreset'].trim() === '') return false
  if (!Object.keys(scope).every(key => ['agentPreset', 'model', 'permission'].includes(key))) return false
  if (scope['permission'] !== undefined && !(HARNESS_POLICIES as readonly unknown[]).includes(scope['permission'])) return false
  if (scope['model'] === undefined) return true
  if (scope['model'] === null || typeof scope['model'] !== 'object' || Array.isArray(scope['model'])) return false
  const model = scope['model'] as Record<string, unknown>
  return ['provider', 'model'].every(key => typeof model[key] === 'string' && (model[key] as string).trim() !== '')
    && (model['reasoningEffort'] === undefined || (typeof model['reasoningEffort'] === 'string' && model['reasoningEffort'].trim() !== ''))
    && Object.keys(model).every(key => ['provider', 'model', 'reasoningEffort'].includes(key))
}

/**
 * Whether a recorded turn floor is usable: absent (a checkpoint written before
 * floors existed, whose end is then unknown) or a non-negative integer.
 */
function isTurnFloor(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

/**
 * The handle an adoption continues with: the owner's answer, carrying the floor
 * the start recorded. The floor belongs to the run, not to the adoption — a
 * resume admits no prompt, so the turn that answers for the run is still the
 * one above the floor of its start.
 */
function withFloor(adopted: AgentRuntimeHandle, started: AgentRuntimeHandle): AgentRuntimeHandle {
  const { turnFloor: _ignored, ...rest } = adopted
  return started.turnFloor === undefined ? rest : { ...rest, turnFloor: started.turnFloor }
}

/** Store started handles as immutable recovery evidence, using the existing schema. */
export function createAttemptRunCheckpointStore(
  resolve: () => MyWorkStore | undefined,
  clock: ClockPort = systemClock,
): AttemptRunCheckpointStore {
  const schema = 'mywork.attempt-run-checkpoint/v1'
  function store(): MyWorkStore {
    const opened = resolve()
    if (opened === undefined) throw new Error('dsh-mywork: attempt-run checkpoint store is not open')
    return opened
  }
  return Object.freeze({
    load(runId: string): AttemptRunCheckpoint | undefined {
      return store().transaction(tx => {
        const artifactId = evidenceIdentifier(`attempt-run-checkpoint:${runId}`)
        const row = tx.get('SELECT hash FROM artifacts WHERE artifact_id = ?', artifactId)
        if (row === undefined) return undefined
        const artifact = getArtifact(tx, { artifactId, hash: String(row['hash']) })
        const value = JSON.parse(new TextDecoder().decode(artifact.bytes)) as Partial<AttemptRunCheckpoint> & { schema?: string }
        if (artifact.metadata.kind !== 'checkpoint' || value.schema !== schema || value.handle?.runId !== runId
          || typeof value.handle.sessionId !== 'string' || value.handle.sessionId.trim() === ''
          || typeof value.workspacePath !== 'string' || value.workspacePath.trim() === ''
          || typeof value.attemptId !== 'string' || value.attemptId !== artifact.metadata.attemptId
          || !isRunScope(value.scope) || !isTurnFloor(value.handle.turnFloor)) {
          throw new Error(`dsh-mywork: invalid attempt-run checkpoint for "${runId}"`)
        }
        return Object.freeze({ handle: Object.freeze(value.handle), workspacePath: value.workspacePath,
          attemptId: value.attemptId, scope: Object.freeze(value.scope) })
      })
    },
    save(runId: string, checkpoint: AttemptRunCheckpoint, meta: OperationMeta): void {
      if (checkpoint.handle.runId !== runId || !isRunScope(checkpoint.scope) || !isTurnFloor(checkpoint.handle.turnFloor)) {
        throw new Error(`dsh-mywork: invalid attempt-run checkpoint for "${runId}"`)
      }
      store().transaction(tx => {
        const attempt = tx.get('SELECT workspace_id, task_id FROM attempt WHERE attempt_id = ?', checkpoint.attemptId)
        if (attempt === undefined) throw new Error(`dsh-mywork: no attempt "${checkpoint.attemptId}" owns the started run`)
        putArtifact(tx, {
          artifactId: evidenceIdentifier(`attempt-run-checkpoint:${runId}`), kind: 'checkpoint',
          workspaceId: String(attempt['workspace_id']), taskId: String(attempt['task_id']),
          attemptId: checkpoint.attemptId, correlationId: meta.correlationId,
          contentType: 'application/json', bytes: new TextEncoder().encode(JSON.stringify({ schema, ...checkpoint })),
        }, clock.now())
      })
    },
  })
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

/** A turn end detail as the contract allows it: a short identifier, never a message. */
function isTurnEndDetail(detail: unknown): boolean {
  return typeof detail === 'string' && detail !== '' && detail.length <= AGENT_TURN_END_DETAIL_MAX_LENGTH
    && /^[A-Za-z0-9._:/-]+$/.test(detail)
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
  if (options.checkpoints !== undefined && (typeof options.checkpoints?.load !== 'function' || typeof options.checkpoints.save !== 'function')) {
    throw new TypeError('dsh-mywork: an attempt checkpoint store needs load() and save()')
  }
  if (options.yields !== undefined && typeof options.yields?.pendingForAttempt !== 'function') {
    throw new TypeError('dsh-mywork: an attempt-run yield probe needs pendingForAttempt(attemptId)')
  }
  const clock = options.clock ?? systemClock
  /** Runs this process started, by the identifier the owner answered with. */
  const known = new Map<string, AttemptRunCheckpoint>()
  const starting = new Set<string>()
  const find = (runId: string): AttemptRunCheckpoint | undefined => known.get(runId) ?? options.checkpoints?.load(runId)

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

  /** An end the port could not establish: the attempt must not be settled on it. */
  function unknownOf(input: {
    readonly runId: string
    readonly attemptId: AttemptId
    readonly sessionId?: SessionId
    readonly reason: string
  }): AttemptRunStateUnknown {
    return Object.freeze({
      runId: input.runId,
      attemptId: input.attemptId,
      report: ATTEMPT_RUN_STATE_UNKNOWN,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      artifactRefs: NO_ARTIFACTS,
      reason: input.reason,
    })
  }

  /**
   * How one settled run ended, from the owner's last turn end.
   *
   * The end answers for this run only above the handle's floor; a missing floor,
   * a missing or malformed end, an end at or below the floor, and the kinds that
   * do not say what the turn did are all unknown.
   *
   * A `completed` or `blocked` end is checked against the durable yield probe
   * before it becomes an outcome: a turn that ended while a pending decision of
   * this attempt exists is the agent asking a person, not the work finishing
   * (T08-C, plan 24 §7.4). The probe is a durable read; when it refuses, the end
   * is unknown rather than guessed in either direction.
   */
  async function endOf(handle: AgentRuntimeHandle, attemptId: AttemptId, observed: AgentRuntimeStatus): Promise<AttemptRunAnswer> {
    const runId = handle.runId
    const sessionId = observed.sessionId
    const unknown = (why: string): AttemptRunStateUnknown =>
      unknownOf({ runId, attemptId, sessionId, reason: `dsh-mywork: run "${runId}" stopped, but ${why}` })
    const floor = handle.turnFloor
    if (typeof floor !== 'number' || !Number.isSafeInteger(floor) || floor < 0) {
      return unknown('its handle records no turn floor, so no turn end can be bound to it')
    }
    if (observed.turnEndAmbiguous === true) {
      return unknown(`more than one turn was opened above its floor (turn ${floor}), so the end cannot be told to be the run's`)
    }
    const end = observed.lastTurnEnd
    if (end === undefined) return unknown('the owner reported no turn end')
    if (typeof end.turn !== 'number' || !Number.isSafeInteger(end.turn) || !isAgentTurnEndKind(end.kind)) {
      return unknown('the owner reported a malformed turn end')
    }
    // The detail travels into the run's reason and from there into a report:
    // only a short identifier is accepted, whatever runtime produced it.
    if (end.detail !== undefined && !isTurnEndDetail(end.detail)) {
      return unknown('the owner reported a turn end whose detail is not a short code')
    }
    if (end.turn <= floor) {
      return unknown(`its last turn end (turn ${end.turn}) is not above the run's floor (turn ${floor})`)
    }
    // A turn that ended normally while a question of this attempt is still
    // pending is a yield: the run stopped at a confirmed boundary and the
    // person's answer continues the same attempt (ADR-034). Only the two kinds
    // that say "the turn finished" can be a yield; an abort is a stop.
    if (end.kind === 'completed' || end.kind === 'blocked') {
      let asked: { readonly decisionId: string; readonly createdAt: number } | undefined
      try {
        asked = await options.yields?.pendingForAttempt(attemptId)
      } catch (error) {
        return unknown(`its decision record could not be read: ${describe(error)}`)
      }
      if (asked !== undefined) {
        const boundary: AttemptRunTurnBoundary = Object.freeze({
          turnFloor: floor,
          endTurn: end.turn,
          endKind: end.kind,
          ...(end.detail === undefined ? {} : { detail: end.detail }),
          observedAt: clock.now(),
        })
        return Object.freeze({
          runId,
          attemptId,
          report: ATTEMPT_RUN_YIELDED,
          decisionId: asked.decisionId,
          sessionId,
          boundary,
          artifactRefs: NO_ARTIFACTS,
        })
      }
    }
    const said = `turn ${end.turn} ended as "${end.kind}"${end.detail === undefined ? '' : ` (${end.detail})`}`
    switch (end.kind) {
      case 'completed':
        return outcomeOf({ runId, attemptId, outcome: 'completed', sessionId })
      case 'max-tokens':
      case 'error':
      case 'blocked':
        return outcomeOf({ runId, attemptId, outcome: 'failed', sessionId, reason: `dsh-mywork: run "${runId}": ${said}` })
      case 'aborted':
        return outcomeOf({ runId, attemptId, outcome: 'cancelled', sessionId, reason: `dsh-mywork: run "${runId}": ${said}` })
      default:
        return unknown(`${said}, which does not say what the turn did`)
    }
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
   * One stop answer, with only the fields the observation actually has.
   *
   * `confirmed` carries the boundary that proves the run stopped; `unknown`
   * carries why it is unknown and never releases capacity. Both are answers,
   * not exceptions: a stop that could not be confirmed is a fact the caller acts
   * on (pending recovery, escalate), not a crash.
   */
  function stopAnswerOf(input: {
    readonly request: AttemptRunStopRequest
    readonly state: 'confirmed' | 'unknown'
    readonly sessionId?: SessionId
    readonly confirmation?: AttemptRunStopConfirmation
    readonly reason?: string
  }): AttemptRunStopAnswer {
    return Object.freeze({
      report: ATTEMPT_RUN_STOP,
      runId: input.request.runId,
      attemptId: input.request.attemptId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      state: input.state,
      ...(input.confirmation === undefined ? {} : { confirmation: input.confirmation }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    })
  }

  /**
   * Place a durable checkpoint for a run this process may not have started.
   *
   * A run started by an earlier process has a saved handle but no live entry in
   * {@link known}; the owner is asked to adopt the recorded session so `status`
   * and `stop` can address it. A run this process cannot place is refused: a
   * stop that guessed at a session would confirm work nobody observed.
   */
  async function place(
    runId: string,
    meta: OperationMeta,
    signal: AbortSignal | undefined,
  ): Promise<Result<AttemptRunCheckpoint>> {
    if (starting.has(runId)) return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${runId}" is still starting`), meta)
    let placed: AttemptRunCheckpoint | undefined
    try { placed = find(runId) } catch (error) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', describe(error)), meta)
    }
    if (placed === undefined) {
      return unknownRun(runId, 'was not started by this port, so its session cannot be read', meta)
    }
    if (!known.has(runId)) {
      try {
        // The roster cannot classify a detached session; adopt the durable handle
        // before asking it.
        const handle = await owner.resume({ runId, sessionId: placed.handle.sessionId,
          workspacePath: placed.workspacePath, scope: placed.scope }, callOptions(signal))
        placed = { ...placed, handle: withFloor(handle, placed.handle) }
        known.set(runId, placed)
      } catch (error) {
        return fail(
          new MyWorkError(codeOf(error), describe(error), {
            details: { runId, sessionId: placed.handle.sessionId },
            cause: error,
          }),
          meta,
        )
      }
    }
    return ok(placed, meta)
  }

  /**
   * Observe one started run until the owner reports it settled, or the caller
   * aborts.
   *
   * Only these two facts end the wait. A settled run's end comes from its last
   * turn end ({@link endOf}). A status read that refuses ends the wait as an
   * unknown end: without an answer the run's end is unknown, and "unknown" must
   * not be rounded to `completed` — nor to `failed`, which would release work
   * that may still be running. A clock that refuses to pace the wait ends it the
   * same way, because a loop with no wait would hammer the owner instead.
   */
  async function awaitTurnEnd(
    handle: AgentRuntimeHandle,
    attemptId: AttemptId,
    meta: OperationMeta,
    signal: AbortSignal | undefined,
  ): Promise<Result<AttemptRunAnswer>> {
    const unreadable = (what: string, error: unknown): AttemptRunStateUnknown => unknownOf({
      runId: handle.runId,
      attemptId,
      sessionId: handle.sessionId,
      reason: `dsh-mywork: the end of run "${handle.runId}" is unknown: ${what}: ${describe(error)}`,
    })
    for (;;) {
      let observed: AgentRuntimeStatus
      try {
        observed = await owner.status(handle, callOptions(signal))
      } catch (error) {
        if (aborted(signal)) {
          return ok(cancelledOf({ runId: handle.runId, attemptId, sessionId: handle.sessionId }), meta)
        }
        return ok(unreadable('its status could not be read', error), meta)
      }
      if (observed.running === false) {
        return ok(await endOf(handle, attemptId, observed), meta)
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
          return ok(unreadable('its observation could not be paced', error), meta)
        }
      }
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: handle.runId, attemptId, sessionId: handle.sessionId }), meta)
      }
    }
  }

  /** Resolve the single non-conflicting working directory for one run request. */
  function resolveRunWorkspacePath(request: AttemptRunRequest, meta: OperationMeta): Result<string> {
    const wtPath = typeof request.worktree?.path === 'string' && request.worktree.path.trim() !== ''
      ? request.worktree.path
      : undefined
    const wsPath = typeof request.workspacePath === 'string' && request.workspacePath.trim() !== ''
      ? request.workspacePath
      : undefined
    if (wtPath !== undefined && wsPath !== undefined && wtPath !== wsPath) {
      return fail(
        new MyWorkError(
          'CONTRACT_MISMATCH',
          `dsh-mywork: run "${request.runId}" carries conflicting worktree.path ("${wtPath}") and workspacePath ("${wsPath}")`,
          { details: { runId: request.runId, worktreePath: wtPath, workspacePath: wsPath, reason: 'conflicting-run-paths' } },
        ),
        meta,
      )
    }
    const target = wtPath ?? wsPath
    if (target === undefined) {
      return fail(
        new MyWorkError(
          'CONTRACT_MISMATCH',
          `dsh-mywork: run "${request.runId}" needs worktree.path or workspacePath`,
          { details: { runId: request.runId, reason: 'run-workspace-missing' } },
        ),
        meta,
      )
    }
    return ok(target, meta)
  }

  return Object.freeze({
    async run(
      request: AttemptRunRequest,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunAnswer>> {
      const signal = call.signal
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: request.runId, attemptId: request.attemptId }), meta)
      }
      const targetPath = resolveRunWorkspacePath(request, meta)
      if (!targetPath.ok) return targetPath
      const workspacePath = targetPath.value
      if (starting.has(request.runId)) {
        return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${request.runId}" is already starting`), meta)
      }
      starting.add(request.runId)
      try {
        let handle: AgentRuntimeHandle
        let admitted: AttemptRunCheckpoint | undefined
        try {
          if (find(request.runId) !== undefined) {
            return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${request.runId}" already has a started handle; resume it instead`), meta)
          }
          handle = await owner.start(
            {
              runId: request.runId,
              workspacePath,
              prompt: request.prompt,
              scope: request.scope,
            },
            {
              ...callOptions(signal),
              beforePrompt: async session => {
                await options.sessions?.register(session.sessionId, request.attemptId)
                const checkpoint = structuredClone({
                  handle: { runId: request.runId, ...session },
                  workspacePath, attemptId: request.attemptId, scope: request.scope,
                })
                known.set(request.runId, checkpoint)
                options.checkpoints?.save(request.runId, checkpoint, meta)
                admitted = checkpoint
              },
            },
          )
        } catch (error) {
          if (admitted !== undefined) {
            return ok(unknownOf({ runId: request.runId, attemptId: request.attemptId,
              sessionId: admitted.handle.sessionId, reason: `the admitted run's start could not be observed: ${describe(error)}` }), meta)
          }
          return ok(faultOf({ runId: request.runId, attemptId: request.attemptId, error, signal }), meta)
        }
        const checkpoint = structuredClone({ handle, workspacePath, attemptId: request.attemptId, scope: request.scope })
        // Retain the started identity even when persistence or cancellation fails; it must never start twice.
        known.set(request.runId, checkpoint)
        try {
          // The pre-prompt artifact is immutable; adoption resolves the route again.
          if (admitted === undefined) options.checkpoints?.save(handle.runId, checkpoint, meta)
        } catch (error) {
          let reason = `attempt-run checkpoint failed: ${describe(error)}`
          try { await owner.stop(handle) } catch (stopError) { reason += `; cancelling the untracked run failed: ${describe(stopError)}` }
          return ok(outcomeOf({ runId: handle.runId, attemptId: request.attemptId, sessionId: handle.sessionId,
            outcome: 'failed', reason }), meta)
        }
        starting.delete(request.runId)
        return await awaitTurnEnd(handle, request.attemptId, meta, signal)
      } finally {
        starting.delete(request.runId)
      }
    },

    async resume(
      request: AttemptRunResumeRequest,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunAnswer>> {
      if (starting.has(request.runId)) return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${request.runId}" is still starting`), meta)
      const signal = call.signal
      if (aborted(signal)) {
        return ok(cancelledOf({ runId: request.runId, attemptId: request.attemptId }), meta)
      }
      let placed: AttemptRunCheckpoint | undefined
      try { placed = find(request.runId) } catch (error) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', describe(error)), meta)
      }
      if (placed === undefined) {
        return unknownRun(
          request.runId,
          `has no workspace in this process, so session "${request.sessionId}" cannot be adopted`,
          meta,
        )
      }
      if (placed.attemptId !== request.attemptId || placed.handle.sessionId !== request.sessionId
        || !isDeepStrictEqual(placed.scope, request.scope)) {
        return fail(new MyWorkError('TASK_CONFLICT', 'dsh-mywork: the resume request contradicts its started checkpoint'), meta)
      }
      // A resumed session is bound to its attempt again before it is adopted:
      // a checkpoint older than the request book has no binding yet, and a
      // session that cannot be bound must not be run on unguarded.
      if (options.sessions !== undefined) {
        try {
          await options.sessions.register(request.sessionId, request.attemptId)
        } catch (error) {
          return ok(unknownOf({
            runId: request.runId,
            attemptId: request.attemptId,
            sessionId: request.sessionId,
            reason: `dsh-mywork: run "${request.runId}" could not be bound to its attempt, so it was not adopted: ${describe(error)}`,
          }), meta)
        }
      }
      let adopted: AgentRuntimeHandle
      try {
        adopted = await owner.resume(
          {
            runId: request.runId,
            sessionId: request.sessionId,
            workspacePath: placed.workspacePath,
            scope: request.scope,
          },
          callOptions(signal),
        )
      } catch (error) {
        // Only a caller's cancellation or an owner that does not know the session
        // at all says something final; any other failure leaves a turn that may
        // still run, and settling it would free a slot that turn holds.
        if (aborted(signal) || codeOf(error) === 'SESSION_NOT_FOUND') {
          return ok(
            faultOf({ runId: request.runId, attemptId: request.attemptId, sessionId: request.sessionId, error, signal }),
            meta,
          )
        }
        return ok(unknownOf({
          runId: request.runId,
          attemptId: request.attemptId,
          sessionId: request.sessionId,
          reason: `dsh-mywork: run "${request.runId}" could not be adopted, so whether its turn still runs is unknown: ${describe(error)}`,
        }), meta)
      }
      const handle = withFloor(adopted, placed.handle)
      known.set(handle.runId, { ...placed, handle })
      return await awaitTurnEnd(handle, request.attemptId, meta, signal)
    },

    async status(
      runId: string,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunStatus>> {
      const placed = await place(runId, meta, call.signal)
      if (!placed.ok) return fail(placed.error, meta)
      let observed: AgentRuntimeStatus
      try {
        observed = await owner.status(placed.value.handle, callOptions(call.signal))
      } catch (error) {
        return fail(
          new MyWorkError(codeOf(error), describe(error), {
            details: { runId, sessionId: placed.value.handle.sessionId },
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

    async stop(
      request: AttemptRunStopRequest,
      meta: OperationMeta,
      call: AttemptRunCallOptions = {},
    ): Promise<Result<AttemptRunStopAnswer>> {
      const placed = await place(request.runId, meta, call.signal)
      if (!placed.ok) {
        // A run whose checkpoint placed but whose session the owner no longer
        // knows is **dead**, not unknown: `place` adopted the recorded session and
        // the owner refused it as gone, carrying the recorded session id. That is a
        // stop observation — the verdict is the owner's, and the caller's liveness
        // gate decides what a dead session authorises. This is what lets
        // `task.stop-and-cancel` cancel an attempt across a restart: a failed
        // adoption must not be reported as "the stop could not be asked". Any other
        // placement refusal is not an observation of the run and stays a failure.
        const sessionId = placed.error.code === 'SESSION_NOT_FOUND'
          ? placed.error.details?.['sessionId']
          : undefined
        if (typeof sessionId === 'string' && sessionId.trim() !== '') {
          return ok(stopAnswerOf({ request, state: 'unknown', sessionId, reason: 'session-gone' }), meta)
        }
        return fail(placed.error, meta)
      }
      const handle = placed.value.handle
      if (aborted(call.signal)) {
        return ok(stopAnswerOf({ request, state: 'unknown', sessionId: handle.sessionId, reason: 'cleanup-signal-aborted' }), meta)
      }
      // The cleanup controller is the port's own: it links the caller's stop
      // guard to a signal the owner receives, but it is never the observation
      // signal a `run` was given — a stop must not be cancelled by the run's own
      // cancellation, and the run's observation must not be reused to clean up.
      const cleanup = new AbortController()
      const onAbort = (): void => cleanup.abort(call.signal?.reason)
      call.signal?.addEventListener('abort', onAbort, { once: true })
      const timeoutMs = stopTimeoutOf(request.timeoutMs)
      const startedAt = clock.now()
      try {
        try {
          await owner.stop(handle, callOptions(cleanup.signal))
        } catch (error) {
          if (codeOf(error) === 'SESSION_NOT_FOUND') {
            return ok(stopAnswerOf({ request, state: 'unknown', sessionId: handle.sessionId, reason: 'session-gone' }), meta)
          }
          if (aborted(cleanup.signal)) {
            return ok(stopAnswerOf({ request, state: 'unknown', sessionId: handle.sessionId, reason: 'stop-aborted' }), meta)
          }
          return ok(stopAnswerOf({
            request,
            state: 'unknown',
            sessionId: handle.sessionId,
            reason: `stop-refused: ${describe(error)}`,
          }), meta)
        }
        for (;;) {
          let observed: AgentRuntimeStatus
          try {
            observed = await owner.status(handle, callOptions(cleanup.signal))
          } catch (error) {
            if (codeOf(error) === 'SESSION_NOT_FOUND') {
              return ok(stopAnswerOf({ request, state: 'unknown', sessionId: handle.sessionId, reason: 'session-gone' }), meta)
            }
            return ok(stopAnswerOf({
              request,
              state: 'unknown',
              sessionId: handle.sessionId,
              reason: `status-unreadable: ${describe(error)}`,
            }), meta)
          }
          // The confirmation is plan §T08's rule: not running, a readable floor,
          // and exactly one unambiguous turn end above it (`core/attempt-stop.ts`).
          // The port stamps the clock reading; the predicate itself stays pure.
          const confirmation = confirmRunStop({
            running: observed.running,
            ...(handle.turnFloor === undefined ? {} : { turnFloor: handle.turnFloor }),
            ...(observed.lastTurnEnd === undefined ? {} : { lastTurnEnd: observed.lastTurnEnd }),
            ...(observed.turnEndAmbiguous === undefined ? {} : { turnEndAmbiguous: observed.turnEndAmbiguous }),
            observedAt: clock.now(),
          })
          if (confirmation !== undefined) {
            return ok(stopAnswerOf({
              request,
              state: 'confirmed',
              sessionId: observed.sessionId,
              confirmation,
            }), meta)
          }
          if (aborted(cleanup.signal)) {
            return ok(stopAnswerOf({ request, state: 'unknown', sessionId: handle.sessionId, reason: 'stop-aborted' }), meta)
          }
          if (clock.now() - startedAt >= timeoutMs) {
            return ok(stopAnswerOf({ request, state: 'unknown', sessionId: handle.sessionId, reason: 'stop-timeout' }), meta)
          }
          try {
            await clock.sleep(ATTEMPT_STOP_POLL_MS, cleanup.signal)
          } catch {
            // A cancelled sleep is the cleanup signal asking the loop to re-read
            // the abort flag above; any other refusal is retried next pass.
          }
        }
      } finally {
        call.signal?.removeEventListener('abort', onAbort)
        cleanup.abort()
      }
    },
  })
}
