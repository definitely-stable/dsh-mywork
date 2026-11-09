/**
 * The `task.stop-and-cancel` engine (plan 24 §T08, B-37).
 *
 * One operator stop is a durable intent (execution's `task_stop_intent` row) plus
 * an ordered set of observations and effects:
 *
 * ```
 * requested → [owner stop + confirm | terminal attempt | no attempt] → stopping? → stopped
 *   → close reviews / gates → integrating boundary → task moves → cancelled | escalated
 * ```
 *
 * Three rules shape the code below.
 *
 * - **Only a recorded `stopped` phase authorises a task move to `cancelled`** (R6,
 *   plan 24 `:601`). An attempt that a worker settled `cancelled` after an aborted
 *   observation is *not* a stop PASS: the command re-confirms the owner and, when
 *   it cannot, escalates instead of cancelling.
 * - **No external call inside a store transaction** (§10.5). Every graph move,
 *   owner stop, queue withdrawal and git read happens between transactions; the
 *   local transactions write the intent phase, the audit row and the outbox event
 *   around them.
 * - **An integration boundary is never rolled back** (plan 24 `:409`): a landed
 *   commit is finished through the integrator, a landing with the base head is
 *   withdrawn in the ledger, and an indeterminate head becomes a manifest for a
 *   human — no revert, reset or delete is ever issued.
 * @module
 */

import {
  attemptRunId,
  MYWORK_ERROR_CODES,
  TASK_STOP_REASON_MAX_LENGTH,
  type AttemptId,
  type AttemptRecord,
  type AttemptRunPort,
  type AttemptRunStopAnswer,
  type AttemptState,
  type AttemptStopState,
  type ClockPort,
  type ControllerEpoch,
  type DecisionActor,
  type DomainEvent,
  type EpochMs,
  type GitPort,
  type MyWorkErrorCode,
  type MyWorkErrorShape,
  type NeedsAttentionReason,
  type OperationMeta,
  type Result,
  type Task,
  type TaskGraphPort,
  type TaskState,
  type TaskStopAndCancelRequest,
  type TaskStopAndCancelResult,
} from '@dsh-mywork/contracts'
import { canTransitionTask, fail, MyWorkError, ok } from '@dsh-mywork/core'
import {
  advanceIntegrationOperation,
  isNonGitIntegrationStrategy,
  listOpenIntegrationOperations,
  readAttempt,
  readLiveAttempt,
  taskStopRequestDigest,
  type ClaimExecutor,
  type ClaimSaga,
  type IntegrationOperationRecord,
  type ReviewQueue,
  type TaskStopIntent,
  type TaskStopIntentStore,
  type TaskStopPhase,
} from '@dsh-mywork/execution'
import { evidenceIdentifier, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type { AgentLivenessPort } from './agent-liveness.ts'
import type { HumanDecisionCommands } from './human-decision-commands.ts'
import type { IntegrationComposition } from './integration.ts'

/** Correlation every record of this command carries. */
export const TASK_STOP_CORRELATION_ID = 'task-stop'

/** Bound on one owner stop, in milliseconds; the port clamps it further. */
export const TASK_STOP_TIMEOUT_MS = 30_000

/** Times the command re-reads an attempt after a confirmed stop, waiting for the worker. */
export const TASK_STOP_SETTLE_POLLS = 20

/** Pause between the re-reads above, in milliseconds. */
export const TASK_STOP_SETTLE_POLL_MS = 50

/** Prefix of the artifact an indeterminate integrating boundary leaves for a human. */
export const INTEGRATION_CANCEL_MANIFEST_PREFIX = 'integration-cancel-manifest'

/** Short code the owner's reason is recorded under when a stop escalates. */
export const STOP_ESCALATION_REASON: NeedsAttentionReason = 'adapter-unavailable-with-live-attempt'

/** Short code an aborted observation escalates under instead of cancelling (R6). */
export const ABORT_OBSERVATION_REASON: NeedsAttentionReason = 'attempt-recovery-refused'

/** Short code an indeterminate integrating boundary escalates under. */
export const RECONCILIATION_DIVERGENCE_REASON: NeedsAttentionReason = 'reconciliation-divergence'

/**
 * Reason a stop over an in-flight non-Git integration is left pending (full T09).
 *
 * A non-Git operation that has not recorded its durable publication has no Git
 * barrier a stop could verify: there is no commit or target head to compare, and
 * an immutable publication cannot be rolled back by a stop. The boundary is
 * therefore stated as what it is — unverifiable by Git — instead of comparing a
 * head that does not exist and claiming a divergence. The manifest records the
 * exact record; a human finishes or compensates it.
 */
export const NON_GIT_BARRIER_REASON = 'non-git-publication-unverifiable'

/** Launch book of this process, read only to tell an in-flight worker from a detached attempt. */
export interface AttemptLaunchLiveness {
  /** Attempts whose launch is executing in this process right now. */
  activeAttemptIds(): readonly AttemptId[]
}

/** What the engine needs; every seam is resolved per call so a restarted store is followed. */
export interface TaskStopDeps {
  /** The open controller store. */
  readonly store: () => MyWorkStore | undefined
  /** Task graph the task moves and reads go through. */
  readonly graph: () => TaskGraphPort | undefined
  /** Controller epoch this process holds, `undefined` when it holds none. */
  readonly currentEpoch: () => ControllerEpoch | undefined
  /** Claim saga: the only owner of attempt settlement. */
  readonly saga: () => ClaimSaga | undefined
  /** Durable stop intents. */
  readonly stops: () => TaskStopIntentStore | undefined
  /** Attempt run port: the owner stop and its confirmation. */
  readonly runs: () => AttemptRunPort | undefined
  /** Review queue, for withdrawing a review the cancelled work was under. */
  readonly queue: () => ReviewQueue | undefined
  /** Durable human decisions, for closing the gates a stop invalidates. */
  readonly decisions: () => HumanDecisionCommands | undefined
  /** Integration composition, for the commit/no-commit boundary. */
  readonly integration: () => IntegrationComposition | undefined
  /** Git reader of the deployment's target checkout. */
  readonly git: () => GitPort | undefined
  /** Liveness of the platform's live agents. */
  readonly liveness: () => AgentLivenessPort | undefined
  /** The target checkout the integration boundary compares heads in. */
  readonly checkout: () => string | undefined
  /** Launch book, when slice C composes one. */
  readonly launch: () => AttemptLaunchLiveness | undefined
  /** Time source. */
  readonly clock: ClockPort
  /** Write refusal diagnostics to stderr. */
  readonly diagnostics?: boolean
}

/** One recovery pass over the stop intents still owing work. */
export interface TaskStopReconcilePass {
  /** Intents the pass looked at. */
  readonly considered: number
  /** Intents that reached a terminal phase. */
  readonly settled: number
  /** Intents that reached `escalated`. */
  readonly escalated: number
  /** Intents still open (a bounded wait expired, or the pass failed). */
  readonly pending: number
}

/** The engine's surface. */
export interface TaskStopEngine {
  /** Stop one task's work and cancel the task. */
  stopAndCancel(
    request: TaskStopAndCancelRequest,
    actor: DecisionActor,
    meta: OperationMeta,
  ): Promise<Result<TaskStopAndCancelResult>>
  /** Finish the stop intents a crash or a timeout left open. */
  reconcile(meta: OperationMeta): Promise<TaskStopReconcilePass>
}

/** What one attempt observation decided. */
interface AttemptDecision {
  /** What the stop established about the owner. */
  readonly stop: AttemptStopState
  /** Attempt state as the command last read it. */
  readonly attemptState?: AttemptState
  /** Attempt the decision is about. */
  readonly attemptId?: AttemptId
  /** Short code recorded on the intent. */
  readonly detail: string
  /** True when the task may be moved to `cancelled` (R6). */
  readonly allowed: boolean
  /** Attention reason when the stop escalates instead. */
  readonly escalateReason?: NeedsAttentionReason
  /** Human-readable reason carried by a `pending-stop` result. */
  readonly reason?: string
}

/** Refusal codes a caller may see, kept exactly the §42 vocabulary. */
const ERROR_CODES: readonly MyWorkErrorCode[] = MYWORK_ERROR_CODES

/** Whether a value is a non-blank string. */
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Whether a value is a non-negative integer. */
function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** The §42 shape of a thrown value, when it carries one. */
function refusalShape(error: unknown): MyWorkErrorShape | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, message, details } = error as {
    readonly code?: unknown
    readonly message?: unknown
    readonly details?: unknown
  }
  if (typeof code !== 'string' || !(ERROR_CODES as readonly string[]).includes(code)) return undefined
  return Object.freeze({
    code: code as MyWorkErrorCode,
    message: typeof message === 'string' ? message : String(error),
    details: (typeof details === 'object' && details !== null ? details : {}) as Readonly<Record<string, unknown>>,
  })
}

/** Refuse a thrown graph or port value through its own code, or as unavailable. */
function refusalOf(error: unknown): MyWorkError {
  const shape = refusalShape(error)
  return shape === undefined
    ? new MyWorkError(
      'ADAPTER_UNAVAILABLE',
      `dsh-mywork: the stop could not read what it needs: ${String((error as { readonly message?: unknown })?.message ?? error)}`,
    )
    : new MyWorkError(shape.code, shape.message, { details: shape.details })
}

/** The validation refusal of a stop request, before a store is touched. */
function requestRefusal(request: TaskStopAndCancelRequest, actor: DecisionActor, meta: OperationMeta): MyWorkError | undefined {
  if (typeof request !== 'object' || request === null) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command needs a request object')
  }
  if ('actor' in (request as unknown as Record<string, unknown>)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop request names no actor; the server stamps it', {
      details: { field: 'actor', reason: 'actor-not-allowed' },
    })
  }
  if (!text(request.operationId) || request.operationId.trim().length > 128) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command needs an operation id of at most 128 characters')
  }
  if (typeof meta !== 'object' || meta === null || !text(meta.operationId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command needs its operation identity')
  }
  if (meta.operationId !== request.operationId) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: the request and the operation identity name different operations', {
      details: { request: request.operationId, meta: meta.operationId },
    })
  }
  if (!text(request.workspaceId) || !text(request.taskId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command needs a workspace and a task id')
  }
  if (!counter(request.expectedRevision)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command needs the revision the operator saw')
  }
  if (request.expectedControllerEpoch !== undefined && !counter(request.expectedControllerEpoch)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command names no epoch or a usable one')
  }
  if (request.expectedAttemptId !== undefined && !text(request.expectedAttemptId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop command names no attempt or a usable one')
  }
  if (typeof request.reason !== 'string' || request.reason.trim() === '') {
    return new MyWorkError('REASON_REQUIRED', 'dsh-mywork: a stop command needs a reason')
  }
  if (request.reason.trim().length > TASK_STOP_REASON_MAX_LENGTH) {
    return new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: a stop reason is at most ${TASK_STOP_REASON_MAX_LENGTH} characters`)
  }
  if (typeof actor !== 'object' || actor === null || actor.kind !== 'owner' || !text(actor.id)) {
    return new MyWorkError('SECURITY_DENIED', 'dsh-mywork: only the deployment owner may stop a task')
  }
  return undefined
}

/** The detail codes a recorded `stopped` phase can carry. */
const STOPPED_DETAILS = Object.freeze({
  noAttempt: 'no-attempt',
  completed: 'attempt-completed',
  completedDuringStop: 'completed-during-stop',
  ownerConfirmedPrefix: 'owner-confirmed',
  terminalPrefix: 'attempt-terminal',
  revokedPrefix: 'revoked',
})

/** Whether a recorded detail code authorises the task move (R6). */
function authorised(detail: string | undefined): boolean {
  if (detail === undefined) return false
  return detail === STOPPED_DETAILS.noAttempt
    || detail === STOPPED_DETAILS.completed
    || detail === STOPPED_DETAILS.completedDuringStop
    || detail.startsWith(STOPPED_DETAILS.ownerConfirmedPrefix)
    || detail.startsWith(STOPPED_DETAILS.terminalPrefix)
    || detail.startsWith(STOPPED_DETAILS.revokedPrefix)
}

/** The stop state a recorded detail code reports. */
function stopStateOf(detail: string | undefined): AttemptStopState {
  if (detail === undefined) return 'unknown'
  if (detail.startsWith(STOPPED_DETAILS.ownerConfirmedPrefix)) return 'confirmed'
  if (
    detail === STOPPED_DETAILS.noAttempt
    || detail === STOPPED_DETAILS.completed
    || detail === STOPPED_DETAILS.completedDuringStop
    || detail.startsWith(STOPPED_DETAILS.terminalPrefix)
    || detail.startsWith(STOPPED_DETAILS.revokedPrefix)
  ) return 'already-terminal'
  return 'unknown'
}

/**
 * Build the stop engine.
 * @param deps - every seam the command reads or writes through.
 */
export function createTaskStopEngine(deps: TaskStopDeps): TaskStopEngine {
  const now = (): EpochMs => deps.clock.now()
  const diagnostics = deps.diagnostics === true

  /** The seams a call resolved, frozen for the duration of that call. */
  interface Seams {
    readonly store: MyWorkStore
    readonly graph: TaskGraphPort
    readonly saga: ClaimSaga
    readonly stops: TaskStopIntentStore
    readonly queue?: ReviewQueue
    readonly decisions?: HumanDecisionCommands
    readonly integration?: IntegrationComposition
    readonly git?: GitPort
    readonly liveness?: AgentLivenessPort
    readonly runs?: AttemptRunPort
    readonly launch?: AttemptLaunchLiveness
    readonly checkout?: string
    readonly epoch: ControllerEpoch
  }

  /** Resolve every seam the command cannot work without, or the refusal it earns. */
  function resolve(meta: OperationMeta): Result<Seams> {
    const epoch = deps.currentEpoch()
    if (epoch === undefined) {
      return fail(new MyWorkError('LEASE_LOST', 'dsh-mywork: no task is stopped without the controller lease'), meta)
    }
    const store = deps.store()
    if (store === undefined) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the controller store is not open'), meta)
    }
    const graph = deps.graph()
    if (graph === undefined) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: no task graph is composed'), meta)
    }
    const saga = deps.saga()
    if (saga === undefined) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: no claim saga is composed'), meta)
    }
    const stops = deps.stops()
    if (stops === undefined) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the stop-intent store is not open'), meta)
    }
    const queue = deps.queue()
    const decisions = deps.decisions()
    const integration = deps.integration()
    const git = deps.git()
    const liveness = deps.liveness()
    const runs = deps.runs()
    const launch = deps.launch()
    const checkout = deps.checkout()
    return ok(Object.freeze({
      store,
      graph,
      saga,
      stops,
      ...(queue === undefined ? {} : { queue }),
      ...(decisions === undefined ? {} : { decisions }),
      ...(integration === undefined ? {} : { integration }),
      ...(git === undefined ? {} : { git }),
      ...(liveness === undefined ? {} : { liveness }),
      ...(runs === undefined ? {} : { runs }),
      ...(launch === undefined ? {} : { launch }),
      ...(checkout === undefined ? {} : { checkout }),
      epoch,
    }), meta)
  }

  /** Read the task, refusing with the graph's own code. */
  async function readTask(seams: Seams, taskId: string): Promise<Task> {
    try {
      const task = await seams.graph.get(taskId)
      if (task === undefined || typeof task !== 'object' || !text(task.id)) {
        throw new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the graph answered no task for "${taskId}"`)
      }
      return task
    } catch (error) {
      throw refusalOf(error)
    }
  }

  /** The attempt this stop must address, best observation first. */
  function resolveAttempt(seams: Seams, task: Task, intent: Pick<TaskStopIntent, 'attemptId'>): AttemptRecord | undefined {
    const candidates = [task.activeAttemptId, intent.attemptId, seams.saga.attemptOf(task.id)?.id]
    for (const candidate of candidates) {
      if (candidate === undefined) continue
      const record = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, candidate))
      if (record !== undefined) return record
    }
    // A settled attempt is still the fact a review or an integration is about:
    // read the newest one the task's reviews name, so a `reviewing` task knows
    // which attempt it is cancelling.
    const reviews = seams.queue?.queueOf(task.id) ?? []
    for (let index = reviews.length - 1; index >= 0; index -= 1) {
      const review = reviews[index]
      if (review === undefined) continue
      const record = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, review.attemptId))
      if (record !== undefined) return record
    }
    const ledger = openLedgerOf(seams, task.id)
    const first = ledger[0]
    if (first !== undefined) {
      return seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, first.attemptId))
    }
    return undefined
  }

  /** Every open integration ledger row of one task. */
  function openLedgerOf(seams: Seams, taskId: string): readonly IntegrationOperationRecord[] {
    return seams.store.read(reader =>
      listOpenIntegrationOperations(reader as unknown as ClaimExecutor).filter(operation => operation.taskId === taskId))
  }

  /** Whether a launch of this process is executing the attempt right now. */
  function inFlight(seams: Seams, attemptId: AttemptId): boolean {
    return seams.launch?.activeAttemptIds().includes(attemptId) === true
  }

  /** What one owner-stop attempt established. */
  interface StopOwnerResult {
    /** The owner's answer, when the port answered one. */
    readonly answer?: AttemptRunStopAnswer
    /** Why no answer exists (`stop-refused:<code>`, `stop-unavailable`, `stop-threw`). */
    readonly failure?: string
  }

  /** Stop the owner and read its answer. */
  async function stopOwner(seams: Seams, attempt: AttemptRecord, meta: OperationMeta): Promise<StopOwnerResult> {
    const runs = seams.runs
    if (runs === undefined) return Object.freeze({ failure: 'stop-unavailable' })
    try {
      const answered = await runs.stop(
        Object.freeze({ runId: attemptRunId(attempt.id), attemptId: attempt.id, timeoutMs: TASK_STOP_TIMEOUT_MS }),
        meta,
      )
      if (!answered.ok) return Object.freeze({ failure: `stop-refused:${answered.error.code}` })
      return Object.freeze({ answer: answered.value })
    } catch (error) {
      if (diagnostics) process.stderr.write(`dsh-mywork: owner stop of attempt "${attempt.id}" threw: ${String(error)}\n`)
      return Object.freeze({ failure: `stop-threw:${String((error as { readonly message?: unknown })?.message ?? error)}` })
    }
  }

  /**
   * Whether the platform proves the session that ran this attempt is gone.
   *
   * Only a positive `isLive(...) === false` proves a dead session. An absent
   * liveness seam, an absent session id, or a throwing registry are all
   * "unreadable", and an unreadable observation never authorises a cancel (plan
   * 24 `:407`, BC §3.7: unknown liveness is not dead liveness).
   */
  function provedDead(seams: Seams, answer: AttemptRunStopAnswer | undefined): boolean {
    const sessionId = answer?.sessionId
    const liveness = seams.liveness
    if (sessionId === undefined || liveness === undefined) return false
    try {
      return liveness.isLive(sessionId) === false
    } catch {
      return false
    }
  }

  /** Wait a bounded number of reads for the worker that owns the run to settle it. */
  async function settleWithin(seams: Seams, attemptId: AttemptId): Promise<AttemptRecord | undefined> {
    let observed = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, attemptId))
    for (let poll = 0; poll < TASK_STOP_SETTLE_POLLS && observed !== undefined && observed.settledAt === undefined; poll += 1) {
      if (poll + 1 < TASK_STOP_SETTLE_POLLS) await deps.clock.sleep(TASK_STOP_SETTLE_POLL_MS)
      observed = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, attemptId))
    }
    return observed
  }

  /** Take a detached attempt's lease away through the saga's own recovery path. */
  async function revokeDetached(seams: Seams, attempt: AttemptRecord, reason: string): Promise<boolean> {
    try {
      const revoked = await seams.saga.revoke({
        operationId: attempt.operationId,
        action: 'revoke',
        decision: { decidedBy: 'operator-stop', reason, at: now() },
      })
      if (!revoked.ok && diagnostics) {
        process.stderr.write(`dsh-mywork: revoking attempt "${attempt.id}" refused: ${revoked.error.code}\n`)
      }
      return revoked.ok
    } catch {
      return false
    }
  }

  /** Settle a detached, confirmed-stopped attempt as cancelled. */
  async function settleDetached(seams: Seams, attempt: AttemptRecord): Promise<boolean> {
    try {
      const settled = await seams.saga.settle({
        authority: {
          attemptId: attempt.id,
          expectedRevision: attempt.revision,
          expectedFence: attempt.fence,
          controllerEpoch: attempt.controllerEpoch,
          at: now(),
        },
        to: 'cancelled',
        meta: Object.freeze({
          operationId: attempt.operationId,
          correlationId: `${TASK_STOP_CORRELATION_ID}:${attempt.operationId}`,
          controllerEpoch: attempt.controllerEpoch,
        }),
      })
      return settled.ok
    } catch {
      return false
    }
  }

  /** Advance one intent, refusing through its own typed answer. */
  function advance(
    seams: Seams,
    intent: TaskStopIntent,
    to: TaskStopPhase,
    detail: string,
    meta: OperationMeta,
    extras: { readonly attemptId?: AttemptId; readonly result?: TaskStopAndCancelResult; readonly events?: readonly DomainEvent[] } = {},
  ): Result<TaskStopIntent> {
    // A recovery pass can re-observe a phase a previous pass already recorded
    // (an answer arrived twice, a crash landed the write but not the answer).
    // Recording the same phase twice is the same fact: it is answered as the
    // stored row rather than refused, which is what keeps the pass idempotent.
    if (intent.phase === to) return ok(intent, meta)
    return seams.stops.advance(intent.operationId, intent.phase, to, {
      at: now(),
      detail,
      ...(extras.attemptId === undefined ? {} : { attemptId: extras.attemptId }),
      ...(extras.result === undefined ? {} : { result: extras.result }),
      ...(extras.events === undefined ? {} : { events: extras.events }),
    }, meta)
  }

  /**
   * Observe the attempt and decide what the stop establishes.
   *
   * Advances the intent into `stopping` before the owner is touched (§5.2) and,
   * for a step that needs no owner answer, straight into `stopped`; the caller
   * closes the phase once it has an answer to record.
   */
  async function observeAttempt(
    seams: Seams,
    intent: TaskStopIntent,
    task: Task,
    meta: OperationMeta,
  ): Promise<Result<{ readonly decision: AttemptDecision; readonly intent: TaskStopIntent }>> {
    const attempt = resolveAttempt(seams, task, intent)
    const escalate = (reason: NeedsAttentionReason, detail: string, answer?: AttemptRunStopAnswer): AttemptDecision => Object.freeze({
      stop: 'unknown' as const,
      ...(attempt === undefined ? {} : { attemptId: attempt.id, attemptState: attempt.state }),
      detail,
      allowed: false,
      escalateReason: reason,
      ...(answer?.reason === undefined ? {} : { reason: answer.reason }),
    })

    if (attempt === undefined) {
      const moved = advance(seams, intent, 'stopped', STOPPED_DETAILS.noAttempt, meta)
      if (!moved.ok) return moved
      return ok(Object.freeze({
        intent: moved.value,
        decision: Object.freeze({ stop: 'already-terminal' as const, detail: STOPPED_DETAILS.noAttempt, allowed: true }),
      }), meta)
    }

    if (attempt.settledAt !== undefined) {
      if (attempt.state === 'completed') {
        const moved = advance(seams, intent, 'stopped', STOPPED_DETAILS.completed, meta, { attemptId: attempt.id })
        if (!moved.ok) return moved
        return ok(Object.freeze({
          intent: moved.value,
          decision: Object.freeze({ stop: 'already-terminal' as const, attemptId: attempt.id, attemptState: attempt.state, detail: STOPPED_DETAILS.completed, allowed: true }),
        }), meta)
      }
      // Any other settled state needs the owner's own answer (R6).
      const owner = await stopOwner(seams, attempt, meta)
      if (owner.answer?.state === 'confirmed') {
        const detail = `${STOPPED_DETAILS.ownerConfirmedPrefix}:${owner.answer.confirmation?.endKind ?? 'terminal'}`
        const moved = advance(seams, intent, 'stopped', detail, meta, { attemptId: attempt.id })
        if (!moved.ok) return moved
        return ok(Object.freeze({
          intent: moved.value,
          decision: Object.freeze({ stop: 'confirmed' as const, attemptId: attempt.id, attemptState: attempt.state, detail, allowed: true }),
        }), meta)
      }
      // A vanished session is not a confirmation. Only the liveness port proving
      // the session dead turns it into an admissible cancel; anything less
      // escalates and keeps the task out of `cancelled` (R6).
      if (owner.answer?.reason === 'session-gone' && provedDead(seams, owner.answer)) {
        const detail = `${STOPPED_DETAILS.terminalPrefix}-session-dead:${attempt.state}`
        const moved = advance(seams, intent, 'stopped', detail, meta, { attemptId: attempt.id })
        if (!moved.ok) return moved
        return ok(Object.freeze({
          intent: moved.value,
          decision: Object.freeze({ stop: 'already-terminal' as const, attemptId: attempt.id, attemptState: attempt.state, detail, allowed: true }),
        }), meta)
      }
      return ok(Object.freeze({
        intent,
        decision: escalate(
          ABORT_OBSERVATION_REASON,
          owner.failure === undefined ? `settled-unconfirmed:${attempt.state}` : `${owner.failure}:settled:${attempt.state}`,
          owner.answer,
        ),
      }), meta)
    }

    // A live attempt: `stopping` is written before the owner is touched.
    const stopping = advance(seams, intent, 'stopping', 'owner-stop', meta, { attemptId: attempt.id })
    if (!stopping.ok) return stopping
    const owner = await stopOwner(seams, attempt, meta)
    if (owner.failure !== undefined) {
      // A refused or throwing owner port is not a success: the stop goes to a
      // pending recovery, never to a cancelled task.
      return ok(Object.freeze({ intent: stopping.value, decision: escalate(STOP_ESCALATION_REASON, owner.failure) }), meta)
    }
    const answer = owner.answer as AttemptRunStopAnswer
    if (answer.state === 'confirmed') {
      const detail = `${STOPPED_DETAILS.ownerConfirmedPrefix}:${answer.confirmation?.endKind ?? 'unknown'}`
      return ok(Object.freeze({
        intent: stopping.value,
        decision: Object.freeze({ stop: 'confirmed' as const, attemptId: attempt.id, attemptState: attempt.state, detail, allowed: true }),
      }), meta)
    }

    // Not confirmed. Two admissible ways out remain: a natural completion
    // observed after the stop, or a session the platform says is gone (the claim
    // saga then revokes it exactly as the reaper would).
    const after = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, attempt.id))
    if (after?.settledAt !== undefined && after.state === 'completed') {
      return ok(Object.freeze({
        intent: stopping.value,
        decision: Object.freeze({
          stop: 'unknown' as const,
          attemptId: after.id,
          attemptState: after.state,
          detail: STOPPED_DETAILS.completedDuringStop,
          allowed: true,
        }),
      }), meta)
    }
    if (after?.settledAt !== undefined && answer.reason === 'session-gone' && provedDead(seams, answer)) {
      // A worker settled the attempt on an observation nobody confirmed, but the
      // platform now proves the session dead: that is the confirmation R6 asks
      // for, recorded as such.
      const detail = `${STOPPED_DETAILS.terminalPrefix}-session-dead:${after.state}`
      return ok(Object.freeze({
        intent: stopping.value,
        decision: Object.freeze({
          stop: 'already-terminal' as const,
          attemptId: after.id,
          attemptState: after.state,
          detail,
          allowed: true,
        }),
      }), meta)
    }
    if (after?.settledAt !== undefined) {
      // A worker settled it on an aborted observation: that is not a stop PASS
      // (plan 24 `:601`, R6).
      return ok(Object.freeze({ intent: stopping.value, decision: escalate(ABORT_OBSERVATION_REASON, `aborted-observation:${after.state}`, answer) }), meta)
    }
    if (answer.reason === 'session-gone') {
      // A vanished session is only evidence of a stopped run when the liveness
      // port says the session is dead. Without that proof the stop is unknown and
      // the task must not be cancelled (plan 24 `:407`: capacity/ownership are not
      // released as if the process died).
      if (!provedDead(seams, answer)) {
        return ok(Object.freeze({ intent: stopping.value, decision: escalate(STOP_ESCALATION_REASON, 'session-gone-unproved', answer) }), meta)
      }
      if (inFlight(seams, attempt.id)) {
        // A worker holds the launch; the intent stays open, so admission stays
        // closed while recovery waits for the worker's settlement.
        return ok(Object.freeze({
          intent: stopping.value,
          decision: Object.freeze({
            stop: 'unknown' as const,
            attemptId: attempt.id,
            attemptState: attempt.state,
            detail: 'session-dead-in-flight',
            allowed: false,
            reason: 'session-gone',
          }),
        }), meta)
      }
      // The attempt is detached. A settled saga is closed through the settlement
      // callback; an open one through the revoke decision (BC §3.7).
      const detail = `${STOPPED_DETAILS.revokedPrefix}-session-dead`
      if (await settleDetached(seams, attempt) || await revokeDetached(seams, attempt, 'operator-stop: session proved dead')) {
        return ok(Object.freeze({
          intent: stopping.value,
          decision: Object.freeze({
            stop: 'already-terminal' as const,
            attemptId: attempt.id,
            attemptState: attempt.state,
            detail,
            allowed: true,
          }),
        }), meta)
      }
      return ok(Object.freeze({ intent: stopping.value, decision: escalate(STOP_ESCALATION_REASON, 'revoke-refused', answer) }), meta)
    }
    return ok(Object.freeze({ intent: stopping.value, decision: escalate(STOP_ESCALATION_REASON, `stop-unknown:${answer.reason ?? 'unknown'}`, answer) }), meta)
  }

  /** Close every live review claim of the task, re-reading once on a moved row. */
  async function closeReviews(seams: Seams, taskId: string, meta: OperationMeta): Promise<{ readonly closed: readonly string[]; readonly failure?: MyWorkError }> {
    const queue = seams.queue
    if (queue === undefined) return Object.freeze({ closed: [] })
    let claims
    try {
      claims = queue.queueOf(taskId)
    } catch (error) {
      return Object.freeze({ closed: [], failure: refusalOf(error) })
    }
    const closed: string[] = []
    for (const claim of claims) {
      if (!['queued', 'claimed', 'reviewing', 'needs-evidence', 'approved'].includes(claim.state)) continue
      let current = claim
      let revision = claim.revision
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const withdrawn = queue.cancelReview({
          reviewId: current.reviewId,
          expectedRevision: revision,
          reason: 'task-cancelled',
          meta,
        })
        if (withdrawn.ok) {
          closed.push(current.reviewId)
          break
        }
        if (withdrawn.error.code === 'STALE_REVISION') {
          const reread = queue.reviewOf(current.reviewId)
          if (reread === undefined) break
          current = reread
          revision = reread.revision
          continue
        }
        // An approved review cannot be withdrawn; it is the row the stop applies
        // (acceptance row 15). Anything else is a refusal the graph move will
        // observe rather than paper over.
        if (withdrawn.error.code === 'TASK_CONFLICT' && current.state === 'approved') break
        return Object.freeze({ closed, failure: refusalOf(withdrawn.error) })
      }
    }
    return Object.freeze({ closed })
  }

  /** Close every pending decision of the task; a gate closed elsewhere is not a failure. */
  function closeDecisions(seams: Seams, task: Task, meta: OperationMeta): { readonly closed: readonly string[]; readonly failure?: MyWorkError } {
    const decisions = seams.decisions
    if (decisions === undefined) return Object.freeze({ closed: [] })
    const pending = decisions.pending(task.workspaceId, meta, task.id)
    if (!pending.ok) return Object.freeze({ closed: [], failure: refusalOf(pending.error) })
    const closed: string[] = []
    for (const decision of pending.value.decisions) {
      const withdrawn = decisions.cancel(decision.decisionId, {
        workspaceId: task.workspaceId,
        expectedRevision: decision.revision,
        reason: 'task-cancelled',
      }, meta)
      if (withdrawn.ok) {
        closed.push(decision.decisionId)
        continue
      }
      if (withdrawn.error.code === 'GATE_CANCELLED'
        || withdrawn.error.code === 'GATE_ALREADY_ANSWERED'
        || withdrawn.error.code === 'STALE_REVISION'
        || withdrawn.error.code === 'GATE_EXPIRED') continue
      return Object.freeze({ closed, failure: refusalOf(withdrawn.error) })
    }
    return Object.freeze({ closed })
  }

  /** Write the manifest an indeterminate integrating boundary leaves for a human. */
  function writeIntegrationManifest(
    seams: Seams,
    intent: TaskStopIntent,
    operation: IntegrationOperationRecord,
    observedHead: string | undefined,
    at: EpochMs,
  ): string {
    const artifactId = evidenceIdentifier(
      `${INTEGRATION_CANCEL_MANIFEST_PREFIX}-${intent.operationId}-${operation.operationId}`,
    )
    const manifest = {
      kind: INTEGRATION_CANCEL_MANIFEST_PREFIX,
      operationId: intent.operationId,
      taskId: intent.taskId,
      integrationOperationId: operation.operationId,
      ledger: operation,
      observedHead: observedHead ?? null,
      baseSha: operation.baseSha,
      approvedHeadSha: operation.approvedHeadSha,
      reason: intent.reason,
      requestedAt: intent.requestedAt,
    }
    seams.store.transaction(tx => {
      putArtifact(
        tx,
        {
          artifactId,
          kind: 'checkpoint',
          workspaceId: intent.workspaceId,
          correlationId: intent.correlationId,
          contentType: 'application/json',
          bytes: new TextEncoder().encode(JSON.stringify(manifest)),
        },
        at,
      )
    })
    return artifactId
  }

  /** Resolve what the integrating boundary allows, without ever writing to git. */
  async function integratingBoundary(
    seams: Seams,
    intent: TaskStopIntent,
    task: Task,
    meta: OperationMeta,
  ): Promise<Result<{
    readonly outcome: 'cancelled' | 'already-completed' | 'pending-stop'
    readonly operationId?: string
    readonly reason?: string
    readonly manifestId?: string
  }>> {
    const open = openLedgerOf(seams, task.id)
    if (open.length === 0) {
      // `integrating` without a ledger row: the operation was never admitted, so
      // there is nothing to finish and nothing to compare.
      return ok(Object.freeze({ outcome: 'cancelled' as const, reason: 'no-integration-operation' }), meta)
    }
    if (open.length > 1) {
      return ok(Object.freeze({ outcome: 'pending-stop' as const, reason: RECONCILIATION_DIVERGENCE_REASON }), meta)
    }
    const operation = open[0] as IntegrationOperationRecord
    const committed = operation.commitSha !== null || operation.landedHeadSha !== null
    if (committed || operation.state === 'landed' || operation.state === 'gated') {
      const integration = seams.integration
      if (integration === undefined) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: an integration landed and no integrator is composed to finish it'), meta)
      }
      // The integrator looks its operation up by `meta.operationId` — the ledger's
      // own id, not the stop's. Passing the stop's identity here was exactly how a
      // landed integration could never be finished (`integration-not-found`).
      const finalizeMeta: OperationMeta = Object.freeze({
        operationId: operation.operationId,
        correlationId: intent.correlationId,
        controllerEpoch: seams.epoch,
      })
      let finalized
      try {
        finalized = await integration.finalize({ expectedRevision: task.revision, meta: finalizeMeta })
      } catch (error) {
        return ok(Object.freeze({
          outcome: 'pending-stop' as const,
          operationId: operation.operationId,
          reason: `integration-finalize-threw:${String((error as { readonly code?: unknown })?.code ?? 'error')}`,
        }), meta)
      }
      if (!finalized.ok) {
        // A landed commit is never rolled back and never cancelled: the refused
        // last step is a human's to finish (plan 24 `:409`).
        return ok(Object.freeze({
          outcome: 'pending-stop' as const,
          operationId: operation.operationId,
          reason: `integration-finalize-refused:${finalized.error.code}`,
        }), meta)
      }
      // Full T09/D-review F2: an `ok` finalize is completion only when the graph
      // actually reached `done`. The Git path cannot answer `ok` without that
      // transition, but a non-Git operation can — a pending work acceptance is a
      // successful **non-terminal** outcome (row open, task `integrating`). The
      // boundary therefore reads the task after the finalize instead of trusting
      // `ok`: anything short of `done` is a pending stop on the existing escalation
      // path, never `already-completed` and never a closed stop intent.
      let after: Task
      try {
        after = await readTask(seams, task.id)
      } catch (error) {
        return ok(Object.freeze({
          outcome: 'pending-stop' as const,
          operationId: operation.operationId,
          reason: `integration-finalize-unreadable:${String((error as { readonly code?: unknown })?.code ?? 'error')}`,
        }), meta)
      }
      if (after.state === 'done') {
        return ok(Object.freeze({ outcome: 'already-completed' as const, operationId: operation.operationId }), meta)
      }
      return ok(Object.freeze({
        outcome: 'pending-stop' as const,
        operationId: operation.operationId,
        reason: `integration-finalize-incomplete:${after.state}`,
      }), meta)
    }
    // Full T09 (plan 28 §D1): a non-Git operation that has not recorded its
    // publication-ledger `landed` state has no Git barrier this stop can verify —
    // there is no commit and no target head to compare, and an immutable
    // publication is not something a stop may "roll back". Rather than compare a
    // head that does not exist and call the result a divergence, the boundary is
    // stated honestly: the stop is left pending for the operator, with the manifest
    // recording the exact record it could not settle (no claimed rollback, no
    // silent cancellation, no fabricated Git effect). The same operation is later
    // finished by the ordinary continuation pass if it reaches its durable state.
    if (isNonGitIntegrationStrategy(operation.strategy)) {
      const manifestId = writeIntegrationManifest(seams, intent, operation, undefined, now())
      return ok(Object.freeze({
        outcome: 'pending-stop' as const,
        operationId: operation.operationId,
        reason: NON_GIT_BARRIER_REASON,
        manifestId,
      }), meta)
    }
    // `landing` with no commit: the barrier decides. Equal heads mean the landing
    // never happened and the ledger may be withdrawn; different or unreadable
    // heads mean a human must finish or compensate — never a revert here.
    let head: string | undefined
    if (seams.git !== undefined && seams.checkout !== undefined) {
      try {
        const resolved = await seams.git.resolveHead(seams.checkout, meta)
        if (resolved.ok) head = resolved.value
      } catch {
        head = undefined
      }
    }
    if (head !== undefined && head === operation.baseSha) {
      const advanced = seams.store.transaction(tx =>
        advanceIntegrationOperation(tx as unknown as ClaimExecutor, operation.operationId, 'landing', {
          state: 'cancelled',
          refusal: JSON.stringify({
            code: 'GATE_CANCELLED',
            message: `dsh-mywork: the integration of task "${task.id}" was withdrawn by an operator before any commit`,
            details: { operationId: operation.operationId, taskId: task.id, reason: 'task-cancelled' },
          }),
          at: now(),
        }))
      if (!advanced) {
        return ok(Object.freeze({ outcome: 'pending-stop' as const, operationId: operation.operationId, reason: 'ledger-moved' }), meta)
      }
      return ok(Object.freeze({ outcome: 'cancelled' as const, operationId: operation.operationId, reason: 'barrier-confirmed' }), meta)
    }
    const manifestId = writeIntegrationManifest(seams, intent, operation, head, now())
    return ok(Object.freeze({
      outcome: 'pending-stop' as const,
      operationId: operation.operationId,
      reason: RECONCILIATION_DIVERGENCE_REASON,
      manifestId,
    }), meta)
  }

  /** One guarded graph move, with the revision the caller observed. */
  async function transitionOnce(
    seams: Seams,
    task: Task,
    to: TaskState,
    meta: OperationMeta,
  ): Promise<Result<{ readonly task: Task; readonly events: readonly DomainEvent[] }>> {
    try {
      const moved = await seams.graph.transition({ id: task.id, to, meta, expectedRevision: task.revision })
      const event: DomainEvent = Object.freeze({
        type: 'task.state.changed',
        payload: Object.freeze({ taskId: task.id, from: task.state, to, revision: moved.revision, at: now() }),
      })
      return ok(Object.freeze({ task: moved, events: Object.freeze([event]) }), meta)
    } catch (error) {
      return fail(refusalOf(error), meta)
    }
  }

  /** Move the task through the path its origin state allows, one guarded call per edge. */
  async function moveTask(
    seams: Seams,
    from: Task,
    path: readonly TaskState[],
    meta: OperationMeta,
  ): Promise<Result<{ readonly task: Task; readonly events: readonly DomainEvent[] }>> {
    let task = from
    const events: DomainEvent[] = []
    for (const to of path) {
      if (task.state === to) continue
      if (!canTransitionTask(task.state, to)) {
        return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: task "${task.id}" cannot move from "${task.state}" to "${to}"`, {
          details: { taskId: task.id, from: task.state, to, reason: 'task-moved' },
        }), meta)
      }
      const moved = await transitionOnce(seams, task, to, meta)
      if (!moved.ok) return moved
      task = moved.value.task
      events.push(...moved.value.events)
    }
    return ok(Object.freeze({ task, events: Object.freeze(events) }), meta)
  }

  /** The move path for a task the stop may cancel, or `undefined` for a state it cannot. */
  function cancelPath(state: TaskState): readonly TaskState[] | undefined {
    switch (state) {
      case 'assigned':
      case 'executing':
        return ['ready', 'cancelled']
      case 'integrating':
        return ['needs-attention', 'cancelled']
      case 'draft':
      case 'planned':
      case 'ready':
      case 'blocked':
      case 'changes-requested':
      case 'failed':
      case 'awaiting-review':
      case 'reviewing':
      case 'approved':
      case 'needs-attention':
        return ['cancelled']
      default:
        return undefined
    }
  }

  /** Escalate the stop: move the task to `needs-attention` when the graph allows it. */
  async function escalateTask(seams: Seams, task: Task, meta: OperationMeta): Promise<{ readonly task?: Task; readonly events: readonly DomainEvent[] }> {
    if (!canTransitionTask(task.state, 'needs-attention')) return Object.freeze({ events: [] })
    const moved = await transitionOnce(seams, task, 'needs-attention', meta)
    return moved.ok ? Object.freeze({ task: moved.value.task, events: moved.value.events }) : Object.freeze({ events: [] })
  }

  /** Close one intent as escalated, with the result a replay answers. */
  function closeEscalated(
    seams: Seams,
    intent: TaskStopIntent,
    detail: string,
    result: TaskStopAndCancelResult,
    events: readonly DomainEvent[],
    meta: OperationMeta,
  ): Result<TaskStopAndCancelResult> {
    const from = intent.phase
    if (from === 'escalated') return ok(result, meta)
    const closed = advance(seams, intent, 'escalated', detail, meta, { result, events })
    return closed.ok ? ok(result, meta) : closed
  }

  /** Build the `pending-stop` answer an escalation hands a replay. */
  function escalationResult(
    intent: TaskStopIntent,
    origin: TaskState,
    task: Task | undefined,
    decision: AttemptDecision,
    currentTask: Task,
    extra: { readonly decisionId?: string; readonly integrationOperationId?: string; readonly reason?: string } = {},
  ): TaskStopAndCancelResult {
    return Object.freeze({
      operationId: intent.operationId,
      outcome: 'pending-stop',
      taskId: intent.taskId,
      fromState: origin,
      taskState: task?.state ?? currentTask.state,
      taskRevision: task?.revision ?? currentTask.revision,
      ...(decision.attemptId === undefined ? {} : { attemptId: decision.attemptId }),
      ...(decision.attemptState === undefined ? {} : { attemptState: decision.attemptState }),
      stop: decision.stop,
      ...(extra.decisionId === undefined ? {} : { decisionId: extra.decisionId }),
      ...(extra.integrationOperationId === undefined ? {} : { integrationOperationId: extra.integrationOperationId }),
      reason: extra.reason ?? decision.reason ?? decision.escalateReason ?? decision.detail,
    })
  }

  /** Drive one intent from its recorded phase to its terminal phase. */
  async function runIntent(intent: TaskStopIntent, meta: OperationMeta): Promise<Result<TaskStopAndCancelResult>> {
    const resolved = resolve(meta)
    if (!resolved.ok) return resolved
    const seams = resolved.value
    let current = intent

    let task: Task
    try {
      task = await readTask(seams, current.taskId)
    } catch (error) {
      return fail(refusalOf(error), meta)
    }
    const origin = task.state
    if (origin === 'done' || origin === 'cancelled' || origin === 'superseded') {
      const result: TaskStopAndCancelResult = Object.freeze({
        operationId: current.operationId,
        outcome: 'already-terminal',
        taskId: current.taskId,
        fromState: origin,
        taskState: origin,
        taskRevision: task.revision,
        ...(current.attemptId === undefined ? {} : { attemptId: current.attemptId }),
        stop: stopStateOf(current.detail),
        reason: 'task-terminal',
      })
      const closed = advance(seams, current, 'cancelled', 'task-terminal', meta, { result })
      if (!closed.ok) return closed
      return ok(result, meta)
    }
    // A requested intent whose task moved is NOT refused here: the fresh-call
    // validation already refused a stale request before the intent existed, so a
    // moved revision at this point means a concurrent writer (or a crash between
    // the write and the decision). BC §5.3 is explicit that recovery re-reads the
    // task and continues — refusing would leave the intent open and the task's
    // admission closed forever (`UNSCHEDULABLE/task-stopping`).

    let decision: AttemptDecision
    if (current.phase === 'stopped') {
      decision = Object.freeze({
        stop: stopStateOf(current.detail),
        ...(current.attemptId === undefined ? {} : { attemptId: current.attemptId }),
        detail: current.detail ?? 'stopped',
        allowed: authorised(current.detail),
        ...(authorised(current.detail) ? {} : { escalateReason: ABORT_OBSERVATION_REASON }),
      })
    } else {
      const observed = await observeAttempt(seams, current, task, meta)
      if (!observed.ok) return observed
      decision = observed.value.decision
      const reread = seams.stops.intentOf(current.operationId)
      if (reread === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the stop intent "${current.operationId}" disappeared`), meta)
      }
      current = reread
      if (current.phase === 'escalated') {
        // A concurrent pass (recovery) already escalated this intent.
        const stored = current.result
        return stored === undefined
          ? fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: the stop intent "${current.operationId}" escalated without a result`), meta)
          : ok(Object.freeze({ ...stored, replayed: true }), meta)
      }
    }

    // A worker may have finished (or the task moved) while the owner was stopped.
    try {
      task = await readTask(seams, current.taskId)
    } catch (error) {
      return fail(refusalOf(error), meta)
    }

    if (!decision.allowed) {
      const escalated = await escalateTask(seams, task, meta)
      const result = escalationResult(current, origin, escalated.task, decision, task)
      return closeEscalated(seams, current, decision.detail, result, escalated.events, meta)
    }

    // A detached attempt the stop confirmed is settled by the command; one a
    // worker holds is left to the worker (D-21) and the command waits for it.
    if (decision.attemptId !== undefined) {
      const attempt = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, decision.attemptId as AttemptId))
      if (attempt !== undefined && attempt.settledAt === undefined) {
        if (inFlight(seams, attempt.id)) {
          const waited = await settleWithin(seams, attempt.id)
          // The owner's confirmation is recorded before any effect: an in-flight
          // wait that observes the worker's settlement must not skip `stopped`,
          // or a crash after the task move would leave no evidence the stop was
          // confirmed (R6's phase invariant would be bypassed).
          const checked = advance(seams, current, 'stopped', decision.detail, meta, { attemptId: attempt.id })
          if (!checked.ok) return checked
          current = checked.value
          if (waited !== undefined && waited.settledAt === undefined) {
            const result: TaskStopAndCancelResult = Object.freeze({
              operationId: current.operationId,
              outcome: 'pending-stop',
              taskId: current.taskId,
              fromState: origin,
              taskState: task.state,
              taskRevision: task.revision,
              attemptId: attempt.id,
              attemptState: attempt.state,
              stop: decision.stop,
              reason: 'worker-still-settling',
            })
            return ok(result, meta)
          }
        } else if (decision.stop !== 'unknown') {
          const settled = await settleDetached(seams, attempt)
          if (!settled) {
            // The saga cannot settle this attempt: either it is not the saga's
            // (contract mismatch) or the ownership guard refused it. That is a
            // deployment fact recovery cannot repair on its own, so the stop
            // escalates and keeps the capacity exactly where it was (BC §3.7).
            const escalated = await escalateTask(seams, task, meta)
            const failed = escalationResult(current, origin, escalated.task, decision, task, { reason: 'attempt-settle-refused' })
            return closeEscalated(seams, current, 'attempt-settle-refused', failed, escalated.events, meta)
          }
          const checked = advance(seams, current, 'stopped', decision.detail, meta, { attemptId: attempt.id })
          if (!checked.ok) return checked
        } else {
          // The intent reached `stopped` without an owner confirmation (a natural
          // completion observed mid-stop): record the phase, then let the worker
          // or recovery finish the settlement.
          const checked = advance(seams, current, 'stopped', decision.detail, meta, { attemptId: attempt.id })
          if (!checked.ok) return checked
          const result: TaskStopAndCancelResult = Object.freeze({
            operationId: current.operationId,
            outcome: 'pending-stop',
            taskId: current.taskId,
            fromState: origin,
            taskState: task.state,
            taskRevision: task.revision,
            attemptId: attempt.id,
            attemptState: attempt.state,
            stop: decision.stop,
            reason: 'attempt-still-live',
          })
          return ok(result, meta)
        }
      } else if (current.phase !== 'stopped') {
        const checked = advance(seams, current, 'stopped', decision.detail, meta, { attemptId: attempt?.id ?? decision.attemptId })
        if (!checked.ok) return checked
      }
      const reread = seams.stops.intentOf(current.operationId)
      if (reread !== undefined) current = reread
    } else if (current.phase !== 'stopped' && current.phase !== 'cancelled') {
      const checked = advance(seams, current, 'stopped', decision.detail, meta)
      if (!checked.ok) return checked
      const reread = seams.stops.intentOf(current.operationId)
      if (reread !== undefined) current = reread
    }

    // Re-read the task once more: settlement above may have moved it.
    try {
      task = await readTask(seams, current.taskId)
    } catch (error) {
      return fail(refusalOf(error), meta)
    }

    // Side effects the origin state owes before the move.
    const reviews = await closeReviews(seams, task.id, meta)
    if (reviews.failure !== undefined) return fail(reviews.failure, meta)
    const decisions = closeDecisions(seams, task, meta)
    if (decisions.failure !== undefined) return fail(decisions.failure, meta)
    let integrationOperationId: string | undefined
    if (task.state === 'integrating') {
      const bounded = await integratingBoundary(seams, current, task, meta)
      if (!bounded.ok) return bounded
      integrationOperationId = bounded.value.operationId
      if (bounded.value.outcome === 'already-completed') {
        try {
          task = await readTask(seams, current.taskId)
        } catch (error) {
          return fail(refusalOf(error), meta)
        }
        const result: TaskStopAndCancelResult = Object.freeze({
          operationId: current.operationId,
          outcome: 'already-completed',
          taskId: current.taskId,
          fromState: origin,
          taskState: task.state,
          taskRevision: task.revision,
          ...(integrationOperationId === undefined ? {} : { integrationOperationId }),
          ...(decisions.closed[0] === undefined ? {} : { decisionId: decisions.closed[0] }),
          stop: decision.stop,
          reason: 'integration-landed',
        })
        const closed = advance(seams, current, 'cancelled', 'integration-landed', meta, { result })
        if (!closed.ok) return closed
        return ok(result, meta)
      }
      if (bounded.value.outcome === 'pending-stop') {
        const escalated = await escalateTask(seams, task, meta)
        const result = escalationResult(current, origin, escalated.task, decision, task, {
          ...(integrationOperationId === undefined ? {} : { integrationOperationId }),
          reason: bounded.value.reason ?? RECONCILIATION_DIVERGENCE_REASON,
        })
        return closeEscalated(seams, current, bounded.value.reason ?? 'integration-indeterminate', result, escalated.events, meta)
      }
    }

    const path = cancelPath(task.state)
    if (path === undefined) {
      return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: task "${task.id}" is "${task.state}" and cannot be cancelled`, {
        details: { taskId: task.id, state: task.state },
      }), meta)
    }
    let moved = await moveTask(seams, task, path, meta)
    if (!moved.ok) {
      // The task moved under the command (a reviewer approved, a worker settled).
      // One re-read and one retry is the documented branch; anything else is
      // escalated so an operator sees the divergence.
      let reread: Task
      try {
        reread = await readTask(seams, current.taskId)
      } catch (error) {
        return fail(refusalOf(error), meta)
      }
      const retryPath = cancelPath(reread.state)
      if (retryPath === undefined || reread.state === 'done' || reread.state === 'cancelled' || reread.state === 'superseded') {
        const result: TaskStopAndCancelResult = Object.freeze({
          operationId: current.operationId,
          outcome: reread.state === 'done' || reread.state === 'cancelled' || reread.state === 'superseded' ? 'already-terminal' : 'pending-stop',
          taskId: current.taskId,
          fromState: origin,
          taskState: reread.state,
          taskRevision: reread.revision,
          stop: decision.stop,
          reason: 'task-moved',
        })
        const closed = advance(seams, current, 'cancelled', 'task-moved', meta, { result })
        if (!closed.ok) return closed
        return ok(result, meta)
      }
      moved = await moveTask(seams, reread, retryPath, meta)
      if (!moved.ok) {
        const escalated = await escalateTask(seams, reread, meta)
        const result = escalationResult(current, origin, escalated.task, decision, reread, { reason: 'task-moved' })
        return closeEscalated(seams, current, 'task-moved', result, escalated.events, meta)
      }
      task = reread
    }
    const finalTask = moved.value.task
    const result: TaskStopAndCancelResult = Object.freeze({
      operationId: current.operationId,
      outcome: 'cancelled',
      taskId: current.taskId,
      fromState: origin,
      taskState: finalTask.state,
      taskRevision: finalTask.revision,
      ...(decision.attemptId === undefined ? {} : { attemptId: decision.attemptId }),
      ...(decision.attemptState === undefined ? {} : { attemptState: decision.attemptState }),
      stop: decision.stop,
      ...(decisions.closed[0] === undefined ? {} : { decisionId: decisions.closed[0] }),
      ...(integrationOperationId === undefined ? {} : { integrationOperationId }),
    })
    const closed = advance(seams, current, 'cancelled', 'task-cancelled', meta, { result, events: moved.value.events })
    if (!closed.ok) return closed
    return ok(result, meta)
  }

  return Object.freeze({
    async stopAndCancel(
      request: TaskStopAndCancelRequest,
      actor: DecisionActor,
      meta: OperationMeta,
    ): Promise<Result<TaskStopAndCancelResult>> {
      const refusal = requestRefusal(request, actor, meta)
      if (refusal !== undefined) return fail(refusal, meta)
      const resolved = resolve(meta)
      if (!resolved.ok) return resolved
      const seams = resolved.value
      if (request.expectedControllerEpoch !== undefined && request.expectedControllerEpoch !== seams.epoch) {
        return fail(new MyWorkError('LEASE_LOST', `dsh-mywork: the stop was issued against controller epoch ${request.expectedControllerEpoch}, this controller holds ${seams.epoch}`, {
          details: { expected: request.expectedControllerEpoch, actual: seams.epoch, reason: 'controller-epoch-moved' },
        }), meta)
      }
      const digest = taskStopRequestDigest(request)

      // The replay branch, before any graph read: a lost reply is answered from
      // the recorded intent, not from a world that may have moved.
      const known = seams.stops.intentOf(request.operationId)
      if (known !== undefined) {
        if (known.requestDigest !== digest) {
          return fail(new MyWorkError('OPERATION_ID_REUSED', `dsh-mywork: the operation id "${request.operationId}" already asked for a different stop`, {
            details: { operationId: request.operationId, reason: 'operation-id-reused', taskId: known.taskId },
          }), meta)
        }
        if (known.result !== undefined) return ok(Object.freeze({ ...known.result, replayed: true }), meta)
        return runIntent(known, meta)
      }

      // Fresh request: read the task before writing anything.
      let task: Task
      try {
        task = await readTask(seams, request.taskId)
      } catch (error) {
        return fail(refusalOf(error), meta)
      }
      if (task.workspaceId !== request.workspaceId) {
        return fail(new MyWorkError('SECURITY_DENIED', `dsh-mywork: task "${request.taskId}" belongs to another workspace`, {
          details: { taskId: request.taskId, workspaceId: request.workspaceId, actual: task.workspaceId },
        }), meta)
      }
      if (task.state === 'done' || task.state === 'cancelled' || task.state === 'superseded') {
        return ok(Object.freeze({
          operationId: request.operationId,
          outcome: 'already-terminal',
          taskId: task.id,
          fromState: task.state,
          taskState: task.state,
          taskRevision: task.revision,
          ...(task.activeAttemptId === undefined ? {} : { attemptId: task.activeAttemptId }),
          stop: 'already-terminal',
          reason: 'task-terminal',
        }), meta)
      }
      if (task.revision !== request.expectedRevision) {
        return fail(new MyWorkError('STALE_REVISION', `dsh-mywork: task "${task.id}" is at revision ${task.revision}, the operator saw ${request.expectedRevision}`, {
          details: { taskId: task.id, expected: request.expectedRevision, actual: task.revision },
        }), meta)
      }
      if (request.expectedAttemptId !== undefined) {
        const named = seams.store.read(reader => readAttempt(reader as unknown as ClaimExecutor, request.expectedAttemptId as AttemptId))
        if (named === undefined) {
          return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: the stop names attempt "${request.expectedAttemptId}", which does not exist`, {
            details: { attemptId: request.expectedAttemptId, reason: 'attempt-not-found' },
          }), meta)
        }
        if (named.taskId !== task.id) {
          return fail(new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${named.id}" belongs to another task`, {
            details: { attemptId: named.id, taskId: task.id, actualTaskId: named.taskId, reason: 'attempt-foreign' },
          }), meta)
        }
        if (named.settledAt !== undefined) {
          return fail(new MyWorkError('STALE_FENCE', `dsh-mywork: attempt "${named.id}" already settled`, {
            details: { attemptId: named.id, state: named.state, reason: 'attempt-settled' },
          }), meta)
        }
        const live = seams.store.read(reader => readLiveAttempt(reader as unknown as ClaimExecutor, task.id))
        if (live?.id !== named.id) {
          return fail(new MyWorkError('STALE_FENCE', `dsh-mywork: attempt "${named.id}" is not the task's live attempt`, {
            details: { attemptId: named.id, live: live?.id ?? null, reason: 'attempt-superseded' },
          }), meta)
        }
      }

      const live = seams.store.read(reader => readLiveAttempt(reader as unknown as ClaimExecutor, task.id))
      const namedAttempt = live?.id ?? request.expectedAttemptId
      const opened = seams.stops.open({
        intent: {
          operationId: request.operationId,
          // The intent's own correlation: the call's, unless a caller sent a
          // shared one. Recorded once, so every row of this stop agrees.
          correlationId: text(meta.correlationId) ? meta.correlationId : TASK_STOP_CORRELATION_ID,
          workspaceId: request.workspaceId,
          taskId: request.taskId,
          phase: 'requested',
          expectedRevision: request.expectedRevision,
          controllerEpoch: request.expectedControllerEpoch ?? seams.epoch,
          ...(namedAttempt === undefined ? {} : { attemptId: namedAttempt }),
          reason: request.reason.trim(),
        },
        digest,
        meta,
      })
      if (!opened.ok) return opened
      if (!opened.value.created && opened.value.intent.result !== undefined) {
        return ok(Object.freeze({ ...opened.value.intent.result, replayed: true }), meta)
      }
      return runIntent(opened.value.intent, meta)
    },

    async reconcile(meta: OperationMeta): Promise<TaskStopReconcilePass> {
      const resolved = resolve(meta)
      if (!resolved.ok) return Object.freeze({ considered: 0, settled: 0, escalated: 0, pending: 0 })
      const seams = resolved.value
      const open = seams.stops.intentsInPhase(['requested', 'stopping', 'stopped'])
      let settled = 0
      let escalated = 0
      let pending = 0
      for (const intent of open) {
        try {
          const resumed = await runIntent(intent, meta)
          if (!resumed.ok) {
            pending += 1
            continue
          }
          if (resumed.value.outcome === 'pending-stop') escalated += 1
          else settled += 1
        } catch {
          pending += 1
        }
      }
      return Object.freeze({ considered: open.length, settled, escalated, pending })
    },
  })
}
