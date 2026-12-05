/**
 * The production carrier of a non-Git work type's human acceptance (ADR028;
 * full T09, plan 28 §C2).
 *
 * `WorkAcceptancePort` (`packages/contracts/src/worktype.ts`) is where the
 * integrator asks for, and reads back, the separate acceptance an `always` work
 * type needs. This module implements it over the durable `HumanDecision` entity
 * of T07-C (`ADR-034`, `MW-030`): the question is a row in MyWork's database, not
 * a blocking call and not a session prompt, so a finalize can wait for a person
 * across restarts without holding anything open.
 *
 * Five rules make the port an acceptance rather than a formality:
 *
 * - **One question per task.** The decision id is derived from the attempt that
 *   asks — `accept-<32 hex>` of `sha256('work-acceptance:' + attemptId)` — and
 *   the producer reads the task's newest `work-acceptance` decision *before* it
 *   writes. A retried finalize, a crash between "asked" and "recorded", and a
 *   later attempt of the same task all answer the existing question instead of
 *   filling a person's inbox twice. The operation id the store records is
 *   deterministic for the same reason: `accept:<64 hex>` of the same digest.
 * - **Accept-only.** {@link WORK_ACCEPTANCE_CHOICES} is exactly `['accept']`.
 *   `FinishAcceptanceState` has no rejection state (plan 28 §A5): a refusal is
 *   expressed by withdrawing the work, not by answering this question, so an
 *   answer can never be misread as a rejection the completion path cannot name.
 * - **The deadline is reported, not waited for.** 24 hours from the request
 *   ({@link DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS}, a declared policy constant like
 *   the integration approval's). A pending decision whose deadline has passed is
 *   projected `expired` from the clock even before the expiry sweep revises the
 *   row, so the completion path never depends on the sweep's position in a tick.
 *   Re-asking after expiry is the explicit `rerequest` path: the port reports
 *   `expired`, and an operator may open one deterministic replacement question
 *   bound to the same task/attempt and durable work type.
 * - **No live-session delivery is owed, and the port enforces it.** The answer's
 *   delivery path writes a row and queues a `gate.delivery.requested` event only
 *   for a **live** attempt (`decision-delivery-store.ts`), and a live attempt's
 *   answer would steer a prompt into its session. A finalize is about a settled
 *   attempt, so the request reads the claimed attempt and **refuses**
 *   (`TASK_CONFLICT`, `details.reason: 'attempt-not-settled'`) while it is still
 *   active; this producer adds no delivery intent of its own, and an answered
 *   acceptance cannot steer a prompt into a session (r3 §6, C-review F2). A
 *   missing attempt row is allowed: without a row no delivery can be written, and
 *   the normal finalize path always has one.
 * - **The lease fences the write.** A request is a durable write: a superseded
 *   controller must not stamp a decision the new leader will not honour, so the
 *   request refuses `LEASE_LOST` before it reads or writes when the deployment
 *   states its epoch. `read` is a read and needs no lease.
 *
 * The answer travels the **existing** decision command and HTTP inbox
 * (`human-decision-commands.ts`, `web-routes.ts`): the gate is admitted by its own
 * CHECK migration (`work-acceptance-gate-schema.ts`), and no route is added.
 * @module
 */

import { createHash } from 'node:crypto'

import type {
  AgentId,
  AttemptId,
  ClockPort,
  ControllerEpoch,
  FinishAcceptanceState,
  HumanDecision,
  HumanDecisionRequest,
  HumanGate,
  MyWorkErrorCode,
  MyWorkErrorShape,
  OperationMeta,
  Result,
  Task,
  TaskGraphPort,
  TaskId,
  WorkAcceptancePort,
  WorkAcceptanceState,
  WorkType,
} from '@dsh-mywork/contracts'
import { ATTEMPT_TERMINAL_STATES, MYWORK_ERROR_CODES, isWorkType, resolveWorkTypePlan } from '@dsh-mywork/contracts'
import { MyWorkError, acceptanceFromDecision, fail, ok } from '@dsh-mywork/core'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { createHumanDecisionStore } from './human-decision-store.ts'

/**
 * Lifetime of one work acceptance question: 24 hours.
 *
 * A declared policy constant, not a per-workspace declaration yet: the value is
 * exported so a composed test can advance a fake clock past it, and so a later
 * policy can replace the constant without changing this module's shape.
 */
export const DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS = 24 * 60 * 60 * 1000

/** §28 category of the acceptance gate: a person accepts finished work. */
export const WORK_ACCEPTANCE_GATE = 'work-acceptance' as const

/** The answers a person may give: exactly one, `accept` (no rejection state exists). */
export const WORK_ACCEPTANCE_CHOICES: readonly string[] = Object.freeze(['accept'])

/** Prefix of every deterministic acceptance operation id. */
export const WORK_ACCEPTANCE_OPERATION_PREFIX = 'accept:'

/** Prefix of every deterministic acceptance decision id. */
export const WORK_ACCEPTANCE_DECISION_PREFIX = 'accept-'

/** Characters of the attempt-id digest kept in the decision id (64-char budget, R-84). */
const DECISION_FINGERPRINT_CHARS = 32

/** Prefix of every deterministic acceptance re-request operation id. */
export const WORK_ACCEPTANCE_REREQUEST_OPERATION_PREFIX = 'reaccept:'

/** Prefix of every deterministic acceptance re-request decision id. */
export const WORK_ACCEPTANCE_REREQUEST_DECISION_PREFIX = 'accept-r-'

/** Salt that keeps the acceptance ids apart from every other producer's. */
const ACCEPTANCE_ID_SALT = 'work-acceptance'

/** The digest one attempt's acceptance identity is derived from. */
function acceptanceDigest(attemptId: string): string {
  return createHash('sha256').update(`${ACCEPTANCE_ID_SALT}:${attemptId}`).digest('hex')
}

/** Digest identifying one deterministic re-request after a specific expired decision. */
function acceptanceRerequestDigest(expiredDecisionId: string): string {
  return createHash('sha256').update(`${ACCEPTANCE_ID_SALT}:rerequest:${expiredDecisionId}`).digest('hex')
}

/** Deterministic replacement decision id derived from the expired acceptance decision id. */
export function workAcceptanceRerequestDecisionId(expiredDecisionId: string): string {
  return `${WORK_ACCEPTANCE_REREQUEST_DECISION_PREFIX}${acceptanceRerequestDigest(expiredDecisionId).slice(0, DECISION_FINGERPRINT_CHARS)}`
}

/** Deterministic operation id derived from the expired acceptance decision id. */
export function workAcceptanceRerequestOperationId(expiredDecisionId: string): string {
  return `${WORK_ACCEPTANCE_REREQUEST_OPERATION_PREFIX}${acceptanceRerequestDigest(expiredDecisionId)}`
}

/**
 * The durable decision id of one attempt's acceptance question.
 *
 * Derived from the attempt alone: the same attempt always asks the same durable
 * question, so a retried finalize replays instead of duplicating it.
 * @param attemptId - the attempt whose work is being accepted.
 * @returns `accept-<32 hex>`.
 */
export function workAcceptanceDecisionId(attemptId: string): string {
  return `${WORK_ACCEPTANCE_DECISION_PREFIX}${acceptanceDigest(attemptId).slice(0, DECISION_FINGERPRINT_CHARS)}`
}

/**
 * The deterministic operation id one attempt's acceptance request records.
 *
 * The store treats `request_operation_id` as the replay identity of the write, so
 * a retried request that reaches the store after a crash is recognised as the
 * same operation rather than as a second question.
 * @param attemptId - the attempt whose work is being accepted.
 * @returns `accept:<64 hex>`.
 */
export function workAcceptanceOperationId(attemptId: string): string {
  return `${WORK_ACCEPTANCE_OPERATION_PREFIX}${acceptanceDigest(attemptId)}`
}

/**
 * The subset of the T07-C decision store this carrier writes and reads through.
 *
 * Structural, so the deployment may hand either `createHumanDecisionStore(...)`
 * or any object with the same methods. `latestDecisionOfGate` is the additive
 * gate-filtered read full T09 added to that store.
 */
export interface WorkAcceptanceDecisionStore {
  /**
   * Open a decision; the same request under the same operation id answers the
   * record it opened.
   * @param request - what to ask.
   * @param meta - operation identity of the request.
   */
  requestDecision(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision>
  /** One decision, or `undefined` when there is none or its row is unreadable. */
  getDecision(decisionId: string): HumanDecision | undefined
  /** The newest decision of one gate for a task, when one exists. */
  latestDecisionOfGate(taskId: string, gate: HumanGate): HumanDecision | undefined
  /** Expire any due pending decisions whose deadline has passed. */
  expireDueDecisions?(correlationId: string): readonly HumanDecision[]
}

/** Everything the acceptance carrier reads and writes through. */
export interface WorkAcceptanceDeps {
  /**
   * The open controller store, resolved per call.
   *
   * A resolver rather than an instance: the store exists only while this
   * controller leads, and the port outlives one leadership. `undefined` is
   * `ADAPTER_UNAVAILABLE`, never "no acceptance yet".
   */
  readonly store: () => MyWorkStore | undefined
  /**
   * The task graph, resolved per call, read for the task's workspace and title.
   *
   * The port's request names no workspace, and a decision row needs one; the
   * task is the authority that answers it. `undefined` is `ADAPTER_UNAVAILABLE`
   * when a question has to be filed (an existing question is answered from the
   * decision store alone).
   */
  readonly graph: () => TaskGraphPort | undefined
  /** Time source of the request (the deadline is anchored to it) and of the store's writes. */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * Read by {@link WorkAcceptancePort.request} **before it writes**: when this
   * getter is provided and answers `undefined`, the request is refused
   * `LEASE_LOST` and nothing is filed — a superseded controller must not stamp a
   * decision the new leader will not honour. When the getter is absent (unit
   * tests, a legacy composition) there is no lease to compare against and the
   * check is skipped. `read` never needs it.
   */
  readonly currentEpoch?: () => ControllerEpoch | undefined
  /**
   * The decision store to write through; when absent the carrier builds one over
   * {@link WorkAcceptanceDeps.store}, `clock` and `currentEpoch`.
   */
  readonly decisions?: WorkAcceptanceDecisionStore
  /**
   * The agent that produced the work, when the deployment knows one.
   *
   * Recorded as `bindings.requestedBy` so the answer path can refuse
   * self-approval: a person who asked the question cannot answer it
   * (`answerHumanDecision`). It must never be the owner identity the answer route
   * stamps (`{kind: 'owner', id: 'owner'}`) — that would make the acceptance
   * unanswerable. Absent (the default) records no requester, which is the honest
   * shape for a request the deployment itself filed.
   */
  readonly requestedBy?: AgentId
  /**
   * Lifetime of the question in milliseconds; {@link
   * DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS} when absent.
   */
  readonly deadlineMs?: number
}

/** A refusal of this carrier's own, in the §42 vocabulary. */
function refusal<T>(
  code: MyWorkErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
  meta: OperationMeta,
): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: Object.freeze(details) }), meta)
}

/** One line describing a thrown value, for a refusal's message. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/**
 * The typed shape of a domain refusal raised across a package boundary.
 *
 * A task-graph adapter is a separate bundle: its `MyWorkError` is not an
 * `instanceof` this bundle's class even though it carries the same §42 shape. A
 * refusal is recognised by its closed code and re-raised as a typed failure, so
 * "no such task" stays `TASK_CONFLICT` instead of becoming an adapter error.
 */
function domainErrorShapeOf(error: unknown): MyWorkErrorShape | undefined {
  if (error instanceof MyWorkError) return error
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { readonly code?: unknown; readonly message?: unknown; readonly details?: unknown }
  if (typeof candidate.code !== 'string' || !(MYWORK_ERROR_CODES as readonly string[]).includes(candidate.code)) {
    return undefined
  }
  return {
    code: candidate.code as MyWorkErrorCode,
    message: typeof candidate.message === 'string' ? candidate.message : candidate.code,
    details: typeof candidate.details === 'object' && candidate.details !== null
      ? candidate.details as Readonly<Record<string, unknown>>
      : Object.freeze({}),
  }
}

/** Whether a value is an identifier the decision contract can store (≤128 chars). */
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128
}

/** The question a person answers, phrased for the work it accepts. */
function questionOf(workType: WorkType, taskId: TaskId, attemptId: AttemptId): string {
  return `Accept the finished ${workType} work of task "${taskId}" (attempt "${attemptId}")? `
    + 'The work is durable; answering accepts it as done.'
}

/**
 * Project a stored decision onto the port's acceptance state.
 *
 * A pending decision whose deadline has passed reports `expired` even when the
 * expiry sweep has not revised the row yet: the answer is refused by the store
 * from that instant on, and a gate whose state depended on the sweep's position in
 * a tick would be a race. The sweep then writes the record's expiry.
 * @param decision - the stored record.
 * @param now - current clock reading.
 */
function projectedState(decision: HumanDecision, now: number): FinishAcceptanceState {
  const state = acceptanceFromDecision(decision.state)
  return state === 'pending' && now >= decision.deadlineAt ? 'expired' : state
}

/** The port's answer for one stored decision. */
function stateOf(decision: HumanDecision, now: number): WorkAcceptanceState {
  return Object.freeze({ decisionId: decision.decisionId, state: projectedState(decision, now) })
}

/** The port's answer when no acceptance was ever asked. */
const NO_ACCEPTANCE: WorkAcceptanceState = Object.freeze({ state: 'none' })

/**
 * Create the carrier of a non-Git work type's human acceptance.
 * @param deps - the store, the graph, the clock, and the optional lease/bindings.
 * @returns the acceptance port the integrator asks and reads through.
 * @throws {TypeError} when a dependency is missing or not the shape it declares;
 *   a composition mistake must fail where it is wired, not at a finalize.
 */
export function createWorkAcceptance(deps: WorkAcceptanceDeps): WorkAcceptancePort {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: a work acceptance needs a store resolver')
  }
  if (typeof deps.graph !== 'function') {
    throw new TypeError('dsh-mywork: a work acceptance needs a task-graph resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: a work acceptance needs a clock with now()')
  }
  if (deps.currentEpoch !== undefined && typeof deps.currentEpoch !== 'function') {
    throw new TypeError('dsh-mywork: a work acceptance currentEpoch must be a function when given')
  }
  if (deps.decisions !== undefined && (
    deps.decisions === null
    || typeof deps.decisions.requestDecision !== 'function'
    || typeof deps.decisions.getDecision !== 'function'
    || typeof deps.decisions.latestDecisionOfGate !== 'function'
  )) {
    throw new TypeError(
      'dsh-mywork: a work acceptance decision store needs requestDecision(), getDecision() and latestDecisionOfGate()',
    )
  }
  if (deps.requestedBy !== undefined && !isIdentifier(deps.requestedBy)) {
    throw new TypeError('dsh-mywork: a work acceptance requestedBy must be an agent identifier when given')
  }
  const deadlineMs = deps.deadlineMs ?? DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
    throw new TypeError(
      `dsh-mywork: the work acceptance deadline must be a positive integer, received ${String(deps.deadlineMs)}`,
    )
  }
  const clock = deps.clock
  const epochOf = deps.currentEpoch
  const requestedBy = deps.requestedBy

  /** Resolve the open store, answering the deployment's own refusal when it is not open. */
  function openStore(meta: OperationMeta): Result<MyWorkStore> {
    const store = deps.store()
    return store === undefined
      ? refusal('ADAPTER_UNAVAILABLE', 'the controller store is not open, so the work acceptance cannot be read', {
          reason: 'store-unavailable',
        }, meta)
      : ok(store, meta)
  }

  /**
   * Fail closed when the deployment states its lease and this controller is not
   * the writer. A deployment that states no epoch is not gated: there is nothing
   * to compare against.
   */
  function leaseRefusal(meta: OperationMeta): Result<never> | undefined {
    if (epochOf === undefined) return undefined
    let epoch: ControllerEpoch | undefined
    try {
      epoch = epochOf()
    } catch (error) {
      return refusal('LEASE_LOST', `the controller lease could not be read: ${messageOf(error)}`, {
        reason: 'lease-lost',
      }, meta)
    }
    if (epoch === undefined) {
      return refusal('LEASE_LOST', 'no controller holds the lease, so no work acceptance is filed', {
        reason: 'lease-lost',
      }, meta)
    }
    return undefined
  }

  /** The decision store to use: the injected one, or one built over the open store. */
  function decisionsOf(store: MyWorkStore): WorkAcceptanceDecisionStore {
    return deps.decisions ?? createHumanDecisionStore({
      store,
      clock,
      currentEpoch: deps.currentEpoch ?? (() => undefined),
    })
  }

  /** Read the newest acceptance decision without throwing out of the port. */
  function readLatest(
    decisions: WorkAcceptanceDecisionStore,
    taskId: TaskId,
    meta: OperationMeta,
  ): Result<HumanDecision | undefined> {
    try {
      return ok(decisions.latestDecisionOfGate(taskId, WORK_ACCEPTANCE_GATE), meta)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the work acceptance of task "${taskId}" could not be read: ${messageOf(error)}`, {
        taskId,
        reason: 'decision-unreadable',
      }, meta)
    }
  }

  /** Read the task from the graph without throwing out of the port. */
  async function readTask(taskId: TaskId, meta: OperationMeta): Promise<Result<Task>> {
    const graph = deps.graph()
    if (graph === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', 'the task graph is not available, so no work acceptance can be filed', {
        reason: 'graph-unavailable',
      }, meta)
    }
    try {
      return ok(await graph.get(taskId), meta)
    } catch (error) {
      const domain = domainErrorShapeOf(error)
      if (domain !== undefined) return fail(domain, meta)
      return refusal('ADAPTER_UNAVAILABLE', `task "${taskId}" could not be read: ${messageOf(error)}`, {
        taskId,
        reason: 'task-unreadable',
      }, meta)
    }
  }

  /** The task row fields one acceptance request binds, read for the live-attempt guard. */
  interface AttemptFacts {
    readonly attemptId: string
    readonly taskId: string
    readonly workspaceId: string
    readonly state: string
    readonly workType?: WorkType
  }

  /**
   * Read the attempt a request would bind, to refuse a live one (C-review F2).
   *
   * The answer's delivery path writes a delivery row and queues a
   * `gate.delivery.requested` event only for a live attempt, and a live attempt's
   * answer would steer a prompt into its session. A work acceptance is asked at
   * finalize, when the attempt is settled; the port refuses to bind an active
   * attempt instead of trusting the caller. A missing row is allowed: without an
   * attempt row no delivery can be written, and the normal finalize path has one.
   */
  function attemptFactsOf(store: MyWorkStore, attemptId: AttemptId, meta: OperationMeta): Result<AttemptFacts | undefined> {
    try {
      const row = store.read(reader => reader.get(
        'SELECT attempt_id, task_id, workspace_id, state, work_type FROM attempt WHERE attempt_id = ?',
        attemptId,
      ))
      if (row === undefined) return ok(undefined, meta)
      return ok(Object.freeze({
        attemptId: String(row['attempt_id']),
        taskId: String(row['task_id']),
        workspaceId: String(row['workspace_id']),
        state: String(row['state']),
        ...(typeof row['work_type'] === 'string' && isWorkType(row['work_type']) ? { workType: row['work_type'] } : {}),
      }), meta)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `attempt "${attemptId}" could not be read: ${messageOf(error)}`, {
        attemptId,
        reason: 'attempt-unreadable',
      }, meta)
    }
  }

  return Object.freeze({
    async request(
      taskId: TaskId,
      attemptId: AttemptId,
      workType: WorkType,
      meta: OperationMeta,
    ): Promise<Result<WorkAcceptanceState>> {
      if (!isIdentifier(taskId) || !isIdentifier(attemptId)) {
        return refusal('CONTRACT_MISMATCH', 'a work acceptance needs task and attempt identifiers of at most 128 characters', {
          reason: 'bad-identity',
        }, meta)
      }
      // The port exists for `humanAcceptance: 'always'` types; a `code` task's
      // acceptance is the integration approval and must not grow a second record.
      const plan = resolveWorkTypePlan(workType)
      if (plan.acceptance !== 'always') {
        return refusal('CONTRACT_MISMATCH', `work type "${plan.workType}" is accepted on integration and needs no separate acceptance question`, {
          workType: plan.workType,
          reason: 'acceptance-not-required',
        }, meta)
      }
      const opened = openStore(meta)
      if (!opened.ok) return opened
      // The request is a durable write: only the lease holder may file it.
      const lease = leaseRefusal(meta)
      if (lease !== undefined) return lease
      const decisions = decisionsOf(opened.value)
      const now = clock.now()

      // Idempotent per task: a question already filed — by this retry, by the
      // crash that lost its marker, or by a later attempt of the same task — is
      // the question this request is about. Asking again would either duplicate
      // it or surface the store's replay machinery as an error.
      const existing = readLatest(decisions, taskId, meta)
      if (!existing.ok) return existing
      if (existing.value !== undefined) return ok(stateOf(existing.value, now), meta)

      const task = await readTask(taskId, meta)
      if (!task.ok) return task

      // The question binds the attempt for evidence; a live attempt would make
      // the answer steer a prompt into its session, so it is refused here
      // (C-review F2). A settled attempt is what finalize has.
      const attempt = attemptFactsOf(opened.value, attemptId, meta)
      if (!attempt.ok) return attempt
      if (attempt.value !== undefined) {
        if (attempt.value.taskId !== taskId) {
          return refusal('SECURITY_DENIED', `attempt "${attemptId}" belongs to task "${attempt.value.taskId}", not "${taskId}"`, {
            attemptId,
            reason: 'foreign-attempt',
          }, meta)
        }
        if (attempt.value.workspaceId !== task.value.workspaceId) {
          return refusal('SECURITY_DENIED', `attempt "${attemptId}" belongs to workspace "${attempt.value.workspaceId}", not "${task.value.workspaceId}"`, {
            attemptId,
            reason: 'foreign-workspace',
          }, meta)
        }
        if (attempt.value.workType !== undefined && attempt.value.workType !== plan.workType) {
          return refusal(
            'CONTRACT_MISMATCH',
            `attempt "${attemptId}" was run as a "${attempt.value.workType}" work item, not "${plan.workType}"`,
            {
              taskId,
              attemptId,
              durableWorkType: attempt.value.workType,
              offeredWorkType: plan.workType,
              reason: 'work-type-mismatch',
            },
            meta,
          )
        }
        if (!(ATTEMPT_TERMINAL_STATES as readonly string[]).includes(attempt.value.state)) {
          return refusal('TASK_CONFLICT', `attempt "${attemptId}" is "${attempt.value.state}", not settled; the acceptance question is asked at finalize`, {
            taskId,
            attemptId,
            state: attempt.value.state,
            reason: 'attempt-not-settled',
          }, meta)
        }
      }

      const request: HumanDecisionRequest = Object.freeze({
        decisionId: workAcceptanceDecisionId(attemptId),
        workspaceId: task.value.workspaceId,
        gate: WORK_ACCEPTANCE_GATE,
        question: questionOf(plan.workType, taskId, attemptId),
        choices: WORK_ACCEPTANCE_CHOICES,
        reasonRequired: Object.freeze([]),
        deadlineAt: now + deadlineMs,
        bindings: Object.freeze({
          taskId,
          attemptId,
          ...(requestedBy === undefined ? {} : { requestedBy }),
        }),
      })
      const operation = Object.freeze({
        operationId: workAcceptanceOperationId(attemptId),
        correlationId: meta.correlationId,
      })

      let filed: Result<HumanDecision>
      try {
        filed = decisions.requestDecision(request, operation)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the work acceptance of task "${taskId}" could not be filed: ${messageOf(error)}`, {
          taskId,
          reason: 'decision-unwritable',
        }, meta)
      }
      if (!filed.ok) {
        // A racing writer may have opened the same acceptance between the read
        // above and this write; the record it wrote is this operation's answer,
        // not an error of the caller.
        if (filed.error.code === 'TASK_CONFLICT' || filed.error.code === 'OPERATION_ID_REUSED') {
          const raced = readLatest(decisions, taskId, meta)
          if (!raced.ok) return raced
          if (raced.value !== undefined) return ok(stateOf(raced.value, now), meta)
        }
        return filed
      }
      return ok(Object.freeze({ decisionId: filed.value.decisionId, state: projectedState(filed.value, now) }), meta)
    },

    async read(
      taskId: TaskId,
      _attemptId: AttemptId,
      meta: OperationMeta,
    ): Promise<Result<WorkAcceptanceState>> {
      if (!isIdentifier(taskId)) {
        return refusal('CONTRACT_MISMATCH', 'a work acceptance read needs a task identifier of at most 128 characters', {
          reason: 'bad-identity',
        }, meta)
      }
      const opened = openStore(meta)
      if (!opened.ok) return opened
      const decisions = decisionsOf(opened.value)
      const latest = readLatest(decisions, taskId, meta)
      if (!latest.ok) return latest
      if (latest.value === undefined) return ok(NO_ACCEPTANCE, meta)
      // The acceptance is the task's, not one attempt's: a person accepts the
      // finished work, and the decision records the attempt that asked. The
      // attempt id is part of the request identity, not of this read.
      return ok(stateOf(latest.value, clock.now()), meta)
    },

    async rerequest(
      taskId: TaskId,
      attemptId: AttemptId,
      workType: WorkType,
      meta: OperationMeta,
    ): Promise<Result<WorkAcceptanceState>> {
      if (!isIdentifier(taskId) || !isIdentifier(attemptId)) {
        return refusal('CONTRACT_MISMATCH', 'a work acceptance re-request needs task and attempt identifiers of at most 128 characters', {
          reason: 'bad-identity',
        }, meta)
      }
      const plan = resolveWorkTypePlan(workType)
      if (plan.acceptance !== 'always') {
        return refusal('CONTRACT_MISMATCH', `work type "${plan.workType}" is accepted on integration and needs no separate acceptance question`, {
          workType: plan.workType,
          reason: 'acceptance-not-required',
        }, meta)
      }
      const opened = openStore(meta)
      if (!opened.ok) return opened
      const lease = leaseRefusal(meta)
      if (lease !== undefined) return lease
      const decisions = decisionsOf(opened.value)
      const now = clock.now()

      const existing = readLatest(decisions, taskId, meta)
      if (!existing.ok) return existing
      if (existing.value === undefined) {
        return refusal('TASK_CONFLICT', `task "${taskId}" has no expired work acceptance to re-request`, {
          taskId,
          reason: 'acceptance-not-requested',
        }, meta)
      }
      const currentState = projectedState(existing.value, now)
      if (currentState === 'answered') {
        return refusal('GATE_ALREADY_ANSWERED', `work acceptance "${existing.value.decisionId}" of task "${taskId}" is already answered`, {
          taskId,
          decisionId: existing.value.decisionId,
          reason: 'acceptance-already-answered',
        }, meta)
      }
      if (currentState !== 'expired') {
        return refusal(
          'TASK_CONFLICT',
          `work acceptance "${existing.value.decisionId}" of task "${taskId}" is "${currentState}", not expired`,
          {
            taskId,
            decisionId: existing.value.decisionId,
            state: currentState,
            reason: currentState === 'pending' ? 'acceptance-still-pending' : 'acceptance-not-expired',
          },
          meta,
        )
      }

      const boundAttemptId = existing.value.bindings.attemptId
      if (boundAttemptId !== attemptId) {
        return refusal(
          'TASK_CONFLICT',
          `work acceptance "${existing.value.decisionId}" of task "${taskId}" is bound to attempt "${boundAttemptId ?? 'none'}", not "${attemptId}"`,
          {
            taskId,
            decisionId: existing.value.decisionId,
            boundAttemptId: boundAttemptId ?? null,
            attemptId,
            reason: 'acceptance-attempt-mismatch',
          },
          meta,
        )
      }

      const task = await readTask(taskId, meta)
      if (!task.ok) return task

      const attempt = attemptFactsOf(opened.value, attemptId, meta)
      if (!attempt.ok) return attempt
      if (attempt.value !== undefined) {
        if (attempt.value.taskId !== taskId) {
          return refusal('SECURITY_DENIED', `attempt "${attemptId}" belongs to task "${attempt.value.taskId}", not "${taskId}"`, {
            attemptId,
            reason: 'foreign-attempt',
          }, meta)
        }
        if (attempt.value.workspaceId !== task.value.workspaceId) {
          return refusal('SECURITY_DENIED', `attempt "${attemptId}" belongs to workspace "${attempt.value.workspaceId}", not "${task.value.workspaceId}"`, {
            attemptId,
            reason: 'foreign-workspace',
          }, meta)
        }
        if (attempt.value.workType !== undefined && attempt.value.workType !== plan.workType) {
          return refusal(
            'CONTRACT_MISMATCH',
            `attempt "${attemptId}" was run as a "${attempt.value.workType}" work item, not "${plan.workType}"`,
            {
              taskId,
              attemptId,
              durableWorkType: attempt.value.workType,
              offeredWorkType: plan.workType,
              reason: 'work-type-mismatch',
            },
            meta,
          )
        }
        if (!(ATTEMPT_TERMINAL_STATES as readonly string[]).includes(attempt.value.state)) {
          return refusal('TASK_CONFLICT', `attempt "${attemptId}" is "${attempt.value.state}", not settled; the acceptance question is asked at finalize`, {
            taskId,
            attemptId,
            state: attempt.value.state,
            reason: 'attempt-not-settled',
          }, meta)
        }
      }

      if (existing.value.state === 'pending' && typeof decisions.expireDueDecisions === 'function') {
        try {
          decisions.expireDueDecisions(meta.correlationId)
        } catch {
          return refusal('ADAPTER_UNAVAILABLE', `the expired work acceptance "${existing.value.decisionId}" could not be swept before re-request`, {
            taskId,
            decisionId: existing.value.decisionId,
            reason: 'decision-expiry-failed',
          }, meta)
        }
      }

      const expiredId = existing.value.decisionId
      const request: HumanDecisionRequest = Object.freeze({
        decisionId: workAcceptanceRerequestDecisionId(expiredId),
        workspaceId: task.value.workspaceId,
        gate: WORK_ACCEPTANCE_GATE,
        question: questionOf(plan.workType, taskId, attemptId),
        choices: WORK_ACCEPTANCE_CHOICES,
        reasonRequired: Object.freeze([]),
        deadlineAt: now + deadlineMs,
        bindings: Object.freeze({
          taskId,
          attemptId,
          ...(requestedBy === undefined ? {} : { requestedBy }),
        }),
      })
      const operation = Object.freeze({
        operationId: workAcceptanceRerequestOperationId(expiredId),
        correlationId: meta.correlationId,
      })
      let filed: Result<HumanDecision>
      try {
        filed = decisions.requestDecision(request, operation)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the work acceptance re-request of task "${taskId}" could not be filed: ${messageOf(error)}`, {
          taskId,
          reason: 'decision-unwritable',
        }, meta)
      }
      if (!filed.ok) {
        if (filed.error.code === 'TASK_CONFLICT' || filed.error.code === 'OPERATION_ID_REUSED') {
          const raced = readLatest(decisions, taskId, meta)
          if (!raced.ok) return raced
          if (raced.value !== undefined) return ok(stateOf(raced.value, now), meta)
        }
        return filed
      }
      return ok(Object.freeze({ decisionId: filed.value.decisionId, state: projectedState(filed.value, now) }), meta)
    },
  })
}
