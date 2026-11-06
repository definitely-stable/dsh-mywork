/**
 * The decision-delivery pass (T08-D; plan 24 §T08 `:412`).
 *
 * An answer is committed atomically with a delivery row and its
 * `gate.delivery.requested` intent. This pass is the only consumer of that queue:
 * on the safety tick, at activation, and on `resumeAdmission` it claims rows under
 * a lease, verifies everything the answer was about, adopts the session the
 * attempt recorded, reconciles a possibly-lost acknowledgement against the Host's
 * own log, admits exactly one continuation prompt, records the ack, and — for a
 * `waiting-human` attempt — hands the resumed attempt to the waiting-human
 * lifecycle (T08-C) in the order that makes the normal worker settlement reachable.
 *
 * What this pass deliberately never does:
 *
 * - **It never prompts on adoption.** `AgentRuntimePort.resume` re-attaches; the
 *   only prompt is the one the answer owes, admitted under a *derived* identity
 *   that is not the attempt's own. Nothing here can wake a merely adopted session.
 * - **It never resends blindly.** A row whose admission may or may not have
 *   happened is reconciled against the session log first: seen ⇒ ack, proven
 *   absent ⇒ resend the same identity, unreadable ⇒ `unknown`, never a retry.
 * - **It never creates a session.** A dead session is a `failed` row and an
 *   operator's explicit new attempt.
 * - **It never moves the task.** `needs-attention` cannot hold a live attempt
 *   (`core/src/task.ts`), and moving it would destroy the binding an operator
 *   needs; an `unknown` delivery writes an attention record and leaves the state
 *   alone (DE-design V4, §2.10).
 *
 * It is a reconciliation pass, not a queue or a scheduler kind: it rides the
 * existing safety tick (D-45) and refuses to work without the controller lease.
 * @module
 */

import type {
  AgentDeliveryObservation,
  AgentRuntimeHandle,
  AgentRuntimePort,
  AttemptId,
  ClockPort,
  ControllerEpoch,
  DecisionDelivery,
  EpochMs,
  HumanDecision,
  NeedsAttentionReason,
  OperationMeta,
  Result,
  Revision,
  SessionId,
  Task,
  TaskGraphPort,
  TaskId,
} from '@dsh-mywork/contracts'
import { MyWorkError, defineOperationMeta, fail, ok } from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, putArtifact } from '@dsh-mywork/evidence'
import { AUDIT_SCHEMA } from '@dsh-mywork/contracts'
import type { MyWorkStore, MyWorkTransaction } from '@dsh-mywork/storage'

import { createAttemptRunCheckpointStore, type AttemptRunCheckpoint } from './attempt-run.ts'
import type {
  DecisionDeliveryCapacityPort,
  DecisionDeliveryLease,
} from './decision-delivery-capacity.ts'
import { answerDeliveryRequestId } from './decision-delivery-ids.ts'
import {
  createDecisionDeliveryStore,
  type ClaimedDecisionDelivery,
  type DecisionDeliveryStore,
} from './decision-delivery-store.ts'
import { digestOfAnswerContinuation, renderAnswerContinuation } from './decision-delivery-text.ts'
import { createHumanDecisionStore, type HumanDecisionStore } from './human-decision-store.ts'

/** Correlation of every write this pass performs. */
export const DECISION_DELIVERY_CORRELATION_ID = 'decision-delivery'

/** Prefix of the operation id one delivery transition is recorded under. */
export const DECISION_DELIVERY_OPERATION_PREFIX = 'decision-delivery:'

/** Size of the retained window of pass records, mirroring the other continuation passes. */
export const DECISION_DELIVERY_CAPACITY = 64

/** How many pending outbox intents one pass scans for missing rows. */
export const DEFAULT_DELIVERY_SCAN_LIMIT = 32

/** How many pending deliveries one pass claims. */
export const DEFAULT_DELIVERY_BATCH = 8

/** How many acknowledged deliveries one pass probes for completion. */
export const DEFAULT_DELIVERY_PROBE_BATCH = 8

/** Page bound of one completion probe read. */
export const DEFAULT_DELIVERY_PROBE_EVENT_LIMIT = 64

/** How long a claim is held before another pass may reclaim the row. */
export const DEFAULT_DELIVERY_CLAIM_LEASE_MS = 120_000

/** Delay between two completion probes. */
export const DEFAULT_DELIVERY_PROBE_BACKOFF_MS = 30_000

/** How long a delivery may stay acknowledged without the turn being observed. */
export const DEFAULT_DELIVERY_PROBE_HORIZON_MS = 30 * 60_000

/** Schema id of the immutable artifact an `unknown` delivery's attention record names. */
export const DECISION_DELIVERY_ATTENTION_SCHEMA = 'mywork.decision-delivery-attention/v1'

/**
 * The attention reason an `unknown` delivery records (D-39).
 *
 * The task is not moved (a live attempt cannot sit in `needs-attention`); the
 * record is what tells the operator that a human answer may or may not have
 * reached its session.
 */
const UNKNOWN_ATTENTION_REASON: NeedsAttentionReason = 'decision-delivery-unknown'

/** Attempt states in which a delivery may be delivered into the recorded session. */
const DELIVERABLE_ATTEMPT_STATES: readonly string[] = Object.freeze(['running', 'waiting-human'])

/** What becomes of one claimed delivery in this pass. */
export type DecisionDeliveryOutcome =
  /** The Host admitted the continuation into an open turn. */
  | 'accepted'
  /** The Host admitted the continuation as the next turn. */
  | 'queued'
  /** A turn started after the admission and ended: the answer was consumed. */
  | 'delivered'
  /** The Host may or may not hold the answer; a person has to look. */
  | 'unknown'
  /** The answer definitely did not reach the Host, with a typed reason. */
  | 'failed'
  /** The row was left `pending`: a seam, a hold, or a race refused it this pass. */
  | 'deferred'

/** One delivery this pass did something about. */
export interface DecisionDeliveryRecord {
  /** Clock reading of the record. */
  readonly at: EpochMs
  /** Delivery key the row is addressed by. */
  readonly deliveryKey: string
  /** Decision the row was derived from, when the pass could read it. */
  readonly decisionId?: string
  /** Task the row is about, when the pass could read it. */
  readonly taskId?: TaskId
  /** Attempt the row is about, when the pass could read it. */
  readonly attemptId?: AttemptId
  /** What became of the claim or the probe. */
  readonly outcome: DecisionDeliveryOutcome
  /** §42 code of a refusal, when one applies. */
  readonly code?: string
  /** Human-readable reason; never parsed by callers. */
  readonly reason: string
}

/** Counters over every pass this surface ran, evictions included. */
export interface DecisionDeliveryStats {
  /** Rows recreated from their outbox intent. */
  readonly recovered: number
  /** Rows acknowledged as steered into an open turn. */
  readonly accepted: number
  /** Rows acknowledged as the next turn. */
  readonly queued: number
  /** Rows whose answer was observed consumed. */
  readonly delivered: number
  /** Rows that may or may not have reached the Host. */
  readonly unknown: number
  /** Rows that definitely did not reach the Host. */
  readonly failed: number
  /** Rows left pending by a hold, a seam, or a race. */
  readonly deferred: number
  /** Completion probes run. */
  readonly probed: number
  /** Every code ever recorded, counted across evictions. */
  readonly byCode: Readonly<Record<string, number>>
  /** Records the ring still holds. */
  readonly retained: number
  /** Records later ones evicted; not calls that were lost. */
  readonly evicted: number
  /** Size of the retained window. */
  readonly capacity: number
}

/** The record of one reconciliation pass, as a caller or a test sees it. */
export interface DecisionDeliveryPass {
  /** Clock reading the pass began. */
  readonly at: EpochMs
  /** Whether reacquisition was allowed during the pass. */
  readonly admitting: boolean
  /** Rows recreated from their outbox intent in this pass. */
  readonly recovered: number
  /** Pending rows claimed in this pass. */
  readonly claimed: number
  /** Acknowledged rows probed in this pass (calls, not outcomes). */
  readonly probed: number
  /** Acknowledgements recorded (fresh or reconciled). */
  readonly accepted: number
  /** Acknowledgements recorded as queued (fresh or reconciled). */
  readonly queued: number
  /** Rows observed consumed in this pass. */
  readonly delivered: number
  /** Rows that ended `unknown` in this pass. */
  readonly unknown: number
  /** Rows that ended `failed` in this pass. */
  readonly failed: number
  /** Rows deferred in this pass. */
  readonly deferred: number
  /** Every record this pass wrote, oldest first. */
  readonly records: readonly DecisionDeliveryRecord[]
}

/** Read-only delivery surface the application exposes (row 38). */
export interface DecisionDeliveryReads {
  /** One delivery by decision, or `undefined` when none exists. */
  ofDecision(decisionId: string, meta: OperationMeta): Result<DecisionDelivery | undefined>
  /** A task's deliveries, bounded. */
  ofTask(taskId: TaskId, meta: OperationMeta): Result<readonly DecisionDelivery[]>
}

/** The one continuation action the pass asks the waiting-human lifecycle (T08-C) for. */
export interface DecisionDeliveryWaitRequest {
  /** Attempt the answer continues; it is `waiting-human` when this is called. */
  readonly attemptId: AttemptId
  /** Session from the attempt's run checkpoint. */
  readonly sessionId: SessionId
  /** Decision the continuation answers. */
  readonly decisionId: string
  /** Revision of the answered decision. */
  readonly decisionRevision: Revision
  /** Task the attempt serves. */
  readonly taskId: TaskId
  /** Delivery key, for the lifecycle's own records. */
  readonly deliveryKey: string
}

/**
 * The waiting-human half of one delivery, owned by T08-C.
 *
 * The pass has already admitted the continuation into the attempt's session and
 * the attempt is still `waiting-human`, whose settlement is refused. This seam
 * writes `waiting-human → running` (closing the open wait row) **and only then**
 * starts the worker observation that settles the turn: an observer started against
 * a `waiting-human` attempt could never settle what it watches, and a turn that
 * ends in the acknowledgement→transition window is not lost — its end stays in
 * the session log and is read above the run's floor.
 */
export interface DecisionDeliveryWaitContinuation {
  /**
   * Resume the attempt the answer continued: transition it out of
   * `waiting-human` first, then start its observer.
   * @param request - the attempt, its session, and the decision that continued it.
   * @returns a refusal when the wait cannot be resumed; the delivery row then
   *   becomes `unknown`, because the admitted message cannot be recalled.
   */
  resume(request: DecisionDeliveryWaitRequest): Promise<Result<unknown>>
}

/** Tunable bounds of one pass; every value has a default in this module. */
export interface DecisionDeliveryLimits {
  /** Pending outbox intents scanned per pass. */
  readonly scanLimit: number
  /** Pending deliveries claimed per pass. */
  readonly batch: number
  /** Acknowledged deliveries probed per pass. */
  readonly probeBatch: number
  /** Events one completion probe reads. */
  readonly probeEventLimit: number
  /** How long a claim is held. */
  readonly claimLeaseMs: number
  /** Delay between completion probes. */
  readonly probeBackoffMs: number
  /** How long a delivery may stay unobserved before it is `unknown`. */
  readonly probeHorizonMs: number
}

/** Everything the pass reads and drives. */
export interface DecisionDeliveryPassDeps {
  /** The open controller store, resolved per call: it exists only while this controller leads. */
  readonly store: () => MyWorkStore | undefined
  /** The composed agent runtime; absent means this deployment cannot deliver at all. */
  readonly runtime: () => AgentRuntimePort | undefined
  /** Task graph: whether the work the answer was about is still live. */
  readonly graph: TaskGraphPort
  /**
   * The attempt's head as the answer read it, through the same seam the answer
   * command uses. `undefined` means the head could not be read; a different value
   * is an answer about an artifact that no longer exists.
   */
  readonly readHead: (decision: HumanDecision) => Promise<string | undefined>
  /** Time source; a fake clock keeps every record deterministic in tests. */
  readonly clock: ClockPort
  /** Epoch of the controller holding the lease now; `undefined` when none does. */
  readonly currentEpoch: () => ControllerEpoch | undefined
  /** Capacity reacquisition seam (D-25); absent defers waiting deliveries. */
  readonly capacity?: DecisionDeliveryCapacityPort
  /** Waiting-human continuation seam (T08-C); absent defers waiting deliveries. */
  readonly waitContinuation?: DecisionDeliveryWaitContinuation
  /** Write one line per record to stderr. Default false. */
  readonly diagnostics?: boolean
  /** Bounds overridden by a test; the defaults are the design's. */
  readonly limits?: Partial<DecisionDeliveryLimits>
}

/** The delivery surface: the pass, its reads, and the diagnostics. */
export interface DecisionDeliverySurface {
  /**
   * Run one reconciliation pass: claim, deliver, then probe acknowledged rows.
   *
   * **Single-flight.** The surface is called from more than one place by design
   * (the safety tick awaits it, activation and `resumeAdmission` start it). A call
   * made while a pass is running is answered with the running pass instead of
   * starting a second one, so one delivery cannot be delivered twice by two
   * concurrent callers.
   * @param options - `admitting` says whether a waiting attempt's capacity may be
   *   re-acquired (default `true`); the pass itself is not gated by a hold, because
   *   delivering an already-admitted answer is not new admission.
   * @returns what the pass did.
   */
  reconcile(options?: { readonly admitting?: boolean }): Promise<DecisionDeliveryPass>
  /** Read-only delivery questions. */
  readonly reads: DecisionDeliveryReads
  /** The retained records, oldest first. */
  entries(): readonly DecisionDeliveryRecord[]
  /** A frozen snapshot of the counters. */
  stats(): DecisionDeliveryStats
}

/** One line describing a thrown value, for a record. */
function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** The adapter error code a refused port call carried, when it carried one. */
function adapterCodeOf(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

/** The structured details a refused adapter call carried. */
function adapterDetailsOf(error: unknown): Readonly<Record<string, unknown>> {
  const details = (error as { readonly details?: unknown } | null | undefined)?.details
  return details !== null && typeof details === 'object' ? details as Readonly<Record<string, unknown>> : {}
}

/** Whether a recorded turn floor is usable: absent or a non-negative integer. */
function isTurnFloor(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

/** A non-blank string. */
function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** One delivery's per-row working state: the resolved seams and its operation identity. */
interface RowContext {
  readonly store: MyWorkStore
  readonly deliveries: DecisionDeliveryStore
  readonly checkpoints: ReturnType<typeof createAttemptRunCheckpointStore>
  readonly decisions: HumanDecisionStore
  readonly runtime: AgentRuntimePort
  readonly epoch: ControllerEpoch
  readonly at: EpochMs
  readonly meta: OperationMeta
}

/**
 * Create the decision-delivery pass.
 * @param deps - the store, the runtime, the graph, the head read, the clock, and
 *   the optional capacity/wait seams.
 * @returns the delivery surface.
 * @throws {TypeError} when a dependency is missing or not the shape it declares.
 */
export function createDecisionDeliveryPass(deps: DecisionDeliveryPassDeps): DecisionDeliverySurface {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: a decision delivery pass needs a store resolver')
  }
  if (typeof deps.runtime !== 'function') {
    throw new TypeError('dsh-mywork: a decision delivery pass needs a runtime resolver')
  }
  if (deps.graph === null || typeof deps.graph?.get !== 'function') {
    throw new TypeError('dsh-mywork: a decision delivery pass needs a task graph with get()')
  }
  if (typeof deps.readHead !== 'function') {
    throw new TypeError('dsh-mywork: a decision delivery pass needs a readHead(decision) seam')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: a decision delivery pass needs a clock with now()')
  }
  if (typeof deps.currentEpoch !== 'function') {
    throw new TypeError('dsh-mywork: a decision delivery pass needs a currentEpoch() resolver')
  }
  const defaults: DecisionDeliveryLimits = {
    scanLimit: DEFAULT_DELIVERY_SCAN_LIMIT,
    batch: DEFAULT_DELIVERY_BATCH,
    probeBatch: DEFAULT_DELIVERY_PROBE_BATCH,
    probeEventLimit: DEFAULT_DELIVERY_PROBE_EVENT_LIMIT,
    claimLeaseMs: DEFAULT_DELIVERY_CLAIM_LEASE_MS,
    probeBackoffMs: DEFAULT_DELIVERY_PROBE_BACKOFF_MS,
    probeHorizonMs: DEFAULT_DELIVERY_PROBE_HORIZON_MS,
  }
  const limits: DecisionDeliveryLimits = Object.freeze({ ...defaults, ...deps.limits })
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`dsh-mywork: decision delivery limit "${name}" must be a positive integer, received ${String(value)}`)
    }
  }

  const ring: DecisionDeliveryRecord[] = []
  const counters = {
    recovered: 0, accepted: 0, queued: 0, delivered: 0, unknown: 0, failed: 0, deferred: 0, probed: 0, evicted: 0,
  }
  const byCode = new Map<string, number>()
  let inFlight: Promise<DecisionDeliveryPass> | undefined

  /** The mutable half of one pass. */
  interface PassBeing {
    readonly at: EpochMs
    readonly admitting: boolean
    recovered: number
    claimed: number
    probed: number
    accepted: number
    queued: number
    delivered: number
    unknown: number
    failed: number
    deferred: number
    readonly records: DecisionDeliveryRecord[]
  }

  /** Record one outcome: the pass, the ring, the counters, and — when asked — one line. */
  function emit(pass: PassBeing, entry: DecisionDeliveryRecord): DecisionDeliveryRecord {
    const frozen = Object.freeze(entry)
    pass.records.push(frozen)
    ring.push(frozen)
    if (ring.length > DECISION_DELIVERY_CAPACITY) {
      ring.shift()
      counters.evicted += 1
    }
    pass[frozen.outcome] += 1
    counters[frozen.outcome] += 1
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    if (deps.diagnostics === true) {
      process.stderr.write(
        `dsh-mywork: decision delivery ${frozen.outcome} ${frozen.deliveryKey} ${frozen.reason}\n`,
      )
    }
    return frozen
  }

  /** Freeze one completed pass. */
  function finish(pass: PassBeing): DecisionDeliveryPass {
    return Object.freeze({
      at: pass.at,
      admitting: pass.admitting,
      recovered: pass.recovered,
      claimed: pass.claimed,
      probed: pass.probed,
      accepted: pass.accepted,
      queued: pass.queued,
      delivered: pass.delivered,
      unknown: pass.unknown,
      failed: pass.failed,
      deferred: pass.deferred,
      records: Object.freeze([...pass.records]),
    })
  }

  /** The operation identity of one delivery row's writes. */
  function metaOf(deliveryKey: string): OperationMeta {
    return defineOperationMeta({
      operationId: `${DECISION_DELIVERY_OPERATION_PREFIX}${deliveryKey}`,
      correlationId: DECISION_DELIVERY_CORRELATION_ID,
    })
  }

  /**
   * What an `unknown` delivery leaves behind besides its row: an immutable
   * attention artifact naming the delivery, decision, attempt and reason, plus a
   * `human.override` audit entry naming it (§2.10).
   *
   * Both identities derive from the delivery key, so a replayed pass writes
   * nothing twice; both are written in the terminal row's own transaction, so the
   * row is never `unknown` without the record.
   * @param delivery - the row that ended `unknown`.
   * @param reason - why the delivery is unknown.
   * @param at - clock reading of the terminal transition.
   */
  function attentionWrite(delivery: DecisionDelivery, reason: string, at: EpochMs): (tx: MyWorkTransaction) => void {
    const artifactId = evidenceIdentifier(`delivery-attention-${delivery.deliveryKey}`)
    const auditId = evidenceIdentifier(`audit-delivery-attention-${delivery.deliveryKey}`)
    const payload = {
      schema: DECISION_DELIVERY_ATTENTION_SCHEMA,
      attentionReason: UNKNOWN_ATTENTION_REASON,
      deliveryKey: delivery.deliveryKey,
      decisionId: delivery.decisionId,
      taskId: delivery.taskId,
      attemptId: delivery.attemptId,
      runId: delivery.runId,
      revision: delivery.revision,
      deliveryState: 'unknown',
      reason,
      at,
    }
    return (tx: MyWorkTransaction): void => {
      putArtifact(tx, {
        artifactId,
        kind: 'gate-decision',
        workspaceId: delivery.workspaceId,
        correlationId: DECISION_DELIVERY_CORRELATION_ID,
        contentType: 'application/json',
        bytes: new TextEncoder().encode(JSON.stringify(payload)),
        taskId: delivery.taskId,
        attemptId: delivery.attemptId,
      }, at)
      appendAuditEntry(tx, {
        schema: AUDIT_SCHEMA,
        auditId,
        type: 'human.override',
        workspaceId: delivery.workspaceId,
        correlationId: DECISION_DELIVERY_CORRELATION_ID,
        occurredAt: at,
        taskId: delivery.taskId,
        attemptId: delivery.attemptId,
        artifactId,
      })
    }
  }

  /** Record a deferred row (it stays `pending`) and the reason it was not asked. */
  function deferRow(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    token: string | undefined,
    reason: string,
    code?: string,
    options: { readonly outboxError?: unknown; readonly attempted?: boolean } = {},
  ): void {
    try {
      ctx.deliveries.defer(delivery, {
        at: ctx.at,
        epoch: ctx.epoch,
        ...(token === undefined ? {} : { token }),
        ...(options.outboxError === undefined ? {} : { outboxError: options.outboxError }),
        ...(options.attempted === undefined ? {} : { attempted: options.attempted }),
      })
    } catch (error) {
      emit(pass, {
        at: ctx.at,
        deliveryKey: delivery.deliveryKey,
        decisionId: delivery.decisionId,
        taskId: delivery.taskId,
        attemptId: delivery.attemptId,
        outcome: 'failed',
        code: 'LEASE_LOST',
        reason: `the deferral write was refused: ${messageOf(error)}`,
      })
      return
    }
    emit(pass, {
      at: ctx.at,
      deliveryKey: delivery.deliveryKey,
      decisionId: delivery.decisionId,
      taskId: delivery.taskId,
      attemptId: delivery.attemptId,
      outcome: 'deferred',
      ...(code === undefined ? {} : { code }),
      reason,
    })
  }

  /** Record a definite failure: the answer never reached the Host. */
  function failRow(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    token: string | undefined,
    reason: string,
    options: { readonly code?: string; readonly attempted?: boolean } = {},
  ): void {
    try {
      ctx.deliveries.markFailed(delivery, {
        at: ctx.at,
        epoch: ctx.epoch,
        ...(token === undefined ? {} : { token }),
        reason,
        ...(options.attempted === undefined ? {} : { attempted: options.attempted }),
      })
    } catch (error) {
      emit(pass, {
        at: ctx.at,
        deliveryKey: delivery.deliveryKey,
        decisionId: delivery.decisionId,
        taskId: delivery.taskId,
        attemptId: delivery.attemptId,
        outcome: 'failed',
        code: 'LEASE_LOST',
        reason: `the failure write was refused: ${messageOf(error)}`,
      })
      return
    }
    emit(pass, {
      at: ctx.at,
      deliveryKey: delivery.deliveryKey,
      decisionId: delivery.decisionId,
      taskId: delivery.taskId,
      attemptId: delivery.attemptId,
      outcome: 'failed',
      ...(options.code === undefined ? {} : { code: options.code }),
      reason,
    })
  }

  /** Record an `unknown` delivery, its attention record, and the row's terminal state. */
  function unknownRow(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    token: string | undefined,
    reason: string,
    options: { readonly attempted?: boolean; readonly turnSeq?: number } = {},
  ): void {
    try {
      ctx.deliveries.markUnknown(delivery, {
        at: ctx.at,
        epoch: ctx.epoch,
        ...(token === undefined ? {} : { token }),
        reason,
        ...(options.attempted === undefined ? {} : { attempted: options.attempted }),
        ...(options.turnSeq === undefined ? {} : { turnSeq: options.turnSeq }),
        onTerminal: tx => attentionWrite(delivery, reason, ctx.at)(tx),
      })
    } catch (error) {
      emit(pass, {
        at: ctx.at,
        deliveryKey: delivery.deliveryKey,
        decisionId: delivery.decisionId,
        taskId: delivery.taskId,
        attemptId: delivery.attemptId,
        outcome: 'failed',
        code: 'LEASE_LOST',
        reason: `the unknown write was refused: ${messageOf(error)}`,
      })
      return
    }
    emit(pass, {
      at: ctx.at,
      deliveryKey: delivery.deliveryKey,
      decisionId: delivery.decisionId,
      taskId: delivery.taskId,
      attemptId: delivery.attemptId,
      outcome: 'unknown',
      reason,
    })
  }

  /** Record an acknowledgement (fresh or reconciled) and the probe that follows it. */
  function ackRow(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    token: string | undefined,
    mode: 'queue' | 'steer',
    requestId: string,
    options: { readonly deliveredAfterSeq?: number; readonly attempted?: boolean; readonly reconciled?: boolean },
  ): void {
    const state: 'accepted' | 'queued' = mode === 'steer' ? 'accepted' : 'queued'
    try {
      ctx.deliveries.markAck(delivery, {
        at: ctx.at,
        epoch: ctx.epoch,
        ...(token === undefined ? {} : { token }),
        state,
        mode,
        requestId,
        probeAt: ctx.at + limits.probeBackoffMs,
        ...(options.deliveredAfterSeq === undefined ? {} : { deliveredAfterSeq: options.deliveredAfterSeq }),
        ...(options.attempted === undefined ? {} : { attempted: options.attempted }),
      })
    } catch (error) {
      emit(pass, {
        at: ctx.at,
        deliveryKey: delivery.deliveryKey,
        decisionId: delivery.decisionId,
        taskId: delivery.taskId,
        attemptId: delivery.attemptId,
        outcome: 'failed',
        code: 'LEASE_LOST',
        reason: `the acknowledgement write was refused: ${messageOf(error)}`,
      })
      return
    }
    emit(pass, {
      at: ctx.at,
      deliveryKey: delivery.deliveryKey,
      decisionId: delivery.decisionId,
      taskId: delivery.taskId,
      attemptId: delivery.attemptId,
      outcome: state,
      reason: options.reconciled === true
        ? `the session log already holds the continuation under "${requestId}"`
        : `the Host admitted the continuation as "${mode}"`,
    })
  }

  /**
   * Reflect one Host refusal into the row's next honest state.
   * @returns `true` when the refusal was resolved by reconciling it into an
   *   acknowledgement (the caller then hands a waiting attempt on).
   */
  async function refuseDelivery(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    token: string,
    requestId: string,
    handle: AgentRuntimeHandle,
    error: unknown,
  ): Promise<boolean> {
    const code = adapterCodeOf(error)
    const details = adapterDetailsOf(error)
    const turnStateUnknown = details['reason'] === 'TURN_STATE_UNKNOWN'
    if (turnStateUnknown && details['stage'] === 'before-delivery') {
      // Nothing was delivered: the state was a race, not a failure.
      deferRow(pass, ctx, delivery, token, 'the turn state could not be observed before delivery; nothing was sent', 'TURN_STATE_UNKNOWN')
      return false
    }
    if (turnStateUnknown || details['dshCode'] === 'session/steer-unavailable') {
      // The steer was attempted and the platform disproved the mode. Never replayed
      // as a queue: that would deliver as queued something the caller asked to steer.
      const dshCode = typeof details['dshCode'] === 'string' ? details['dshCode'] : undefined
      unknownRow(
        pass, ctx, delivery, token,
        `the steer was refused after it was attempted${dshCode === undefined ? ' (turn state disproven)' : ` (${dshCode})`}`,
        { attempted: true },
      )
      return false
    }
    if (code === 'invalid-ref') {
      failRow(pass, ctx, delivery, token, 'the session the attempt ran in does not exist', { code: 'SESSION_NOT_FOUND', attempted: true })
      return false
    }
    if (code === 'conflict') {
      failRow(pass, ctx, delivery, token, 'the session contradicts the scope the attempt was started under', { code: 'TASK_CONFLICT', attempted: true })
      return false
    }
    if (code === 'unavailable' || code === 'cancelled' || code === undefined) {
      // Transport doubt: ask the durable log before deciding what happened.
      return await reconcileAfterFailure(pass, ctx, delivery, token, requestId, handle, error)
    }
    failRow(pass, ctx, delivery, token, `the Host refused the continuation (${code})`, { code, attempted: true })
    return false
  }

  /**
   * §2.8 — resolve whether a doubtful admission reached the Host.
   *
   * Seen ⇒ acknowledge what the log proves; provably absent ⇒ leave the row
   * pending for a retry under the same identity; unreadable ⇒ `unknown`, and
   * never a resend.
   * @returns `true` when an acknowledgement was recorded.
   */
  async function reconcileAfterFailure(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    token: string,
    requestId: string,
    handle: AgentRuntimeHandle,
    failure: unknown,
  ): Promise<boolean> {
    let observation: AgentDeliveryObservation
    try {
      observation = await ctx.runtime.observe(handle, { requestId })
    } catch {
      unknownRow(pass, ctx, delivery, token, 'the delivery state is unknown: the session log could not be read', { attempted: true })
      return false
    }
    if (!observation.readable) {
      unknownRow(pass, ctx, delivery, token, 'the delivery state is unknown: the session log could not be read', { attempted: true })
      return false
    }
    if (observation.requestSeen === true) {
      if (delivery.mode === undefined) {
        unknownRow(pass, ctx, delivery, token, 'the continuation is in the session log but the mode it was admitted in was never recorded', { attempted: true })
        return false
      }
      ackRow(pass, ctx, delivery, token, delivery.mode, requestId, {
        attempted: true,
        reconciled: true,
        ...(delivery.deliveredAfterSeq === undefined ? {} : { deliveredAfterSeq: delivery.deliveredAfterSeq }),
      })
      return true
    }
    if (observation.requestSeen === undefined) {
      unknownRow(pass, ctx, delivery, token, 'the delivery state is unknown: the session log does not expose the admission identity', { attempted: true })
      return false
    }
    deferRow(pass, ctx, delivery, token, `the Host refused the admission (${adapterCodeOf(failure) ?? 'unknown error'}); the identity is not in the log`, undefined, {
      attempted: true,
      outboxError: failure,
    })
    return false
  }

  return Object.freeze({
    reads: Object.freeze({
      ofDecision(decisionId: string, meta: OperationMeta): Result<DecisionDelivery | undefined> {
        const store = deps.store()
        if (store === undefined) {
          return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the decision store is not open', {
            details: { reason: 'store-unavailable' },
          }), meta)
        }
        return ok(createDecisionDeliveryStore(store).ofDecision(decisionId), meta)
      },
      ofTask(taskId: TaskId, meta: OperationMeta): Result<readonly DecisionDelivery[]> {
        const store = deps.store()
        if (store === undefined) {
          return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the decision store is not open', {
            details: { reason: 'store-unavailable' },
          }), meta)
        }
        return ok(createDecisionDeliveryStore(store).ofTask(taskId), meta)
      },
    }),

    entries(): readonly DecisionDeliveryRecord[] {
      return Object.freeze([...ring])
    },

    stats(): DecisionDeliveryStats {
      return Object.freeze({
        ...counters,
        byCode: Object.freeze(Object.fromEntries(byCode)),
        retained: ring.length,
        capacity: DECISION_DELIVERY_CAPACITY,
      })
    },

    async reconcile(options?: { readonly admitting?: boolean }): Promise<DecisionDeliveryPass> {
      if (inFlight !== undefined) return inFlight
      const running = runPass(options?.admitting ?? true)
      inFlight = running
      try {
        return await running
      } finally {
        inFlight = undefined
      }
    },
  })

  /**
   * Run one reconciliation pass: recover intents, claim pending rows, deliver
   * them, then probe what was acknowledged.
   */
  async function runPass(admitting: boolean): Promise<DecisionDeliveryPass> {
    const pass: PassBeing = {
      at: deps.clock.now(),
      admitting,
      recovered: 0,
      claimed: 0,
      probed: 0,
      accepted: 0,
      queued: 0,
      delivered: 0,
      unknown: 0,
      failed: 0,
      deferred: 0,
      records: [],
    }
    const store = deps.store()
    const runtime = deps.runtime()
    const epoch = deps.currentEpoch()
    if (store === undefined || runtime === undefined || epoch === undefined) {
      // No leader, no store, or no runtime: nothing is claimed and nothing is lost.
      return finish(pass)
    }
    const deliveries = createDecisionDeliveryStore(store)
    const checkpoints = createAttemptRunCheckpointStore(deps.store, deps.clock)
    const decisions = createHumanDecisionStore({
      store,
      clock: deps.clock,
      currentEpoch: deps.currentEpoch,
    })
    const base = { store, deliveries, checkpoints, decisions, runtime, epoch }

    // 1. Rebuild anything the outbox intent knows about and the table does not.
    try {
      pass.recovered = deliveries.recoverFromOutbox(limits.scanLimit)
      counters.recovered += pass.recovered
    } catch {
      // A recovery scan that cannot read the outbox is not a delivery failure:
      // the rows this pass already has are still delivered.
    }

    // 2. Claim pending rows under the lease and process each in order.
    let claimed: readonly ClaimedDecisionDelivery[]
    try {
      claimed = deliveries.claim({ now: deps.clock.now(), leaseMs: limits.claimLeaseMs, batch: limits.batch })
    } catch {
      return finish(pass)
    }
    pass.claimed = claimed.length
    for (const row of claimed) {
      if (deps.currentEpoch() === undefined) break
      const ctx: RowContext = {
        ...base,
        at: deps.clock.now(),
        epoch: deps.currentEpoch() ?? epoch,
        meta: metaOf(row.deliveryKey),
      }
      try {
        await deliverRow(pass, ctx, row)
      } catch (error) {
        emit(pass, {
          at: ctx.at,
          deliveryKey: row.deliveryKey,
          decisionId: row.decisionId,
          taskId: row.taskId,
          attemptId: row.attemptId,
          outcome: 'failed',
          code: 'CONTINUATION_FAILED',
          reason: `the delivery call threw: ${messageOf(error)}`,
        })
      }
    }

    // 3. Probe acknowledged rows for observed consumption.
    let probes: readonly DecisionDelivery[]
    try {
      probes = deliveries.probeCandidates(deps.clock.now(), limits.probeBatch)
    } catch {
      return finish(pass)
    }
    for (const row of probes) {
      const liveEpoch = deps.currentEpoch()
      if (liveEpoch === undefined) break
      pass.probed += 1
      counters.probed += 1
      const ctx: RowContext = {
        ...base,
        at: deps.clock.now(),
        epoch: liveEpoch,
        meta: metaOf(row.deliveryKey),
      }
      try {
        await probeRow(pass, ctx, deliveries, checkpoints, row)
      } catch (error) {
        emit(pass, {
          at: ctx.at,
          deliveryKey: row.deliveryKey,
          decisionId: row.decisionId,
          taskId: row.taskId,
          attemptId: row.attemptId,
          outcome: 'failed',
          code: 'CONTINUATION_FAILED',
          reason: `the completion probe threw: ${messageOf(error)}`,
        })
      }
    }

    return finish(pass)
  }

  /** The adopted handle one delivery was made into: the checkpoint's own handle, with its floor. */
  function adoptedHandle(checkpoint: AttemptRunCheckpoint): AgentRuntimeHandle {
    return checkpoint.handle
  }

  /** Deliver one claimed row, in the order DE-design §2.3 fixes. */
  async function deliverRow(pass: PassBeing, ctx: RowContext, row: ClaimedDecisionDelivery): Promise<void> {
    const token = row.claimToken
    const decision = ctx.decisions.getDecision(row.decisionId)
    if (decision === undefined || decision.state !== 'answered') {
      failRow(pass, ctx, row, token, 'the answered decision the delivery was derived from cannot be read', { code: 'CONTRACT_MISMATCH' })
      return
    }
    if (decision.bindings.attemptId !== row.attemptId || decision.bindings.taskId !== row.taskId) {
      failRow(pass, ctx, row, token, 'the delivery and the decision disagree about the attempt they bind', { code: 'CONTRACT_MISMATCH' })
      return
    }
    let promptDigest: string
    try {
      promptDigest = digestOfAnswerContinuation(decision)
    } catch {
      failRow(pass, ctx, row, token, 'the answered decision cannot be rendered into a continuation', { code: 'CONTRACT_MISMATCH' })
      return
    }
    if (promptDigest !== row.promptDigest) {
      failRow(pass, ctx, row, token, 'the continuation renderer changed between the answer and the delivery; refusing to hand the model different instructions', { code: 'CONTRACT_MISMATCH' })
      return
    }

    // 2. The recorded run's checkpoint: a dead session is not replaced here.
    let checkpoint: AttemptRunCheckpoint | undefined
    try {
      checkpoint = createAttemptRunCheckpointStore(deps.store, deps.clock).load(row.runId)
    } catch {
      unknownRow(pass, ctx, row, token, 'the attempt-run checkpoint could not be read', { attempted: false })
      return
    }
    if (checkpoint === undefined) {
      unknownRow(pass, ctx, row, token, 'the attempt run has no recorded session; a dead session is not recreated', { attempted: false })
      return
    }

    // 3. Scope bindings, all pure comparisons.
    if (
      checkpoint.attemptId !== row.attemptId
      || checkpoint.handle.runId !== row.runId
      || !isNonBlank(checkpoint.workspacePath)
      || !isTurnFloor(checkpoint.handle.turnFloor)
    ) {
      failRow(pass, ctx, row, token, 'the checkpoint does not describe the attempt this answer continues', { code: 'CONTRACT_MISMATCH' })
      return
    }

    // 4. The work the answer was about is still the live one.
    let task: Task
    try {
      task = await deps.graph.get(row.taskId)
    } catch {
      deferRow(pass, ctx, row, token, 'the task graph is unavailable; an unreadable graph is not evidence about the work')
      return
    }
    if (task.id !== row.taskId || task.workspaceId !== row.workspaceId || task.state !== 'executing') {
      failRow(pass, ctx, row, token, `the task is "${task.state}" instead of "executing"`, { code: 'TASK_CONFLICT' })
      return
    }

    // 5. The head the answer was about, when the decision bound one.
    if (decision.bindings.headSha !== undefined) {
      let head: string | undefined
      try {
        head = await deps.readHead(decision)
      } catch {
        deferRow(pass, ctx, row, token, 'the attempt head could not be read; a head that cannot be read is not a moved head')
        return
      }
      if (head === undefined) {
        deferRow(pass, ctx, row, token, 'the attempt head could not be read; a head that cannot be read is not a moved head')
        return
      }
      if (head !== decision.bindings.headSha) {
        unknownRow(pass, ctx, row, token, 'the attempt head moved past the answer: the answer was about an artifact that no longer exists', { attempted: false })
        return
      }
    }

    // 6. The lease: the epoch is both the leader test and the fence.
    let epoch = deps.currentEpoch()
    if (epoch === undefined) {
      deferRow(pass, ctx, row, token, 'the controller lease is not held; nothing is delivered without it')
      return
    }
    if (epoch !== row.controllerEpoch) {
      ctx.deliveries.adoptEpoch(row, { at: ctx.at, epoch, token })
    }
    ctx = { ...ctx, epoch }

    // 7. Capacity, and the waiting-human continuation that will hold it.
    const attemptState = ctx.deliveries.attemptState(row.attemptId)
    if (attemptState === undefined) {
      failRow(pass, ctx, row, token, 'the attempt row cannot be read', { code: 'CONTRACT_MISMATCH' })
      return
    }
    if (!DELIVERABLE_ATTEMPT_STATES.includes(attemptState)) {
      failRow(pass, ctx, row, token, `the attempt is "${attemptState}", not "running" or "waiting-human"`, { code: 'TASK_CONFLICT' })
      return
    }
    // A waiting attempt is the only case with a released pool slot to re-take and
    // a wait row to resume; the flag travels to the continuation call so an attempt
    // that leaves `waiting-human` in the delivery window cannot be left acked with
    // no consumer.
    const waitingAttempt = attemptState === 'waiting-human'
    if (waitingAttempt && deps.waitContinuation === undefined) {
      deferRow(pass, ctx, row, token, 'the waiting-human continuation seam is not composed (capacity-seam-missing)', 'ADAPTER_UNAVAILABLE')
      return
    }
    if (waitingAttempt && deps.capacity === undefined) {
      deferRow(pass, ctx, row, token, 'the capacity seam is not composed, so the waiting attempt cannot take its pool slot back (capacity-seam-missing)', 'ADAPTER_UNAVAILABLE')
      return
    }
    let lease: DecisionDeliveryLease | undefined
    if (waitingAttempt && deps.capacity !== undefined) {
      if (!pass.admitting) {
        deferRow(pass, ctx, row, token, 'admission is held, so a released pool slot is not taken back this pass', 'ADAPTER_UNAVAILABLE')
        return
      }
      let reacquired: Result<DecisionDeliveryLease>
      try {
        reacquired = await deps.capacity.reacquire({
          workspaceId: row.workspaceId,
          taskId: row.taskId,
          attemptId: row.attemptId,
          runId: row.runId,
          admitting: pass.admitting,
        })
      } catch (error) {
        deferRow(pass, ctx, row, token, `the capacity seam threw: ${messageOf(error)}`, 'ADAPTER_UNAVAILABLE', { outboxError: error })
        return
      }
      if (!reacquired.ok) {
        deferRow(pass, ctx, row, token, `the pool slot could not be re-acquired: ${reacquired.error.message}`, reacquired.error.code)
        return
      }
      lease = reacquired.value
    }

    /** Give the charge back when this attempt will not be resumed by this pass. */
    const releaseLease = (): void => {
      if (lease === undefined) return
      try {
        deps.capacity?.release(lease)
      } catch {
        // A release that throws leaves the deployment's own accounting to its owner.
      }
      lease = undefined
    }

    // 8. Adopt the recorded session; never prompt, never create.
    let adopted: AgentRuntimeHandle
    try {
      adopted = await ctx.runtime.resume({
        runId: row.runId,
        sessionId: checkpoint.handle.sessionId,
        workspacePath: checkpoint.workspacePath,
        scope: checkpoint.scope,
      })
    } catch (error) {
      releaseLease()
      const code = adapterCodeOf(error)
      if (code === 'invalid-ref') {
        failRow(pass, ctx, row, token, 'the recorded session does not exist; a dead session is not recreated', { code: 'SESSION_NOT_FOUND', attempted: false })
        return
      }
      if (code === 'conflict') {
        failRow(pass, ctx, row, token, 'the recorded session contradicts the scope the attempt was started under', { code: 'TASK_CONFLICT', attempted: false })
        return
      }
      deferRow(pass, ctx, row, token, `the session could not be adopted: ${messageOf(error)}`, 'ADAPTER_UNAVAILABLE')
      return
    }
    if (adopted.sessionId !== checkpoint.handle.sessionId) {
      releaseLease()
      failRow(pass, ctx, row, token, 'the session adoption answered for a different session than the checkpoint recorded', { code: 'CONTRACT_MISMATCH' })
      return
    }
    const handle = adoptedHandle(checkpoint)
    const requestId = row.requestId ?? answerDeliveryRequestId(row.deliveryKey)

    // 9. Reconcile the Host identity before any retry, always.
    //
    // A reclaimed `pending` row cannot say whether a previous process already asked
    // the Host: `request_id` is written by the acknowledgement a crash prevented (so
    // it is NULL), and the claim is not durable evidence of a Host call. A guard on
    // either field therefore resends blind exactly in the crash-after-accept window
    // (§4.1 C4). The observation decides instead: seen ⇒ acknowledge, provably
    // absent ⇒ deliver under the same identity, unreadable ⇒ `unknown`, never a
    // blind resend (§2.8).
    let observation: AgentDeliveryObservation | undefined
    {
      try {
        observation = await ctx.runtime.observe(handle, { requestId })
      } catch (error) {
        releaseLease()
        unknownRow(pass, ctx, row, token, `the session log could not be read, so the delivery state is unknown: ${messageOf(error)}`, { attempted: false })
        return
      }
      if (!observation.readable) {
        releaseLease()
        unknownRow(pass, ctx, row, token, 'the delivery state is unknown: the session log could not be read, and no blind resend is made', { attempted: false })
        return
      }
      if (observation.requestSeen === true) {
        if (row.mode === undefined) {
          releaseLease()
          unknownRow(pass, ctx, row, token, 'the continuation is in the session log but the mode it was admitted in was never recorded', { attempted: false })
          return
        }
        ackRow(pass, ctx, row, token, row.mode, requestId, {
          reconciled: true,
          attempted: false,
          ...(row.deliveredAfterSeq === undefined ? {} : { deliveredAfterSeq: row.deliveredAfterSeq }),
        })
        const current = ctx.deliveries.get(row.deliveryKey) ?? row
        await continueWaiting(pass, ctx, current, waitingAttempt, handle.sessionId, releaseLease)
        return
      }
      if (observation.requestSeen === undefined) {
        releaseLease()
        unknownRow(pass, ctx, row, token, 'the delivery state is unknown: the session log does not expose the admission identity', { attempted: false })
        return
      }
    }

    // The floor the completion probe reads above: the log end before the admission.
    if (observation === undefined) {
      try {
        observation = await ctx.runtime.observe(handle)
      } catch (error) {
        releaseLease()
        deferRow(pass, ctx, row, token, `the session log could not be read to record the probe floor: ${messageOf(error)}`, 'ADAPTER_UNAVAILABLE', { outboxError: error })
        return
      }
      if (!observation.readable) {
        releaseLease()
        deferRow(pass, ctx, row, token, 'the session log could not be read to record the probe floor', 'ADAPTER_UNAVAILABLE')
        return
      }
    }
    const deliveredAfterSeq = row.deliveredAfterSeq ?? observation.lastSeq

    // 10. The epoch is re-read immediately before the Host call: losing the lease
    // in this window is what the re-read exists to catch.
    epoch = deps.currentEpoch()
    if (epoch === undefined || epoch !== ctx.epoch) {
      releaseLease()
      deferRow(pass, ctx, row, token, 'the controller lease changed before the Host call; nothing was delivered', 'LEASE_LOST')
      return
    }

    // 11. Admit the one continuation prompt.
    let text: string
    try {
      text = renderAnswerContinuation(decision)
    } catch (error) {
      releaseLease()
      failRow(pass, ctx, row, token, `the continuation could not be rendered: ${messageOf(error)}`, { code: 'CONTRACT_MISMATCH' })
      return
    }
    let ack
    try {
      ack = await ctx.runtime.deliver(handle, text, { requestId })
    } catch (error) {
      // The charge is kept while the refusal is reconciled: a lost acknowledgement
      // that the log proves may still resume the waiting attempt.
      const reconciled = await refuseDelivery(pass, ctx, row, token, requestId, handle, error)
      if (reconciled) {
        const current = ctx.deliveries.get(row.deliveryKey) ?? row
        await continueWaiting(pass, ctx, current, waitingAttempt, handle.sessionId, releaseLease)
      } else {
        releaseLease()
      }
      return
    }

    // 12. Record the acknowledgement, then hand a waiting attempt on.
    ackRow(pass, ctx, row, token, ack.mode, requestId, {
      attempted: true,
      ...(deliveredAfterSeq === undefined ? {} : { deliveredAfterSeq }),
    })
    const current = ctx.deliveries.get(row.deliveryKey) ?? row
    const continued = await continueWaiting(pass, ctx, current, waitingAttempt, handle.sessionId, releaseLease)
    if (continued && lease !== undefined) {
      // The resumed worker now holds the charge; nothing releases it here.
      lease = undefined
    }
  }

  /**
   * Hand a `waiting-human` attempt to the waiting-human lifecycle after its
   * acknowledgement: the transition is written first, the observer second.
   *
   * The attempt left `waiting-human` in the delivery window in one case that must
   * not be papered over: something else resumed, stopped or finished it between the
   * capacity decision and this call. The row is then acknowledged but has no
   * consumer, the re-taken charge has no owner, and the honest outcome is `unknown`
   * with the charge released — never an ack that claims work nothing will settle.
   * @param waiting - whether this delivery was the continuation of a waiting attempt.
   * @returns `true` when the attempt was resumed (or no wait was owed).
   */
  async function continueWaiting(
    pass: PassBeing,
    ctx: RowContext,
    delivery: DecisionDelivery,
    waiting: boolean,
    sessionId: SessionId,
    releaseLease: () => void,
  ): Promise<boolean> {
    if (!waiting) return true
    const continuation = deps.waitContinuation
    if (continuation === undefined) return false
    const attemptState = ctx.deliveries.attemptState(delivery.attemptId)
    if (attemptState !== 'waiting-human') {
      // The window was lost: the charge goes back and the answer is escalated, not
      // silently left acknowledged for an attempt that can no longer consume it.
      releaseLease()
      unknownRow(
        pass, ctx, delivery, undefined,
        `the waiting attempt left "waiting-human" before the admitted answer was resumed (wait-not-resumed): now "${String(attemptState)}"`,
        { attempted: false },
      )
      return false
    }
    const request: DecisionDeliveryWaitRequest = {
      attemptId: delivery.attemptId,
      sessionId,
      decisionId: delivery.decisionId,
      decisionRevision: delivery.revision,
      taskId: delivery.taskId,
      deliveryKey: delivery.deliveryKey,
    }
    let resumed: Result<unknown>
    try {
      resumed = await continuation.resume(request)
    } catch (error) {
      releaseLease()
      // The acknowledgement already cleared the claim token; the terminal write is
      // fenced by the row's state, not by the claim.
      unknownRow(pass, ctx, delivery, undefined, `the admitted answer could not resume the waiting attempt: ${messageOf(error)}`, { attempted: false })
      return false
    }
    if (!resumed.ok) {
      releaseLease()
      unknownRow(pass, ctx, delivery, undefined, `the admitted answer could not resume the waiting attempt (${resumed.error.code}): ${resumed.error.message}`, { attempted: false })
      return false
    }
    return true
  }

  /** Probe one acknowledged row for an observed turn end above the recorded floor. */
  async function probeRow(
    pass: PassBeing,
    ctx: RowContext,
    deliveries: DecisionDeliveryStore,
    checkpoints: ReturnType<typeof createAttemptRunCheckpointStore>,
    row: DecisionDelivery,
  ): Promise<void> {
    let checkpoint: AttemptRunCheckpoint | undefined
    try {
      checkpoint = checkpoints.load(row.runId)
    } catch {
      unknownRow(pass, ctx, row, undefined, 'the attempt-run checkpoint could not be read while probing', { attempted: false })
      return
    }
    if (checkpoint === undefined) {
      unknownRow(pass, ctx, row, undefined, 'the recorded session disappeared before the completion was observed', { attempted: false })
      return
    }
    if (ctx.epoch !== row.controllerEpoch) {
      try {
        deliveries.adoptEpoch(row, { at: ctx.at, epoch: ctx.epoch })
      } catch {
        return
      }
    }
    let page
    try {
      page = await ctx.runtime.events(checkpoint.handle, row.deliveredAfterSeq ?? 0, {
        maxEvents: limits.probeEventLimit,
      })
    } catch {
      // A log read that fails is a probe that did not happen: the next tick retries.
      return
    }
    let started: { readonly seq: number } | undefined
    let ended: { readonly seq: number } | undefined
    for (const event of page.events) {
      if (event.type === 'turn/start' && started === undefined) {
        started = event
      } else if (event.type === 'turn/end') {
        ended = event
        break
      }
    }
    // A queued continuation opens its own turn above the floor, so both positions
    // prove consumption. A steered one joined a turn that opened *before* the
    // admission, so only its end above the floor is evidence — requiring its start
    // above the floor would leave every steer unobserved until the horizon.
    const endedSeq = ended?.seq
    const consumed = endedSeq !== undefined && (row.mode === 'steer' || started !== undefined)
    if (consumed) {
      try {
        deliveries.markDelivered(row, { at: ctx.at, epoch: ctx.epoch, turnSeq: endedSeq, attempted: false })
      } catch {
        return
      }
      emit(pass, {
        at: ctx.at,
        deliveryKey: row.deliveryKey,
        decisionId: row.decisionId,
        taskId: row.taskId,
        attemptId: row.attemptId,
        outcome: 'delivered',
        reason: 'a turn opened after the admission and ended: the answer was consumed',
      })
      return
    }
    if (ctx.at >= row.updatedAt + limits.probeHorizonMs) {
      unknownRow(pass, ctx, row, undefined, 'no turn end was observed above the admission floor before the probe horizon', { attempted: false })
      return
    }
    try {
      deliveries.renewProbe(row, { at: ctx.at, probeAt: ctx.at + limits.probeBackoffMs })
    } catch {
      // Rescheduling is a probe detail; the next tick will select the row again.
    }
  }
}
