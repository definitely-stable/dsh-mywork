/**
 * The autonomous continuation of an approved review into the target branch
 * (`T05-D2a`).
 *
 * After `ReviewLaunch.rule` approves a review the task reaches `approved`, and
 * nothing else would ever start it: `approved` is not admissible for worker or
 * review work, and the integration composition is idle until somebody calls it.
 * This module is that caller, and it is a **reconciliation pass**, not a new queue
 * or a scheduler kind (design decision 5): it runs on the same safety tick as the
 * review runner, at activation, and on `resumeAdmission`.
 *
 * One pass does two things, in this order:
 *
 * 1. **Resume** every open integration operation (`listOpenIntegrationOperations`
 *    from the ledger): a crash or a wait must not strand an operation that has
 *    already been admitted, and the integrator's own replay rules make the call
 *    safe — a pending approval is re-read, a landing is finished, a settled
 *    operation replays its recorded outcome.
 * 2. **Start** integrations of `approved` reviews, but only while admission is
 *    open (nothing new is admitted under a hold) and at most
 *    {@link DEFAULT_MAX_INTEGRATION_STARTS_PER_PASS} per pass: a review whose task
 *    is `approved` and whose deterministic operation row does not exist yet is
 *    handed to the integrator. The deterministic operation id
 *    ({@link integrationOperationId}) is the "start once" guarantee — a repeated
 *    pass finds the row and resumes instead of starting a second operation, so a
 *    human sees exactly one decision request.
 *
 * The pass **never throws** for a typed refusal: a refusal is an answer about the
 * work, and the caller of a safety tick must not fail because one task cannot be
 * integrated. Every call is recorded in a bounded ring with counters, so a surface
 * can show what the deployment did and why; a throw from a port outside its
 * contract is recorded as `failed` and the pass continues.
 * @module
 */

import { createHash } from 'node:crypto'

import type {
  AttemptId,
  ClockPort,
  ControllerEpoch,
  EpochMs,
  Result,
  ReviewId,
  Task,
  TaskGraphPort,
  TaskId,
} from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'
import {
  listOpenIntegrationOperations,
  type IntegrationOperationRecord,
  type IntegrationOutcome,
  type ReviewClaim,
  type ReviewQueue,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type { IntegrationComposition } from './integration.ts'

/** Prefix of every deterministic integration operation id. */
export const INTEGRATION_OPERATION_PREFIX = 'integrate-'

/** Characters of the review-id digest kept in the operation id (64-char budget, R-84). */
const OPERATION_FINGERPRINT_CHARS = 32

/** Salt that keeps the integration operation id apart from the other derived ids. */
const OPERATION_ID_SALT = 'integration-operation'

/** Correlation of every call a pass makes. */
export const INTEGRATION_CONTINUATION_CORRELATION_ID = 'integration-continuation'

/** Size of the retained window of pass records. */
export const INTEGRATION_CONTINUATION_CAPACITY = 64

/** How many integrations one pass may *start*; a hold-over safety, not a target. */
export const DEFAULT_MAX_INTEGRATION_STARTS_PER_PASS = 8

/** Prefix of every diagnostic line this module writes. */
const DIAGNOSTIC_PREFIX = 'dsh-mywork: integration continuation '

/**
 * The deterministic integration operation id of one approved review.
 *
 * Derived from the review id alone — an identity the review has held since it was
 * queued — so retrying a pass replays the same operation instead of starting a
 * second one.
 * @param reviewId - the approved review.
 * @returns `integrate-<32 hex>`.
 */
export function integrationOperationId(reviewId: string): string {
  const digest = createHash('sha256').update(`${OPERATION_ID_SALT}:${reviewId}`).digest('hex')
  return `${INTEGRATION_OPERATION_PREFIX}${digest.slice(0, OPERATION_FINGERPRINT_CHARS)}`
}

/** What became of one integration call a pass made. */
export type IntegrationContinuationOutcome =
  /** The call resumed an operation a previous pass or crash left open. */
  | 'resumed'
  /** The call was the first integration of an approved review. */
  | 'started'
  /** The integration is waiting for its human approval; nothing was landed. */
  | 'waiting'
  /** The integration reached `done`: the task is complete. */
  | 'integrated'
  /** The integrator refused the work, with a code and reason of its own catalogue. */
  | 'refused'
  /** A seam this deployment did not compose was needed; nothing was attempted. */
  | 'deferred'
  /** The call threw, or the state it needed could not be read. */
  | 'failed'

/** One integration call, as a pass recorded it. */
export interface IntegrationContinuationRecord {
  /** Clock reading of the record. */
  readonly at: EpochMs
  /** Operation identity of the call; `''` when no operation was involved. */
  readonly operationId: string
  /** Review the call started from, when the call was a start. */
  readonly reviewId?: ReviewId
  /** Task the operation is about, when the ledger or the graph knows one. */
  readonly taskId?: TaskId
  /** Attempt whose result is integrated, when the record knows one. */
  readonly attemptId?: AttemptId
  /** What became of the call. */
  readonly outcome: IntegrationContinuationOutcome
  /** §42 code of a refusal, or of the failure that stopped the call. */
  readonly code?: string
  /** Human-readable reason. */
  readonly reason: string
}

/** Counters over every pass this surface ran, evictions included. */
export interface IntegrationContinuationStats {
  /** First integrations of approved reviews this surface issued. */
  readonly started: number
  /** Calls onto an integration operation already open. */
  readonly resumed: number
  /** Calls whose integration is waiting for a human. */
  readonly waiting: number
  /** Calls that reached `done`. */
  readonly integrated: number
  /** Calls the integrator refused. */
  readonly refused: number
  /** Calls stopped by a seam this deployment did not compose. */
  readonly deferred: number
  /** Calls that threw or whose state could not be read. */
  readonly failed: number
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
export interface IntegrationContinuationPass {
  /** Clock reading the pass began. */
  readonly at: EpochMs
  /** Whether new integrations were admitted during the pass. */
  readonly admitting: boolean
  /** First integrations issued in this pass (calls, not outcomes). */
  readonly started: number
  /** Calls onto already-open operations in this pass (calls, not outcomes). */
  readonly resumed: number
  /** Calls that reported a waiting approval in this pass. */
  readonly waiting: number
  /** Calls that reached `done` in this pass. */
  readonly integrated: number
  /** Refusals in this pass. */
  readonly refused: number
  /** Deferred calls in this pass. */
  readonly deferred: number
  /** Failures in this pass. */
  readonly failed: number
  /** Every record this pass wrote, oldest first. */
  readonly records: readonly IntegrationContinuationRecord[]
}

/** The continuation surface: the pass, the identity helper, and the diagnostics. */
export interface IntegrationContinuation {
  /**
   * Run one reconciliation pass: resume the open operations, then start what
   * admission allows. Never throws for a typed refusal.
   *
   * **Single-flight.** The surface is called from more than one place by design
   * (the safety tick awaits it, activation and `resumeAdmission` start it), and
   * two passes on one live tree could both reach the landing. A call made while a
   * pass is running does not start a second one: it is answered with the running
   * pass, and the guard is released when that pass settles.
   * @param options - `admitting` says whether new integrations may start
   *   (default `true`); under a hold only the resume half runs.
   * @returns what the pass did.
   */
  reconcile(options?: { readonly admitting?: boolean }): Promise<IntegrationContinuationPass>
  /** The deterministic operation id of one review. */
  operationIdFor(reviewId: ReviewId | string): string
  /** The retained records, oldest first. */
  entries(): readonly IntegrationContinuationRecord[]
  /** A frozen snapshot of the counters. */
  stats(): IntegrationContinuationStats
}

/** Everything a pass reads and drives. */
export interface IntegrationContinuationDeps {
  /** The open controller store, resolved per call: it exists only while this controller leads. */
  readonly store: () => MyWorkStore | undefined
  /** Task graph: the state the pass checks and the revision a start is admitted at. */
  readonly graph: TaskGraphPort
  /** The review queue: the durable source of "what may be integrated". */
  readonly queue: () => ReviewQueue | undefined
  /** The integration composition, resolved per call: it is rebuilt per leadership. */
  readonly integration: () => IntegrationComposition | undefined
  /** Time source; a fake clock keeps every record deterministic in tests. */
  readonly clock: ClockPort
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * Captured per pass and checked again before each call after graph reads.
   */
  readonly controllerEpoch: () => ControllerEpoch | undefined
  /** Write one line per record to stderr. Default false. */
  readonly diagnostics?: boolean
  /** Starts one pass may issue; {@link DEFAULT_MAX_INTEGRATION_STARTS_PER_PASS} when absent. */
  readonly maxStartsPerPass?: number
}

/** The code a record carries when a seam this deployment did not compose was needed. */
const SEAM_DETAIL = 'integrationSeam'

/** One line describing a thrown value, for a record. */
function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** Whether a failure was "this deployment did not compose that seam". */
function isSeamFailure(error: { readonly details?: Readonly<Record<string, unknown>> }): boolean {
  return typeof error.details?.[SEAM_DETAIL] === 'string'
}

/**
 * Create the integration continuation.
 * @param deps - the store, the graph, the queue, the integration, and the clock.
 * @returns the continuation surface.
 * @throws {TypeError} when a dependency is missing or not the shape it declares —
 *   a composition mistake must fail where it was wired, not as a silent tick.
 */
export function createIntegrationContinuation(deps: IntegrationContinuationDeps): IntegrationContinuation {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: an integration continuation needs a store resolver')
  }
  if (typeof deps.queue !== 'function' || typeof deps.integration !== 'function') {
    throw new TypeError('dsh-mywork: an integration continuation needs queue() and integration() resolvers')
  }
  if (deps.graph === null || typeof deps.graph?.get !== 'function') {
    throw new TypeError('dsh-mywork: an integration continuation needs a task graph with get()')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an integration continuation needs a clock with now()')
  }
  if (typeof deps.controllerEpoch !== 'function') {
    throw new TypeError('dsh-mywork: an integration continuation needs a controllerEpoch() resolver')
  }
  const maxStartsPerPass = deps.maxStartsPerPass ?? DEFAULT_MAX_INTEGRATION_STARTS_PER_PASS
  if (!Number.isSafeInteger(maxStartsPerPass) || maxStartsPerPass <= 0) {
    throw new TypeError(
      `dsh-mywork: maxStartsPerPass must be a positive integer, received ${String(deps.maxStartsPerPass)}`,
    )
  }

  const ring: IntegrationContinuationRecord[] = []
  const counters = {
    started: 0, resumed: 0, waiting: 0, integrated: 0, refused: 0, deferred: 0, failed: 0, evicted: 0,
  }
  const byCode = new Map<string, number>()
  /**
   * The pass currently running, if any.
   *
   * `reconcile` has several callers by design — the safety tick awaits a pass
   * while activation and `resumeAdmission` start one — and two passes on one live
   * tree could both see an approved operation and both reach the landing; the
   * ledger's compare-and-set would refuse the second commit, but the second
   * caller's `abortLanding` could then abort a merge that is already landed. A
   * caller that arrives mid-pass is therefore answered with the running pass.
   */
  let inFlight: Promise<IntegrationContinuationPass> | undefined

  /** The mutable half of one pass: counters plus the records it wrote. */
  interface PassBeing {
    readonly epoch: ControllerEpoch | undefined
    readonly at: EpochMs
    readonly admitting: boolean
    started: number
    resumed: number
    waiting: number
    integrated: number
    refused: number
    deferred: number
    failed: number
    readonly records: IntegrationContinuationRecord[]
  }

  /** Record one outcome: the pass, the ring, the counters, and — when asked — one line. */
  function emit(pass: PassBeing, entry: IntegrationContinuationRecord): IntegrationContinuationRecord {
    const frozen = Object.freeze(entry)
    pass.records.push(frozen)
    ring.push(frozen)
    if (ring.length > INTEGRATION_CONTINUATION_CAPACITY) {
      ring.shift()
      counters.evicted += 1
    }
    // `started` and `resumed` count *calls*, not outcomes: the caller increments
    // them before the call it makes, and the record only names that call. Counting
    // the record too would double a successful non-terminal call (an operation
    // left `landing`/`landed`/`gated`), which is the one path where an outcome and
    // a call counter share a name.
    if (frozen.outcome !== 'started' && frozen.outcome !== 'resumed') {
      pass[frozen.outcome] += 1
      counters[frozen.outcome] += 1
    }
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    if (deps.diagnostics === true) {
      process.stderr.write(
        `${DIAGNOSTIC_PREFIX}${frozen.outcome} ${frozen.operationId === '' ? '<no-operation>' : frozen.operationId} ${frozen.reason}\n`,
      )
    }
    return frozen
  }

  /** Freeze one completed pass. */
  function finish(pass: PassBeing): IntegrationContinuationPass {
    return Object.freeze({
      at: pass.at,
      admitting: pass.admitting,
      started: pass.started,
      resumed: pass.resumed,
      waiting: pass.waiting,
      integrated: pass.integrated,
      refused: pass.refused,
      deferred: pass.deferred,
      failed: pass.failed,
      records: Object.freeze([...pass.records]),
    })
  }

  /** Read one task, answering `undefined` for a refusal or an unreadable graph. */
  async function taskOf(taskId: TaskId): Promise<Task | undefined> {
    try {
      return await deps.graph.get(taskId)
    } catch {
      return undefined
    }
  }

  /** The operation identity one call carries. */
  function metaOf(operationId: string, controllerEpoch: ControllerEpoch): ReturnType<typeof defineOperationMeta> {
    return defineOperationMeta({
      operationId,
      correlationId: INTEGRATION_CONTINUATION_CORRELATION_ID,
      controllerEpoch,
    })
  }

  /** Run one integrate call and record what it did. */
  async function run(
    pass: PassBeing,
    integration: IntegrationComposition,
    input: {
      readonly operationId: string
      readonly attemptId: AttemptId
      readonly expectedRevision: number
      readonly taskId: TaskId
      readonly reviewId?: ReviewId
    },
  ): Promise<void> {
    const base = {
      at: pass.at,
      operationId: input.operationId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      ...(input.reviewId === undefined ? {} : { reviewId: input.reviewId }),
    }
    let result: Result<IntegrationOutcome>
    if (pass.epoch === undefined || currentEpoch() !== pass.epoch) {
      emit(pass, { ...base, outcome: 'refused', code: 'LEASE_LOST', reason: 'the continuation no longer owns the controller lease' })
      return
    }
    if (input.reviewId === undefined) { pass.resumed += 1; counters.resumed += 1 }
    else { pass.started += 1; counters.started += 1 }
    try {
      result = await integration.integrate({
        attemptId: input.attemptId,
        expectedRevision: input.expectedRevision,
        meta: metaOf(input.operationId, pass.epoch),
      })
    } catch (error) {
      emit(pass, {
        ...base,
        outcome: 'failed',
        code: 'CONTINUATION_FAILED',
        reason: `the integration call threw: ${messageOf(error)}`,
      })
      return
    }
    if (!result.ok) {
      const deferred = isSeamFailure(result.error)
      emit(pass, {
        ...base,
        outcome: deferred ? 'deferred' : 'refused',
        code: result.error.code,
        reason: result.error.message,
      })
      return
    }
    const outcome: IntegrationOutcome = result.value
    if (outcome.approval?.state === 'pending') {
      emit(pass, {
        ...base,
        outcome: 'waiting',
        reason: `waiting for approval "${outcome.approval.decisionId}"`,
      })
      return
    }
    // Full T09 (plan 28 §D1): a non-Git operation waits for its separate work
    // acceptance instead of the release approval. It is the same kind of wait —
    // successful and non-terminal, the row stays open and the pass keeps resuming
    // it — so it is reported as `waiting` and named by the acceptance decision.
    if (outcome.acceptance?.state === 'pending') {
      emit(pass, {
        ...base,
        outcome: 'waiting',
        reason: `waiting for work acceptance${outcome.acceptance.decisionId === undefined ? '' : ` "${outcome.acceptance.decisionId}"`}`,
      })
      return
    }
    if (outcome.state === 'done') {
      emit(pass, {
        ...base,
        outcome: 'integrated',
        reason: `task "${outcome.taskId}" is "done"`,
      })
      return
    }
    emit(pass, {
      ...base,
      outcome: input.reviewId === undefined ? 'resumed' : 'started',
      reason: `task "${outcome.taskId}" is "${outcome.state}"`,
    })
  }

  function currentEpoch(): ControllerEpoch | undefined {
    try { return deps.controllerEpoch() } catch { return undefined }
  }

  /**
   * Run one reconciliation pass: resume the open operations, then start what
   * admission allows.
   * @param options - `admitting` says whether new integrations may start.
   * @returns what the pass did.
   */
  async function runPass(options?: { readonly admitting?: boolean }): Promise<IntegrationContinuationPass> {
    const admitting = options?.admitting ?? true
    const state: PassBeing = {
      epoch: currentEpoch(),
      at: deps.clock.now(),
      admitting,
      started: 0,
      resumed: 0,
      waiting: 0,
      integrated: 0,
      refused: 0,
      deferred: 0,
      failed: 0,
      records: [],
    }
    if (state.epoch === undefined) {
      emit(state, { at: state.at, operationId: '', outcome: 'refused', code: 'LEASE_LOST', reason: 'the continuation holds no controller lease' })
      return finish(state)
    }
    const integration = deps.integration()
    if (integration === undefined) {
      emit(state, {
        at: state.at,
        operationId: '',
        outcome: 'deferred',
        code: 'INTEGRATION_UNAVAILABLE',
        reason: 'the integration composition is not built in this deployment, so no operation is resumed or started',
      })
      return finish(state)
    }
    const store = deps.store()
    if (store === undefined) {
      emit(state, {
        at: state.at,
        operationId: '',
        outcome: 'deferred',
        code: 'STORE_UNAVAILABLE',
        reason: 'the controller store is not open, so the integration ledger cannot be read',
      })
      return finish(state)
    }

    // 1. Resume. An open operation owes work no matter what admission is doing:
    // a wait for a human or a crash between the landing and the finalize must
    // not be stranded by a hold.
    let open: readonly IntegrationOperationRecord[] = []
    try {
      open = store.transaction(tx => listOpenIntegrationOperations(tx))
    } catch (error) {
      emit(state, {
        at: state.at,
        operationId: '',
        outcome: 'failed',
        code: 'LEDGER_UNREADABLE',
        reason: `the integration ledger could not be read: ${messageOf(error)}`,
      })
    }
    for (const operation of open) {
      const task = await taskOf(operation.taskId as TaskId)
      if (task === undefined) {
        emit(state, {
          at: state.at,
          operationId: operation.operationId,
          taskId: operation.taskId as TaskId,
          attemptId: operation.attemptId,
          outcome: 'failed',
          code: 'GRAPH_UNAVAILABLE',
          reason: `the task "${operation.taskId}" of open integration "${operation.operationId}" could not be read`,
        })
        continue
      }
      await run(state, integration, {
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        expectedRevision: task.revision,
        taskId: operation.taskId as TaskId,
      })
    }

    // 2. Start: only while admission is open, and only as many as the pass bound.
    if (admitting) {
      const queue = deps.queue()
      if (queue === undefined) {
        emit(state, {
          at: state.at,
          operationId: '',
          outcome: 'deferred',
          code: 'QUEUE_UNAVAILABLE',
          reason: 'the review queue is not composed, so no approved review can be started',
        })
      } else {
        let approved: readonly ReviewClaim[] = []
        try {
          approved = queue.approvedReviews()
        } catch (error) {
          emit(state, {
            at: state.at,
            operationId: '',
            outcome: 'failed',
            code: 'QUEUE_UNREADABLE',
            reason: `the approved reviews could not be read: ${messageOf(error)}`,
          })
        }
        for (const claim of approved) {
          if (state.started >= maxStartsPerPass) break
          const operationId = integrationOperationId(claim.reviewId)
          let existing: IntegrationOperationRecord | undefined
          try {
            existing = integration.operation(operationId)
          } catch (error) {
            emit(state, {
              at: state.at,
              operationId,
              reviewId: claim.reviewId,
              taskId: claim.taskId,
              attemptId: claim.attemptId,
              outcome: 'failed',
              code: 'OPERATION_UNREADABLE',
              reason: `integration "${operationId}" could not be read: ${messageOf(error)}`,
            })
            continue
          }
          // The durable row is the start-once guard: a review already started —
          // waiting, landed, or settled — is the resume half's business.
          if (existing !== undefined) continue
          const task = await taskOf(claim.taskId)
          if (task === undefined) {
            emit(state, {
              at: state.at,
              operationId,
              reviewId: claim.reviewId,
              taskId: claim.taskId,
              attemptId: claim.attemptId,
              outcome: 'failed',
              code: 'GRAPH_UNAVAILABLE',
              reason: `the task "${claim.taskId}" of approved review "${claim.reviewId}" could not be read`,
            })
            continue
          }
          // `approved` is the only state the integrator admits; a review whose
          // task already moved on is not this pass's work.
          if (task.state !== 'approved') continue
          await run(state, integration, {
            operationId,
            attemptId: claim.attemptId,
            expectedRevision: task.revision,
            taskId: claim.taskId,
            reviewId: claim.reviewId,
          })
        }
      }
    }
    return finish(state)
  }

  return Object.freeze({
    reconcile(options?: { readonly admitting?: boolean }): Promise<IntegrationContinuationPass> {
      // Single-flight: one live tree, one pass at a time. A caller that arrives
      // while a pass is running is answered with that pass rather than a second
      // one; the guard is released when the pass settles (also on a throw, so a
      // bug cannot wedge the surface forever).
      if (inFlight !== undefined) return inFlight
      const pass = runPass(options).finally(() => {
        inFlight = undefined
      })
      inFlight = pass
      return pass
    },

    operationIdFor(reviewId: ReviewId | string): string {
      return integrationOperationId(reviewId)
    },

    entries(): readonly IntegrationContinuationRecord[] {
      return Object.freeze([...ring])
    },

    stats(): IntegrationContinuationStats {
      return Object.freeze({
        started: counters.started,
        resumed: counters.resumed,
        waiting: counters.waiting,
        integrated: counters.integrated,
        refused: counters.refused,
        deferred: counters.deferred,
        failed: counters.failed,
        byCode: Object.freeze(Object.fromEntries(byCode)),
        retained: ring.length,
        evicted: counters.evicted,
        capacity: INTEGRATION_CONTINUATION_CAPACITY,
      })
    },
  })
}
