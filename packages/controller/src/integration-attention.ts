/**
 * The production carrier of the integrator's two escalations (`T05-D2a`).
 *
 * `IntegrationAttentionWriter` (`packages/controller/src/integration.ts`) is the
 * deployment's seam for the two durable artefacts an integration that cannot
 * finish alone must leave behind: a **record that the task needs attention** and
 * a **request for a human decision**. This module implements it over the same
 * T07-C `HumanDecision` store the approval gate uses, so a conflict and an
 * approval are two questions in one durable inbox rather than two mechanisms.
 *
 * What each method writes, and why:
 *
 * - `attention()` appends a `task.modified` audit row whose identity derives from
 *   the escalation itself, and names an immutable `gate-decision` artifact that
 *   holds the reason and the one-line detail. §34 keeps prose out of the audit
 *   row; §8 puts it in the Artifact Store. The marker this method returns — the
 *   operation records it as `attention_marker` — is that artifact id, so a later
 *   reader can go from the ledger to the reason without a full-table scan.
 * - `decision()` files the conflict question through the same store, with the
 *   existing §28 vocabulary: gate `'release'`, the integrator's own answer set
 *   (`INTEGRATION_DECISION_OPTIONS`), bound to the task and the attempt. Neither
 *   method waits for a human: both return a marker (`Q-19`).
 *
 * **Idempotency.** Both identities are content-addressed: replaying the same
 * escalation (same operation, same reason, same detail) writes nothing twice and
 * returns the same marker, while a genuinely different escalation appends a new
 * record. The audit row's clock reading cannot be part of the id — a retry
 * arrives at another instant — so the id derives from the facts and the write
 * itself is the replay.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  AUDIT_SCHEMA,
  type ClockPort,
  type ControllerEpoch,
  type EpochMs,
  type HumanDecision,
  type HumanDecisionRequest,
  type MyWorkErrorCode,
  type OperationMeta,
  type Result,
  type TaskId,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, isEvidenceError, putArtifact } from '@dsh-mywork/evidence'
import {
  INTEGRATION_DECISION_OPTIONS,
  readAttempt,
  type IntegrationAttentionRequest,
  type IntegrationDecisionRequest,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { createHumanDecisionStore } from './human-decision-store.ts'
import { DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS, type IntegrationDecisionStore } from './integration-approval.ts'
import type { IntegrationAttentionWriter } from './integration.ts'

/** Schema id of the artifact an attention record names. */
export const INTEGRATION_ATTENTION_SCHEMA = 'mywork.integration-attention/v1'

/** §28 category the conflict decision is filed under: the release gate, as the approval is. */
export const INTEGRATION_CONFLICT_GATE = 'release' as const

/** Prefix of the deterministic conflict decision id. */
export const INTEGRATION_CONFLICT_DECISION_PREFIX = 'gate-'

/** Characters of the content digest kept in a deterministic id (64-char budget, R-84). */
const KEY_CHARS = 32

/** Salt that keeps the conflict decision id apart from the approval decision id. */
const CONFLICT_DECISION_SALT = 'integration-conflict'

/** Prefix of the operation id the conflict decision is filed under. */
const CONFLICT_OPERATION_PREFIX = 'conflict:'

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

/** SHA-256 of a composition, truncated to the id budget. */
function digestOf(composed: string): string {
  return createHash('sha256').update(composed).digest('hex').slice(0, KEY_CHARS)
}

/**
 * The durable decision id of one integration's conflict escalation.
 *
 * Derived from the integration operation id (itself derived from the review), so
 * every retry of the same operation asks the same durable question.
 * @param operationId - the integration operation's idempotency key.
 * @returns `gate-<32 hex>`.
 */
export function integrationConflictDecisionId(operationId: string): string {
  return `${INTEGRATION_CONFLICT_DECISION_PREFIX}${digestOf(`${CONFLICT_DECISION_SALT}:${operationId}`)}`
}

/** Everything the attention carrier reads and writes through. */
export interface IntegrationAttentionDeps {
  /**
   * The open controller store, resolved per call: the audit, the artifact, and
   * the decision are all durable rows of the database it opened.
   */
  readonly store: () => MyWorkStore | undefined
  /** Time source of the store's writes and of the conflict deadline. */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * Read by both methods before they write: when this getter is **provided** and
   * answers `undefined`, the escalation is refused `LEASE_LOST` and nothing is
   * written. When it is absent (unit tests, a legacy composition) there is no
   * lease to compare against and the check is skipped. Passed to the decision
   * store this module builds when none is injected.
   */
  readonly currentEpoch?: () => ControllerEpoch | undefined
  /**
   * The decision store to write through; when absent the carrier builds one over
   * {@link IntegrationAttentionDeps.store}, `clock` and `currentEpoch`.
   */
  readonly decisions?: IntegrationDecisionStore
  /**
   * Lifetime of the conflict decision in milliseconds;
   * {@link DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS} when absent (one deadline
   * policy for the whole integration gate).
   */
  readonly deadlineMs?: number
}

/**
 * Create the carrier of the integrator's `needs-attention` record and conflict
 * decision request.
 * @param deps - the store, the clock, and the optional decision store.
 * @returns the attention writer the integration composition hands the integrator.
 * @throws {TypeError} when a dependency is missing or not the shape it declares.
 */
export function createIntegrationAttention(deps: IntegrationAttentionDeps): IntegrationAttentionWriter {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: an integration attention writer needs a store resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an integration attention writer needs a clock with now()')
  }
  if (deps.decisions !== undefined && (
    deps.decisions === null
    || typeof deps.decisions.requestDecision !== 'function'
    || typeof deps.decisions.getDecision !== 'function'
  )) {
    throw new TypeError('dsh-mywork: an integration attention decision store needs requestDecision() and getDecision()')
  }
  const deadlineMs = deps.deadlineMs ?? DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
    throw new TypeError(
      `dsh-mywork: the integration conflict deadline must be a positive integer, received ${String(deps.deadlineMs)}`,
    )
  }
  const clock = deps.clock
  const epochOf = deps.currentEpoch

  /** Resolve the open store, answering the deployment's own refusal when it is not open. */
  function openStore(meta: OperationMeta): Result<MyWorkStore> {
    const store = deps.store()
    return store === undefined
      ? refusal('ADAPTER_UNAVAILABLE', 'the controller store is not open, so the escalation cannot be recorded', {
          reason: 'store-unavailable',
        }, meta)
      : ok(store, meta)
  }

  /**
   * Fail closed when the deployment states its lease and this controller is not
   * the writer.
   *
   * Both methods write durable evidence — an audit row and an artifact, a decision
   * row — and only the controller holding the lease may write them: a superseded
   * controller's escalation would describe a deployment state the new leader is
   * already reconciling, and T07-C's own commands refuse `LEASE_LOST` for exactly
   * this reason. A deployment that states no epoch (unit tests, a legacy
   * composition) is not gated: there is nothing to compare against.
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
      return refusal('LEASE_LOST', 'no controller holds the lease, so no escalation is recorded', {
        reason: 'lease-lost',
      }, meta)
    }
    return undefined
  }

  /** The decision store to use: the injected one, or the T07-C store over the open database. */
  function decisionsOf(store: MyWorkStore): IntegrationDecisionStore {
    return deps.decisions ?? createHumanDecisionStore({
      store,
      clock,
      currentEpoch: deps.currentEpoch ?? (() => undefined),
    })
  }

  /**
   * The workspace and task the escalation belongs to, read from the attempt row.
   *
   * The request types carry identities but no workspace (§52 keeps the boundary
   * in durable state), so the attempt is the only component that may answer for
   * it — and a request that names no attempt of this task is a contract mismatch,
   * not something to guess at.
   */
  function attemptScope(
    store: MyWorkStore,
    request: { readonly taskId: TaskId; readonly attemptId: string },
    meta: OperationMeta,
  ): Result<{ readonly workspaceId: WorkspaceId }> {
    let attempt:
      | { readonly taskId: string; readonly workspaceId: WorkspaceId }
      | undefined
    try {
      attempt = store.transaction(tx => {
        const found = readAttempt(tx, request.attemptId)
        return found === undefined ? undefined : { taskId: found.taskId, workspaceId: found.workspaceId }
      })
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the attempt "${request.attemptId}" could not be read: ${messageOf(error)}`, {
        attemptId: request.attemptId,
        reason: 'attempt-unreadable',
      }, meta)
    }
    if (attempt === undefined) {
      return refusal('CONTRACT_MISMATCH', `the escalation names attempt "${request.attemptId}", which does not exist`, {
        attemptId: request.attemptId,
        reason: 'attempt-missing',
      }, meta)
    }
    if (attempt.taskId !== request.taskId) {
      return refusal('CONTRACT_MISMATCH', `the escalation names task "${request.taskId}" and attempt "${request.attemptId}" of task "${attempt.taskId}"`, {
        taskId: request.taskId,
        attemptId: request.attemptId,
        reason: 'foreign-attempt',
      }, meta)
    }
    return ok(Object.freeze({ workspaceId: attempt.workspaceId }), meta)
  }

  return Object.freeze({
    async attention(
      request: IntegrationAttentionRequest,
      meta: OperationMeta,
    ): Promise<Result<string>> {
      const opened = openStore(meta)
      if (!opened.ok) return opened
      // The audit row and its artifact are durable writes: only the lease holder
      // may record them.
      const lease = leaseRefusal(meta)
      if (lease !== undefined) return lease
      const store = opened.value
      const scope = attemptScope(store, request, meta)
      if (!scope.ok) return scope
      const workspaceId = scope.value.workspaceId

      // Content-addressed: the same escalation replays to the same marker, while
      // the audit row's clock reading (which a retry changes) is not identity.
      const key = digestOf([meta.operationId, request.taskId, request.attemptId, request.reason, request.detail].join('\n'))
      const artifactId = evidenceIdentifier(`integration-attention-${key}`)
      const auditId = evidenceIdentifier(`audit-integration-attention-${key}`)
      const at: EpochMs = request.at
      const bytes = new TextEncoder().encode(JSON.stringify({
        schema: INTEGRATION_ATTENTION_SCHEMA,
        operationId: meta.operationId,
        taskId: request.taskId,
        attemptId: request.attemptId,
        reason: request.reason,
        detail: request.detail,
      }))

      try {
        store.transaction(tx => {
          putArtifact(tx, {
            artifactId,
            kind: 'gate-decision',
            workspaceId,
            correlationId: meta.correlationId,
            contentType: 'application/json',
            bytes,
            taskId: request.taskId,
            attemptId: request.attemptId,
          }, at)
          appendAuditEntry(tx, {
            schema: AUDIT_SCHEMA,
            auditId,
            type: 'task.modified',
            workspaceId,
            correlationId: meta.correlationId,
            occurredAt: at,
            taskId: request.taskId,
            attemptId: request.attemptId,
            artifactId,
          })
        })
      } catch (error) {
        // A replay of the same escalation appends the same audit id with the same
        // facts and a different clock reading; the first record stands and its
        // marker is this one.
        if (isEvidenceError(error) && error.code === 'audit-conflict') return ok(artifactId, meta)
        return refusal('ADAPTER_UNAVAILABLE', `the attention of task "${request.taskId}" could not be recorded: ${messageOf(error)}`, {
          taskId: request.taskId,
          attemptId: request.attemptId,
          reason: 'attention-unwritable',
        }, meta)
      }
      return ok(artifactId, meta)
    },

    async decision(
      request: IntegrationDecisionRequest,
      meta: OperationMeta,
    ): Promise<Result<string>> {
      const opened = openStore(meta)
      if (!opened.ok) return opened
      // The decision row is a durable write: only the lease holder may file it.
      const lease = leaseRefusal(meta)
      if (lease !== undefined) return lease
      const store = opened.value
      const scope = attemptScope(store, request, meta)
      if (!scope.ok) return scope
      const decisions = decisionsOf(store)
      const decisionId = integrationConflictDecisionId(meta.operationId)

      // Idempotent per operation, exactly as the approval request is: a decision
      // already filed under the deterministic id is the question this operation
      // asked, and its marker is returned rather than a second one filed.
      let existing: HumanDecision | undefined
      try {
        existing = decisions.getDecision(decisionId)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the conflict decision "${decisionId}" could not be read: ${messageOf(error)}`, {
          decisionId,
          reason: 'decision-unreadable',
        }, meta)
      }
      if (existing !== undefined) return ok(decisionId, meta)

      const body: HumanDecisionRequest = Object.freeze({
        decisionId,
        workspaceId: scope.value.workspaceId,
        gate: INTEGRATION_CONFLICT_GATE,
        question: request.question,
        choices: INTEGRATION_DECISION_OPTIONS,
        deadlineAt: request.requestedAt + deadlineMs,
        bindings: Object.freeze({ taskId: request.taskId, attemptId: request.attemptId }),
      })
      // The decision request carries its own operation id: the integration
      // operation id already opened the approval decision, and one operation may
      // open at most one decision (the T07-C table's `request_operation_id` is
      // unique). The prefix keeps the two requests apart.
      const decisionMeta: OperationMeta = Object.freeze({
        ...meta,
        operationId: `${CONFLICT_OPERATION_PREFIX}${meta.operationId}`,
        correlationId: meta.correlationId,
      })
      let filed: Result<HumanDecision>
      try {
        filed = decisions.requestDecision(body, decisionMeta)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the conflict decision "${decisionId}" could not be filed: ${messageOf(error)}`, {
          decisionId,
          reason: 'decision-unwritable',
        }, meta)
      }
      if (!filed.ok) {
        if (filed.error.code === 'TASK_CONFLICT' || filed.error.code === 'OPERATION_ID_REUSED') {
          try {
            const raced = decisions.getDecision(decisionId)
            if (raced !== undefined) return ok(decisionId, meta)
          } catch {
            // Fall through to the original refusal: it names the store's reason.
          }
        }
        return filed
      }
      return ok(filed.value.decisionId, meta)
    },
  })
}
