/**
 * The integrator: the only path from an approved attempt to a `done` task
 * (architecture §9, §19, §48; MW-025, E-25…E-29).
 *
 * §19 binds an approval to the exact head SHA and diff hash the reviewer saw, and
 * MW-025 makes the integrator the place that binding is enforced. The rule is
 * therefore stated as an admission check rather than as a hope: an attempt is
 * integrated only when a review approved **the artifact that is in front of the
 * integrator right now**, and any movement of the attempt's head, of its diff, or
 * of the target branch is a refusal *before* anything is written.
 *
 * The order below is the whole design:
 *
 * 1. **Admission.** Read the attempt, its review, and the task; re-hash the
 *    attempt's diff; compare all of it with what was approved. Nothing is
 *    written — no ledger row, no commit, no graph move — so a refusal leaves the
 *    world exactly as it was.
 * 2. **Human approval.** Git has no effect before a durable human decision names
 *    this exact operation (T05-D2a): the operation row records the decision
 *    marker, a pending decision answers with a successful outcome and no write,
 *    and a rejection, expiry, or cancellation settles the operation as
 *    `needs-attention` with a typed refusal. A decision that was answered but no
 *    longer covers the artifact — the attempt, its diff, or the configuration
 *    moved afterwards — is settled the same way instead of failing forever on
 *    every pass. The gate lives here rather than in a caller because the
 *    operation row only exists once this layer has admitted the integration.
 * 3. **Landing.** Bring the approved revision into the target checkout *staged*,
 *    then create the integration commit through {@link GitPort.commit} so the
 *    `Refs: mw-<hash>` trailer is written by MyWork and not by a git hook (the
 *    acceptance criterion of the card). A conflict aborts the landing and asks a
 *    human; it is never resolved with a strategy flag.
 * 4. **Gates, again.** A successful merge is not acceptance: the workspace's gate
 *    policy runs against the *new* head with `strict`, and a verdict that belongs
 *    to another head is discarded.
 * 5. **Idempotent finalize.** The graph moves to `done` once, guarded by the
 *    revision the caller observed; a repeat of the same `operationId` replays the
 *    recorded outcome instead of creating a second commit or a second transition.
 *    The last step also requires the operation's recorded human decision: a
 *    landed operation with no approval marker, or one whose decision no longer
 *    says `approve`, is refused rather than completed on the strength of a
 *    vanished gate.
 *
 * Everything the integrator needs from the outside arrives as a port: git, the
 * task graph, the attempt/review records, the gate policy, the escalation sink,
 * and the clock. This package may import `node:crypto` and nothing else, so it
 * cannot reach a repository, a board, or a wall clock on its own.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  GIT_LANDING_STRATEGIES,
  MYWORK_ERROR_CODES,
  isPublishContentHash,
  resolveWorkTypePlan,
  type ArtifactPublishPort,
  type AttemptId,
  type ClockPort,
  type ControllerEpoch,
  type EpochMs,
  type FinishCriteriaPort,
  type GateResult,
  type GateRunResult,
  type GitCallOptions,
  type GitLandingStrategy,
  type GitPort,
  type MyWorkErrorCode,
  type MyWorkErrorShape,
  type NeedsAttentionReason,
  type OperationMeta,
  type Result,
  type Review,
  type ReviewId,
  type ReviewedArtifact,
  type Revision,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type WorkAcceptancePort,
  type WorkAcceptanceState,
  type WorkType,
  type WorkTypePlan,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import {
  assertRevision,
  deliverableKindFor,
  evaluateFinishCriteria,
  fail,
  isReviewApprovalCurrent,
  MyWorkError,
  ok,
  workTypePlanMismatch,
  workTypePlanRefusal,
} from '@dsh-mywork/core'
import type { MyWorkStore, SqlExecutor } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'
import {
  INTEGRATION_SCHEMA_NAME,
  advanceIntegrationOperation,
  gitBoundIntegrationOperation,
  insertIntegrationOperation,
  isIntegrationTerminal,
  isNonGitIntegrationStrategy,
  readIntegrationOperation,
  type GitBoundIntegrationOperationRecord,
  type IntegrationLedgerStrategy,
  type IntegrationOperationRecord,
  type IntegrationState,
  type NonGitIntegrationStrategy,
} from './integration-schema.ts'
import { CLAIM_SAGA_SCHEMA_NAME, CLAIM_SAGA_SCHEMA_VERSION } from './schema.ts'
import { assertClaimSchema, requireCounter, requireObject, requireText } from './store.ts'

/** Landing strategy the integrator uses when the caller names none. */
export const DEFAULT_LANDING_STRATEGY: GitLandingStrategy = 'merge-no-ff'

/** Prefix of the trailer that links a task to the commit that integrated it. */
export const INTEGRATION_REF_PREFIX = 'Refs: mw-'
/**
 * Why an integration was refused.
 *
 * The catalogue is closed and every member is a fact the integrator observed, so
 * a caller branches on a stable reason instead of on a message. Each reason also
 * names the §42 error code the refusal carries, in {@link INTEGRATION_REFUSAL_CODES}.
 */
export type IntegrationRefusalReason =
  /** No review, or a review that is not `approved` (queued, rejected, needs-evidence, …). */
  | 'review-not-approved'
  /** The task is not in `approved`, so there is nothing to integrate. */
  | 'task-not-approved'
  /** The human approval of the integration was answered `reject`. */
  | 'approval-rejected'
  /** The human approval passed its deadline before it was answered. */
  | 'approval-expired'
  /** The human approval was withdrawn or replaced before it was answered. */
  | 'approval-cancelled'
  /** The operation has no recorded human approval, or it no longer says `approve`. */
  | 'approval-required'
  /** The approval no longer describes the attempt's head or diff. */
  | 'stale-approval'
  /** The target branch moved away from the head the integration was decided on. */
  | 'stale-base'
  /** The target checkout has uncommitted changes. */
  | 'target-dirty'
  /** The `operationId` already has an operation that has not settled. */
  | 'integration-in-progress'
  /** No operation was ever admitted under this `operationId`. */
  | 'integration-not-found'
  /** The operation has no commit yet, so there is nothing to finalize. */
  | 'integration-not-landed'
  /** The integration commit did not move the head, so the trailer was not written. */
  | 'landing-not-staged'
  /** The landed head does not carry the approved patch; the target had diverged. */
  | 'landed-content-mismatch'
  /** A required gate is not green for the integrated head. */
  | 'gate-not-passed'
  /** A verdict belongs to a head other than the integrated one. */
  | 'gate-head-moved'
  /** The task still has a live attempt. */
  | 'live-attempt'
  /** The task still has a review that has not settled. */
  | 'open-review'
  /** Git reported a conflict; the landing was aborted and a human was asked. */
  | 'merge-conflict'

/** Every refusal reason, in the order the integration meets them. */
export const INTEGRATION_REFUSAL_REASONS: readonly IntegrationRefusalReason[] = Object.freeze([
  'review-not-approved',
  'task-not-approved',
  'approval-rejected',
  'approval-expired',
  'approval-cancelled',
  'approval-required',
  'stale-approval',
  'stale-base',
  'target-dirty',
  'integration-in-progress',
  'integration-not-found',
  'integration-not-landed',
  'landing-not-staged',
  'landed-content-mismatch',
  'gate-not-passed',
  'gate-head-moved',
  'live-attempt',
  'open-review',
  'merge-conflict',
])

/**
 * Code a stale approval is refused with.
 *
 * E-23 added `STALE_APPROVAL` to the closed §42 catalogue, so the lookup below
 * is the live path and the fallback is not: it stays for the consumer whose
 * *inlined* catalogue predates the addition, because every package here bundles
 * its dependencies and an older bundle would otherwise answer with a code its
 * own copy of the catalogue cannot carry. `STALE_REVISION` is what core's
 * `assertReviewApprovalCurrent` uses for exactly this condition, which is why it
 * is the fallback rather than a second new member.
 * @returns the refusal code, read from the catalogue rather than written down.
 */
export function staleApprovalCode(): MyWorkErrorCode {
  return (MYWORK_ERROR_CODES as readonly string[]).includes('STALE_APPROVAL')
    ? ('STALE_APPROVAL' as MyWorkErrorCode)
    : 'STALE_REVISION'
}

/** The §42 code each refusal reason carries. */
export const INTEGRATION_REFUSAL_CODES: Readonly<Record<IntegrationRefusalReason, MyWorkErrorCode>> = Object.freeze({
  'review-not-approved': 'TASK_CONFLICT',
  'task-not-approved': 'TASK_CONFLICT',
  'approval-rejected': 'GATE_CANCELLED',
  'approval-expired': 'GATE_EXPIRED',
  'approval-cancelled': 'GATE_CANCELLED',
  'approval-required': 'TASK_CONFLICT',
  'stale-approval': staleApprovalCode(),
  'stale-base': 'STALE_REVISION',
  'target-dirty': 'TASK_CONFLICT',
  'integration-in-progress': 'TASK_CONFLICT',
  'integration-not-found': 'TASK_CONFLICT',
  'integration-not-landed': 'TASK_CONFLICT',
  'landing-not-staged': 'TASK_CONFLICT',
  'landed-content-mismatch': staleApprovalCode(),
  'gate-not-passed': 'TASK_CONFLICT',
  'gate-head-moved': 'TASK_CONFLICT',
  'live-attempt': 'TASK_CONFLICT',
  'open-review': 'TASK_CONFLICT',
  'merge-conflict': 'TASK_CONFLICT',
})

/** §28 decision the integrator asks for when it cannot reconcile a conflict itself. */
export const INTEGRATION_DECISION_OPTIONS: readonly string[] = Object.freeze([
  'reconcile-by-hand',
  'retry-with-a-fresh-attempt',
])

/**
 * The `Refs: mw-<hash>` trailer of one task.
 *
 * The hash is derived from the task id alone, so the same task always produces the
 * same trailer and a reader can recognise the commit without consulting MyWork —
 * which is what makes the link independent of any installed git hook. `E-07`
 * derives an attempt's `runId` the same way; that helper does not exist yet, so
 * this one is local and is the single place the derivation is written here.
 * @param taskId - task the commit belongs to.
 * @returns the trailer line, without a trailing newline.
 */
export function taskRefTrailer(taskId: TaskId): string {
  const hash = createHash('sha256').update(`mywork-task:${taskId}`).digest('hex').slice(0, 12)
  return `${INTEGRATION_REF_PREFIX}${hash}`
}

/**
 * The full commit message the integrator writes.
 *
 * The trailer is part of the message handed to git, never appended by a hook:
 * a hook is configuration a workspace may not have, and the card's acceptance
 * criterion asks for a link that survives that.
 * @param taskId - task the commit belongs to.
 * @param summary - one-line subject; a default naming the task is used when absent.
 * @returns subject, blank line, trailer.
 */
export function integrationCommitMessage(taskId: TaskId, summary?: string): string {
  const subject = summary === undefined || summary.trim() === '' ? `Integrate ${taskId}` : summary.trim()
  return `${subject}\n\n${taskRefTrailer(taskId)}\n`
}

/** Prefix of the derived ledger identity of one integration resume (T08-E). */
export const INTEGRATION_RESUME_OPERATION_PREFIX = 'resume-integrate-'

/** Characters of the digest kept in a resume operation id (64-char budget, R-84). */
const RESUME_OPERATION_FINGERPRINT_CHARS = 32

/** Salt that keeps a resume operation id apart from every other derived id. */
const RESUME_OPERATION_SALT = 'integration-resume'

/**
 * The ledger identity of one resume (T08-E).
 *
 * Derived from the settled operation and the command's own operation id: a
 * retried command derives the same identity, while a genuinely new recovery
 * attempt derives a new one — and therefore a new approval gate, because a gate
 * id is a pure function of the operation id (`integration-approval.ts`). The
 * settled row is never reopened: an approval decision id is a pure function of
 * the operation id, and one operation can never carry two human verdicts
 * (plan 24 :410).
 * @param previousOperationId - the operation that settled in `needs-attention`.
 * @param commandOperationId - the operation id of the resume command.
 * @returns `resume-integrate-<32 hex>`.
 */
export function integrationResumeOperationId(previousOperationId: string, commandOperationId: string): string {
  const digest = createHash('sha256')
    .update(`${RESUME_OPERATION_SALT}:${previousOperationId}:${commandOperationId}`)
    .digest('hex')
  return `${INTEGRATION_RESUME_OPERATION_PREFIX}${digest.slice(0, RESUME_OPERATION_FINGERPRINT_CHARS)}`
}

/**
 * What the journal said about a settled operation a resume continues (T08-E).
 *
 * The three cases the recovery may be admitted on: a commit landed and the book
 * was kept, a commit landed and the book was lost, or nothing landed at all.
 * Anything else is a foreign head and is refused by the authority before this
 * layer is reached; the integrator uses the value only to choose the row it
 * inserts.
 */
export type IntegrationResumeReconciliation =
  /** The target head is the recorded landed head: gates and finalize only. */
  | 'commit-landed'
  /** The target head carries the approved diff but no ledger row recorded it. */
  | 'commit-adopted-from-journal'
  /** The target head is still the recorded base: the landing is owed. */
  | 'nothing-landed'

/** Every reconciliation a resume may be admitted on. */
export const INTEGRATION_RESUME_RECONCILIATIONS: readonly IntegrationResumeReconciliation[] = Object.freeze([
  'commit-landed',
  'commit-adopted-from-journal',
  'nothing-landed',
])

/** What every integration subject says about the work, whatever path integrates it. */
export interface IntegrationSubjectBase {
  /** Task the attempt belongs to. */
  readonly taskId: TaskId
  /** Attempt whose approved result is integrated. */
  readonly attemptId: AttemptId
  /** Workspace the task belongs to. */
  readonly workspaceId: WorkspaceId
  /**
   * The work type the attempt's durable plan recorded; `null` means absent ⇒
   * `code` (the documented back-compatibility rule). The admission compares it
   * with the task graph's current work type and refuses a mismatch.
   */
  readonly workType: WorkType | null
  /**
   * How this approved result reaches the workspace: the durable plan's
   * integration strategy. The membership of this field is the dispatch — a
   * `git-merge` subject is the accepted Git path, a non-Git strategy is the
   * publication path, and the ledger records the same value so a resume reaches
   * the same branch it was admitted on.
   */
  readonly integration: 'git-merge' | NonGitIntegrationStrategy
}

/**
 * The Git-bound subject: what the integrator must know about an attempt before it
 * may land it (the accepted code path).
 */
export interface GitIntegrationSubject extends IntegrationSubjectBase {
  /** The code path: an approved diff is brought in through Git. */
  readonly integration: 'git-merge'
  /** Checkout of the branch the result is integrated into. */
  readonly targetPath: string
  /** Worktree holding the attempt. */
  readonly attemptPath: string
  /**
   * Revision the attempt started from. The target branch must still be at this
   * revision, because an approval describes a patch against a base; integrating
   * onto a moved branch would land a patch nobody reviewed.
   */
  readonly baseSha: string
  /** Head the attempt ended on. */
  readonly headSha: string
  /** Diff hash recorded for the attempt. */
  readonly diffHash: string
  /**
   * Head of the target branch the caller observed when it decided to integrate.
   *
   * The integration is admitted only while the branch is still there: an
   * approval describes a patch against a base, and a branch that moved under the
   * decision is a fact the caller has to look at again rather than one the
   * integrator may merge past.
   */
  readonly targetHeadSha: string
}

/**
 * The publication subject: a non-Git plan's approved result.
 *
 * It carries no checkout, no base, no head, and no diff — because the non-Git
 * paths do not make one (plan 28 §D1: "первая запись/Git-эффект отсутствуют до
 * публикации"). What the completion path proves instead is the immutable
 * publication (`ArtifactPublishPort`) and the work type's finish criteria. The
 * honest replacement for the Git head/diff currency checks is stated at the
 * admission: the approved review names this attempt on this task revision, and
 * the durable package the reviewer approved travels through the evidence store.
 */
export interface PublicationIntegrationSubject extends IntegrationSubjectBase {
  /** One of the three non-Git integration strategies. */
  readonly integration: NonGitIntegrationStrategy
}

/**
 * What the integrator must know about an attempt before it may integrate it.
 *
 * A discriminated union on {@link IntegrationSubjectBase.integration}: the Git
 * path keeps every field it always had (the accepted code path is unchanged),
 * and the non-Git paths carry the durable plan instead.
 */
export type IntegrationSubject = GitIntegrationSubject | PublicationIntegrationSubject

/**
 * What the integrator reads about an attempt, its review, and its task.
 *
 * Four narrow reads rather than one wide port: each answers a question the
 * admission or the finalize asks, and a composition can adapt them from the
 * attempt table (`E-04`), the review queue (`E-19`), and the graph projection.
 */
export interface IntegrationRecordPort {
  /**
   * Read the attempt and the paths it is integrated from.
   * @param attemptId - attempt to read.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   */
  read(attemptId: AttemptId, meta: OperationMeta, options?: GitCallOptions): Promise<Result<IntegrationSubject>>
  /**
   * Read the review of an attempt.
   * @param attemptId - attempt whose review is wanted.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns the review, or `undefined` when none was requested.
   */
  reviewOf(attemptId: AttemptId, meta: OperationMeta, options?: GitCallOptions): Promise<Result<Review | undefined>>
  /**
   * Attempts of a task that have not settled.
   * @param taskId - task to inspect.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   */
  liveAttempts(taskId: TaskId, meta: OperationMeta, options?: GitCallOptions): Promise<Result<readonly AttemptId[]>>
  /**
   * Reviews of a task that have not reached a terminal state.
   * @param taskId - task to inspect.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   */
  openReviews(taskId: TaskId, meta: OperationMeta, options?: GitCallOptions): Promise<Result<readonly ReviewId[]>>
}

/** What the integrator asks the workspace's gate policy for. */
export interface IntegrationGateRequest {
  /** Workspace whose policy decides the gate set. */
  readonly workspaceId: WorkspaceId
  /** Checkout the gates run in: the target branch, after the landing. */
  readonly cwd: string
  /**
   * Whether every configured gate must pass. The integrator always sends `true`,
   * which is why a gate result needs no per-gate `required` flag here: under
   * `strict` the policy has already decided that each of its gates matters.
   */
  readonly strict: boolean
}

/** Runs the workspace's gate policy against one head (`E-14`/`E-16`). */
export interface IntegrationGatePort {
  /**
   * Run the policy.
   * @param request - workspace, checkout, and strictness.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns one verdict per gate, plus the head they belong to.
   */
  run(request: IntegrationGateRequest, meta: OperationMeta, options?: GitCallOptions): Promise<Result<GateRunResult>>
}

/** One escalation the integrator raises when it cannot finish alone. */
export interface IntegrationAttentionRequest {
  /** Task that needs a human. */
  readonly taskId: TaskId
  /** Attempt whose integration stopped. */
  readonly attemptId: AttemptId
  /** Closed-catalogue reason of the board (`packages/contracts/src/board.ts`). */
  readonly reason: NeedsAttentionReason
  /** One-line, concrete detail for the board row. */
  readonly detail: string
  /** Clock reading of the escalation. */
  readonly at: EpochMs
}

/**
 * A request for a human decision.
 *
 * The durable `HumanDecision` entity is `D14`/`MW-030`; this is the request the
 * integrator files, and the port answers with its marker. Nothing here waits for
 * an answer: §28's gate must free the worker session rather than hold it open
 * (`00-RECON.md:284`, `Q-19`), so the decision is a durable record the operator
 * answers later, never a blocking prompt.
 */
export interface IntegrationDecisionRequest {
  /** Task the decision is about. */
  readonly taskId: TaskId
  /** Attempt whose integration stopped. */
  readonly attemptId: AttemptId
  /** Reason the board already carries. */
  readonly reason: NeedsAttentionReason
  /** The question, phrased for an operator. */
  readonly question: string
  /** Answers the integrator can act on. */
  readonly options: readonly string[]
  /** Clock reading of the request. */
  readonly requestedAt: EpochMs
}

/**
 * Where the integrator records an escalation.
 *
 * Both methods are non-blocking by construction: they return a marker, never an
 * answer, so no path in this module can wait on a human.
 */
export interface IntegrationEscalationPort {
  /**
   * Record that a task needs attention.
   * @param request - task, attempt, reason, and detail.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns the marker of the recorded row.
   */
  raise(request: IntegrationAttentionRequest, meta: OperationMeta, options?: GitCallOptions): Promise<Result<string>>
  /**
   * File a request for a human decision.
   * @param request - task, attempt, question, and answers.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns the marker of the requested decision.
   */
  requestDecision(request: IntegrationDecisionRequest, meta: OperationMeta, options?: GitCallOptions): Promise<Result<string>>
}

/**
 * Where the human approval of one integration operation stands.
 *
 * The vocabulary is the `HumanDecision` one (`D14`/`MW-030`): the decision is
 * `pending` until a human answers, and an answer is `approved` or `rejected`.
 * The two closed states that are neither an answer nor a wait — `expired` and
 * `cancelled` — are carried here rather than folded into the refusal, so the
 * integrator can settle the operation with the reason the decision actually
 * closed for.
 */
export type IntegrationApprovalState = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'

/** The human approval of one integration operation, as the port read it. */
export interface IntegrationApproval {
  /** Identity of the durable decision that carries the approval. */
  readonly decisionId: string
  /** Where the decision stands. */
  readonly state: IntegrationApprovalState
}

/**
 * Where the integrator files and reads the human approval of one operation.
 *
 * The gate is a durable decision, never a blocking prompt (§28, ADR-034): the
 * port files a request and later reads its state, so an integration can wait for
 * a human across restarts without holding a session or a stack frame open. Both
 * methods are idempotent per operation — the request derives its decision id from
 * the operation, and the read only observes — because `resume` may replay either
 * of them after a crash.
 */
export interface IntegrationApprovalPort {
  /**
   * File the approval of `operation`; idempotent per operation.
   * @param operation - the admitted operation the decision is bound to.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   * @returns the id of the durable decision, stable across retries.
   */
  request(operation: IntegrationOperationRecord, meta: OperationMeta, options?: GitCallOptions): Promise<Result<string>>
  /**
   * Read the approval named by the operation's recorded decision marker.
   * @param operation - the admitted operation, carrying its decision marker.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   */
  read(operation: IntegrationOperationRecord, meta: OperationMeta, options?: GitCallOptions): Promise<Result<IntegrationApproval>>
}

/** One integration run. */
export interface IntegrationCommand {
  /** Attempt whose approved result is integrated. */
  readonly attemptId: AttemptId
  /** Revision of the task the caller observed, i.e. the `approved` revision. */
  readonly expectedRevision: Revision
  /**
   * How to bring the revision in. Absent uses {@link DEFAULT_LANDING_STRATEGY};
   * the integrator never chooses a rewriting strategy on its own.
   */
  readonly strategy?: GitLandingStrategy
  /** Commit subject; the `Refs:` trailer is added by the integrator. */
  readonly summary?: string
  /** Operation identity; `operationId` is the idempotency key of the run. */
  readonly meta: OperationMeta
}

/** A repeat of the final step, or the step a caller runs after a crash. */
export interface IntegrationFinalizeCommand {
  /** Revision of the task the caller observed. */
  readonly expectedRevision: Revision
  /** Operation identity; the same `operationId` replays the same outcome. */
  readonly meta: OperationMeta
}

/**
 * A request to re-enter one integration that settled in `needs-attention` (T08-E).
 *
 * Every field is evidence the authority has already proven: the exact settled
 * record, the derived identity of the resume, the journal reconciliation that
 * decides where the resume row starts, and the fresh approval that covers it.
 * The integrator re-reads the ledger itself — it does not trust its caller about
 * the book — but it never re-derives the reconciliation: that is the authority's
 * reading of the repository.
 */
export interface IntegrationResumeCommand {
  /** The settled operation this resume continues. */
  readonly previousOperationId: string
  /** The derived ledger identity of this resume (`integrationResumeOperationId`). */
  readonly resumeOperationId: string
  /** What the journal proved about the previous operation. */
  readonly reconciliation: IntegrationResumeReconciliation
  /** Head carrying the integrated commit; required unless reconciliation is `nothing-landed`. */
  readonly landedHeadSha?: string
  /** Commit carrying the integrated patch; required unless reconciliation is `nothing-landed`. */
  readonly commitSha?: string
  /** Fresh approval decision that covers this resume (`gate-<hash(resumeOperationId)>`). */
  readonly decisionId: string
  /** Operation identity; `operationId` is the idempotency key of the command. */
  readonly meta: OperationMeta
}

/** The escalation an operation settled with; `null` when it settled without one. */
export interface IntegrationEscalation {
  /** Why the task needs a human. */
  readonly reason: NeedsAttentionReason
  /** Marker of the board row that carries the reason. */
  readonly marker: string
  /** Marker of the requested human decision; empty when none could be filed. */
  readonly decisionMarker: string
}

/** What one integration produced. */
export interface IntegrationOutcome {
  /** Operation the outcome belongs to. */
  readonly operationId: string
  /** Task under integration. */
  readonly taskId: TaskId
  /** Attempt whose result was integrated. */
  readonly attemptId: AttemptId
  /** Workspace the task belongs to. */
  readonly workspaceId: WorkspaceId
  /** Where the operation stopped. */
  readonly state: IntegrationState
  /** How the revision was brought in (the recorded ledger strategy). */
  readonly strategy: IntegrationLedgerStrategy
  /** Revision the attempt started from; `null` for a non-Git integration. */
  readonly baseSha: string | null
  /** Head the approval was bound to; `null` for a non-Git integration. */
  readonly approvedHeadSha: string | null
  /** Diff hash the approval was bound to; `null` for a non-Git integration. */
  readonly approvedDiffHash: string | null
  /** Head after the integrator's commit; `null` when nothing landed. */
  readonly landedHeadSha: string | null
  /** Commit the integrator created, carrying the trailer. */
  readonly commitSha: string | null
  /** Revision the graph reported when the task became `done`. */
  readonly graphRevision: number | null
  /** Gate verdicts of the last run for the integrated head. */
  readonly gates: readonly GateResult[]
  /** The escalation this operation settled with. */
  readonly escalation: IntegrationEscalation | null
  /**
   * The human approval the run read; `null` when the run did not read one.
   *
   * A replay of a settled operation reads only the ledger and reports `null`;
   * every run that actually reached the gate reports the decision it saw — a
   * pending one in a waiting outcome, the approved one in a finished outcome.
   */
  readonly approval: IntegrationApproval | null
  /**
   * Where the separate work acceptance of a non-Git plan stands (full T09).
   *
   * Additive and absent on the Git path: `code`'s acceptance *is* the integration
   * approval, so reporting a second, empty acceptance state would be noise. A
   * non-Git run that reached its acceptance step reports it — `pending` in a
   * non-terminal waiting outcome (row open, task `integrating`), `answered` in a
   * completed one, `expired` in a refusal. The existing fields are unchanged, so
   * a recorded Git outcome keeps its exact shape.
   */
  readonly acceptance?: WorkAcceptanceState
  /** Clock reading of the last write of the operation. */
  readonly at: EpochMs
}

/** What the integrator needs to run. */
export interface IntegratorDeps {
  /** Durable lease of this controller; absent ownership forbids new effects. */
  readonly controllerEpoch: () => ControllerEpoch | undefined
  /** Store opened with the claim-saga schema and the integration ledger. */
  readonly store: MyWorkStore
  /** Git port; the only way this layer touches a repository. */
  readonly git: GitPort
  /** Task graph the final transition writes through. */
  readonly graph: TaskGraphPort
  /** Attempt, review, and open-work reads. */
  readonly records: IntegrationRecordPort
  /** Gate policy runner of the workspace. */
  readonly gates: IntegrationGatePort
  /** Where `needs-attention` and the human decision request are recorded. */
  readonly escalation: IntegrationEscalationPort
  /**
   * Where the human approval of the landing is filed and read.
   *
   * Required, not optional: there is no integration without a human gate in this
   * build (T05-D2a), so a composition that forgets the port fails where it is
   * wired instead of landing Git work nobody approved.
   */
  readonly approval: IntegrationApprovalPort
  /**
   * Where the completion path reads the finish-criteria facts of a task (T09,
   * ADR028; plan 26 §B4).
   *
   * Required, not optional, for the same reason {@link approval} is: no work type
   * may reach `done` without verified criteria, so a composition that forgot the
   * port must fail where it is wired instead of finishing on the eight checks
   * alone. The production application composes the evidence-backed
   * implementation; a test composes a fake that states the facts it wants.
   */
  readonly finishCriteria: FinishCriteriaPort
  /**
   * Where the integrator asks for, and reads back, a non-Git plan's separate
   * human acceptance (ADR028's `always` types; plan 28 §D1).
   *
   * Required, not optional, for the same reason {@link approval} and
   * {@link finishCriteria} are: every non-Git plan in this build needs its own
   * answered acceptance before `done`, so a composition that forgot the port must
   * fail where it is wired instead of publishing work nobody can accept or
   * finishing on the integration approval alone. The Git path never calls it —
   * `code`'s acceptance is {@link approval} — but it is required for all plans.
   */
  readonly acceptance: WorkAcceptancePort
  /**
   * Where a non-Git plan publishes its approved deliverable, and reads the
   * publication back (ADR028's `artifact-publish`/`manual-receipt` strategies).
   *
   * Required for the same reason every other integration dependency is: the
   * approved result of a non-Git plan is an immutable, versioned publication, and
   * an integrator that cannot record one must fail at wiring rather than at
   * `done` with no durable effect. The Git path never calls it.
   */
  readonly publication: ArtifactPublishPort
  /** Time source; a fake clock keeps the integrator deterministic in tests. */
  readonly clock: ClockPort
  /**
   * Version the allocator gave the integration migration (`D08`, `F-63`).
   *
   * The integrator asserts the ledger is on disk at exactly this version, so a
   * composition that allocated a different number fails where it was wired.
   */
  readonly integrationSchemaVersion: number
}

/**
 * The integrator's surface.
 *
 * `integrate` runs admission, landing, gates, and finalize. `finalize` is the same
 * last step on its own, for a caller that has to finish an operation a crash left
 * behind; `resumeIntegration` re-enters an operation that settled in
 * `needs-attention` through a recovery row. All three are idempotent per
 * `operationId`.
 */
export interface Integrator {
  /** Admit, land, gate, and finalize one approved attempt. */
  integrate(command: IntegrationCommand): Promise<Result<IntegrationOutcome>>
  /** Finish an admitted operation: move the task to `done`, exactly once. */
  finalize(command: IntegrationFinalizeCommand): Promise<Result<IntegrationOutcome>>
  /**
   * Re-enter a settled operation through a recovery row (T08-E).
   *
   * The caller has already proven the task's revision, the lease, the previous
   * record, the journal and the fresh approval; this method's job is the book:
   * insert the resume row in the state reconciliation proved, record the decision
   * marker, and delegate to the same resume path every retry takes. It never
   * lands when reconciliation says a commit exists, never reopens the settled
   * row, and touches no repository state before the ledger decision.
   * @param command - the settled record's identity, the new operation identity,
   *   the reconciliation, and the fresh decision.
   */
  resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationOutcome>>
  /** Read the ledger row of one operation, for an operator or a test. */
  operation(operationId: string): IntegrationOperationRecord | undefined
}

/** Failure codes a port may raise from a guard, before the integrator can have written anything. */
const GUARDED_CODES: readonly string[] = Object.freeze([
  'STALE_REVISION',
  'STALE_APPROVAL',
  'TASK_CONFLICT',
  'STALE_FENCE',
  'LEASE_LOST',
  'SECURITY_DENIED',
  'ADAPTER_UNAVAILABLE',
  'CAPABILITY_UNSUPPORTED',
  'CONTRACT_MISMATCH',
])

/**
 * Whether a thrown value is a typed refusal the caller can act on.
 *
 * The check reads `code` structurally rather than through `instanceof`, because
 * every package here bundles its dependencies and the adapter that answers the
 * task graph carries its own copy of the error class.
 * @param error - value thrown by a port.
 */
function refusalShape(error: unknown): MyWorkErrorShape | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, message, details } = error as {
    readonly code?: unknown
    readonly message?: unknown
    readonly details?: unknown
  }
  if (typeof code !== 'string' || !GUARDED_CODES.includes(code)) return undefined
  return {
    code: code as MyWorkErrorCode,
    message: typeof message === 'string' ? message : `dsh-mywork: the task graph refused with ${code}`,
    details:
      typeof details === 'object' && details !== null
        ? (details as Readonly<Record<string, unknown>>)
        : Object.freeze({ code }),
  }
}

/** Serialise a refusal for the ledger. */
function serializeRefusal(error: MyWorkErrorShape): string {
  return JSON.stringify({ code: error.code, message: error.message, details: error.details })
}

/** Read a serialised refusal back; `undefined` for an absent or unreadable value. */
function parseRefusal(text: string | null): MyWorkErrorShape | undefined {
  if (text === null) return undefined
  try {
    const parsed = JSON.parse(text) as { readonly code?: unknown; readonly message?: unknown; readonly details?: unknown }
    if (typeof parsed.code !== 'string' || typeof parsed.message !== 'string') return undefined
    return Object.freeze({
      code: parsed.code as MyWorkErrorCode,
      message: parsed.message,
      details:
        typeof parsed.details === 'object' && parsed.details !== null
          ? (parsed.details as Readonly<Record<string, unknown>>)
          : Object.freeze({}),
    })
  } catch {
    return undefined
  }
}

/** Read serialised gate results back; `undefined` for an absent or unreadable value. */
function parseGates(text: string | null): readonly GateResult[] | undefined {
  if (text === null) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? Object.freeze(parsed as readonly GateResult[]) : undefined
  } catch {
    return undefined
  }
}

/** Whether every verdict of a gate run admits the head it ran against. */
function gatesAllPass(results: readonly GateResult[] | undefined): boolean {
  return results !== undefined && results.length > 0 && results.every(result => result.verdict === 'pass')
}

/**
 * Assert that an approval port can actually file and read a decision.
 *
 * The gate is the only thing standing between an approved review and Git, and the
 * first time it is used is *after* the operation row was inserted: a `TypeError`
 * there would leave a ledger row nobody can settle. The check is structural, not
 * `instanceof`, for the same bundling reason as the rest of this module: every
 * package inlines its dependencies, so the class object a composition passes in is
 * not the one this file would compare against.
 * @param port - value the composition supplied as `IntegratorDeps.approval`.
 * @throws {ExecutionError} `invalid-input` when the port cannot file and read decisions.
 */
function assertApprovalPort(port: unknown): asserts port is IntegrationApprovalPort {
  const usable =
    typeof port === 'object'
    && port !== null
    && typeof (port as { readonly request?: unknown }).request === 'function'
    && typeof (port as { readonly read?: unknown }).read === 'function'
  if (!usable) {
    throw new ExecutionError(
      'invalid-input',
      'dsh-mywork: an integrator needs an approval port with request() and read()',
      { details: { port: port === null ? 'null' : typeof port } },
    )
  }
}

/**
 * Assert that the finish-criteria port can answer the one question it exists for.
 *
 * Structural rather than `instanceof`, for the same bundling reason as the rest
 * of this module: a composition's port object is not an instance of a class this
 * bundle would export.
 * @param port - value the composition supplied as `IntegratorDeps.finishCriteria`.
 * @throws {ExecutionError} `invalid-input` when the port cannot answer `factsFor`.
 */
function assertFinishCriteriaPort(port: unknown): asserts port is FinishCriteriaPort {
  const usable =
    typeof port === 'object'
    && port !== null
    && typeof (port as { readonly factsFor?: unknown }).factsFor === 'function'
  if (!usable) {
    throw new ExecutionError(
      'invalid-input',
      'dsh-mywork: an integrator needs a finish-criteria port with factsFor()',
      { details: { port: port === null ? 'null' : typeof port } },
    )
  }
}

/**
 * Assert that the work-acceptance port can ask and read the one question it
 * exists for.
 *
 * Structural rather than `instanceof`, for the same bundling reason as the rest
 * of this module: a composition's port object is not an instance of a class this
 * bundle would export.
 * @param port - value the composition supplied as `IntegratorDeps.acceptance`.
 * @throws {ExecutionError} `invalid-input` when the port cannot request and read.
 */
function assertAcceptancePort(port: unknown): asserts port is WorkAcceptancePort {
  const usable =
    typeof port === 'object'
    && port !== null
    && typeof (port as { readonly request?: unknown }).request === 'function'
    && typeof (port as { readonly read?: unknown }).read === 'function'
  if (!usable) {
    throw new ExecutionError(
      'invalid-input',
      'dsh-mywork: an integrator needs a work-acceptance port with request() and read()',
      { details: { port: port === null ? 'null' : typeof port } },
    )
  }
}

/**
 * Assert that the publication port can publish a deliverable and read one back.
 *
 * Structural rather than `instanceof`, for the same bundling reason as the rest
 * of this module.
 * @param port - value the composition supplied as `IntegratorDeps.publication`.
 * @throws {ExecutionError} `invalid-input` when the port cannot publish or read.
 */
function assertPublicationPort(port: unknown): asserts port is ArtifactPublishPort {
  const usable =
    typeof port === 'object'
    && port !== null
    && typeof (port as { readonly publishDeliverable?: unknown }).publishDeliverable === 'function'
    && typeof (port as { readonly publicationOf?: unknown }).publicationOf === 'function'
  if (!usable) {
    throw new ExecutionError(
      'invalid-input',
      'dsh-mywork: an integrator needs an artifact-publication port with publishDeliverable() and publicationOf()',
      { details: { port: port === null ? 'null' : typeof port } },
    )
  }
}

/**
 * Build the integrator over one store, one repository, and one task graph.
 * @param deps - store, ports, clock, and the allocated schema version.
 * @throws {ExecutionError} `schema-missing` when the store lacks a schema this layer writes through.
 * @throws {ExecutionError} `invalid-input` when the approval port cannot file and read decisions.
 */
export function createIntegrator(deps: IntegratorDeps): Integrator {
  assertApprovalPort(deps.approval)
  assertFinishCriteriaPort(deps.finishCriteria)
  assertAcceptancePort(deps.acceptance)
  assertPublicationPort(deps.publication)
  if (typeof deps.controllerEpoch !== 'function') {
    throw new ExecutionError('invalid-input', 'dsh-mywork: an integrator needs controllerEpoch()')
  }
  const { store, git, graph, records, gates, escalation, approval, finishCriteria, acceptance, publication } = deps
  store.transaction(tx =>
    assertClaimSchema(tx, [
      { version: CLAIM_SAGA_SCHEMA_VERSION, name: CLAIM_SAGA_SCHEMA_NAME },
      { version: deps.integrationSchemaVersion, name: INTEGRATION_SCHEMA_NAME },
    ]),
  )
  const now = (): EpochMs => deps.clock.now()

  function currentEpoch(): ControllerEpoch | undefined {
    try { return deps.controllerEpoch() } catch { return undefined }
  }

  function assertLeadership(meta: OperationMeta): void {
    const epoch = currentEpoch()
    if (epoch === undefined || meta.controllerEpoch === undefined || epoch !== meta.controllerEpoch) {
      throw new MyWorkError('LEASE_LOST', 'dsh-mywork: the integration caller no longer holds the controller lease', {
        details: { expectedEpoch: meta.controllerEpoch ?? null, currentEpoch: epoch ?? null },
      })
    }
  }

  async function writing(meta: OperationMeta, action: (meta: OperationMeta) => Promise<Result<IntegrationOutcome>>): Promise<Result<IntegrationOutcome>> {
    try {
      const epoch = currentEpoch()
      const scoped = Object.freeze({ ...meta, ...(epoch === undefined ? {} : { controllerEpoch: meta.controllerEpoch ?? epoch }) })
      assertLeadership(scoped)
      return await action(scoped)
    } catch (error) {
      const refusal = refusalShape(error)
      if (refusal?.code === 'LEASE_LOST') return fail(refusal, meta)
      throw error
    }
  }

  function write<T>(meta: OperationMeta, action: (tx: SqlExecutor) => T): T {
    return store.transaction(tx => { assertLeadership(meta); return action(tx) })
  }

  /** Read one ledger row. */
  function readRow(operationId: string): IntegrationOperationRecord | undefined {
    return store.transaction(tx => readIntegrationOperation(tx, operationId))
  }

  /** Write a refusal into the ledger without moving the operation. */
  function noteRefusal(record: IntegrationOperationRecord, error: MyWorkErrorShape, meta: OperationMeta): void {
    if (error.code === 'LEASE_LOST') throw error
    write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        refusal: serializeRefusal(error),
        at: now(),
      }),
    )
  }

  /** Build the refusal of one reason, carrying the reason as a detail. */
  function refuse<T = never>(
    reason: IntegrationRefusalReason,
    message: string,
    details: Readonly<Record<string, unknown>>,
    meta: OperationMeta,
  ): Result<T> {
    return fail(
      new MyWorkError(INTEGRATION_REFUSAL_CODES[reason], `dsh-mywork: ${message}`, {
        details: Object.freeze({ reason, ...details }),
      }),
      meta,
    )
  }

  /** Read the task, mapping a typed graph refusal and rethrowing anything else. */
  async function readTask(taskId: TaskId, meta: OperationMeta): Promise<Result<Task>> {
    try {
      return ok(Object.freeze(await graph.get(taskId)), meta)
    } catch (error) {
      const refusal = refusalShape(error)
      if (refusal !== undefined) return fail(refusal, meta)
      throw error
    }
  }

  /** Move the task, mapping a typed graph refusal and rethrowing anything else. */
  async function transition(
    taskId: TaskId,
    to: Task['state'],
    expectedRevision: Revision,
    meta: OperationMeta,
  ): Promise<Result<Task>> {
    try {
      assertLeadership(meta)
      const task = await graph.transition({ id: taskId, to, expectedRevision, meta })
      return ok(Object.freeze(task), meta)
    } catch (error) {
      const refusal = refusalShape(error)
      if (refusal !== undefined) return fail(refusal, meta)
      throw error
    }
  }

  /** Rebuild the frozen outcome of a ledger row. */
  function toOutcome(
    record: IntegrationOperationRecord,
    approval: IntegrationApproval | null = null,
    workAcceptance?: WorkAcceptanceState,
  ): IntegrationOutcome {
    const escalationState =
      record.attentionReason === null || record.attentionMarker === null
        ? null
        : Object.freeze({
            reason: record.attentionReason as NeedsAttentionReason,
            marker: record.attentionMarker,
            decisionMarker: record.decisionMarker ?? '',
          })
    return Object.freeze({
      operationId: record.operationId,
      taskId: record.taskId,
      attemptId: record.attemptId,
      workspaceId: record.workspaceId,
      state: record.state,
      strategy: record.strategy,
      baseSha: record.baseSha,
      approvedHeadSha: record.approvedHeadSha,
      approvedDiffHash: record.approvedDiffHash,
      landedHeadSha: record.landedHeadSha,
      commitSha: record.commitSha,
      graphRevision: record.graphRevision,
      gates: parseGates(record.gates) ?? Object.freeze([]),
      escalation: escalationState,
      approval,
      ...(workAcceptance === undefined ? {} : { acceptance: workAcceptance }),
      at: record.updatedAt,
    })
  }

  /**
   * Replay a settled operation, or `undefined` when the operation still owes work.
   *
   * The state decides, not the refusal column: a `done` operation whose earlier
   * graph call failed still settled successfully, and the refusal recorded at the
   * time is a diagnostic an operator reads rather than the outcome a retry gets.
   * Only `needs-attention` is a refusal the caller must see again.
   */
  function replay(record: IntegrationOperationRecord, meta: OperationMeta): Result<IntegrationOutcome> | undefined {
    if (!isIntegrationTerminal(record.state)) return undefined
    if (record.state === 'needs-attention') {
      const refusal = parseRefusal(record.refusal)
      if (refusal !== undefined) return fail(refusal, meta)
    }
    return ok(toOutcome(record), meta)
  }

  /**
   * Narrow a ledger row to its Git binding, refusing a corrupt Git-path row.
   *
   * The table's Git-binding columns are nullable for the non-Git plans, so the Git
   * code path cannot assume them: a row that records a Git landing strategy but
   * lost its base/head/diff is a corrupt ledger row, and refusing it as a conflict
   * is the only honest answer — reading `null` as a SHA would be worse.
   */
  function requireGitBound(record: IntegrationOperationRecord): GitBoundIntegrationOperationRecord {
    const bound = gitBoundIntegrationOperation(record)
    if (bound === undefined) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the integration "${record.operationId}" records the Git landing strategy "${record.strategy}" without a base/head/diff binding`,
        { details: { operationId: record.operationId, strategy: record.strategy } },
      )
    }
    return bound
  }

  /**
   * The typed refusal of an operation whose recorded plan and observed plan differ.
   *
   * Used where the exact work types are not both available (the ledger records the
   * strategy, not the work type): the refusal keeps the same
   * `CAPABILITY_UNSUPPORTED` / `work-type-plan-mismatch` vocabulary the launch and
   * resume revalidation use, so a caller branches on one reason for one situation.
   */
  function planRefusal<T = never>(
    record: IntegrationOperationRecord,
    observedIntegration: string,
    detail: string,
    meta: OperationMeta,
  ): Result<T> {
    return fail(
      new MyWorkError(
        'CAPABILITY_UNSUPPORTED',
        `dsh-mywork: ${detail}; refusing to integrate the attempt under a plan the task no longer declares`,
        {
          details: Object.freeze({
            reason: 'work-type-plan-mismatch',
            operationId: record.operationId,
            recordedIntegration: record.strategy,
            observedIntegration,
          }),
        },
      ),
      meta,
    )
  }

  /**
   * Re-read the approved review of one attempt and enforce the review-approved
   * invariant.
   *
   * A shared guard for the non-Git paths: the review must exist and be `approved`.
   * Unlike the Git path, no head/diff currency is re-derived — a non-Git attempt
   * has no checkout diff, and the durable evidence the reviewer approved is read
   * again by the publication and criteria steps.
   */
  async function requireApprovedReview(attemptId: AttemptId, meta: OperationMeta): Promise<Result<Review>> {
    const review = await records.reviewOf(attemptId, meta)
    if (!review.ok) return fail(review.error, meta)
    if (review.value === undefined || review.value.state !== 'approved') {
      return refuse(
        'review-not-approved',
        `attempt "${attemptId}" has no approved review (state: ${review.value?.state ?? 'none'})`,
        { reviewId: review.value?.id ?? null, state: review.value?.state ?? null },
        meta,
      )
    }
    return ok(review.value, meta)
  }

  /**
   * Read the task of a non-Git operation and resolve the plan it must run under.
   *
   * The same T09 guards the admission applies — an unreadable work-type marker and
   * a non-runnable execution plan are typed refusals, never a `code` fallback —
   * stated once for the resume/finalize paths, which do not re-run the admission.
   */
  async function planTaskOf(
    record: IntegrationOperationRecord,
    meta: OperationMeta,
  ): Promise<Result<{ readonly task: Task; readonly plan: WorkTypePlan }>> {
    const task = await readTask(record.taskId, meta)
    if (!task.ok) return fail(task.error, meta)
    if (task.value.workTypeProblem !== undefined) {
      return fail(
        new MyWorkError(
          'CAPABILITY_UNSUPPORTED',
          `dsh-mywork: task "${task.value.id}" carries an unreadable work type, so it cannot finish: ${task.value.workTypeProblem}`,
          {
            details: {
              taskId: task.value.id,
              workTypeProblem: task.value.workTypeProblem,
              reason: 'work-type-unreadable',
            },
          },
        ),
        meta,
      )
    }
    const unrunnable = workTypePlanRefusal(task.value.workType)
    if (unrunnable !== undefined) return fail(unrunnable, meta)
    return ok(Object.freeze({ task: task.value, plan: resolveWorkTypePlan(task.value.workType) }), meta)
  }

  /**
   * Ensure the approved non-Git result is durable and the ledger says `landed`.
   *
   * For `artifact-publish`/`manual-receipt` this is the idempotent publication:
   * the port publishes the deliverable through its operation id, so a retry (or a
   * crash between the publish transaction and the ledger write) re-publishes to
   * the same record instead of minting a second version. For `none` no publication
   * exists and the durable effect is the recorded approval itself. The ledger
   * transition is still a state-guarded write: a row that moved under this call is
   * a conflict, exactly as the Git landing's advance is.
   */
  async function ensurePublished(
    record: IntegrationOperationRecord,
    plan: WorkTypePlan,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOperationRecord>> {
    if (plan.integration !== 'none') {
      const kind = deliverableKindFor(plan.workType)
      if (kind === undefined || kind === 'diff') {
        return fail(
          new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the "${plan.integration}" plan of "${plan.workType}" names no publishable deliverable kind`, {
            details: Object.freeze({
              reason: 'deliverable-kind-unrepresentable',
              workType: plan.workType,
              integration: plan.integration,
              kind: kind ?? null,
            }),
          }),
          meta,
        )
      }
      const published = await publication.publishDeliverable(
        {
          operationId: record.operationId,
          taskId: record.taskId,
          attemptId: record.attemptId,
          workspaceId: record.workspaceId,
          kind,
        },
        meta,
      )
      if (!published.ok) {
        // The publication is the first durable effect of a non-Git integration and
        // the ledger row is still `landing`: record the refusal for an operator and
        // leave the row open, exactly as a failed Git landing does.
        noteRefusal(record, published.error, meta)
        return fail(published.error, meta)
      }
      // Full T09 (C-review F1, D-review F3): the publication **returned** by the
      // idempotent call is the fact this run stands behind — never a blind `ok` and
      // never `publicationOf(integrationOperationId)` (the port may answer the
      // operator's content-unique row). The record is therefore read and verified
      // against what this operation asked to publish: it must name this task and the
      // plan's deliverable kind, and carry a well-formed publication identity
      // (publish id, artifact id, lowercase SHA-256, version, owner actor). Its
      // `operationId` is deliberately *not* required to be this operation's id: a
      // content-idempotent reuse answers the first record, whose operation may be the
      // operator's publish. A record that fails this check is a typed refusal on the
      // open row — the integrator does not accept "some publication" as the approved
      // deliverable.
      const recordedPublication = published.value
      const problems: string[] = []
      if (recordedPublication.kind !== kind) problems.push(`kind:${String(recordedPublication.kind)}`)
      if (recordedPublication.taskId !== record.taskId) problems.push(`taskId:${String(recordedPublication.taskId)}`)
      if (typeof recordedPublication.publishId !== 'string' || recordedPublication.publishId === '') problems.push('publishId')
      if (typeof recordedPublication.operationId !== 'string' || recordedPublication.operationId === '') problems.push('operationId')
      if (typeof recordedPublication.artifactId !== 'string' || recordedPublication.artifactId === '') problems.push('artifactId')
      if (!isPublishContentHash(recordedPublication.hash)) problems.push('hash')
      if (!Number.isSafeInteger(recordedPublication.version) || recordedPublication.version < 1) problems.push('version')
      if (
        recordedPublication.actor === null
        || typeof recordedPublication.actor !== 'object'
        || recordedPublication.actor.kind !== 'owner'
        || typeof recordedPublication.actor.id !== 'string'
        || recordedPublication.actor.id === ''
      ) {
        problems.push('actor')
      }
      if (problems.length > 0) {
        const error = new MyWorkError(
          'CONTRACT_MISMATCH',
          `dsh-mywork: the publication returned for integration "${record.operationId}" is not the approved ${kind} deliverable of task "${record.taskId}": ${problems.join(', ')}`,
          {
            details: Object.freeze({
              reason: 'publication-unverified',
              operationId: record.operationId,
              taskId: record.taskId,
              expectedKind: kind,
              problems: Object.freeze(problems),
            }),
          },
        )
        noteRefusal(record, error, meta)
        return fail(error, meta)
      }
    }
    let current = record
    if (current.state === 'landing') {
      const stored = write(meta, tx =>
        advanceIntegrationOperation(tx, current.operationId, 'landing', { state: 'landed', at: now() }),
      )
      if (!stored) {
        throw new ExecutionError(
          'conflict',
          `dsh-mywork: the integration operation "${current.operationId}" moved while recording its publication`,
          { details: { operationId: current.operationId } },
        )
      }
      const next = readRow(current.operationId)
      if (next === undefined) {
        throw new ExecutionError('not-found', `dsh-mywork: the integration operation "${current.operationId}" disappeared`, {
          details: { operationId: current.operationId },
        })
      }
      current = next
    } else if (current.state !== 'landed') {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the non-Git integration "${current.operationId}" is "${current.state}", not "landing" or "landed"`,
        { details: { operationId: current.operationId, state: current.state } },
      )
    }
    return ok(current, meta)
  }

  /**
   * Ask for the plan's separate human acceptance, idempotently.
   *
   * `code`'s acceptance is the integration approval and no request is made. Every
   * non-Git plan in this build is `always`: the port files exactly one question per
   * attempt (deterministic id), so a retried finalize re-reads the same decision
   * instead of filling a person's inbox twice.
   */
  async function ensureAcceptance(
    record: IntegrationOperationRecord,
    plan: WorkTypePlan,
    meta: OperationMeta,
  ): Promise<Result<WorkAcceptanceState | undefined>> {
    if (plan.acceptance !== 'always') return ok(undefined, meta)
    const requested = await acceptance.request(record.taskId, record.attemptId, plan.workType, meta)
    if (!requested.ok) return fail(requested.error, meta)
    return requested
  }

  /** Read the attempt, its review, and the task; refuse unless the approval is current. */
  async function admit(
    command: IntegrationCommand,
    meta: OperationMeta,
  ): Promise<Result<IntegrationSubject>> {
    const subject = await records.read(command.attemptId, meta)
    if (!subject.ok) return fail(subject.error, meta)
    const review = await records.reviewOf(command.attemptId, meta)
    if (!review.ok) return fail(review.error, meta)
    const task = await readTask(subject.value.taskId, meta)
    if (!task.ok) return fail(task.error, meta)

    // T09 (plan 26 §B5) + full T09 (plan 28 §A5/D1): the work type chooses the
    // integration plan **before** anything is read from Git or written into the
    // ledger, and every declared plan (all six) is runnable in this deployment. The
    // plan-aware refusal below therefore refuses only an unreadable value or a plan
    // whose execution this build does not declare — never a declared non-Git type
    // merely because it is non-Git. Absent (`undefined`, SQLite `NULL`, `''`) means
    // `code` (documented back-compat); the dispatch below then picks the recorded
    // plan's integration strategy. A task whose work-type marker is unreadable (T09
    // review F2) is refused here, and never falls back to `code`.
    if (task.value.workTypeProblem !== undefined) {
      return fail(
        new MyWorkError(
          'CAPABILITY_UNSUPPORTED',
          `dsh-mywork: task "${task.value.id}" carries an unreadable work type, so no integration is admitted for it: ${task.value.workTypeProblem}`,
          {
            details: {
              taskId: task.value.id,
              workTypeProblem: task.value.workTypeProblem,
              reason: 'work-type-unreadable',
            },
          },
        ),
        meta,
      )
    }
    const unrunnable = workTypePlanRefusal(task.value.workType)
    if (unrunnable !== undefined) return fail(unrunnable, meta)

    // Full T09 (plan 28 §D1): the durable plan recorded on the attempt decides how
    // its approved result is integrated, and the task graph's current plan must
    // still be that same plan. A disagreement is the typed capability refusal the
    // launch/resume revalidation already answers with — never a silent dispatch
    // under whichever of the two values happens to be read last.
    const planMismatch = workTypePlanMismatch(
      subject.value.workType,
      undefined,
      task.value.workType,
      task.value.workTypeProblem,
    )
    if (planMismatch !== undefined) return fail(planMismatch, meta)

    if (task.value.state !== 'approved') {
      return refuse(
        'task-not-approved',
        `task "${task.value.id}" is "${task.value.state}", not "approved"`,
        { taskId: task.value.id, state: task.value.state },
        meta,
      )
    }
    const revision = assertRevision(command.expectedRevision, task.value.revision, meta)
    if (!revision.ok) return fail(revision.error, meta)

    if (review.value === undefined || review.value.state !== 'approved') {
      return refuse(
        'review-not-approved',
        `attempt "${command.attemptId}" has no approved review (state: ${review.value?.state ?? 'none'})`,
        { reviewId: review.value?.id ?? null, state: review.value?.state ?? null },
        meta,
      )
    }

    // The review-approved invariant is the one guard every plan keeps: an approved
    // review of this attempt is required, whatever the integration strategy. The
    // Git branch additionally proves that the review still describes the artifact
    // in front of the integrator (guards 6–10 of the accepted code path, unchanged
    // and in the same order); the non-Git branches skip those reads **because
    // there is no checkout or diff to re-derive**, never because the review
    // requirement is relaxed. See {@link PublicationIntegrationSubject} for the
    // honest replacement: the review names this attempt on this task revision, the
    // durable evidence it approved is read again by the publication and criteria
    // steps, and a non-Git operation never reaches the code path's Git effect.
    if (subject.value.integration === 'git-merge') {
      // The recorded artifact of the attempt must be the one the reviewer approved.
      const recorded: ReviewedArtifact = Object.freeze({
        headSha: subject.value.headSha,
        diffHash: subject.value.diffHash,
      })
      if (!isReviewApprovalCurrent(review.value, recorded)) {
        return refuse(
          'stale-approval',
          `review "${review.value.id}" does not approve the artifact of attempt "${command.attemptId}"`,
          { reviewId: review.value.id, reviewed: review.value.artifact ?? null, current: recorded },
          meta,
        )
      }

      // The repository must still show that artifact, and the target must not have moved.
      const clean = await git.isClean(subject.value.targetPath, meta)
      if (!clean.ok) return fail(clean.error, meta)
      if (!clean.value) {
        return refuse('target-dirty', `the target checkout "${subject.value.targetPath}" has uncommitted changes`, {
          targetPath: subject.value.targetPath,
        }, meta)
      }
      const targetHead = await git.resolveHead(subject.value.targetPath, meta)
      if (!targetHead.ok) return fail(targetHead.error, meta)
      if (targetHead.value !== subject.value.targetHeadSha) {
        return refuse(
          'stale-base',
          `the target branch is at "${targetHead.value}" while the integration was decided on "${subject.value.targetHeadSha}"`,
          { targetHead: targetHead.value, observedTargetHead: subject.value.targetHeadSha, baseSha: subject.value.baseSha },
          meta,
        )
      }
      const attemptHead = await git.resolveHead(subject.value.attemptPath, meta)
      if (!attemptHead.ok) return fail(attemptHead.error, meta)
      if (attemptHead.value !== subject.value.headSha) {
        return refuse(
          'stale-approval',
          `attempt "${command.attemptId}" moved from "${subject.value.headSha}" to "${attemptHead.value}" after the approval`,
          { reviewed: subject.value.headSha, current: attemptHead.value },
          meta,
        )
      }
      const diffNow = await git.diffHash(subject.value.attemptPath, subject.value.baseSha, attemptHead.value, meta)
      if (!diffNow.ok) return fail(diffNow.error, meta)
      if (diffNow.value !== recorded.diffHash || diffNow.value !== review.value.artifact?.diffHash) {
        return refuse(
          'stale-approval',
          `the diff of attempt "${command.attemptId}" is "${diffNow.value}", not the approved "${String(review.value.artifact?.diffHash)}"`,
          { reviewed: review.value.artifact?.diffHash ?? null, current: diffNow.value },
          meta,
        )
      }
    }
    return ok(subject.value, meta)
  }

  /**
   * File the operation's human approval once, then read where it stands.
   *
   * The request is filed on the first pass and its decision id is recorded on the
   * operation row under the row's own state guard, so a crash between filing and
   * recording replays the request (the port is idempotent per operation) instead
   * of filing a second decision. Once the marker is recorded, a retry only reads;
   * a pending decision therefore costs nothing and changes nothing.
   */
  async function ensureApproval(
    record: IntegrationOperationRecord,
    meta: OperationMeta,
  ): Promise<Result<IntegrationApproval>> {
    let current = record
    if (current.decisionMarker === null) {
      assertLeadership(meta)
      const requested = await approval.request(current, meta)
      if (!requested.ok) return fail(requested.error, meta)
      const stored = write(meta, tx =>
        advanceIntegrationOperation(tx, current.operationId, current.state, {
          decisionMarker: requested.value,
          at: now(),
        }),
      )
      const next = readRow(current.operationId)
      if (next === undefined) {
        throw new ExecutionError(
          'not-found',
          `dsh-mywork: the integration operation "${current.operationId}" disappeared`,
          { details: { operationId: current.operationId } },
        )
      }
      current = next
      if (!stored && current.decisionMarker === null) {
        throw new ExecutionError(
          'conflict',
          `dsh-mywork: the integration operation "${current.operationId}" moved while recording its approval request`,
          { details: { operationId: current.operationId } },
        )
      }
    }
    return approval.read(current, meta)
  }

  /**
   * Re-read the approved substrate after the human answered.
   *
   * The decision is bound to the artifact the reviewer approved, and the gate may
   * be answered hours later: the review may have been withdrawn and the attempt
   * may have moved. Landing is therefore admitted only while the recorded head,
   * the recorded diff, and the approved review still describe the same artifact.
   * Nothing is written — no commit, no graph move — so a refusal leaves the world
   * exactly as it was.
   */
  async function revalidateApprovedSubstrate(
    record: GitBoundIntegrationOperationRecord,
    subject: GitIntegrationSubject,
    meta: OperationMeta,
  ): Promise<Result<GitIntegrationSubject>> {
    const review = await records.reviewOf(record.attemptId, meta)
    if (!review.ok) return fail(review.error, meta)
    if (review.value === undefined || review.value.state !== 'approved') {
      return refuse(
        'review-not-approved',
        `attempt "${record.attemptId}" has no approved review (state: ${review.value?.state ?? 'none'})`,
        { reviewId: review.value?.id ?? null, state: review.value?.state ?? null },
        meta,
      )
    }
    const approved: ReviewedArtifact = Object.freeze({
      headSha: record.approvedHeadSha,
      diffHash: record.approvedDiffHash,
    })
    if (!isReviewApprovalCurrent(review.value, approved)) {
      return refuse(
        'stale-approval',
        `review "${review.value.id}" no longer approves the artifact of attempt "${record.attemptId}"`,
        { reviewId: review.value.id, reviewed: review.value.artifact ?? null, current: approved },
        meta,
      )
    }
    const attemptHead = await git.resolveHead(subject.attemptPath, meta)
    if (!attemptHead.ok) return fail(attemptHead.error, meta)
    if (attemptHead.value !== record.approvedHeadSha) {
      return refuse(
        'stale-approval',
        `attempt "${record.attemptId}" moved from "${record.approvedHeadSha}" to "${attemptHead.value}" while the approval was pending`,
        { reviewed: record.approvedHeadSha, current: attemptHead.value },
        meta,
      )
    }
    const diffNow = await git.diffHash(subject.attemptPath, record.baseSha, attemptHead.value, meta)
    if (!diffNow.ok) return fail(diffNow.error, meta)
    if (diffNow.value !== record.approvedDiffHash) {
      return refuse(
        'stale-approval',
        `the diff of attempt "${record.attemptId}" is "${diffNow.value}", not the approved "${record.approvedDiffHash}"`,
        { reviewed: record.approvedDiffHash, current: diffNow.value },
        meta,
      )
    }
    return ok(subject, meta)
  }

  /** Ensure the graph holds the task in `integrating`; report the revision it observed. */
  async function ensureIntegrating(
    record: IntegrationOperationRecord,
    meta: OperationMeta,
  ): Promise<Result<Revision>> {
    const task = await readTask(record.taskId, meta)
    if (!task.ok) return fail(task.error, meta)
    if (task.value.state === 'integrating') return ok(task.value.revision, meta)
    if (task.value.state === 'done') return ok(task.value.revision, meta)
    if (task.value.state !== 'approved') {
      return refuse(
        'task-not-approved',
        `task "${task.value.id}" is "${task.value.state}", not "approved"`,
        { taskId: task.value.id, state: task.value.state },
        meta,
      )
    }
    const moved = await transition(record.taskId, 'integrating', task.value.revision, meta)
    if (!moved.ok) return fail(moved.error, meta)
    return ok(moved.value.revision, meta)
  }

  /**
   * Land the approved revision and create the integration commit.
   *
   * The subject is the caller's; on a resumed landing it comes from the retry,
   * which is harmless because the link the acceptance criterion names is the
   * trailer, and the trailer is derived from the task id and never varies.
   */
  async function land(
    record: GitBoundIntegrationOperationRecord,
    subject: GitIntegrationSubject,
    meta: OperationMeta,
    summary?: string,
  ): Promise<Result<IntegrationOperationRecord>> {
    const before = await git.resolveHead(subject.targetPath, meta)
    if (!before.ok) return fail(before.error, meta)
    assertLeadership(meta)
    const landed = await git.land({ cwd: subject.targetPath, revision: record.approvedHeadSha, strategy: record.strategy }, meta)
    if (!landed.ok) {
      noteRefusal(record, landed.error, meta)
      return fail(landed.error, meta)
    }
    if (landed.value.conflicted) {
      return conflict(record, subject, landed.value.conflictedPaths, meta)
    }

    // The trailer belongs to a commit this layer writes, so the link does not
    // depend on a git hook being installed (the card's acceptance criterion).
    // Whether the port left the bring-in staged or committed it itself, the
    // commit below is the one whose body a reader will find the trailer in.
    assertLeadership(meta)
    const committed = await git.commit(
      { cwd: subject.targetPath, message: integrationCommitMessage(record.taskId, summary) },
      meta,
    )
    if (!committed.ok) {
      if (committed.error.code === 'LEASE_LOST') throw committed.error
      assertLeadership(meta)
      const aborted = await git.abortLanding(subject.targetPath, meta)
      noteRefusal(record, committed.error, meta)
      if (!aborted.ok) return fail(aborted.error, meta)
      return fail(committed.error, meta)
    }
    const landedHead = await git.resolveHead(subject.targetPath, meta)
    if (!landedHead.ok) return fail(landedHead.error, meta)
    if (landedHead.value === before.value) {
      // Nothing was committed, so the trailer was not written either: the port's
      // `land` must leave the bring-in staged, or its `commit` must be able to
      // create the integration commit. Refusing here keeps the link from being
      // silently absent, which is the one thing this step exists to prevent.
      return refuse(
        'landing-not-staged',
        `the integration commit of "${subject.targetPath}" did not move the head from "${before.value}"`,
        { before: before.value, commitSha: committed.value },
        meta,
      )
    }
    const landedDiff = await git.diffHash(subject.targetPath, record.baseSha, landedHead.value, meta)
    if (!landedDiff.ok) return fail(landedDiff.error, meta)
    if (landedDiff.value !== record.approvedDiffHash) {
      // The branch now carries a commit that is not the approved patch — the merge
      // combined work the reviewer never saw. That is a decision for a human, never
      // something to continue past.
      return mismatch(record, subject, landedHead.value, landedDiff.value, meta)
    }
    const stored = write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        state: 'landed',
        landedHeadSha: landedHead.value,
        commitSha: committed.value,
        at: now(),
      }),
    )
    if (!stored) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the integration operation "${record.operationId}" moved while recording its landing`,
        { details: { operationId: record.operationId } },
      )
    }
    const next = readRow(record.operationId)
    if (next === undefined) {
      throw new ExecutionError('not-found', `dsh-mywork: the integration operation "${record.operationId}" disappeared`, {
        details: { operationId: record.operationId },
      })
    }
    return ok(next, meta)
  }

  /** Abort a conflicted landing, ask a human, and settle the operation. */
  async function conflict(
    record: IntegrationOperationRecord,
    subject: GitIntegrationSubject,
    conflictedPaths: readonly string[],
    meta: OperationMeta,
  ): Promise<Result<IntegrationOperationRecord>> {
    assertLeadership(meta)
    const aborted = await git.abortLanding(subject.targetPath, meta)
    if (!aborted.ok) return fail(aborted.error, meta)
    const clean = await git.isClean(subject.targetPath, meta)
    if (!clean.ok) return fail(clean.error, meta)
    const detail = `the landing of attempt "${record.attemptId}" conflicts in ${conflictedPaths.length === 0 ? 'the target checkout' : conflictedPaths.join(', ')}`
    return settleWithHuman(record, 'merge-conflict', detail, {
      conflictedPaths: [...conflictedPaths],
      targetClean: clean.value,
    }, meta)
  }

  /** Escalate a landed head that does not carry the approved patch. */
  async function mismatch(
    record: GitBoundIntegrationOperationRecord,
    subject: GitIntegrationSubject,
    landedHead: string,
    landedDiff: string,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOperationRecord>> {
    const detail = `the landed head "${landedHead}" carries diff "${landedDiff}", not the approved "${record.approvedDiffHash}"`
    return settleWithHuman(record, 'landed-content-mismatch', detail, {
      landedHeadSha: landedHead,
      landedDiffHash: landedDiff,
      approvedDiffHash: record.approvedDiffHash,
      targetPath: subject.targetPath,
    }, meta)
  }

  /**
   * Record `needs-attention`, file the human decision, and settle the operation.
   *
   * The order matters: the board row and the decision request are written even
   * when the graph move fails, because losing the escalation would be worse than
   * a task left in `integrating` — the human record is what makes the divergence
   * recoverable, and the refusal carries the graph failure as a detail.
   */
  async function settleWithHuman(
    record: IntegrationOperationRecord,
    reason: IntegrationRefusalReason,
    detail: string,
    details: Readonly<Record<string, unknown>>,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOperationRecord>> {
    const attentionReason: NeedsAttentionReason = 'reconciliation-divergence'
    const observed = await ensureIntegrating(record, meta)
    const moved = observed.ok
      ? await transition(record.taskId, 'needs-attention', observed.value, meta)
      : observed
    if (!moved.ok && moved.error.code === 'LEASE_LOST') return fail(moved.error, meta)
    assertLeadership(meta)
    const raised = await escalation.raise(
      { taskId: record.taskId, attemptId: record.attemptId, reason: attentionReason, detail, at: now() },
      meta,
    )
    let decisionMarker: string | undefined
    let escalationFailure: string | undefined
    if (!raised.ok) {
      if (raised.error.code === 'LEASE_LOST') return fail(raised.error, meta)
      escalationFailure = raised.error.code
    } else {
      assertLeadership(meta)
      const decision = await escalation.requestDecision(
        {
          taskId: record.taskId,
          attemptId: record.attemptId,
          reason: attentionReason,
          question: `task "${record.taskId}" cannot be integrated automatically: ${detail}`,
          options: INTEGRATION_DECISION_OPTIONS,
          requestedAt: now(),
        },
        meta,
      )
      if (!decision.ok && decision.error.code === 'LEASE_LOST') return fail(decision.error, meta)
      if (decision.ok) decisionMarker = decision.value
      else escalationFailure = decision.error.code
    }
    const error = new MyWorkError(INTEGRATION_REFUSAL_CODES[reason], `dsh-mywork: ${detail}`, {
      details: Object.freeze({
        reason,
        ...details,
        taskMoved: moved.ok,
        ...(moved.ok ? {} : { taskMoveFailure: moved.error.code }),
        ...(escalationFailure === undefined ? {} : { escalationFailure }),
      }),
    })
    write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        state: 'needs-attention',
        refusal: serializeRefusal(error),
        attentionReason,
        ...(raised.ok ? { attentionMarker: raised.value } : {}),
        ...(decisionMarker === undefined ? {} : { decisionMarker }),
        at: now(),
      }),
    )
    return fail(error, meta)
  }

  /**
   * Settle an operation whose human approval closed without an answer of `approve`.
   *
   * The graph moves to `needs-attention`, the escalation is raised, and the
   * operation row is settled with the refusal that names the closed decision.
   * Unlike {@link settleWithHuman} no new decision is requested: the decision
   * already exists and is terminal, so asking again would reopen the gate the
   * human (or the deadline) closed. Expiry carries the catalogue's existing
   * `human-gate-deadline-exceeded` reason (ADR-034 §7); a rejection or
   * cancellation has no dedicated catalogue member and is carried by the
   * integrator's existing escalation reason.
   */
  async function settleApproval(
    record: IntegrationOperationRecord,
    closed: IntegrationApproval,
    reason: IntegrationRefusalReason,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    const attentionReason: NeedsAttentionReason =
      reason === 'approval-expired' ? 'human-gate-deadline-exceeded' : 'reconciliation-divergence'
    const detail = reason === 'approval-expired'
      ? `the human approval "${closed.decisionId}" of integration "${record.operationId}" expired before it was answered`
      : `the human approval "${closed.decisionId}" of integration "${record.operationId}" was ${closed.state}`
    const observed = await ensureIntegrating(record, meta)
    const moved = observed.ok
      ? await transition(record.taskId, 'needs-attention', observed.value, meta)
      : observed
    if (!moved.ok && moved.error.code === 'LEASE_LOST') return fail(moved.error, meta)
    assertLeadership(meta)
    const raised = await escalation.raise(
      { taskId: record.taskId, attemptId: record.attemptId, reason: attentionReason, detail, at: now() },
      meta,
    )
    if (!raised.ok && raised.error.code === 'LEASE_LOST') return fail(raised.error, meta)
    let escalationFailure: string | undefined
    if (!raised.ok) escalationFailure = raised.error.code
    const error = new MyWorkError(INTEGRATION_REFUSAL_CODES[reason], `dsh-mywork: ${detail}`, {
      details: Object.freeze({
        reason,
        approvalState: closed.state,
        decisionId: closed.decisionId,
        taskMoved: moved.ok,
        ...(moved.ok ? {} : { taskMoveFailure: moved.error.code }),
        ...(escalationFailure === undefined ? {} : { escalationFailure }),
      }),
    })
    write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        state: 'needs-attention',
        refusal: serializeRefusal(error),
        attentionReason,
        ...(raised.ok ? { attentionMarker: raised.value } : {}),
        decisionMarker: closed.decisionId,
        at: now(),
      }),
    )
    return fail(error, meta)
  }

  /**
   * Settle an operation whose answered approval no longer covers the artifact.
   *
   * The decision was answered `approve`, so the integrator will never file it
   * again and no human is waiting on it: if the attempt, its diff, or the
   * configuration moved after the answer, a bare `STALE_APPROVAL` on every pass
   * would leave the task `approved` forever with no durable trace of why. The
   * operation is therefore settled exactly like a closed gate — task
   * `needs-attention`, an attention row naming the decision and the movement, and
   * the refusal recorded on the row — so the refusal replays from the ledger
   * instead of re-running the settlement.
   *
   * A transient refusal of the approval port (`ADAPTER_UNAVAILABLE`, …) is *not*
   * this case: it is returned as a bare failure and the next pass retries.
   */
  async function settleStaleApproval(
    record: IntegrationOperationRecord,
    error: MyWorkErrorShape,
    decisionId: string | null,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    const attentionReason: NeedsAttentionReason = 'reconciliation-divergence'
    // The row's marker is authoritative, but a port that names the decision in its
    // own refusal is a second source: use it rather than recording a nameless
    // settlement when the caller could not read the marker.
    const fromPort = error.details['decisionId']
    const resolvedId = decisionId ?? (typeof fromPort === 'string' && fromPort !== '' ? fromPort : null)
    const named = resolvedId === null ? 'the human approval' : `the human approval "${resolvedId}"`
    const detail = `${named} of integration "${record.operationId}" no longer covers the approved artifact: ${error.message}`
    const observed = await ensureIntegrating(record, meta)
    const moved = observed.ok
      ? await transition(record.taskId, 'needs-attention', observed.value, meta)
      : observed
    if (!moved.ok && moved.error.code === 'LEASE_LOST') return fail(moved.error, meta)
    assertLeadership(meta)
    const raised = await escalation.raise(
      { taskId: record.taskId, attemptId: record.attemptId, reason: attentionReason, detail, at: now() },
      meta,
    )
    if (!raised.ok && raised.error.code === 'LEASE_LOST') return fail(raised.error, meta)
    let escalationFailure: string | undefined
    if (!raised.ok) escalationFailure = raised.error.code
    const refusal = new MyWorkError(error.code, error.message, {
      details: Object.freeze({
        reason: 'stale-approval',
        ...error.details,
        decisionId: resolvedId,
        taskMoved: moved.ok,
        ...(moved.ok ? {} : { taskMoveFailure: moved.error.code }),
        ...(escalationFailure === undefined ? {} : { escalationFailure }),
      }),
    })
    write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        state: 'needs-attention',
        refusal: serializeRefusal(refusal),
        attentionReason,
        ...(raised.ok ? { attentionMarker: raised.value } : {}),
        ...(resolvedId === null ? {} : { decisionMarker: resolvedId }),
        at: now(),
      }),
    )
    return fail(refusal, meta)
  }

  /** Run the workspace's gates against the integrated head. */
  async function runGates(
    record: GitBoundIntegrationOperationRecord,
    subject: GitIntegrationSubject,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOperationRecord>> {
    if (record.landedHeadSha === null) {
      return refuse('integration-not-landed', `integration "${record.operationId}" has no landed head`, {
        operationId: record.operationId,
      }, meta)
    }
    if (gatesAllPass(parseGates(record.gates))) return ok(record, meta)

    assertLeadership(meta)
    const run = await gates.run({ workspaceId: record.workspaceId, cwd: subject.targetPath, strict: true }, meta)
    if (!run.ok) {
      noteRefusal(record, run.error, meta)
      return fail(run.error, meta)
    }
    const headSha = record.landedHeadSha
    const foreign = run.value.results.filter(result => result.headSha !== headSha)
    if (run.value.headSha !== headSha || foreign.length > 0) {
      const detail = `the gate run reports head "${run.value.headSha}" while the integrated head is "${headSha}"`
      return settleWithHuman(record, 'gate-head-moved', detail, {
        gateHeadSha: run.value.headSha,
        landedHeadSha: headSha,
        foreignGates: foreign.map(result => result.id),
      }, meta)
    }
    const serialized = JSON.stringify(run.value.results)
    const passing = run.value.refusal === undefined && gatesAllPass(run.value.results)
    const stored = write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        state: passing ? record.state : 'gated',
        gates: serialized,
        at: now(),
      }),
    )
    if (!stored) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the integration operation "${record.operationId}" moved while recording its gate run`,
        { details: { operationId: record.operationId } },
      )
    }
    if (!passing) {
      const failed = run.value.results.filter(result => result.verdict !== 'pass').map(result => `${result.id}:${result.verdict}`)
      const error = new MyWorkError(INTEGRATION_REFUSAL_CODES['gate-not-passed'], 'dsh-mywork: the integrated head is not green', {
        details: Object.freeze({
          reason: 'gate-not-passed',
          headSha,
          refusal: run.value.refusal ?? null,
          failed,
        }),
      })
      noteRefusal({ ...record, state: 'gated' }, error, meta)
      return fail(error, meta)
    }
    const next = readRow(record.operationId)
    if (next === undefined) {
      throw new ExecutionError('not-found', `dsh-mywork: the integration operation "${record.operationId}" disappeared`, {
        details: { operationId: record.operationId },
      })
    }
    return ok(next, meta)
  }

  /** Move the task to `done` once, guarded by the revision the caller observed. */
  async function finalizeRow(
    record: IntegrationOperationRecord,
    expectedRevision: Revision,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    const replayed = replay(record, meta)
    if (replayed !== undefined) return replayed
    // Full T09 (plan 28 §D1): one ledger, two completion paths. The recorded
    // strategy is the dispatch — a Git landing strategy takes the accepted path
    // unchanged; the three non-Git strategies take the publication path.
    if (isNonGitIntegrationStrategy(record.strategy)) {
      return finalizePublished(record, expectedRevision, meta)
    }
    return finalizeGit(requireGitBound(record), expectedRevision, meta)
  }

  /**
   * The accepted Git finalize: the eight pre-T09 checks, then the T09 criteria.
   *
   * The replay is the dispatcher's; everything below is the accepted code path,
   * unchanged except that the row is narrowed to its Git binding.
   */
  async function finalizeGit(
    record: GitBoundIntegrationOperationRecord,
    expectedRevision: Revision,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    if (record.landedHeadSha === null) {
      return refuse('integration-not-landed', `integration "${record.operationId}" has no landed head`, {
        operationId: record.operationId,
      }, meta)
    }
    // The last step is still gated: a landed operation may only become `done`
    // while its recorded human decision exists and says `approve`. A row without a
    // marker was landed by a build that had no gate (or by a composition that
    // skipped it), and completing it would launder that Git effect into `done`.
    if (record.decisionMarker === null) {
      return refuse(
        'approval-required',
        `integration "${record.operationId}" has no recorded human approval`,
        { operationId: record.operationId },
        meta,
      )
    }
    const approvalRead = await approval.read(record, meta)
    if (!approvalRead.ok) return fail(approvalRead.error, meta)
    if (approvalRead.value.state !== 'approved') {
      return refuse(
        'approval-required',
        `the human approval "${approvalRead.value.decisionId}" of integration "${record.operationId}" is "${approvalRead.value.state}", not "approved"`,
        {
          operationId: record.operationId,
          decisionId: approvalRead.value.decisionId,
          approvalState: approvalRead.value.state,
        },
        meta,
      )
    }
    const review = await records.reviewOf(record.attemptId, meta)
    if (!review.ok) return fail(review.error, meta)
    if (review.value === undefined || review.value.state !== 'approved') {
      return refuse(
        'review-not-approved',
        `attempt "${record.attemptId}" has no approved review (state: ${review.value?.state ?? 'none'})`,
        { reviewId: review.value?.id ?? null, state: review.value?.state ?? null },
        meta,
      )
    }
    const approved: ReviewedArtifact = Object.freeze({
      headSha: record.approvedHeadSha,
      diffHash: record.approvedDiffHash,
    })
    if (!isReviewApprovalCurrent(review.value, approved)) {
      return refuse(
        'stale-approval',
        `review "${review.value.id}" no longer approves the artifact of attempt "${record.attemptId}"`,
        { reviewId: review.value.id, reviewed: review.value.artifact ?? null, current: approved },
        meta,
      )
    }
    if (!gatesAllPass(parseGates(record.gates))) {
      return refuse('gate-not-passed', `integration "${record.operationId}" has no green gate run for "${record.landedHeadSha}"`, {
        operationId: record.operationId,
        landedHeadSha: record.landedHeadSha,
      }, meta)
    }
    const live = await records.liveAttempts(record.taskId, meta)
    if (!live.ok) return fail(live.error, meta)
    if (live.value.length > 0) {
      return refuse('live-attempt', `task "${record.taskId}" still has a live attempt`, {
        taskId: record.taskId,
        attempts: [...live.value],
      }, meta)
    }
    const open = await records.openReviews(record.taskId, meta)
    if (!open.ok) return fail(open.error, meta)
    if (open.value.length > 0) {
      return refuse('open-review', `task "${record.taskId}" still has an open review`, {
        taskId: record.taskId,
        reviews: [...open.value],
      }, meta)
    }

    // T09 (ADR028; plan 26 §B4): the last gate. Everything above answers "may this
    // approved artifact land and close"; this answers "does this *work type*
    // finish on the evidence the deployment holds". The work type is the task
    // graph's own (absent means `code`, the documented back-compat), a declared but
    // non-runnable type is refused with its own capability refusal, and the
    // criteria are evaluated by the pure core function over the facts the port
    // proves — present artifact kinds and the human-acceptance state. The refusal
    // happens **before** the transition: it moves no task, bumps no revision, and
    // writes no ledger row, so the task stays `integrating` for a retry or a human.
    const finishTask = await readTask(record.taskId, meta)
    if (!finishTask.ok) return fail(finishTask.error, meta)
    // An unreadable work-type marker (T09 review F2) is the same typed refusal as
    // an unreadable metadata key on the admission path, never a `code` fallback.
    if (finishTask.value.workTypeProblem !== undefined) {
      return fail(
        new MyWorkError(
          'CAPABILITY_UNSUPPORTED',
          `dsh-mywork: task "${finishTask.value.id}" carries an unreadable work type, so it cannot finish: ${finishTask.value.workTypeProblem}`,
          {
            details: {
              taskId: finishTask.value.id,
              workTypeProblem: finishTask.value.workTypeProblem,
              reason: 'work-type-unreadable',
            },
          },
        ),
        meta,
      )
    }
    const unrunnable = workTypePlanRefusal(finishTask.value.workType)
    if (unrunnable !== undefined) return fail(unrunnable, meta)
    // Full T09 (plan 28 §D1): the recorded strategy is the dispatch, so a Git-bound
    // operation may only finish a task whose plan still integrates through the Git
    // merge. A task that now declares a publication plan under a Git-shape ledger
    // row is the plan-mismatch refusal — never a `done` carrying a plan nobody ran.
    const finishPlan = resolveWorkTypePlan(finishTask.value.workType)
    if (finishPlan.integration !== 'git-merge') {
      return planRefusal(
        record,
        finishPlan.integration,
        `integration "${record.operationId}" records a Git landing strategy while the task's plan integrates through "${finishPlan.integration}"`,
        meta,
      )
    }
    const finishFacts = await finishCriteria.factsFor(record.taskId, record.attemptId, meta)
    if (!finishFacts.ok) return fail(finishFacts.error, meta)
    const finishVerdict = evaluateFinishCriteria(finishTask.value.workType, finishFacts.value, meta)
    if (!finishVerdict.ok) return fail(finishVerdict.error, meta)

    const moved = await transition(record.taskId, 'done', expectedRevision, meta)
    if (!moved.ok) {
      noteRefusal(record, moved.error, meta)
      return fail(moved.error, meta)
    }
    const stored = write(meta, tx =>
      advanceIntegrationOperation(tx, record.operationId, record.state, {
        state: 'done',
        graphRevision: moved.value.revision,
        at: now(),
      }),
    )
    if (!stored) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the integration operation "${record.operationId}" moved while recording its completion`,
        { details: { operationId: record.operationId } },
      )
    }
    const next = readRow(record.operationId)
    if (next === undefined) {
      throw new ExecutionError('not-found', `dsh-mywork: the integration operation "${record.operationId}" disappeared`, {
        details: { operationId: record.operationId },
      })
    }
    return ok(toOutcome(next), meta)
  }

  /**
   * Finish an operation that already exists: read the human gate, resume the
   * landing, the gates, and the move.
   *
   * The order is the whole contract: replay a settled operation first (a retry
   * never re-reads a gate it already consumed), then read the subject, then the
   * human approval. While the approval is pending the operation is *waiting*: the
   * outcome is successful, the ledger stays in `landing`, and neither the graph
   * nor the repository is touched. Only an `approved` decision proceeds — and it
   * must still describe the artifact the reviewer approved. A decision that was
   * answered but drifted away from the artifact is settled as
   * `needs-attention`, because the answer will never be re-filed and a bare
   * `STALE_APPROVAL` would leave the task `approved` with nobody looking.
   */
  async function resume(
    record: IntegrationOperationRecord,
    meta: OperationMeta,
    summary?: string,
  ): Promise<Result<IntegrationOutcome>> {
    const replayed = replay(record, meta)
    if (replayed !== undefined) return replayed
    // Full T09 (plan 28 §D1): the recorded strategy dispatches, so a crash or a
    // human wait resumes the path the operation was admitted on. The non-Git
    // branch reads no Git subject, files no release approval, and lands no commit.
    if (isNonGitIntegrationStrategy(record.strategy)) return resumePublished(record, meta)
    return resumeGit(requireGitBound(record), meta, summary)
  }

  /**
   * The accepted Git resume: subject read, release approval, landing, gates, done.
   *
   * Unchanged from the accepted code path except that it is entered through the
   * strategy dispatch above and the row arrives narrowed to its Git binding.
   */
  async function resumeGit(
    record: GitBoundIntegrationOperationRecord,
    meta: OperationMeta,
    summary?: string,
  ): Promise<Result<IntegrationOutcome>> {
    const subject = await records.read(record.attemptId, meta)
    if (!subject.ok) return fail(subject.error, meta)
    if (subject.value.integration !== 'git-merge') {
      return planRefusal(
        record,
        subject.value.integration,
        `integration "${record.operationId}" was admitted as a Git merge but the attempt's durable plan is "${subject.value.integration}"`,
        meta,
      )
    }

    const verdict = await ensureApproval(record, meta)
    if (!verdict.ok) {
      if (verdict.error.code === staleApprovalCode()) {
        // `ensureApproval` records the decision marker on the row it re-read; the
        // record this function was handed may predate that write (the first pass
        // is exactly the pass that files the request), so the settlement must name
        // the decision from the current row rather than from the stale copy.
        const current = readRow(record.operationId) ?? record
        return settleStaleApproval(current, verdict.error, current.decisionMarker, meta)
      }
      return fail(verdict.error, meta)
    }
    if (verdict.value.state === 'pending') {
      // Waiting is a successful, non-terminal outcome: the operation row stays in
      // `landing` and the task stays `approved`, so nothing a human has not
      // approved is visible as progress.
      return ok(Object.freeze({ ...toOutcome(record), approval: verdict.value }), meta)
    }
    if (verdict.value.state !== 'approved') {
      const reason: IntegrationRefusalReason =
        verdict.value.state === 'expired'
          ? 'approval-expired'
          : verdict.value.state === 'cancelled'
            ? 'approval-cancelled'
            : 'approval-rejected'
      return settleApproval(record, verdict.value, reason, meta)
    }

    const revalidated = await revalidateApprovedSubstrate(record, subject.value, meta)
    if (!revalidated.ok) {
      if (revalidated.error.code === staleApprovalCode()) {
        return settleStaleApproval(record, revalidated.error, verdict.value.decisionId, meta)
      }
      return fail(revalidated.error, meta)
    }

    const observed = await ensureIntegrating(record, meta)
    if (!observed.ok) return fail(observed.error, meta)

    // The graph may already carry `done` while the ledger still owes the last
    // write: the transition committed and the crash followed it. Finish the book
    // rather than integrate a second time.
    const task = await readTask(record.taskId, meta)
    if (!task.ok) return fail(task.error, meta)
    if (task.value.state === 'done' && record.landedHeadSha !== null) {
      write(meta, tx =>
        advanceIntegrationOperation(tx, record.operationId, record.state, {
          state: 'done',
          graphRevision: task.value.revision,
          at: now(),
        }),
      )
      const settled = readRow(record.operationId)
      if (settled !== undefined) {
        return ok(Object.freeze({ ...toOutcome(settled), approval: verdict.value }), meta)
      }
    }

    let current = record
    if (current.landedHeadSha === null) {
      const landed = await land(current, revalidated.value, meta, summary)
      if (!landed.ok) return fail(landed.error, meta)
      current = requireGitBound(landed.value)
    }
    const gated = await runGates(current, revalidated.value, meta)
    if (!gated.ok) return fail(gated.error, meta)
    const finalized = await finalizeRow(gated.value, observed.value, meta)
    if (!finalized.ok) return fail(finalized.error, meta)
    return ok(Object.freeze({ ...finalized.value, approval: verdict.value }), meta)
  }

  /**
   * The non-Git finalize: durable publication, answered acceptance, criteria.
   *
   * The Git checks are replaced one by one rather than tolerated (plan 28 §D1):
   *
   * - "did it land?" is "is the approved result published?" — the publication is
   *   ensured idempotently for `artifact-publish`/`manual-receipt` and is the
   *   recorded approval itself for `none`;
   * - the review must still be approved, but no head/diff currency is re-derived:
   *   a non-Git attempt has no checkout diff, and the durable evidence package the
   *   reviewer approved is read again by the publication and criteria steps;
   * - the release approval and the gate run do not exist on this path: the human
   *   gate is the work acceptance, asked here **after** the result is durable and
   *   **before** `done`; a pending acceptance is a successful non-terminal outcome
   *   (the ledger row stays open and the task stays `integrating`);
   * - the T09 criteria still run over the facts the finish-criteria port proves.
   *   An expired acceptance is refused by the same criterion (the existing
   *   `FINISH_CRITERIA_UNMET`); re-requesting an expired acceptance is a named
   *   remainder of plan 28 and deliberately not invented here.
   */
  async function finalizePublished(
    record: IntegrationOperationRecord,
    expectedRevision: Revision,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    const subject = await records.read(record.attemptId, meta)
    if (!subject.ok) return fail(subject.error, meta)
    if (subject.value.integration === 'git-merge') {
      return planRefusal(
        record,
        subject.value.integration,
        `integration "${record.operationId}" records the non-Git strategy "${record.strategy}" but the attempt's durable plan is the Git merge`,
        meta,
      )
    }
    const planTask = await planTaskOf(record, meta)
    if (!planTask.ok) return fail(planTask.error, meta)
    const { task, plan } = planTask.value
    const taskMismatch = workTypePlanMismatch(subject.value.workType, undefined, task.workType, task.workTypeProblem)
    if (taskMismatch !== undefined) return fail(taskMismatch, meta)
    if (subject.value.integration !== record.strategy || plan.integration !== record.strategy) {
      return planRefusal(
        record,
        subject.value.integration,
        `integration "${record.operationId}" was admitted as "${record.strategy}", while the attempt/task plan now resolves "${plan.integration}"`,
        meta,
      )
    }

    // 1. The review-approved invariant first, without the Git head/diff currency:
    //    nothing is published for a review that was withdrawn after admission.
    const review = await requireApprovedReview(record.attemptId, meta)
    if (!review.ok) return fail(review.error, meta)

    // 2. The approved result must be durable before a human is asked to accept it.
    const published = await ensurePublished(record, plan, meta)
    if (!published.ok) return fail(published.error, meta)
    const current = published.value

    // 3. No live attempt and no open review — the accepted checks, shared with the
    //    Git path because they answer "is this result final?" for every plan.
    const live = await records.liveAttempts(current.taskId, meta)
    if (!live.ok) return fail(live.error, meta)
    if (live.value.length > 0) {
      return refuse('live-attempt', `task "${current.taskId}" still has a live attempt`, {
        taskId: current.taskId,
        attempts: [...live.value],
      }, meta)
    }
    const open = await records.openReviews(current.taskId, meta)
    if (!open.ok) return fail(open.error, meta)
    if (open.value.length > 0) {
      return refuse('open-review', `task "${current.taskId}" still has an open review`, {
        taskId: current.taskId,
        reviews: [...open.value],
      }, meta)
    }

    // 4. The separate human acceptance: asked after the durable result, before `done`.
    const acceptanceState = await ensureAcceptance(current, plan, meta)
    if (!acceptanceState.ok) return fail(acceptanceState.error, meta)
    const acceptance = acceptanceState.value
    // Full T09/D-review F1: only a genuinely **pending** question waits. `none` is
    // the projection of "no acceptance record" — including a decision the deployment
    // cancelled (core maps `cancelled → none`; the stop engine withdraws a task's
    // pending decisions before its boundary) — so it must fall through to the T09
    // criteria, which refuse an `always` work type with FINISH_CRITERIA_UNMET.
    // Waiting on anything that is not `answered`/`expired` turned that into a silent
    // non-terminal success forever: no `done`, no refusal, row open.
    if (acceptance !== undefined && acceptance.state === 'pending') {
      // A pending acceptance is a successful, non-terminal outcome: the operation
      // row stays `landed`, the task stays `integrating`, and the continuation
      // pass re-reads the same decision (the request is idempotent per attempt).
      return ok(Object.freeze({ ...toOutcome(current, null, acceptance) }), meta)
    }

    // 5. The T09 completion gate. An expired acceptance is refused by the existing
    //    criterion rather than by a second refusal vocabulary (plan 28 §D1: no new
    //    attention reason).
    const finishFacts = await finishCriteria.factsFor(current.taskId, current.attemptId, meta)
    if (!finishFacts.ok) return fail(finishFacts.error, meta)
    const facts = acceptance !== undefined && acceptance.state === 'expired'
      ? Object.freeze({ present: finishFacts.value.present, acceptance: 'expired' as const })
      : finishFacts.value
    const finishVerdict = evaluateFinishCriteria(task.workType, facts, meta)
    if (!finishVerdict.ok) return fail(finishVerdict.error, meta)

    const moved = await transition(current.taskId, 'done', expectedRevision, meta)
    if (!moved.ok) {
      noteRefusal(current, moved.error, meta)
      return fail(moved.error, meta)
    }
    const stored = write(meta, tx =>
      advanceIntegrationOperation(tx, current.operationId, current.state, {
        state: 'done',
        graphRevision: moved.value.revision,
        at: now(),
      }),
    )
    if (!stored) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the integration operation "${current.operationId}" moved while recording its completion`,
        { details: { operationId: current.operationId } },
      )
    }
    const next = readRow(current.operationId)
    if (next === undefined) {
      throw new ExecutionError('not-found', `dsh-mywork: the integration operation "${current.operationId}" disappeared`, {
        details: { operationId: current.operationId },
      })
    }
    return ok(Object.freeze({ ...toOutcome(next, null, acceptance) }), meta)
  }

  /**
   * The non-Git resume: re-verify the plan and the review, then reach the same
   * finalize the first pass would have reached.
   *
   * The shape is read → effect → re-verify → guard, with the effect being the
   * idempotent publication inside {@link finalizePublished}: a crash after the
   * publish, or a wait for the acceptance, resumes to the same operation id, so a
   * retry re-publishes to the same record and re-reads the same decision instead
   * of minting a second version or a second question. Nothing here touches Git and
   * nothing here asks the release approval: the human gate of this path is the
   * work acceptance, which the finalize asks after the durable result.
   */
  async function resumePublished(
    record: IntegrationOperationRecord,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    const subject = await records.read(record.attemptId, meta)
    if (!subject.ok) return fail(subject.error, meta)
    if (subject.value.integration === 'git-merge') {
      return planRefusal(
        record,
        subject.value.integration,
        `integration "${record.operationId}" records the non-Git strategy "${record.strategy}" but the attempt's durable plan is the Git merge`,
        meta,
      )
    }
    const planTask = await planTaskOf(record, meta)
    if (!planTask.ok) return fail(planTask.error, meta)
    const { task, plan } = planTask.value
    const taskMismatch = workTypePlanMismatch(subject.value.workType, undefined, task.workType, task.workTypeProblem)
    if (taskMismatch !== undefined) return fail(taskMismatch, meta)
    if (subject.value.integration !== record.strategy || plan.integration !== record.strategy) {
      return planRefusal(
        record,
        subject.value.integration,
        `integration "${record.operationId}" was admitted as "${record.strategy}", while the attempt/task plan now resolves "${plan.integration}"`,
        meta,
      )
    }
    const observed = await ensureIntegrating(record, meta)
    if (!observed.ok) return fail(observed.error, meta)
    // The graph may already carry `done` while the ledger still owes the last
    // write: finish the book rather than integrate a second time — the accepted
    // crash-window branch, kept for the non-Git path.
    const taskNow = await readTask(record.taskId, meta)
    if (!taskNow.ok) return fail(taskNow.error, meta)
    if (taskNow.value.state === 'done') {
      if (record.state !== 'done') {
        write(meta, tx =>
          advanceIntegrationOperation(tx, record.operationId, record.state, {
            state: 'done',
            graphRevision: taskNow.value.revision,
            at: now(),
          }),
        )
        const settled = readRow(record.operationId)
        if (settled !== undefined) return ok(toOutcome(settled), meta)
      }
      return ok(toOutcome(record), meta)
    }
    return finalizeRow(record, observed.value, meta)
  }

  /**
   * Admit a recovery row and re-enter the operation (T08-E).
   *
   * The whole body is the book, in one order: replay a resume row that already
   * exists (a retried command, or the crash window after the insert), re-read the
   * settled row and refuse anything that is not `needs-attention`, insert the
   * resume row in the state reconciliation proved, then delegate to the ordinary
   * {@link resume} path. Nothing here lands when reconciliation says a commit
   * exists — {@link resume} skips the landing for a row that carries a
   * `landedHeadSha` — and no repository read or write happens before the row
   * exists, so a crash cannot leave a Git effect with no ledger identity.
   */
  async function resumeFrom(
    command: IntegrationResumeCommand,
    meta: OperationMeta,
  ): Promise<Result<IntegrationOutcome>> {
    const existing = readRow(command.resumeOperationId)
    if (existing !== undefined) {
      // A derived id reused for another operation is the one reuse this method can
      // evidence without the command's task: the row names a different attempt.
      const previous = readRow(command.previousOperationId)
      if (previous !== undefined && existing.attemptId !== previous.attemptId) {
        return fail(
          new MyWorkError(
            'OPERATION_ID_REUSED',
            `dsh-mywork: the resume operation "${command.resumeOperationId}" already names attempt "${existing.attemptId}", not the previous operation's "${previous.attemptId}"`,
            {
              details: Object.freeze({
                resumeOperationId: command.resumeOperationId,
                previousOperationId: command.previousOperationId,
                recordedAttemptId: existing.attemptId,
                previousAttemptId: previous.attemptId,
              }),
            },
          ),
          meta,
        )
      }
      const replayed = replay(existing, meta)
      return replayed ?? writing(meta, scoped => resume(existing, scoped))
    }

    // Defence in depth: the authority reads the same record before this call, but
    // the integrator does not trust its caller for the book. The settled row is
    // never reopened; a `done` one answers with its recorded outcome.
    const previous = readRow(command.previousOperationId)
    if (previous === undefined) {
      return refuse(
        'integration-not-found',
        `no integration was admitted under "${command.previousOperationId}", so there is nothing to resume`,
        { operationId: command.previousOperationId },
        meta,
      )
    }
    if (previous.state === 'done') {
      const replayed = replay(previous, meta)
      if (replayed !== undefined) return replayed
    }
    // Full T09 (plan 28 §D1): the recovery command's journal is Git-shaped, and
    // this deployment does not pretend otherwise for a non-Git operation. The
    // surface (`integration-resume.ts`) refuses the same case with the same reason;
    // this is the integrator's own defence in depth.
    if (isNonGitIntegrationStrategy(previous.strategy)) {
      return fail(
        new MyWorkError(
          'CAPABILITY_UNSUPPORTED',
          `dsh-mywork: integration "${previous.operationId}" uses the non-Git "${previous.strategy}" strategy, and the recovery journal of this deployment is Git-shaped; resuming it is not supported`,
          {
            details: Object.freeze({
              reason: 'non-git-recovery-unsupported',
              operationId: previous.operationId,
              strategy: previous.strategy,
            }),
          },
        ),
        meta,
      )
    }
    if (previous.state !== 'needs-attention') {
      return refuse(
        'integration-in-progress',
        `integration "${previous.operationId}" is "${previous.state}", not settled in "needs-attention"`,
        { operationId: previous.operationId, previousState: previous.state },
        meta,
      )
    }

    const settled = command.reconciliation !== 'nothing-landed'
    const landedHeadSha = command.landedHeadSha ?? null
    const commitSha = command.commitSha ?? null
    if (settled && (landedHeadSha === null || commitSha === null)) {
      throw new ExecutionError(
        'invalid-input',
        `dsh-mywork: a "${command.reconciliation}" resume must name both the landed head and the commit`,
        { details: { reconciliation: command.reconciliation } },
      )
    }
    if (!settled && (landedHeadSha !== null || commitSha !== null)) {
      throw new ExecutionError(
        'invalid-input',
        'dsh-mywork: a "nothing-landed" resume must not name a landed head or a commit',
        { details: { reconciliation: command.reconciliation } },
      )
    }

    return writing(meta, async meta => {
      const at = now()
      const record: IntegrationOperationRecord = Object.freeze({
        operationId: command.resumeOperationId,
        taskId: previous.taskId,
        attemptId: previous.attemptId,
        workspaceId: previous.workspaceId,
        state: settled ? 'landed' : 'landing',
        strategy: previous.strategy,
        baseSha: previous.baseSha,
        approvedHeadSha: previous.approvedHeadSha,
        approvedDiffHash: previous.approvedDiffHash,
        landedHeadSha,
        commitSha,
        graphRevision: null,
        gates: null,
        refusal: null,
        attentionReason: null,
        attentionMarker: null,
        decisionMarker: command.decisionId,
        createdAt: at,
        updatedAt: at,
      })
      // The insert is the start-once guard; a racing caller that lost the insert owns
      // the same derived row and is answered from it rather than from a second one.
      const created = write(meta, tx => insertIntegrationOperation(tx, record))
      if (!created) {
        const raced = readRow(command.resumeOperationId)
        if (raced === undefined) {
          throw new ExecutionError(
            'conflict',
            `dsh-mywork: the integration resume "${command.resumeOperationId}" was inserted but could not be read back`,
            { details: { resumeOperationId: command.resumeOperationId } },
          )
        }
        return resume(raced, meta)
      }
      return resume(record, meta)
    })
  }

  return Object.freeze({
    async integrate(command: IntegrationCommand): Promise<Result<IntegrationOutcome>> {
      const meta = requireCommand(command)
      const existing = readRow(meta.operationId)
      const replayed = existing === undefined ? undefined : replay(existing, meta)
      if (replayed !== undefined) return replayed
      return writing(meta, async meta => {
        if (existing !== undefined) return resume(existing, meta)

        const admitted = await admit(command, meta)
        if (!admitted.ok) return fail(admitted.error, meta)
        const subject = admitted.value

        // Full T09 (plan 28 §D1): the integration strategy is the plan's, and the
        // ledger records it. The Git path keeps its accepted command-level landing
        // strategy byte-identically (`merge-no-ff`/`rebase`) because that is the
        // value `git.land` consumes on a crash retry; a command that names a Git
        // landing strategy for a non-Git plan is an unsuitable integration mode and
        // is refused **before any ledger row exists**, never silently ignored.
        const at = now()
        let strategy: IntegrationLedgerStrategy
        let record: IntegrationOperationRecord
        if (subject.integration === 'git-merge') {
          const landing = command.strategy ?? DEFAULT_LANDING_STRATEGY
          if (!(GIT_LANDING_STRATEGIES as readonly string[]).includes(landing)) {
            throw new ExecutionError('invalid-input', `dsh-mywork: unknown landing strategy "${String(landing)}"`)
          }
          strategy = landing
          record = Object.freeze({
            operationId: meta.operationId,
            taskId: subject.taskId,
            attemptId: subject.attemptId,
            workspaceId: subject.workspaceId,
            state: 'landing',
            strategy,
            baseSha: subject.baseSha,
            approvedHeadSha: subject.headSha,
            approvedDiffHash: subject.diffHash,
            landedHeadSha: null,
            commitSha: null,
            graphRevision: null,
            gates: null,
            refusal: null,
            attentionReason: null,
            attentionMarker: null,
            decisionMarker: null,
            createdAt: at,
            updatedAt: at,
          })
        } else {
          if (command.strategy !== undefined) {
            return fail(
              new MyWorkError(
                'CAPABILITY_UNSUPPORTED',
                `dsh-mywork: the task's plan integrates through "${subject.integration}", not through the Git landing strategy "${String(command.strategy)}"; no Git landing is performed for this work type`,
                {
                  details: Object.freeze({
                    reason: 'integration-mode-mismatch',
                    integration: subject.integration,
                    requestedStrategy: command.strategy,
                  }),
                },
              ),
              meta,
            )
          }
          strategy = subject.integration
          // A non-Git operation has no base, head, or diff: the approved review
          // names this attempt on this task revision, and the durable effect is the
          // publication the resume/finalize path records. The columns are `null` on
          // purpose (the integration-work-types migration makes them nullable) —
          // never a stand-in SHA that would read like a Git binding.
          record = Object.freeze({
            operationId: meta.operationId,
            taskId: subject.taskId,
            attemptId: subject.attemptId,
            workspaceId: subject.workspaceId,
            state: 'landing',
            strategy,
            baseSha: null,
            approvedHeadSha: null,
            approvedDiffHash: null,
            landedHeadSha: null,
            commitSha: null,
            graphRevision: null,
            gates: null,
            refusal: null,
            attentionReason: null,
            attentionMarker: null,
            decisionMarker: null,
            createdAt: at,
            updatedAt: at,
          })
        }
        const created = write(meta, tx => insertIntegrationOperation(tx, record))
        if (!created) {
          return refuse('integration-in-progress', `integration "${meta.operationId}" is already in progress`, {
            operationId: meta.operationId,
          }, meta)
        }
        return resume(record, meta, command.summary)
      })
    },
    async finalize(command: IntegrationFinalizeCommand): Promise<Result<IntegrationOutcome>> {
      const input = requireObject(command, 'a finalize command')
      const identity = requireObject(input['meta'], 'the operation identity')
      requireText(identity['operationId'], 'operationId')
      requireCounter(input['expectedRevision'], 'expectedRevision')
      const meta = command.meta
      const record = readRow(meta.operationId)
      if (record === undefined) {
        return refuse('integration-not-found', `no integration was admitted under "${meta.operationId}"`, {
          operationId: meta.operationId,
        }, meta)
      }
      const replayed = replay(record, meta)
      return replayed ?? writing(meta, scoped => finalizeRow(record, command.expectedRevision, scoped))
    },
    async resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationOutcome>> {
      const meta = requireResumeCommand(command)
      if (!(INTEGRATION_RESUME_RECONCILIATIONS as readonly string[]).includes(command.reconciliation)) {
        throw new ExecutionError(
          'invalid-input',
          `dsh-mywork: unknown integration reconciliation "${String(command.reconciliation)}"`,
          { details: { reconciliation: String(command.reconciliation) } },
        )
      }
      return resumeFrom(command, meta)
    },
    operation(operationId: string): IntegrationOperationRecord | undefined {
      return readRow(operationId)
    },
  })
}

/** Reject a malformed resume command before any port is called. */
function requireResumeCommand(command: IntegrationResumeCommand): OperationMeta {
  const input = requireObject(command, 'an integration resume command')
  requireText(input['previousOperationId'], 'previousOperationId')
  requireText(input['resumeOperationId'], 'resumeOperationId')
  requireText(input['decisionId'], 'decisionId')
  requireText(input['reconciliation'], 'reconciliation')
  if (input['landedHeadSha'] !== undefined) requireText(input['landedHeadSha'], 'landedHeadSha')
  if (input['commitSha'] !== undefined) requireText(input['commitSha'], 'commitSha')
  const meta = requireObject(input['meta'], 'the operation identity')
  requireText(meta['operationId'], 'operationId')
  requireText(meta['correlationId'], 'correlationId')
  return command.meta
}

/** Reject a malformed integration command before any port is called. */
function requireCommand(command: IntegrationCommand): OperationMeta {
  const input = requireObject(command, 'an integration command')
  requireText(input['attemptId'], 'attemptId')
  requireCounter(input['expectedRevision'], 'expectedRevision')
  const meta = requireObject(input['meta'], 'the operation identity')
  requireText(meta['operationId'], 'operationId')
  requireText(meta['correlationId'], 'correlationId')
  if (input['strategy'] !== undefined) requireText(input['strategy'], 'strategy')
  if (input['summary'] !== undefined) requireText(input['summary'], 'summary')
  return command.meta
}
