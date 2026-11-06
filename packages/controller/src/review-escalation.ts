/**
 * The production carrier of the reviewer's two escalations (`T05-D2b`).
 *
 * `ReviewEscalationPort` (`packages/controller/src/review-run.ts`) is the review
 * runner's seam for the two durable artefacts a review that cannot be ruled
 * autonomously must leave behind: a **record that the task needs attention** and,
 * when a reviewer named a §28 gate, a **request for a human decision**. This module
 * implements it over the same T07-C `HumanDecision` store the integration gate uses,
 * so a reviewer's escalation is a question in the one durable inbox rather than a
 * second mechanism.
 *
 * What one raise writes, and why:
 *
 * - a `task.modified` audit row whose identity derives from the review and the
 *   reason, naming an immutable `gate-decision` artifact (`mywork.review-attention/v1`)
 *   that holds the reason, the gate, the run code and the one-line detail. §34 keeps
 *   prose out of the audit row; §8 puts it in the Artifact Store. The marker returned
 *   — the artifact id — is how a later reader goes from the ledger to the reason
 *   without a full-table scan;
 * - for `review-escalated` only, the human question itself: the reviewer's own §28
 *   gate, the closed answer set `proceed | rework` (a reason required for `rework`),
 *   bound to the task, the attempt and the reviewed head, under a deterministic
 *   decision id (`review-gate-<32 hex>`). A **failed** run has no gate to name and
 *   therefore files no decision: the five §28 categories are frozen in SQL, and
 *   inventing a sixth would need a migration. Its human action is the operator
 *   resolution of the attention record, with this durable escalation as evidence
 *   (the interpretation recorded in the design note, decision 3).
 *
 * **Idempotency.** Both identities are content-addressed: replaying the same
 * escalation writes nothing twice and returns the same marker. The audit row's clock
 * reading cannot be part of the id — a retry arrives at another instant — so the id
 * derives from the facts and the replay is the write itself: the artifact is read
 * before it is written, and the store's own `audit-conflict` is answered with the
 * marker the first attempt produced. The decision is read before it is filed and a
 * raced `TASK_CONFLICT`/`OPERATION_ID_REUSED` is healed by a re-read, exactly as
 * `integration-attention.ts` does, so one review never asks two questions.
 *
 * **The lease fence.** Both writes are durable evidence and only the controller
 * holding the lease may record them: a superseded controller's escalation would
 * describe a deployment state the new leader is already reconciling, and T07-C's own
 * commands refuse `LEASE_LOST` for exactly this reason. A deployment that states no
 * epoch (unit tests, a legacy composition) is not gated: there is nothing to compare
 * against.
 *
 * The deadline is a declared policy constant,
 * {@link DEFAULT_REVIEW_ESCALATION_DEADLINE_MS}, anchored to the moment the raise
 * names; wiring it to a per-workspace declaration is a deliberate later step, as it
 * is for the integration gate. Expiry is the T07-C sweep's (`humanDecisions.expire`
 * on the safety tick), never a second path here.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  AUDIT_SCHEMA,
  HUMAN_DECISION_QUESTION_MAX_LENGTH,
  HUMAN_GATES,
  NEEDS_ATTENTION_REASONS,
  type AttemptId,
  type ClockPort,
  type ControllerEpoch,
  type EpochMs,
  type HumanDecision,
  type HumanDecisionRequest,
  type HumanGate,
  type MyWorkErrorCode,
  type NeedsAttentionReason,
  type OperationMeta,
  type Result,
  type ReviewId,
  type TaskId,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, findArtifact, isEvidenceError, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { createHumanDecisionStore } from './human-decision-store.ts'

/** Schema id of the artifact an attention record names. */
export const REVIEW_ATTENTION_SCHEMA = 'mywork.review-attention/v1'

/** Prefix of every deterministic review-attention artifact id. */
export const REVIEW_ESCALATION_ATTENTION_PREFIX = 'review-attention-'

/** Prefix of the audit row that names a review-attention artifact. */
export const REVIEW_ESCALATION_AUDIT_PREFIX = 'audit-review-attention-'

/** Prefix of the deterministic reviewer decision id. */
export const REVIEW_ESCALATION_DECISION_PREFIX = 'review-gate-'

/** Prefix of the decision operation id; one operation opens at most one decision. */
export const REVIEW_ESCALATION_OPERATION_PREFIX = 'review-escalate-'

/**
 * Lifetime of one reviewer escalation decision: 24 hours.
 *
 * A declared policy constant, not a workspace declaration yet: the value is exported
 * so a composed acceptance test can advance a fake clock past it, and so a later
 * T05-A-style policy can replace the constant without changing this module's shape.
 */
export const DEFAULT_REVIEW_ESCALATION_DEADLINE_MS = 24 * 60 * 60 * 1000

/**
 * The answers a person may give to a reviewer's escalation.
 *
 * `proceed` accepts the change the reviewer could not judge; `rework` asks for
 * another attempt. The narrowing from the reviewer's own verdict vocabulary keeps
 * the human's answer one of two actionable commands, not a copy of the verdict.
 */
export const REVIEW_ESCALATION_CHOICES: readonly string[] = Object.freeze(['proceed', 'rework'])

/** Answers that must carry a reason; asking for rework is an explanation, not a shrug. */
export const REVIEW_ESCALATION_REASON_REQUIRED: readonly string[] = Object.freeze(['rework'])

/** Characters of the content digest kept in a deterministic id (64-char budget, R-84). */
const KEY_CHARS = 32

/** Salt that keeps the review-attention id apart from the decision id. */
const ATTENTION_SALT = 'review-attention'

/** Salt of the deterministic reviewer decision id. */
const DECISION_SALT = 'review-escalation'

/** One line describing a thrown value, for a refusal's message. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/** SHA-256 of a composition, truncated to the id budget. */
function digestOf(composed: string): string {
  return createHash('sha256').update(composed).digest('hex').slice(0, KEY_CHARS)
}

/**
 * The deterministic attention artifact id of one review's escalation.
 *
 * Derived from the review and the catalogue reason, and never from the clock: a
 * retry of the same escalation asks under the same identity, so the artifact is
 * written once. Reviewer runs settle once, so one review produces at most one
 * escalation of either reason.
 * @param reviewId - the review that needs attention.
 * @param reason - why, from the closed catalogue.
 * @returns `review-attention-<32 hex>`.
 */
export function reviewAttentionArtifactId(reviewId: ReviewId | string, reason: NeedsAttentionReason): string {
  return `${REVIEW_ESCALATION_ATTENTION_PREFIX}${digestOf(`${ATTENTION_SALT}:${reason}:${reviewId}`)}`
}

/**
 * The deterministic audit id that names a review-attention artifact.
 * @param reviewId - the review that needs attention.
 * @param reason - why, from the closed catalogue.
 * @returns `audit-review-attention-<32 hex>`.
 */
export function reviewAttentionAuditId(reviewId: ReviewId | string, reason: NeedsAttentionReason): string {
  return `${REVIEW_ESCALATION_AUDIT_PREFIX}${digestOf(`${ATTENTION_SALT}:${reason}:${reviewId}`)}`
}

/**
 * The durable decision id of one reviewer's escalation.
 *
 * Derived from the review identity alone, so every retry of the same escalation asks
 * the same durable question. One review has one reviewer and one gate, so one
 * decision is the whole vocabulary.
 * @param reviewId - the review the reviewer asked about.
 * @returns `review-gate-<32 hex>`.
 */
export function reviewEscalationDecisionId(reviewId: ReviewId | string): string {
  return `${REVIEW_ESCALATION_DECISION_PREFIX}${digestOf(`${DECISION_SALT}:${reviewId}`)}`
}

/**
 * The operation id one reviewer escalation opens its decision under.
 *
 * One operation opens at most one decision (`request_operation_id` is unique in the
 * T07-C table), so the operation id is derived from the review exactly as the
 * decision id is — every retry of the same escalation is the same operation.
 * @param reviewId - the review the reviewer asked about.
 * @returns `review-escalate-<32 hex>`.
 */
export function reviewEscalationOperationId(reviewId: ReviewId | string): string {
  return `${REVIEW_ESCALATION_OPERATION_PREFIX}${digestOf(`${DECISION_SALT}:${reviewId}`)}`
}

/**
 * Everything the carrier writes one escalation from.
 *
 * The caller — the review runner — assembles these from the queue claim, the
 * evidence package and its own run row, so this module reads only the store and the
 * decision store. `reason` decides the shape: `review-escalated` carries the
 * reviewer's gate and files a decision; `review-failed` carries the terminal code of
 * the failed run and files none.
 */
export interface ReviewEscalationFacts {
  /** Review that cannot be ruled autonomously. */
  readonly reviewId: ReviewId
  /** Task that enters `needs-attention`. */
  readonly taskId: TaskId
  /** Attempt under review. */
  readonly attemptId: AttemptId
  /** Workspace of the task; the decision's boundary (§31, §52). */
  readonly workspaceId: WorkspaceId
  /** Reviewed head the decision would be bound to, when it is readable. */
  readonly headSha?: string
  /** Why the task needs attention; from the closed catalogue. */
  readonly reason: NeedsAttentionReason
  /** §28 gate the reviewer named; present exactly on `review-escalated`. */
  readonly gate?: HumanGate
  /** Terminal code of the failed run, when the reason is `review-failed`. */
  readonly code?: string
  /** What the human is being asked, in one line. */
  readonly detail: string
  /** Clock reading of the raise; the decision's deadline is anchored to it. */
  readonly at: EpochMs
}

/** What one raise produced: the durable attention marker and, when filed, the decision. */
export interface ReviewAttentionRecord {
  /** Identity of the `mywork.review-attention/v1` artifact the audit row names. */
  readonly attentionId: string
  /** Identity of the durable human decision, present exactly on `review-escalated`. */
  readonly decisionId?: string
  /** Clock reading of the raise. */
  readonly at: EpochMs
}

/** The port the review runner raises an escalation through. */
export interface ReviewEscalationPort {
  /**
   * Record one escalation durably; idempotent per `(reviewId, reason)`, and per
   * review for the decision. Never rejects.
   * @param facts - the review, the task, the reason and the human's question.
   * @param meta - operation identity of the raise.
   */
  raise(facts: ReviewEscalationFacts, meta: OperationMeta): Promise<Result<ReviewAttentionRecord>>
}

/**
 * The subset of the T07-C decision store this carrier writes and reads through.
 *
 * Structural, so the deployment may hand either `createHumanDecisionStore(...)` or
 * any object with the same two methods. `requestDecision` is the write half;
 * `getDecision` is the read this carrier needs to heal a replay before it asks.
 */
export interface ReviewEscalationDecisionStore {
  /**
   * Open a decision; the same request under the same operation id answers the
   * record it opened.
   * @param request - what to ask.
   * @param meta - operation identity of the request.
   */
  requestDecision(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision>
  /** One decision, or `undefined` when there is none or its row is unreadable. */
  getDecision(decisionId: string): HumanDecision | undefined
}

/** Everything the escalation carrier reads and writes through. */
export interface ReviewEscalationDeps {
  /**
   * The open controller store, resolved per call: the audit, the artifact and the
   * decision are all durable rows of the database it opened.
   */
  readonly store: () => MyWorkStore | undefined
  /** Time source of the decision's deadline and of the store's writes. */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * Read by {@link ReviewEscalationPort.raise} before it writes: when this getter is
   * **provided** and answers `undefined`, the escalation is refused `LEASE_LOST` and
   * nothing is written. When it is absent (unit tests, a legacy composition) there is
   * no lease to compare against and the check is skipped. Passed to the decision store
   * this module builds when none is injected.
   */
  readonly currentEpoch?: () => ControllerEpoch | undefined
  /**
   * The decision store to write through; when absent the carrier builds one over
   * {@link ReviewEscalationDeps.store}, `clock` and `currentEpoch`.
   */
  readonly decisions?: ReviewEscalationDecisionStore
  /**
   * Lifetime of the reviewer decision in milliseconds;
   * {@link DEFAULT_REVIEW_ESCALATION_DEADLINE_MS} when absent.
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

/** Whether a value is a non-empty string. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * The human's question, phrased for the review it decides and bounded to the
 * decision record's own limit.
 * @param facts - the escalation being raised.
 */
function questionOf(facts: ReviewEscalationFacts): string {
  const gate = facts.gate === undefined ? '' : ` on the "${facts.gate}" gate`
  const question = `Review "${facts.reviewId}" of task "${facts.taskId}" needs a human decision${gate}: ${facts.detail}`
  // `openHumanDecision` refuses anything past the contract's limit; the question is
  // assembled from bounded facts but a long verdict summary must not turn a durable
  // escalation into a refusal, so the tail is cut here and the full detail stays in
  // the attention artifact the audit row names.
  return question.length <= HUMAN_DECISION_QUESTION_MAX_LENGTH
    ? question
    : `${question.slice(0, HUMAN_DECISION_QUESTION_MAX_LENGTH - 1)}…`
}

/**
 * Validate the facts of one raise, before any durable write.
 *
 * All checks run before the artifact so a malformed escalation writes nothing: the
 * artifact and the audit row are one story, and a decision that cannot be filed must
 * not leave a marker claiming it can.
 * @param facts - the escalation being raised.
 * @param meta - operation identity carried by the refusal.
 * @returns the refusal, or `undefined` when the facts are usable.
 */
function factsRefusal(facts: ReviewEscalationFacts, meta: OperationMeta): Result<never> | undefined {
  if (typeof facts !== 'object' || facts === null) {
    return refusal('CONTRACT_MISMATCH', 'an escalation needs its facts', { reason: 'facts-missing' }, meta)
  }
  for (const field of ['reviewId', 'taskId', 'attemptId', 'workspaceId', 'detail'] as const) {
    if (textOf(facts[field]) === undefined) {
      return refusal('CONTRACT_MISMATCH', `an escalation needs a non-empty "${field}"`, { field, reason: 'facts-invalid' }, meta)
    }
  }
  if (!(NEEDS_ATTENTION_REASONS as readonly string[]).includes(facts.reason)) {
    return refusal(
      'CONTRACT_MISMATCH',
      `"${String(facts.reason)}" is not a needs-attention reason of the closed catalogue (v0.2 §5.7)`,
      { reason: String(facts.reason), field: 'reason' },
      meta,
    )
  }
  if (!Number.isSafeInteger(facts.at) || facts.at < 0) {
    return refusal('CONTRACT_MISMATCH', 'an escalation needs a clock reading', { field: 'at' }, meta)
  }
  if (facts.headSha !== undefined && textOf(facts.headSha) === undefined) {
    return refusal('CONTRACT_MISMATCH', 'an escalation head is a non-empty string when given', { field: 'headSha' }, meta)
  }
  if (facts.reason === 'review-escalated') {
    if (facts.gate === undefined || !HUMAN_GATES.includes(facts.gate)) {
      return refusal(
        'CONTRACT_MISMATCH',
        `a reviewer escalation needs the §28 gate the reviewer named, one of: ${HUMAN_GATES.join(', ')}`,
        { field: 'gate', gate: facts.gate === undefined ? null : String(facts.gate) },
        meta,
      )
    }
  } else if (facts.gate !== undefined) {
    // Only a reviewer who stated an `escalate` verdict named a gate. A failure has no
    // §28 category to attach, and a sixth one is not invented (the five are frozen in
    // the decision schema); writing one here would be a category nobody chose.
    return refusal(
      'CONTRACT_MISMATCH',
      `a "${facts.reason}" escalation names no §28 gate: no reviewer chose one`,
      { field: 'gate', gate: String(facts.gate), reason: String(facts.reason) },
      meta,
    )
  }
  return undefined
}

/**
 * Create the carrier of the reviewer's attention record and decision request.
 * @param deps - the store, the clock, and the optional decision store.
 * @returns the escalation port the review composition hands the runner.
 * @throws {TypeError} when a dependency is missing or not the shape it declares; a
 *   composition mistake must fail where it is wired, not as a review that silently
 *   never escalates.
 */
export function createReviewEscalation(deps: ReviewEscalationDeps): ReviewEscalationPort {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: a review escalation needs a store resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: a review escalation needs a clock with now()')
  }
  if (deps.decisions !== undefined && (
    deps.decisions === null
    || typeof deps.decisions.requestDecision !== 'function'
    || typeof deps.decisions.getDecision !== 'function'
  )) {
    throw new TypeError('dsh-mywork: a review escalation decision store needs requestDecision() and getDecision()')
  }
  const deadlineMs = deps.deadlineMs ?? DEFAULT_REVIEW_ESCALATION_DEADLINE_MS
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
    throw new TypeError(
      `dsh-mywork: the reviewer escalation deadline must be a positive integer, received ${String(deps.deadlineMs)}`,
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
   * Fail closed when the deployment states its lease and this controller is not the
   * writer.
   *
   * An artifact, an audit row and a decision are durable evidence, and only the
   * controller holding the lease may write them: T07-C's own commands refuse
   * `LEASE_LOST` for exactly this reason, and a superseded controller's escalation
   * would describe a deployment state the new leader is already reconciling. A
   * deployment that states no epoch (unit tests, a legacy composition) is not gated:
   * there is nothing to compare against.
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
      return refusal('LEASE_LOST', 'no controller holds the lease, so no review escalation is recorded', {
        reason: 'lease-lost',
      }, meta)
    }
    return undefined
  }

  /** The decision store to use: the injected one, or the T07-C store over the open database. */
  function decisionsOf(store: MyWorkStore): ReviewEscalationDecisionStore {
    return deps.decisions ?? createHumanDecisionStore({
      store,
      clock,
      currentEpoch: deps.currentEpoch ?? (() => undefined),
    })
  }

  /**
   * The attention artifact and its audit row, or the marker a replay already has.
   *
   * Read-before-write is the cheap half of idempotency: a marker that already exists
   * is returned without touching the store. Writing is the store's own idempotency —
   * the artifact with the same bytes and description is accepted as the same artifact,
   * and a replayed audit row (same id, another clock reading) is `audit-conflict`,
   * which here means "the first record stands" rather than a failure.
   */
  function recordAttention(
    store: MyWorkStore,
    facts: ReviewEscalationFacts,
    meta: OperationMeta,
  ): Result<string> {
    const artifactId = evidenceIdentifier(reviewAttentionArtifactId(facts.reviewId, facts.reason))
    const auditId = evidenceIdentifier(reviewAttentionAuditId(facts.reviewId, facts.reason))

    let existing: unknown
    try {
      existing = store.read(reader => findArtifact(reader, artifactId))
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the review attention "${artifactId}" could not be read: ${messageOf(error)}`, {
        reviewId: facts.reviewId,
        reason: 'attention-unreadable',
      }, meta)
    }
    if (existing !== undefined) return ok(artifactId, meta)

    const bytes = new TextEncoder().encode(JSON.stringify({
      schema: REVIEW_ATTENTION_SCHEMA,
      operationId: meta.operationId,
      reviewId: facts.reviewId,
      taskId: facts.taskId,
      attemptId: facts.attemptId,
      reason: facts.reason,
      ...(facts.gate === undefined ? {} : { gate: facts.gate }),
      ...(facts.code === undefined ? {} : { code: facts.code }),
      detail: facts.detail,
    }))
    try {
      store.transaction(tx => {
        putArtifact(tx, {
          artifactId,
          kind: 'gate-decision',
          workspaceId: facts.workspaceId,
          correlationId: meta.correlationId,
          contentType: 'application/json',
          bytes,
          taskId: facts.taskId,
          attemptId: facts.attemptId,
          reviewId: facts.reviewId,
        }, facts.at)
        appendAuditEntry(tx, {
          schema: AUDIT_SCHEMA,
          auditId,
          type: 'task.modified',
          workspaceId: facts.workspaceId,
          correlationId: meta.correlationId,
          occurredAt: facts.at,
          taskId: facts.taskId,
          attemptId: facts.attemptId,
          reviewId: facts.reviewId,
          artifactId,
        })
      })
    } catch (error) {
      // A replay of the same escalation names the same audit id with the same facts
      // and a different clock reading; the first record stands and its marker is this
      // one. Anything else is a real refusal, named with the deployment's vocabulary.
      if (isEvidenceError(error) && error.code === 'audit-conflict') return ok(artifactId, meta)
      if (isEvidenceError(error) && error.code === 'artifact-conflict') {
        return refusal('TASK_CONFLICT', `the review attention "${artifactId}" already holds another escalation; evidence is immutable (§32)`, {
          reviewId: facts.reviewId,
          reason: 'attention-conflict',
        }, meta)
      }
      return refusal('ADAPTER_UNAVAILABLE', `the attention of review "${facts.reviewId}" could not be recorded: ${messageOf(error)}`, {
        reviewId: facts.reviewId,
        taskId: facts.taskId,
        reason: 'attention-unwritable',
      }, meta)
    }
    return ok(artifactId, meta)
  }

  /**
   * The reviewer's decision, or the id a replay already filed.
   *
   * Read-before-write keeps one review to one question: a decision already filed
   * under the deterministic id is this escalation and its id is returned, never a
   * second decision. A raced writer (a `TASK_CONFLICT` from the request) is healed by
   * a re-read of the same id, exactly as `integration-attention.ts:380-400` heals it.
   */
  function recordDecision(
    store: MyWorkStore,
    facts: ReviewEscalationFacts,
    meta: OperationMeta,
  ): Result<string> {
    const decisionId = reviewEscalationDecisionId(facts.reviewId)
    const decisions = decisionsOf(store)

    let existing: HumanDecision | undefined
    try {
      existing = decisions.getDecision(decisionId)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the reviewer decision "${decisionId}" could not be read: ${messageOf(error)}`, {
        decisionId,
        reason: 'decision-unreadable',
      }, meta)
    }
    if (existing !== undefined) return ok(decisionId, meta)

    const request: HumanDecisionRequest = Object.freeze({
      decisionId,
      workspaceId: facts.workspaceId,
      gate: facts.gate as HumanGate,
      question: questionOf(facts),
      choices: REVIEW_ESCALATION_CHOICES,
      reasonRequired: REVIEW_ESCALATION_REASON_REQUIRED,
      deadlineAt: facts.at + deadlineMs,
      bindings: Object.freeze({
        taskId: facts.taskId,
        attemptId: facts.attemptId,
        ...(facts.headSha === undefined ? {} : { headSha: facts.headSha }),
      }),
    })
    const decisionMeta: OperationMeta = Object.freeze({
      operationId: reviewEscalationOperationId(facts.reviewId),
      correlationId: meta.correlationId,
    })
    let filed: Result<HumanDecision>
    try {
      filed = decisions.requestDecision(request, decisionMeta)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the reviewer decision "${decisionId}" could not be filed: ${messageOf(error)}`, {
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
  }

  return Object.freeze({
    async raise(facts: ReviewEscalationFacts, meta: OperationMeta): Promise<Result<ReviewAttentionRecord>> {
      const malformed = factsRefusal(facts, meta)
      if (malformed !== undefined) return malformed
      const opened = openStore(meta)
      if (!opened.ok) return opened
      // The artifact, the audit row and the decision are durable writes: only the
      // lease holder may record them.
      const lease = leaseRefusal(meta)
      if (lease !== undefined) return lease
      const store = opened.value

      const attention = recordAttention(store, facts, meta)
      if (!attention.ok) return attention
      // The artifact exists before the decision is attempted, so a crash between the
      // two leaves a marker a later pass can find: the decision is filed under its own
      // deterministic id and its absence is re-read, never inferred from the marker.
      let decisionId: string | undefined
      if (facts.reason === 'review-escalated') {
        const decision = recordDecision(store, facts, meta)
        if (!decision.ok) return decision
        decisionId = decision.value
      }
      return ok(Object.freeze({
        attentionId: attention.value,
        ...(decisionId === undefined ? {} : { decisionId }),
        at: facts.at,
      }), meta)
    },
  })
}
