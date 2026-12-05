/**
 * The review queue: an independent review of a settled attempt, its evidence
 * package, its verdict, and the reject-flow (architecture §13.2, §14, §18.3,
 * §19, §22.2, §22.3, §32; E-19…E-24).
 *
 * A review is work of its own. It has its own claim table, its own reviewer
 * pool, its own fresh session, and its own lifecycle — it is **not** a
 * continuation of the worker attempt that produced the artifact, because a
 * review that runs inside the attempt it reviews cannot be independent of it.
 * The queue owns *when* a review is queued, claimed, and settled; what state the
 * **task** is in stays in the Task Graph (§7), and this module asks the graph to
 * move it rather than keeping a second copy.
 *
 * Four rules are implemented here rather than restated in a prompt:
 *
 * - **Self-review cannot be admitted.** `assertReviewerIndependence` runs on the
 *   durable identities before the claim is written, so a refusal changes no
 *   state: the row is still `queued` afterwards. Another instance of the same
 *   identity is the same reviewer, not a different one (§13.4).
 * - **A reviewer cannot write what it reviews.** `assertReviewerReadOnly` runs
 *   before the claim, and the scope this queue hands the session starter is
 *   fixed at harness policy `read-only` (E-21).
 * - **An approval is bound to the artifact it saw.** {@link ReviewQueue.approveReview}
 *   re-reads HEAD and re-hashes the diff through the injected `GitPort`, so a
 *   commit or a rebuilt diff after the approval is refused with
 *   `STALE_APPROVAL` instead of being integrated as if it were approved (§19,
 *   E-23).
 * - **Automation never approves.** An approver whose provenance is automatic is
 *   refused on the approve path itself, and the only door an automatic answer
 *   has — {@link ReviewQueue.ruleOnAutomaticVerdict} — answers with a ruling
 *   from `AUTO_REVIEW_RULING_KINDS`, whose vocabulary contains no approval
 *   (D15, F-57, R-42).
 * - **The gate admission is the *code* plan's verification.** Full T09's §19
 *   rule — "no review without a passing gate set for this exact head" — verifies
 *   a code change. The five non-Git plans record no workspace gates by design
 *   (`worker.ts`'s `gateVerdictsFor`: their verification is their own required
 *   evidence plus the work-acceptance decision), so the strict gate admission is
 *   applied to the `git-merge` plan only; a non-Git review is admitted on its
 *   evidence package with `gates: []`, which `ReviewEvidenceInput` states is the
 *   honest shape for a run with no gate. The relaxation is **plan-scoped and
 *   read from the durable attempt**: `code` — including an absent/`NULL` plan —
 *   keeps the unchanged, strict check, so it cannot leak to the code path.
 *
 * Everything is timestamped from the injected `ClockPort`, and every mutation is
 * a compare-and-set on `revision`, so a repeated call changes nothing and is
 * told so.
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'

import {
  IMPLEMENTATION_WRITE_PERMISSIONS,
  NEEDS_ATTENTION_REASONS,
  REVIEWER_DEFAULT_PERMISSIONS,
  REVIEW_APPROVAL_CONTENT_TYPE,
  REVIEW_APPROVAL_SCHEMA,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_FINDING_STATUSES,
  REVIEW_VERDICT_CONTENT_TYPE,
  REVIEW_VERDICT_SCHEMA,
  REVIEW_VERDICTS,
  REVIEW_VERDICTS_PASSING,
  resolveWorkTypePlan,
  TRUSTED_CONTEXT_TRUST,
  type AgentId,
  type AgentInstanceId,
  type ArtifactRef,
  type AttemptId,
  type AttemptRecord,
  type BudgetLimits,
  type ClockPort,
  type ContextCandidate,
  type ContextDiscoveryRequest,
  type ContextMaterialized,
  type ContextMaterializeRequest,
  type ContextProviderCapabilities,
  type ContextProviderPort,
  type ControllerEpoch,
  type EpochMs,
  type FenceToken,
  type FreshSessionPlan,
  type GitPort,
  type HumanGate,
  type MyWorkErrorCode,
  type NeedsAttentionReason,
  type OperationMeta,
  type Permission,
  type Result,
  type Review,
  type ReviewCommandOutcome,
  type ReviewFinding,
  type ReviewFindings,
  type ReviewId,
  type ReviewedArtifact,
  type Revision,
  type ReviewUnverifiedClaim,
  type ReviewVerdict,
  type ReviewVerdictPayload,
  type SessionPurpose,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type TaskState,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import {
  assertAutoReviewCommand,
  assertReviewerIndependence,
  assertReviewerReadOnly,
  AUTO_REVIEW_COMMANDS,
  canTransitionReview,
  fail,
  isReviewApprovalCurrent,
  MyWorkError,
  NON_DIFF_REVIEW_HEAD_PREFIX,
  ok,
  requiresWorktree,
  ruleOnAutoReview,
  transitionReview,
  type AutoReviewRuling,
} from '@dsh-mywork/core'
import { getArtifact, isEvidenceError, putArtifact } from '@dsh-mywork/evidence'
import type { Migration, MyWorkStore, MyWorkTransaction, SqlExecutor } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'
import { assertGatesSatisfied, readGateResults, type GateAdmission } from './gates-admission.ts'
import { allocateFence, assertClaimSchema, attemptsForTasks, insertAttempt, readAttempt, readLiveAttempt } from './store.ts'
import { insertAttemptWorktree, readAttemptWorktree } from './worktree-store.ts'
import { REVIEW_CLAIM_TABLE } from './review-schema.ts'

/**
 * The queue's **reserve** review-loop count, used only when no budget declared a
 * limit (§30, E-24).
 *
 * It is not the canon and must not be read as one: §17 declares 4 review loops
 * (`budget-defaults.ts`), and a task that declared a budget is bounded by that
 * budget alone ({@link resolveReviewLoopLimit}). This number stands for the one
 * question a budget cannot answer — what a deployment does when a caller stated
 * no limits at all.
 */
export const DEFAULT_MAX_REVIEW_LOOPS = 3

/**
 * §14's reviewer pool.
 *
 * The name is the one `DEFAULT_SCHEDULER_POLICY.reviewerPool` uses, so a live
 * review this queue reports lands in the same pool the scheduler fills.
 */
export const REVIEW_POOL = 'reviewers'

/** Agent preset a review session is composed from (E-21). */
export const REVIEW_AGENT_PRESET = 'mywork-reviewer'

/**
 * Harness policy a review session runs under (E-21).
 *
 * Read-only is the point of the acceptance criterion: the reviewer must not be
 * able to edit the implementation, and the refusal has to come from the
 * platform policy rather than from a sentence in a prompt.
 */
export const REVIEW_HARNESS_POLICY = 'read-only'

/**
 * Longest artifact id the evidence schema accepts (`packages/evidence/src/metadata.ts:40`).
 *
 * An approval is stored as an artifact, so its id lives under the same closed
 * identifier shape as every other artifact: at most 64 characters of
 * `[A-Za-z0-9._:-]`. Composing an approval id from the head SHA and the diff
 * hash directly overruns that budget — the store then refuses the write with
 * `invalid-input`, and `approveReview` fails for a reason that has nothing to do
 * with the approval.
 */
const ARTIFACT_ID_MAX_LENGTH = 64

/** Prefix of the artifact identity an approval is stored under (§19, E-23). */
const APPROVAL_ARTIFACT_PREFIX = 'review-approval:'

/** Characters of the approval fingerprint kept in its artifact id, when there is room. */
const APPROVAL_FINGERPRINT_CHARS = 16

/**
 * Fewest characters of the fingerprint an approval id may keep.
 *
 * A review id is 38 characters and the prefix takes 16, so the fingerprint is
 * shortened to what is left rather than dropped: the id has to stay a function
 * of the reviewed artifact, or two approvals would collide on one artifact.
 */
const APPROVAL_FINGERPRINT_MIN_CHARS = 8

/** §22.2 purpose of the session one review gets. */
export const REVIEW_SESSION_PURPOSE: SessionPurpose = 'review'

/**
 * Journal of the evidence schema this queue writes artifacts through.
 *
 * `putArtifact` needs the evidence tables, so a store composed without them is
 * refused where the queue was wired instead of halfway through a verdict.
 */
const EVIDENCE_TABLES_MIGRATION = Object.freeze({ version: 2, name: 'artifact-audit' })

/** States in which a review still holds its slot. */
const LIVE_REVIEW_STATES = "('queued','claimed','reviewing','needs-evidence')"

/** One `review_claim` row as SQLite returns it. */
interface ClaimRow {
  readonly review_id: string
  readonly attempt_id: string
  readonly task_id: string
  readonly workspace_id: string
  readonly worker_agent_id: string
  readonly head_sha: string
  readonly diff_hash: string
  readonly state: string
  readonly revision: number
  readonly reviewer_id: string | null
  readonly requested_at: number
  readonly settled_at: number | null
  readonly updated_at: number
  /** JSON {@link AttentionRequest} written when the review escalated; NULL otherwise. */
  readonly escalation: string | null
}

/** A stored artifact reference, as the approval column carries it. */
interface StoredApproval {
  readonly artifactId: string
  readonly hash: string
}

/** The handoff document stored with a rejected review. */
interface StoredHandoff {
  readonly candidates: readonly ContextCandidate[]
  readonly bodies: Readonly<Record<string, string>>
}

/**
 * One review as the queue stores it.
 *
 * `headSha` and `diffHash` are the artifact the review examines; they are read
 * back by {@link ReviewQueue.approveReview} and compared against the checkout,
 * which is what makes a moved commit a refusal instead of a silent integration.
 */
export interface ReviewClaim {
  /** Review identifier, unique in this queue. */
  readonly reviewId: ReviewId
  /** Attempt under review. */
  readonly attemptId: AttemptId
  /** Task the attempt belongs to; the Task Graph owns its state. */
  readonly taskId: TaskId
  /** Workspace of the task; the §31 boundary and the pool caps read it. */
  readonly workspaceId: WorkspaceId
  /** Durable identity that produced the reviewed attempt, read from the attempt row. */
  readonly workerAgentId: AgentId
  /** Head SHA the review was requested for. */
  readonly headSha: string
  /** Hash of the diff the review was requested for. */
  readonly diffHash: string
  /** Review state, from the §18.3 machine's own dictionary. */
  readonly state: Review['state']
  /** Aggregate revision; every accepted transition increments it. */
  readonly revision: Revision
  /** Reviewer that holds the claim; absent while the review is `queued`. */
  readonly reviewerId?: AgentId
  /** Clock reading the review was queued. */
  readonly requestedAt: EpochMs
  /** Clock reading the review reached a terminal state. */
  readonly settledAt?: EpochMs
  /** Clock reading of the last accepted change. */
  readonly updatedAt: EpochMs
  /**
   * The human-decision request the row recorded when it escalated (T05-D2b).
   *
   * The `escalation` column used to be write-only; reading it back is what lets
   * the board state the recorded trigger instead of guessing one (T08-A2). It is
   * absent on every row that never escalated, and on a row whose column this
   * build cannot read.
   */
  readonly escalation?: AttentionRequest
}

/** Everything the queue needs to run. */
export interface ReviewQueueDeps {
  /** Store opened with the claim saga, the evidence tables, and the review-claim migration. */
  readonly store: MyWorkStore
  /** Task graph the reject-flow reads and moves; resolved by the caller (§11, §44). */
  readonly graph: TaskGraphPort
  /** Time source; a fake clock keeps every review deterministic. */
  readonly clock: ClockPort
  /** The review-claim migration the composition root registered, allocated version and all. */
  readonly migration: Migration
  /**
   * Git port used to re-read HEAD and re-hash the diff before an approval. Absent
   * means this deployment cannot verify an approval, and
   * {@link ReviewQueue.approveReview} refuses with `ADAPTER_UNAVAILABLE` rather
   * than taking the caller's word for the artifact.
   */
  readonly git?: GitPort
  /**
   * Review loops a task may consume when its §30 budget declares none.
   *
   * The `BudgetLimits.maxReviewLoops` of the task is what a caller should pass
   * instead; this is the **reserve** of a deployment that declared no limit at all,
   * not a statement of the §17 canon (4 review loops; 8 attempts — the two are
   * different quantities and `maxAttempts` bounds the latter, never the former).
   */
  readonly maxReviewLoops?: number
}

/** Grant a reviewer is admitted with (E-20, E-21). */
export interface ReviewerGrant {
  /** Durable identity of the reviewer; the identity the independence check compares. */
  readonly agentId: AgentId
  /**
   * Live instance the reviewer runs as. Carried for the audit trail only: a
   * second instance of the same identity is the same reviewer (§13.4).
   */
  readonly instanceId?: AgentInstanceId
  /** Permissions the reviewer holds; an implementation-write permission is refused. */
  readonly permissions: readonly Permission[]
}

/**
 * Who is asking the queue to decide a review.
 *
 * The two members are the reason this type exists: an answer that came from an
 * automatic approver is not a reviewer, and the queue can only refuse it because
 * the provenance travels with the request instead of being assumed.
 */
export type ReviewActor =
  | { readonly kind: 'agent'; readonly grant: ReviewerGrant }
  | {
      readonly kind: 'automatic'
      /** The verdict as it crossed the boundary; `unknown` because it is not ours. */
      readonly verdict: unknown
      /** Whether an automatic approver is mounted; read by `ruleOnAutoReview`. */
      readonly autoReviewActive: boolean
    }

/** The checkout a review examines. */
export interface ReviewWorktree {
  /** Durable worktree identity of the attempt (§17, E-04); the reject-flow preserves it. */
  readonly worktreeId: string
  /** Directory of the checkout. */
  readonly cwd: string
  /** Revision the attempt started from; one diff implementation hashes against it. */
  readonly baseSha: string
}

/** Inputs used to derive a deterministic {@link ReviewedArtifact} identity for a non-diff review. */
export interface NonDiffReviewEvidenceArtifacts {
  readonly attemptId: AttemptId
  readonly workerReport: ArtifactRef
  readonly contextSnapshot: ArtifactRef
  readonly checkpoint?: ArtifactRef
}

/**
 * Derive the immutable {@link ReviewedArtifact} identity for a non-Git, non-diff
 * review directly from its stored evidence references rather than a Git checkout.
 */
export function nonDiffReviewedArtifact(input: NonDiffReviewEvidenceArtifacts): ReviewedArtifact {
  const payload = JSON.stringify({
    attemptId: input.attemptId,
    workerReport: { artifactId: input.workerReport.artifactId, hash: input.workerReport.hash },
    contextSnapshot: { artifactId: input.contextSnapshot.artifactId, hash: input.contextSnapshot.hash },
    ...(input.checkpoint === undefined
      ? {}
      : { checkpoint: { artifactId: input.checkpoint.artifactId, hash: input.checkpoint.hash } }),
  })
  const digest = createHash('sha256').update(payload).digest('hex')
  return Object.freeze({
    headSha: `${NON_DIFF_REVIEW_HEAD_PREFIX}${digest.slice(0, 32)}`,
    diffHash: digest,
  })
}

/** Artifact references a reviewer is given (§19, §32, E-22). */
export interface ReviewEvidenceInput {
  /** The exact artifact under review. */
  readonly reviewed: ReviewedArtifact
  /** The diff of the attempt (`git-merge` plans require it; non-Git plans may omit it). */
  readonly diff?: ArtifactRef
  /** `gate-result` records of the run (§19, E-17); empty when no gate ran. */
  readonly gates: readonly ArtifactRef[]
  /** The report the worker wrote about its own work. */
  readonly workerReport: ArtifactRef
  /** The frozen context the attempt ran with (§21.7). */
  readonly contextSnapshot: ArtifactRef
  /** Checkpoint taken for recovery, when the attempt took one. */
  readonly checkpoint?: ArtifactRef
}

/**
 * The evidence package assembled before a review session starts.
 *
 * It is frozen and fingerprinted at request time: what the reviewer was given
 * must be reconstructible afterwards, and a row whose document no longer matches
 * its fingerprint is refused rather than read.
 */
export interface ReviewEvidencePackage {
  /** Review the package belongs to. */
  readonly reviewId: ReviewId
  /** Attempt under review. */
  readonly attemptId: AttemptId
  /** Task under review. */
  readonly taskId: TaskId
  /** The artifact under review. */
  readonly reviewed: ReviewedArtifact
  /** The diff of the attempt, when the reviewed plan produced one. */
  readonly diff?: ArtifactRef
  /** `gate-result` records of the run, in the order they were given. */
  readonly gates: readonly ArtifactRef[]
  /** The worker's own report. */
  readonly workerReport: ArtifactRef
  /** The frozen context snapshot of the attempt. */
  readonly contextSnapshot: ArtifactRef
  /** Checkpoint, when the attempt took one. */
  readonly checkpoint?: ArtifactRef
  /** Clock reading the package was assembled at. */
  readonly assembledAt: EpochMs
  /** SHA-256 over the canonical form of this package without the fingerprint field. */
  readonly fingerprint: string
}

/**
 * What a reviewer states about a review.
 *
 * The identity fields and the reviewed artifact are deliberately **not** part of
 * the draft: the queue fills them from the claim row, so a reviewer cannot
 * record a verdict against a revision it did not examine.
 */
export interface ReviewVerdictDraft {
  /** What the reviewer concluded. */
  readonly verdict: ReviewVerdict
  /** One line the verdict is justified by. */
  readonly justification: string
  /** Commands that were run, in the order they were run. */
  readonly commands?: readonly ReviewCommandOutcome[]
  /** Defects found; `FAIL` without one is refused by the state machine. */
  readonly findings?: readonly ReviewFinding[]
  /** Claims of the author's report the reviewer could not reproduce. */
  readonly unverified?: readonly ReviewUnverifiedClaim[]
  /** What the reviewer did not check, and why. */
  readonly limitations?: readonly string[]
}

/** A request to queue a review of a settled attempt (E-19). */
export interface RequestReviewCommand {
  /** Attempt under review. */
  readonly attemptId: AttemptId
  /** Evidence package the reviewer will be given. */
  readonly evidence: ReviewEvidenceInput
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** Outcome of {@link ReviewQueue.requestReview}. */
export interface ReviewRequestOutcome {
  /** The claim as it is stored. */
  readonly claim: ReviewClaim
  /** The frozen evidence package. */
  readonly evidence: ReviewEvidencePackage
  /**
   * The gate results §19 admitted the attempt with: every required gate passed
   * for this exact head, and nothing else reached the reviewer.
   */
  readonly gates: readonly GateAdmission['results'][number][]
  /** False when this call found the review already queued: the request is idempotent. */
  readonly created: boolean
}

/** A request to claim a queued review for a reviewer (E-19, E-20). */
export interface ClaimReviewCommand {
  /** Review to claim. */
  readonly reviewId: ReviewId
  /** Revision the caller observed; a mismatch is `STALE_REVISION`. */
  readonly expectedRevision: Revision
  /** Reviewer asking for the claim, with its provenance. */
  readonly actor: ReviewActor
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** Outcome of {@link ReviewQueue.claimReview} and of every move that stores no artifact. */
export interface ReviewProgress {
  /** The claim after the transition. */
  readonly claim: ReviewClaim
  /** The review contract value the machine accepted. */
  readonly review: Review
}

/** A revision-guarded move that needs no other input. */
export interface ReviewRevisionCommand {
  /** Review to move. */
  readonly reviewId: ReviewId
  /** Revision the caller observed. */
  readonly expectedRevision: Revision
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** A move that carries the findings a reviewer states. */
export interface ReviewFindingsCommand extends ReviewRevisionCommand {
  /** Findings; the machine requires them for `needs-evidence`. */
  readonly findings: ReviewFindings
}

/** A reviewer's verdict (E-22). */
export interface SubmitVerdictCommand extends ReviewRevisionCommand {
  /** What the reviewer states; identity fields are the queue's to fill. */
  readonly draft: ReviewVerdictDraft
}

/** Outcome of {@link ReviewQueue.submitVerdict}. */
export interface ReviewVerdictOutcome {
  /** The claim after the transition. */
  readonly claim: ReviewClaim
  /** The review contract value the machine accepted. */
  readonly review: Review
  /** The stored `mywork.review-verdict/v1` payload. */
  readonly payload: ReviewVerdictPayload
  /** Identity of the artifact the payload was stored as. */
  readonly artifact: ArtifactRef
}

/** A request to confirm or give an approval against the checkout (E-23, §19). */
export interface ApproveReviewCommand {
  /** Review whose approval is confirmed or given. */
  readonly reviewId: ReviewId
  /** Revision the caller observed. */
  readonly expectedRevision: Revision
  /** Who is approving, with its provenance. */
  readonly actor: ReviewActor
  /** The checkout the artifact is re-read from (required for `git-merge` plans; omitted for non-diff reviews). */
  readonly worktree?: ReviewWorktree
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** Outcome of {@link ReviewQueue.approveReview}. */
export interface ReviewApprovalOutcome {
  /** The claim, in `approved`. */
  readonly claim: ReviewClaim
  /** The review contract value the approval binds to. */
  readonly review: Review
  /** The artifact the approval covers, as the checkout reported it. */
  readonly artifact: ReviewedArtifact
  /** Identity of the stored approval record. */
  readonly approval: ArtifactRef
  /** False when this call found the approval already recorded for this artifact. */
  readonly created: boolean
}

/**
 * A request for a human decision (§28, D14, E-24).
 *
 * `HumanDecision` is not a durable entity in this repository yet (D14 is
 * stage-4 work), so the request is expressed with the vocabulary that exists: a
 * `needs-attention` task, a reason from the closed
 * {@link NEEDS_ATTENTION_REASONS} catalogue, and the §28 gate the decision
 * belongs to. It is recorded in the review row and returned, never dropped.
 */
export interface AttentionRequest {
  /** Task that needs the decision. */
  readonly taskId: TaskId
  /** Why `needs-attention` was entered; never absent (v0.2 §5.7). */
  readonly reason: NeedsAttentionReason
  /** §28 gate the decision belongs to, when the trigger names one. */
  readonly gate?: HumanGate
  /** What the human is being asked, in one line. */
  readonly detail: string
  /** Clock reading the request was raised. */
  readonly requestedAt: EpochMs
}

/**
 * Withdraw one review because the work it was about was cancelled (T08 D-16).
 *
 * The review is not the task: an operator cancelling a card may find a review
 * still queued, claimed or under way, and leaving it live would let a reviewer
 * rule on work that no longer exists. This is the queue's own writer for that
 * state change — `cancelled` is already an edge of the §18.3 machine
 * (`packages/core/src/review.ts:49-58`) but had no writer before.
 */
export interface CancelReviewCommand {
  /** Review to withdraw. */
  readonly reviewId: ReviewId
  /** Revision the caller observed; a moved row is `STALE_REVISION`. */
  readonly expectedRevision: Revision
  /** Why the review is withdrawn; the caller's own provenance (`attention:<action>`, `task-cancelled`). */
  readonly reason: string
  /**
   * Who asked, when the caller established an actor.
   *
   * Optional, and not stored by this queue: the operator path stamps its actor
   * in the audit record it writes around this command, and a reviewer that may
   * not cancel its own claim never reaches here with one. Kept in the frozen
   * signature so a caller that does have an actor can carry it without a
   * contract change.
   */
  readonly actor?: ReviewActor
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** The reject-flow's answer: the task asks for changes and a new attempt exists. */
export interface ReviewRejectionOutcome {
  /** The claim, in `rejected`. */
  readonly claim: ReviewClaim
  /** The review contract value the machine accepted. */
  readonly review: Review
  /**
   * State the task stands in when the reject returns: `ready` — the rejection
   * reopened the work and registered a successor — or `needs-attention` at the loop
   * limit, where a human decides instead and no successor exists.
   */
  readonly taskState: TaskState
  /** The new attempt, when one was created. */
  readonly attempt?: AttemptRecord
  /** Fence of the new attempt; strictly greater than the reviewed attempt's. */
  readonly fence?: FenceToken
  /** Identity and directory the next attempt reuses, when worktree-isolated. */
  readonly worktree?: ReviewWorktree
  /**
   * What became of the reviewed attempt's durable checkout binding (R-81): the
   * successor was registered with a copy of that row, or no row was written for it
   * at all — because the reviewed attempt held none, or because the loop limit was
   * reached and there is no successor. The queue never invents a directory, so
   * `'absent'` is a fact to report rather than a failure to hide.
   */
  readonly worktreeBinding: 'copied' | 'absent'
  /**
   * §22.3 plan of the session the new attempt gets: a new one, carrying the
   * findings and the checkpoint and **never** the transcript.
   */
  readonly session?: FreshSessionPlan
  /** Context candidates the new attempt discovers through {@link ReviewQueue.handoff}. */
  readonly handoff: readonly ContextCandidate[]
  /** Human decision request, present when the loop limit was reached. */
  readonly attention?: AttentionRequest
  /** How many reviews of this task were rejected, including this one. */
  readonly rejected: number
  /** The loop limit that was in force for this task. */
  readonly loopLimit: number
}

/** A request to reject a review and reopen the work (E-24). */
export interface RejectReviewCommand extends ReviewRevisionCommand {
  /** Who is rejecting; an automatic approver may do exactly this (D15). */
  readonly actor: ReviewActor
  /** Findings; the state machine refuses a rejection without them (§18.3). */
  readonly findings: ReviewFindings
  /** Identity and directory the next attempt reuses (required for `isolated-session`; omitted for `no-worktree`). */
  readonly worktree?: ReviewWorktree
  /** Controller epoch the new attempt belongs to (§17). */
  readonly controllerEpoch: ControllerEpoch
  /** Lease window of the new attempt, in milliseconds. */
  readonly leaseMs: number
  /**
   * The task's §30 limits. `maxReviewLoops` bounds the review loops; `maxAttempts`
   * bounds the attempts of the task and is not read on this seam (R-82).
   */
  readonly budget?: BudgetLimits
  /** Reason the human request carries above the limit; defaults to `retry-budget-exhausted`. */
  readonly attentionReason?: NeedsAttentionReason
  /** Identity of the new attempt; minted when absent. */
  readonly newAttemptId?: AttemptId
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** A request to escalate a review to a human (§28, E-24). */
export interface EscalateReviewCommand extends ReviewRevisionCommand {
  /**
   * §28 gate the decision belongs to.
   *
   * Optional because the **failure** escalation of T05-D2b has no gate to name: a
   * reviewer run that died without a verdict never chose a §28 category, and
   * inventing a sixth gate would need a migration (the five are frozen in
   * `human-decision-schema.ts`). The reviewer path, which did choose one, always
   * passes it; {@link ReviewQueue.escalateUnresolvedReview} is the path that omits
   * it, and {@link AttentionRequest.gate} is already optional for exactly this case.
   */
  readonly gate?: HumanGate
  /** Why the task needs attention; from the closed catalogue. */
  readonly reason: NeedsAttentionReason
  /** What the human is being asked, in one line. */
  readonly detail: string
}

/**
 * A request to record a review whose run ended without a ruleable verdict as a human
 * escalation (T05-D2b).
 *
 * It is deliberately not {@link EscalateReviewCommand}: that one speaks for a
 * reviewer who **did** state a verdict and a gate, while this one speaks for a
 * failed run that stated neither. The claim may be `queued`, `claimed`, `reviewing`,
 * or `needs-evidence` when the failure lands, and each is walked to `escalated`
 * rather than left behind:
 *
 * - `claimed`/`reviewing`/`needs-evidence` are moved by the ordinary machine
 *   transitions (`beginReviewing` takes no actor);
 * - `queued` is the pre-claim failure: the queue refused `claimReview` (the reviewer
 *   was not admissible, the claim was stale, a live attempt held the task), so the
 *   failed run never held the review. Leaving it `queued` would strand it forever —
 *   the `review_run` row makes every later admission a duplicate, and the book only
 *   reopens retryable unbound failures — so the escalation walks it through the
 *   machine trustedly: it records the failed run's reviewer as the holder and takes
 *   `queued → claimed → reviewing → escalated`. This is not a reviewer grant and not
 *   a verdict: the caller is the controller's own review runner (the only caller),
 *   the walk grants nothing the machine does not already allow, and the task is
 *   moved to `needs-attention` for the closed `review-failed` reason rather than
 *   approved. It requires {@link EscalateUnresolvedReviewCommand.expectedReviewerId},
 *   so the trusted holder is always the identity of the run that failed.
 */
export interface EscalateUnresolvedReviewCommand extends ReviewRevisionCommand {
  /** Why the task needs attention; from the closed catalogue. */
  readonly reason: NeedsAttentionReason
  /** What the human is being asked, in one line. */
  readonly detail: string
  /**
   * Reviewer identity the failed run belonged to.
   *
   * The failure sweep passes the `review_run` row's reviewer. On a held review the
   * queue refuses `TASK_CONFLICT` when the claim is held by anyone else: a terminal
   * failure must never wrestle a review it does not own. On a `queued` review this
   * identity is the trusted holder the escalation records (see above), and the walk
   * is refused when it is absent. Absent on a held review, the ownership check is
   * skipped (a direct caller that read the claim itself).
   */
  readonly expectedReviewerId?: AgentId
}

/** Outcome of {@link ReviewQueue.escalateReview}. */
export interface ReviewEscalationOutcome {
  /** The claim, in `escalated`. */
  readonly claim: ReviewClaim
  /** The review contract value the machine accepted. */
  readonly review: Review
  /** The request a human answers; recorded in the row as well as returned. */
  readonly attention: AttentionRequest
}

/** A request to hand an automatic approver's answer to the D15 rule (R-42). */
export interface AutomaticVerdictCommand {
  /** Review the answer is about. */
  readonly reviewId: ReviewId
  /** The answer as it crossed the boundary. */
  readonly verdict: unknown
  /** Whether an automatic approver is mounted; the rule does not branch on it. */
  readonly autoReviewActive: boolean
  /** Operation identity. */
  readonly meta: OperationMeta
}

/** What MyWork does with an automatic approver's answer. */
export interface AutomaticVerdictOutcome {
  /** The ruling; its vocabulary has no approving member. */
  readonly ruling: AutoReviewRuling
  /** The claim, unchanged: an automatic answer never moves a review. */
  readonly claim: ReviewClaim
}

/**
 * The scope of the session a review runs in (E-21).
 *
 * Data, not a comment: the session starter composes the review session from this
 * value, so "the reviewer cannot write" is a property of what it was handed.
 */
export interface ReviewRunScope {
  /** Review the session belongs to. */
  readonly reviewId: ReviewId
  /** Task under review. */
  readonly taskId: TaskId
  /** Attempt under review. */
  readonly attemptId: AttemptId
  /** Workspace the session is bound to (§52). */
  readonly workspaceId: WorkspaceId
  /** Durable identity of the reviewer. */
  readonly reviewerId: AgentId
  /** Worker identity the review may approve; never the reviewer's own work. */
  readonly workerAgentId: AgentId
  /** Agent preset the session is composed from. */
  readonly agentPreset: string
  /** §14 pool the review is drawn from. */
  readonly pool: string
  /** §22.2 purpose of the session. */
  readonly purpose: SessionPurpose
  /** Harness policy in force: always {@link REVIEW_HARNESS_POLICY}. */
  readonly permission: string
  /** Permissions the reviewer holds. */
  readonly permissions: readonly Permission[]
  /** True: §22.2 gives every review a session of its own. */
  readonly fresh: boolean
  /** False: a review session never carries the worker's transcript. */
  readonly carriesTranscript: boolean
  /** The frozen evidence package the session reads. */
  readonly evidence: ReviewEvidencePackage
}

/**
 * The queue's surface.
 *
 * Every method answers with a {@link Result}; a refusal is a typed code from §42
 * rather than an exception, because the caller of a review decision is a
 * scheduler, a surface, or a reconciler, and each of them branches on the code.
 */
export interface ReviewQueue {
  /** Queue a review of a settled attempt, idempotently per `(attemptId, headSha)`. */
  requestReview(command: RequestReviewCommand): Promise<Result<ReviewRequestOutcome>>
  /** Claim a queued review for an independent, read-only reviewer. */
  claimReview(command: ClaimReviewCommand): Result<ReviewProgress>
  /** Move a claimed review to `reviewing`: the point where a session may start. */
  beginReviewing(command: ReviewRevisionCommand): Result<ReviewProgress>
  /** Record the reviewer's verdict and move the review accordingly (E-22). */
  submitVerdict(command: SubmitVerdictCommand): Promise<Result<ReviewVerdictOutcome>>
  /** Ask for more evidence; the machine requires findings for it. */
  requestMoreEvidence(command: ReviewFindingsCommand): Result<ReviewProgress>
  /** Return a review that needed evidence to `reviewing`; creates no attempt (E-24). */
  provideEvidence(command: ReviewRevisionCommand): Result<ReviewProgress>
  /** Confirm or give an approval, re-reading the artifact through `GitPort` (E-23). */
  approveReview(command: ApproveReviewCommand): Promise<Result<ReviewApprovalOutcome>>
  /** Reject the work: the task asks for changes and a new attempt is created (E-24). */
  rejectReview(command: RejectReviewCommand): Promise<Result<ReviewRejectionOutcome>>
  /** Escalate to a human: the task enters `needs-attention` with a named reason (§28). */
  escalateReview(command: EscalateReviewCommand): Promise<Result<ReviewEscalationOutcome>>
  /**
   * Record a review whose run ended without a ruleable verdict as a human
   * escalation (T05-D2b): walk the claim (a `queued` review through the trusted
   * pre-claim walk, a held one through `beginReviewing`), then move it — and its
   * task — exactly as {@link escalateReview} does, with **no** §28 gate. A held
   * review this caller does not own is refused; a `queued` review needs
   * `expectedReviewerId` so the trusted holder is the failed run's identity.
   */
  escalateUnresolvedReview(command: EscalateUnresolvedReviewCommand): Promise<Result<ReviewEscalationOutcome>>
  /**
   * Withdraw one review because the work it was about was cancelled (D-16).
   *
   * A review that is already `cancelled` answers its claim unchanged (the
   * request is satisfied), any other terminal state answers the claim as it
   * stands, and `approved` is refused `TASK_CONFLICT`: an approval may already
   * be integrated, so withdrawing it afterwards would misstate the repository.
   * The CAS on `revision` is what keeps this command and a concurrent reviewer
   * from both winning. It returns the claim rather than a `ReviewProgress`
   * because a withdrawn **queued** review has no reviewer, and the `Review`
   * contract value cannot exist without one.
   */
  cancelReview(command: CancelReviewCommand): Result<ReviewClaim>
  /** Hand an automatic approver's answer to the D15 rule; it never moves the review. */
  ruleOnAutomaticVerdict(command: AutomaticVerdictCommand): Result<AutomaticVerdictOutcome>
  /** One review, if it exists. */
  reviewOf(reviewId: ReviewId): ReviewClaim | undefined
  /** Every review of one task, oldest first. */
  queueOf(taskId: TaskId): readonly ReviewClaim[]
  /**
   * Every review that still holds a slot, oldest first.
   *
   * This is what the scheduler draws its §16.3 review work from: the rows whose
   * state is `queued` are the reviews waiting for a reviewer, and the ones under
   * way are the review-pool occupancy of §14.
   */
  liveReviews(workspaceId?: WorkspaceId): readonly ReviewClaim[]
  /**
   * Every review whose verdict is `approved`, oldest first.
   *
   * This is the durable source of "what may be integrated": an approval is the
   * point where a settled attempt stops being work and becomes a candidate for
   * the target branch. The integration continuation reads it to find the reviews
   * whose task is `approved` and whose integration operation does not exist yet;
   * the queue itself moves nothing, because the Task Graph owns the task state and
   * the integration ledger owns the operation.
   *
   * The claim carries the artifact the reviewer approved (`headSha`/`diffHash`),
   * which is exactly what the integrator's admission binds a landing to, so a
   * caller does not need a second read of the attempt.
   * @param workspaceId - restrict the answer to one workspace (§31).
   */
  approvedReviews(workspaceId?: WorkspaceId): readonly ReviewClaim[]
  /** The frozen evidence package of one review, fingerprint verified. */
  evidenceOf(reviewId: ReviewId): ReviewEvidencePackage | undefined
  /** The stored verdict payload of one review. */
  verdictOf(reviewId: ReviewId): ReviewVerdictPayload | undefined
  /** The stored approval record of one review, when one was given. */
  approvalOf(reviewId: ReviewId): ArtifactRef | undefined
  /** The session scope of a claimed review; absent before a reviewer holds it. */
  scopeOf(reviewId: ReviewId): ReviewRunScope | undefined
  /** Every attempt of a task, oldest first. */
  attemptsOf(taskId: TaskId): readonly AttemptRecord[]
  /**
   * Every attempt of the given tasks, oldest first per task, in **one statement**
   * (T10).
   *
   * The batched form of {@link attemptsOf}, for a reader that answers for a whole
   * board: the board reads up to 200 cards per snapshot, and a per-task call
   * costs one statement per attempt plus one per task. The caller bounds the id
   * list; ids are bound parameters, never interpolated into SQL.
   * @param taskIds - tasks whose attempts are wanted; duplicates are collapsed.
   * @returns every task id mapped to its attempts (empty when it has none).
   */
  attemptsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, readonly AttemptRecord[]>
  /**
   * The latest claim of each given task, in **one statement** (T10).
   *
   * "Latest" is the row with the greatest `updated_at` — the same rule the
   * board's review fact uses, and **not** "the last requested": an escalation
   * writes on an older claim and moves its `updated_at`, so that claim becomes the
   * latest even though a newer review was requested afterwards. The rule is "last
   * touched", and the board's test pins a case where `updated_at` and
   * `requested_at` disagree (review fix N5).
   * @param taskIds - tasks whose latest claim is wanted.
   */
  latestClaimsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, ReviewClaim>
  /**
   * The frozen evidence packages of the given reviews, in **one statement**
   * (T10).
   *
   * The batched form of {@link evidenceOf}: one `review_id IN (…)` statement over
   * the claim table's evidence column. A package whose fingerprint no longer
   * holds is refused exactly as {@link evidenceOf} refuses it — an unreadable
   * package is not silently dropped.
   * @param reviewIds - reviews whose packages are wanted.
   */
  evidenceForReviews(reviewIds: readonly ReviewId[]): ReadonlyMap<ReviewId, ReviewEvidencePackage>
  /**
   * The stored approval records of the given reviews, in **one statement** (T10).
   * @param reviewIds - reviews whose approvals are wanted.
   */
  approvalsForReviews(reviewIds: readonly ReviewId[]): ReadonlyMap<ReviewId, ArtifactRef>
  /** The live attempt of a task, if it has one (E-19 (е)). */
  liveAttemptOf(taskId: TaskId): AttemptRecord | undefined
  /** The context port a new attempt discovers the previous review's findings through. */
  handoff(): ContextProviderPort
}

/** The canonical JSON of a value: object keys sorted, `undefined` dropped. */
function canonical(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(entry => canonical(entry)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

/** SHA-256 of a document's canonical form, lowercase hex. */
function fingerprintOf(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

/**
 * Parse the `escalation` column into the request the queue recorded, when it is
 * readable.
 *
 * The column is additive: a row that never escalated has NULL, and a row this
 * build cannot read (a future {@link AttentionRequest} shape, or corruption)
 * simply carries no escalation rather than failing every read of the table —
 * the same "absent fact" semantics the board's attention read uses. Every field
 * is checked because the value is stored JSON, not a typed column.
 * @param text - the raw column value.
 * @returns the frozen request, or `undefined` when the column holds none this build understands.
 */
function storedEscalation(text: string | null): AttentionRequest | undefined {
  if (text === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const request = parsed as AttentionRequest
  if (
    typeof request.taskId !== 'string'
    || typeof request.reason !== 'string'
    || !(NEEDS_ATTENTION_REASONS as readonly string[]).includes(request.reason)
    || typeof request.detail !== 'string'
    || typeof request.requestedAt !== 'number'
    || (request.gate !== undefined && typeof request.gate !== 'string')
  ) {
    return undefined
  }
  return Object.freeze({
    taskId: request.taskId,
    reason: request.reason,
    ...(request.gate === undefined ? {} : { gate: request.gate }),
    detail: request.detail,
    requestedAt: request.requestedAt,
  })
}

/** Read one row into the stored claim shape. */
function rowToClaim(row: ClaimRow): ReviewClaim {
  const escalation = storedEscalation(row.escalation ?? null)
  return Object.freeze({
    reviewId: String(row.review_id),
    attemptId: String(row.attempt_id),
    taskId: String(row.task_id),
    workspaceId: String(row.workspace_id),
    workerAgentId: String(row.worker_agent_id),
    headSha: String(row.head_sha),
    diffHash: String(row.diff_hash),
    state: String(row.state) as Review['state'],
    revision: Number(row.revision),
    ...(row.reviewer_id === null ? {} : { reviewerId: String(row.reviewer_id) }),
    requestedAt: Number(row.requested_at),
    ...(row.settled_at === null ? {} : { settledAt: Number(row.settled_at) }),
    updatedAt: Number(row.updated_at),
    ...(escalation === undefined ? {} : { escalation }),
  })
}

/** Refuse with a typed §42 code. */
function refuse<T>(
  code: MyWorkErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
  meta: OperationMeta,
): Result<T> {
  return fail(new MyWorkError(code, message, { details }), meta)
}

/** Parse a stored JSON document, refusing a row this queue cannot read. */
function parseStored<T>(what: string, column: string, text: string): T {
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new ExecutionError('conflict', `dsh-mywork: the ${column} of ${what} is not readable JSON`, {
      details: { what, column },
      cause: error,
    })
  }
}

/** `?, ?, …` placeholders for an `IN (…)` list: ids are bound, never interpolated. */
function placeholdersOf(ids: readonly string[]): string {
  return ids.map(() => '?').join(', ')
}

/**
 * Verify one stored evidence package against its own fingerprint.
 *
 * The fingerprint is over the canonical form without the fingerprint field, so a
 * row edited after it was frozen is refused rather than served as evidence. Shared
 * by the single-review read and the batched read (T10) so both refuse alike.
 * @param reviewId - review the package belongs to, for the refusal.
 * @param stored - the parsed package as stored.
 */
function verifiedEvidence(reviewId: ReviewId, stored: ReviewEvidencePackage): ReviewEvidencePackage {
  const { fingerprint, ...rest } = stored
  if (fingerprintOf(rest) !== fingerprint) {
    throw new ExecutionError(
      'conflict',
      `dsh-mywork: the evidence package of review "${reviewId}" does not match its fingerprint`,
      { details: { reviewId, fingerprint } },
    )
  }
  return Object.freeze({ ...rest, fingerprint })
}

/**
 * Accept an artifact reference that is both well-shaped **and** really stored (R-79).
 *
 * Shape is not authenticity. A reference that only passed a shape check can name an
 * artifact nobody ever wrote, or bytes stored under a different hash, and the review
 * would then rest on a package that cannot be reconstructed afterwards. The test is
 * the evidence layer's own admission test — `getArtifact` — so existence, hash
 * agreement, and byte integrity are decided by the owner of the artifacts table
 * rather than by a second opinion kept here.
 *
 * The refusal stays inside the frozen vocabulary: `CONTRACT_MISMATCH` carrying the
 * offending `field` and one of two reasons. There is no new §42 code, and the
 * evidence layer's own codes stay local to it (`evidence/errors.ts`): a reference the
 * store cannot hand over is "not stored", one whose bytes disagree with their hash is
 * a "hash mismatch", and a failure of the store itself is not a verdict about the
 * reference and is left to propagate.
 *
 * The transaction belongs to the caller: `store.transaction` neither nests nor
 * survives an `await` (`storage/src/store.ts`), and this read has to be part of the
 * same unit of work as the row it guards.
 * @param tx - the already-open transaction of the calling operation.
 * @param value - the caller's reference, of unknown shape.
 * @param field - evidence field the reference came from, for the refusal.
 * @param meta - operation identity.
 */
function readArtifactRef(tx: SqlExecutor, value: unknown, field: string, meta: OperationMeta): Result<ArtifactRef> {
  if (typeof value !== 'object' || value === null) {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field} must be an artifact reference`, { field }, meta)
  }
  const ref = value as { readonly artifactId?: unknown; readonly hash?: unknown }
  if (typeof ref.artifactId !== 'string' || ref.artifactId.trim() === '') {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field}.artifactId must be a non-empty string`, { field }, meta)
  }
  if (typeof ref.hash !== 'string' || ref.hash.trim() === '') {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field}.hash must be a non-empty string`, { field }, meta)
  }
  const accepted: ArtifactRef = Object.freeze({ artifactId: ref.artifactId, hash: ref.hash })
  try {
    getArtifact(tx, accepted)
  } catch (error) {
    if (!isEvidenceError(error)) throw error
    const reason = error.code === 'hash-mismatch' ? 'artifact-hash-mismatch' : 'artifact-not-stored'
    return refuse(
      'CONTRACT_MISMATCH',
      `dsh-mywork: ${field} names artifact "${accepted.artifactId}", which the store cannot hand over for review: ${error.message}`,
      { field, reason },
      meta,
    )
  }
  return ok(accepted, meta)
}

/** Reject a value that is not a reviewed artifact (head SHA plus diff hash). */
function readReviewedArtifact(value: unknown, field: string, meta: OperationMeta): Result<ReviewedArtifact> {
  if (typeof value !== 'object' || value === null) {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field} must be a reviewed artifact`, { field }, meta)
  }
  const artifact = value as { readonly headSha?: unknown; readonly diffHash?: unknown }
  if (typeof artifact.headSha !== 'string' || artifact.headSha.trim() === '') {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field}.headSha must be a non-empty string`, { field }, meta)
  }
  if (typeof artifact.diffHash !== 'string' || artifact.diffHash.trim() === '') {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field}.diffHash must be a non-empty string`, { field }, meta)
  }
  return ok(Object.freeze({ headSha: artifact.headSha, diffHash: artifact.diffHash }), meta)
}

/** Read the commands of a verdict draft. */
function readCommands(value: unknown, meta: OperationMeta): Result<readonly ReviewCommandOutcome[]> {
  if (value === undefined) return ok(Object.freeze([]), meta)
  if (!Array.isArray(value)) {
    return refuse('CONTRACT_MISMATCH', 'dsh-mywork: verdict commands must be an array', {}, meta)
  }
  const commands: ReviewCommandOutcome[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: a verdict command must be an object', {}, meta)
    }
    const command = entry as Record<string, unknown>
    if (typeof command['command'] !== 'string' || command['command'].trim() === '') {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: a verdict command needs the command that was run', {}, meta)
    }
    if (!Number.isSafeInteger(command['exitCode'])) {
      return refuse(
        'CONTRACT_MISMATCH',
        'dsh-mywork: a verdict command needs the integer exit code it settled with',
        { command: command['command'] },
        meta,
      )
    }
    if (typeof command['observation'] !== 'string') {
      return refuse(
        'CONTRACT_MISMATCH',
        'dsh-mywork: a verdict command needs the observation it produced',
        { command: command['command'] },
        meta,
      )
    }
    commands.push(
      Object.freeze({
        command: command['command'],
        exitCode: Number(command['exitCode']),
        observation: command['observation'],
      }),
    )
  }
  return ok(Object.freeze(commands), meta)
}

/** Read the findings of a verdict draft, closing severity and status. */
function readFindings(value: unknown, meta: OperationMeta): Result<readonly ReviewFinding[]> {
  if (value === undefined) return ok(Object.freeze([]), meta)
  if (!Array.isArray(value)) {
    return refuse('CONTRACT_MISMATCH', 'dsh-mywork: verdict findings must be an array', {}, meta)
  }
  const findings: ReviewFinding[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: a finding must be an object', {}, meta)
    }
    const finding = entry as Record<string, unknown>
    const id = finding['id']
    if (typeof id !== 'string' || id.trim() === '') {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: a finding needs a non-empty id', {}, meta)
    }
    const severity = finding['severity']
    if (typeof severity !== 'string' || !(REVIEW_FINDING_SEVERITIES as readonly string[]).includes(severity)) {
      return refuse(
        'CONTRACT_MISMATCH',
        `dsh-mywork: finding "${id}" needs a severity of ${REVIEW_FINDING_SEVERITIES.join(', ')}`,
        { finding: id, severity: typeof severity === 'string' ? severity : null, allowed: [...REVIEW_FINDING_SEVERITIES] },
        meta,
      )
    }
    const summary = finding['summary']
    if (typeof summary !== 'string' || summary.trim() === '') {
      return refuse('CONTRACT_MISMATCH', `dsh-mywork: finding "${id}" needs a non-empty summary`, { finding: id }, meta)
    }
    const status = finding['status']
    if (typeof status !== 'string' || !(REVIEW_FINDING_STATUSES as readonly string[]).includes(status)) {
      return refuse(
        'CONTRACT_MISMATCH',
        `dsh-mywork: finding "${id}" needs a status of ${REVIEW_FINDING_STATUSES.join(', ')}`,
        { finding: id, status: typeof status === 'string' ? status : null, allowed: [...REVIEW_FINDING_STATUSES] },
        meta,
      )
    }
    const location = finding['location']
    const detail = finding['detail']
    if (location !== undefined && typeof location !== 'string') {
      return refuse(
        'CONTRACT_MISMATCH',
        `dsh-mywork: finding "${id}" carries a location that is not a string`,
        { finding: id },
        meta,
      )
    }
    if (detail !== undefined && typeof detail !== 'string') {
      return refuse('CONTRACT_MISMATCH', `dsh-mywork: finding "${id}" carries a detail that is not a string`, { finding: id }, meta)
    }
    findings.push(
      Object.freeze({
        id,
        severity: severity as ReviewFinding['severity'],
        summary,
        status: status as ReviewFinding['status'],
        ...(location === undefined ? {} : { location }),
        ...(detail === undefined ? {} : { detail }),
      }),
    )
  }
  return ok(Object.freeze(findings), meta)
}

/** Read the claims a reviewer could not reproduce. */
function readUnverified(value: unknown, meta: OperationMeta): Result<readonly ReviewUnverifiedClaim[]> {
  if (value === undefined) return ok(Object.freeze([]), meta)
  if (!Array.isArray(value)) {
    return refuse('CONTRACT_MISMATCH', 'dsh-mywork: verdict unverified claims must be an array', {}, meta)
  }
  const claims: ReviewUnverifiedClaim[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: an unverified claim must be an object', {}, meta)
    }
    const claim = entry as Record<string, unknown>
    if (typeof claim['claim'] !== 'string' || claim['claim'].trim() === '') {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: an unverified claim needs the claim it is about', {}, meta)
    }
    if (typeof claim['reason'] !== 'string' || claim['reason'].trim() === '') {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: an unverified claim needs why it could not be reproduced', {}, meta)
    }
    const command = claim['command']
    if (command !== undefined && typeof command !== 'string') {
      return refuse('CONTRACT_MISMATCH', 'dsh-mywork: an unverified claim carries a command that is not a string', {}, meta)
    }
    claims.push(
      Object.freeze({
        claim: claim['claim'],
        reason: claim['reason'],
        ...(command === undefined ? {} : { command }),
      }),
    )
  }
  return ok(Object.freeze(claims), meta)
}

/** Read an array of strings. */
function readStrings(value: unknown, field: string, meta: OperationMeta): Result<readonly string[]> {
  if (value === undefined) return ok(Object.freeze([]), meta)
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    return refuse('CONTRACT_MISMATCH', `dsh-mywork: ${field} must be an array of strings`, { field }, meta)
  }
  return ok(Object.freeze([...value] as string[]), meta)
}

/**
 * Read a verdict draft, closing every dictionary it carries (E-22 (а), (б)).
 *
 * The identity fields are refused rather than ignored: a draft that carries
 * `reviewed`, `reviewId`, or a reviewer identity is a caller trying to state
 * what only the queue may state.
 * @param value - the draft as the reviewer stated it.
 * @param meta - operation identity.
 */
export function readReviewVerdictDraft(value: unknown, meta: OperationMeta): Result<ReviewVerdictDraft> {
  if (typeof value !== 'object' || value === null) {
    return refuse('CONTRACT_MISMATCH', 'dsh-mywork: a review verdict draft must be an object', {}, meta)
  }
  const draft = value as Record<string, unknown>
  const declared = ['verdict', 'justification', 'commands', 'findings', 'unverified', 'limitations']
  for (const key of Object.keys(draft)) {
    if (!declared.includes(key)) {
      return refuse(
        'CONTRACT_MISMATCH',
        `dsh-mywork: a review verdict draft carries no "${key}"; the queue fills the identity and the reviewed artifact itself`,
        { field: key, declared },
        meta,
      )
    }
  }
  const verdict = draft['verdict']
  if (typeof verdict !== 'string' || !(REVIEW_VERDICTS as readonly string[]).includes(verdict)) {
    return refuse(
      'CONTRACT_MISMATCH',
      `dsh-mywork: a review verdict must be one of ${REVIEW_VERDICTS.map(entry => `"${entry}"`).join(', ')}`,
      { verdict: typeof verdict === 'string' ? verdict : null, allowed: [...REVIEW_VERDICTS] },
      meta,
    )
  }
  const justification = draft['justification']
  if (typeof justification !== 'string' || justification.trim() === '') {
    return refuse('CONTRACT_MISMATCH', 'dsh-mywork: a review verdict needs a non-empty justification', {}, meta)
  }
  const commands = readCommands(draft['commands'], meta)
  if (!commands.ok) return fail(commands.error, meta)
  const findings = readFindings(draft['findings'], meta)
  if (!findings.ok) return fail(findings.error, meta)
  const unverified = readUnverified(draft['unverified'], meta)
  if (!unverified.ok) return fail(unverified.error, meta)
  const limitations = readStrings(draft['limitations'], 'limitations', meta)
  if (!limitations.ok) return fail(limitations.error, meta)

  return ok(
    Object.freeze({
      verdict: verdict as ReviewVerdict,
      justification,
      commands: commands.value,
      findings: findings.value,
      unverified: unverified.value,
      limitations: limitations.value,
    }),
    meta,
  )
}

/**
 * The review loops a task may consume.
 *
 * The §30 budget of the task is the authority, and on this seam the number is
 * `maxReviewLoops`: how many reviews a task may burn is not how many attempts it
 * may make. §17 declares them separately — 8 attempts, 4 review loops — so reading
 * `maxAttempts` here made a budget of one attempt mean one review loop. Attempts
 * are bounded by the claim path that creates them; this function answers only for
 * the loop.
 *
 * A budget that declares no `maxReviewLoops` falls through to the deployment's own
 * reserve, and the number is reported in the outcome so no caller has to guess
 * which limit applied.
 * @param budget - the task's §30 limits, when the caller read them.
 * @param fallback - the deployment's own reserve, when it stated one.
 */
export function resolveReviewLoopLimit(budget: BudgetLimits | undefined, fallback: number | undefined): number {
  const declared = budget?.maxReviewLoops
  if (declared !== undefined) return declared
  return fallback ?? DEFAULT_MAX_REVIEW_LOOPS
}

/** The machine's reading of a verdict: the state it moves the review to. */
function verdictTarget(verdict: ReviewVerdict): 'approved' | 'rejected' {
  return (REVIEW_VERDICTS_PASSING as readonly string[]).includes(verdict) ? 'approved' : 'rejected'
}

/** The summary the review contract records for a stored verdict. */
function verdictSummary(payload: ReviewVerdictPayload): string {
  if (payload.findings.length === 0) return payload.justification
  return payload.findings.map(finding => `${finding.severity}: ${finding.summary}`).join('; ')
}

/** The context class findings travel to the next attempt as (§21.3). */
const HANDOFF_FINDINGS_KIND = 'raw-evidence'

/** The context class a checkpoint travels to the next attempt as (§21.3). */
const HANDOFF_CHECKPOINT_KIND = 'execution-state'

/** Build the candidates a new attempt discovers after a rejection (§21, E-24). */
function buildHandoff(
  claim: ReviewClaim,
  findings: ReviewFindings,
  checkpoint: ArtifactRef | undefined,
  at: EpochMs,
): readonly ContextCandidate[] {
  const scopes = Object.freeze([
    Object.freeze({ kind: 'task', id: claim.taskId }),
    Object.freeze({ kind: 'attempt', id: claim.attemptId }),
    Object.freeze({ kind: 'review', id: claim.reviewId }),
  ])
  const findingsUri = `review-findings:${claim.reviewId}`
  const body = JSON.stringify({ reviewId: claim.reviewId, summary: findings.summary, at })
  const candidates: ContextCandidate[] = [
    Object.freeze({
      uri: findingsUri,
      source: 'review-reject',
      kind: HANDOFF_FINDINGS_KIND,
      scopes,
      level: 'L2',
      relevance: 1,
      trust: TRUSTED_CONTEXT_TRUST,
      revision: String(claim.revision),
      contentHash: fingerprintOf(body),
      provenance: Object.freeze([
        Object.freeze({ source: 'review-reject', uri: findingsUri, revision: String(claim.revision) }),
      ]),
      content: Object.freeze({ mediaType: 'application/json', text: body }),
      attributes: Object.freeze(
        findings.artifactRef === undefined ? {} : { artifactRef: findings.artifactRef },
      ),
    }),
  ]
  if (checkpoint !== undefined) {
    candidates.push(
      Object.freeze({
        uri: `checkpoint:${checkpoint.artifactId}`,
        source: 'review-reject',
        kind: HANDOFF_CHECKPOINT_KIND,
        scopes,
        level: 'L1',
        relevance: 1,
        trust: TRUSTED_CONTEXT_TRUST,
        contentHash: checkpoint.hash,
        provenance: Object.freeze([
          Object.freeze({
            source: 'artifact',
            uri: `artifact:${checkpoint.artifactId}`,
            revision: checkpoint.hash,
            contentHash: checkpoint.hash,
          }),
        ]),
        attributes: Object.freeze({ artifactId: checkpoint.artifactId, hash: checkpoint.hash }),
      }),
    )
  }
  return Object.freeze(candidates)
}

/** The bodies a handoff provider materializes, keyed by candidate uri. */
function handoffBodies(candidates: readonly ContextCandidate[]): Readonly<Record<string, string>> {
  const bodies: Record<string, string> = {}
  for (const candidate of candidates) {
    if (candidate.content !== undefined) bodies[candidate.uri] = candidate.content.text
  }
  return Object.freeze(bodies)
}

/** The session plan §22.3 gives a rejected attempt's successor. */
function freshSessionPlan(): FreshSessionPlan {
  return Object.freeze({
    trigger: 'reject',
    preservesAttempt: false,
    reusesSession: false,
    createsSession: true,
    carriesCheckpoint: true,
    carriesFindings: true,
    carriesTranscript: false,
  })
}

/**
 * Build the review queue over an open store.
 * @param deps - store, graph, clock, migration, and optional git port.
 * @returns the queue; every call verifies its schema first.
 */
export function createReviewQueue(deps: ReviewQueueDeps): ReviewQueue {
  const { store, graph, clock, migration, git } = deps

  /** Verify the schemas this queue writes through, inside the caller's transaction. */
  function assertSchema(tx: MyWorkTransaction): void {
    assertClaimSchema(tx, [migration, EVIDENCE_TABLES_MIGRATION])
    const table = tx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", REVIEW_CLAIM_TABLE)
    if (table === undefined) {
      throw new ExecutionError(
        'schema-missing',
        `dsh-mywork: the store is missing the "${REVIEW_CLAIM_TABLE}" table; open it with the review-claim migration`,
        { details: { table: REVIEW_CLAIM_TABLE, version: migration.version, name: migration.name } },
      )
    }
  }

  /** Read one claim inside a transaction. */
  function readClaim(tx: MyWorkTransaction, reviewId: ReviewId): ReviewClaim | undefined {
    const row = tx.get(`SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE review_id = ?`, reviewId)
    return row === undefined ? undefined : rowToClaim(row as unknown as ClaimRow)
  }

  /** Read a stored JSON document of one column, parsed and typed by the caller. */
  function readDocument<T>(tx: MyWorkTransaction, reviewId: ReviewId, column: string): T | undefined {
    const row = tx.get(`SELECT ${column} FROM ${REVIEW_CLAIM_TABLE} WHERE review_id = ?`, reviewId)
    const value = row === undefined ? undefined : row[column]
    if (value === undefined || value === null) return undefined
    return parseStored<T>(`review "${reviewId}"`, column, String(value))
  }

  /** The claim after a transition, re-read so the caller sees the stored row. */
  function settledClaim(tx: MyWorkTransaction, reviewId: ReviewId, what: string): ReviewClaim {
    const stored = readClaim(tx, reviewId)
    if (stored === undefined) {
      throw new ExecutionError('conflict', `dsh-mywork: review "${reviewId}" was not found after it ${what}`, {
        details: { reviewId, what },
      })
    }
    return stored
  }

  /** The evidence package of a claim, refused when its fingerprint no longer holds. */
  function evidenceOfClaim(tx: MyWorkTransaction, claim: ReviewClaim): ReviewEvidencePackage | undefined {
    const stored = readDocument<ReviewEvidencePackage>(tx, claim.reviewId, 'evidence')
    return stored === undefined ? undefined : verifiedEvidence(claim.reviewId, stored)
  }

  /**
   * Assemble the evidence package, refusing any incomplete input (E-22).
   *
   * Every reference is admitted through {@link readArtifactRef} against the caller's
   * open transaction, so an incomplete input includes a reference that is not backed
   * by stored bytes (R-79): a package a reviewer could not re-read is not evidence.
   * @param tx - the already-open transaction that will write the claim row.
   * @param claim - the claim the package belongs to.
   * @param input - the references the caller offers.
   * @param assembledAt - clock reading the package is frozen at.
   * @param meta - operation identity.
   */
  function assembleEvidence(
    tx: SqlExecutor,
    claim: ReviewClaim,
    input: ReviewEvidenceInput,
    assembledAt: EpochMs,
    meta: OperationMeta,
    requireDiff = true,
  ): Result<ReviewEvidencePackage> {
    const reviewed = readReviewedArtifact(input?.reviewed, 'evidence.reviewed', meta)
    if (!reviewed.ok) return fail(reviewed.error, meta)
    let diff: ArtifactRef | undefined
    if (requireDiff || input?.diff !== undefined) {
      const ref = readArtifactRef(tx, input?.diff, 'evidence.diff', meta)
      if (!ref.ok) return fail(ref.error, meta)
      diff = ref.value
    }
    const workerReport = readArtifactRef(tx, input?.workerReport, 'evidence.workerReport', meta)
    if (!workerReport.ok) return fail(workerReport.error, meta)
    const contextSnapshot = readArtifactRef(tx, input?.contextSnapshot, 'evidence.contextSnapshot', meta)
    if (!contextSnapshot.ok) return fail(contextSnapshot.error, meta)
    const gates: ArtifactRef[] = []
    for (const [index, gate] of (input?.gates ?? []).entries()) {
      const ref = readArtifactRef(tx, gate, `evidence.gates[${index}]`, meta)
      if (!ref.ok) return fail(ref.error, meta)
      gates.push(ref.value)
    }
    let checkpoint: ArtifactRef | undefined
    if (input?.checkpoint !== undefined) {
      const ref = readArtifactRef(tx, input.checkpoint, 'evidence.checkpoint', meta)
      if (!ref.ok) return fail(ref.error, meta)
      checkpoint = ref.value
    }
    const withoutFingerprint = {
      reviewId: claim.reviewId,
      attemptId: claim.attemptId,
      taskId: claim.taskId,
      reviewed: reviewed.value,
      ...(diff === undefined ? {} : { diff }),
      gates: Object.freeze(gates),
      workerReport: workerReport.value,
      contextSnapshot: contextSnapshot.value,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      assembledAt,
    }
    return ok(Object.freeze({ ...withoutFingerprint, fingerprint: fingerprintOf(withoutFingerprint) }), meta)
  }

  /** The attempt under review, or a refusal that names why the review cannot exist. */
  function requireAttempt(tx: MyWorkTransaction, attemptId: AttemptId, meta: OperationMeta): Result<AttemptRecord> {
    const attempt = readAttempt(tx, attemptId)
    if (attempt === undefined) {
      return refuse(
        'TASK_CONFLICT',
        `dsh-mywork: attempt "${attemptId}" does not exist, so it cannot be reviewed`,
        { attemptId },
        meta,
      )
    }
    if (attempt.settledAt === undefined) {
      return refuse(
        'TASK_CONFLICT',
        `dsh-mywork: attempt "${attemptId}" is still live; a review starts only after the work settled`,
        { attemptId, state: attempt.state },
        meta,
      )
    }
    return ok(attempt, meta)
  }

  /**
   * The review contract value of a stored claim.
   *
   * Only a claimed review has one: the §18.3 contract names the reviewer, and a
   * queued review has none. The refusal is an exception rather than a `Result`
   * because reaching it means the caller applied the machine to a review that
   * nobody holds, which is a defect of this layer and not a domain condition.
   */
  function toReview(claim: ReviewClaim, findings: ReviewFindings | undefined): Review {
    if (claim.reviewerId === undefined) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: review "${claim.reviewId}" has no reviewer, so the state machine cannot be applied to it`,
        { details: { reviewId: claim.reviewId, state: claim.state } },
      )
    }
    return Object.freeze({
      id: claim.reviewId,
      taskId: claim.taskId,
      attemptId: claim.attemptId,
      reviewerId: claim.reviewerId,
      state: claim.state,
      revision: claim.revision,
      requestedAt: claim.requestedAt,
      artifact: Object.freeze({ headSha: claim.headSha, diffHash: claim.diffHash }),
      ...(findings === undefined ? {} : { findings }),
      ...(claim.settledAt === undefined ? {} : { settledAt: claim.settledAt }),
    })
  }

  /** The findings a stored verdict implies, for the review contract value. */
  function findingsOf(tx: MyWorkTransaction, claim: ReviewClaim): ReviewFindings | undefined {
    const payload = readDocument<ReviewVerdictPayload>(tx, claim.reviewId, 'verdict')
    if (payload === undefined) return undefined
    return Object.freeze({
      summary: verdictSummary(payload),
      artifactRef: `review-verdict:${claim.reviewId}:r${claim.revision}`,
    })
  }

  /**
   * Move a stored review with a compare-and-set on the revision the caller read.
   *
   * The `WHERE` clause re-states the condition, so two callers racing for the
   * same review cannot both win and a repeated call changes no row.
   */
  function casClaim(
    tx: MyWorkTransaction,
    claim: ReviewClaim,
    to: Review['state'],
    at: EpochMs,
    patch: {
      readonly reviewerId?: AgentId
      readonly evidence?: string
      readonly verdict?: string
      readonly escalation?: string
      readonly handoff?: string
      readonly settle?: boolean
    } = {},
  ): boolean {
    const changed = tx.run(
      `UPDATE ${REVIEW_CLAIM_TABLE}
          SET state = ?, revision = revision + 1, updated_at = ?,
              reviewer_id = COALESCE(?, reviewer_id),
              evidence    = COALESCE(?, evidence),
              verdict     = COALESCE(?, verdict),
              escalation  = COALESCE(?, escalation),
              handoff     = COALESCE(?, handoff),
              settled_at  = CASE WHEN ? = 1 THEN ? ELSE settled_at END
        WHERE review_id = ? AND revision = ? AND state = ?`,
      to,
      at,
      patch.reviewerId ?? null,
      patch.evidence ?? null,
      patch.verdict ?? null,
      patch.escalation ?? null,
      patch.handoff ?? null,
      patch.settle === true ? 1 : 0,
      at,
      claim.reviewId,
      claim.revision,
      claim.state,
    )
    return changed === 1
  }

  /** Turn a lost compare-and-set into the `STALE_REVISION` the caller acted on. */
  function staleRevision<T>(
    tx: MyWorkTransaction,
    claim: ReviewClaim,
    expected: Revision,
    meta: OperationMeta,
  ): Result<T> {
    const current = readClaim(tx, claim.reviewId)
    return refuse(
      'STALE_REVISION',
      `dsh-mywork: review "${claim.reviewId}" is at revision ${current?.revision ?? claim.revision} in state "${current?.state ?? claim.state}", not revision ${expected} in state "${claim.state}"`,
      {
        reviewId: claim.reviewId,
        expectedRevision: expected,
        observedRevision: claim.revision,
        observedState: claim.state,
        currentRevision: current?.revision ?? null,
        currentState: current?.state ?? null,
      },
      meta,
    )
  }

  /** Apply one pure machine transition to the stored review. */
  function applyTransition(
    tx: MyWorkTransaction,
    claim: ReviewClaim,
    command: Parameters<typeof transitionReview>[1],
    meta: OperationMeta,
  ): Result<ReviewProgress> {
    const transition = transitionReview(toReview(claim, findingsOf(tx, claim)), command, meta)
    if (!transition.ok) return fail(transition.error, meta)
    const to = transition.value.to
    const settle = to === 'approved' || to === 'rejected' || to === 'escalated' || to === 'cancelled'
    if (!casClaim(tx, claim, to, command.at, settle ? { settle: true } : {})) {
      return staleRevision(tx, claim, command.expectedRevision ?? claim.revision, meta)
    }
    const stored = settledClaim(tx, claim.reviewId, `moved to "${to}"`)
    return ok(Object.freeze({ claim: stored, review: toReview(stored, transition.value.review.findings) }), meta)
  }

  /** Store one JSON document as an artifact of the review (§32). */
  function writeArtifact(
    tx: MyWorkTransaction,
    request: { readonly artifactId: string; readonly payload: unknown; readonly contentType: string },
    claim: ReviewClaim,
    at: EpochMs,
    meta: OperationMeta,
  ): Result<ArtifactRef> {
    try {
      const written = putArtifact(
        tx,
        {
          artifactId: request.artifactId,
          kind: 'review-verdict',
          workspaceId: claim.workspaceId,
          correlationId: meta.correlationId,
          contentType: request.contentType,
          bytes: new TextEncoder().encode(JSON.stringify(request.payload)),
          taskId: claim.taskId,
          attemptId: claim.attemptId,
          reviewId: claim.reviewId,
        },
        at,
      )
      return ok(written.ref, meta)
    } catch (error) {
      const code = (error as { readonly code?: unknown }).code
      return refuse(
        'TASK_CONFLICT',
        `dsh-mywork: the artifact "${request.artifactId}" of review "${claim.reviewId}" could not be stored (${String(code ?? 'unknown')})`,
        { reviewId: claim.reviewId, artifactId: request.artifactId, reason: String(code ?? null) },
        meta,
      )
    }
  }

  /** Refuse an automatic actor on a path that decides, in D15's own words (R-42). */
  function refuseAutomatic<T>(
    actor: Extract<ReviewActor, { readonly kind: 'automatic' }>,
    claim: ReviewClaim,
    path: string,
    meta: OperationMeta,
  ): Result<T> {
    const ruling = ruleOnAutoReview({ verdict: actor.verdict, autoReviewActive: actor.autoReviewActive })
    const vocabulary = assertAutoReviewCommand('review.approve', meta)
    return refuse(
      'SECURITY_DENIED',
      `dsh-mywork: an automatic reviewer cannot ${path} review "${claim.reviewId}" (ruling "${ruling.kind}"); its whole vocabulary is ${AUTO_REVIEW_COMMANDS.join(', ')}, and "review.approve" is ${vocabulary.ok ? 'allowed' : 'refused'} for it — D15 keeps approval with a human`,
      {
        reviewId: claim.reviewId,
        path,
        ruling: ruling.kind,
        automaticCommands: [...AUTO_REVIEW_COMMANDS],
        approveAllowedForAutomatic: vocabulary.ok,
      },
      meta,
    )
  }

  /**
   * Admit D15's one command an automatic approver may cause — and only that one.
   *
   * `review.request-changes` is the strongest thing an LLM approver is allowed to
   * reach (core `AUTO_REVIEW_COMMANDS`), and in this queue it is the reject path:
   * the task asks for changes and a new attempt is made. An answer that asks to
   * *allow* is not a change request — it is a decision only a human may take, so
   * it is refused here and the caller raises the §28 request instead.
   */
  function admitAutomaticChangeRequest(
    actor: Extract<ReviewActor, { readonly kind: 'automatic' }>,
    claim: ReviewClaim,
    meta: OperationMeta,
  ): Result<true> {
    const vocabulary = assertAutoReviewCommand('review.request-changes', meta)
    if (!vocabulary.ok) return fail(vocabulary.error, meta)
    const ruling = ruleOnAutoReview({ verdict: actor.verdict, autoReviewActive: actor.autoReviewActive })
    if (ruling.kind === 'denied') return ok(true, meta)
    return refuse(
      'SECURITY_DENIED',
      `dsh-mywork: an automatic reviewer asked to allow review "${claim.reviewId}" and may not turn that into a rejection; the decision escalates to a human (§28 ${ruling.gate}, D15)`,
      {
        reviewId: claim.reviewId,
        path: 'reject',
        ruling: ruling.kind,
        gate: ruling.gate,
        automaticCommands: [...AUTO_REVIEW_COMMANDS],
      },
      meta,
    )
  }

  /** The reviewer grant of an agent actor, or the refusal its provenance earns. */
  function admitReviewer(
    actor: ReviewActor,
    claim: ReviewClaim,
    path: string,
    meta: OperationMeta,
  ): Result<ReviewerGrant> {
    if (actor?.kind === 'automatic') return refuseAutomatic<ReviewerGrant>(actor, claim, path, meta)
    if (actor?.kind !== 'agent') {
      return refuse(
        'SECURITY_DENIED',
        'dsh-mywork: a review decision must state who is making it; an anonymous decision is refused (§31)',
        { reviewId: claim.reviewId, path },
        meta,
      )
    }
    const grant = actor.grant
    const identity = typeof grant?.agentId === 'string' ? grant.agentId : ''
    if (identity.trim() === '') {
      return refuse(
        'SECURITY_DENIED',
        'dsh-mywork: a reviewer must state its durable identity (§13.4)',
        { reviewId: claim.reviewId, path },
        meta,
      )
    }
    const independent = assertReviewerIndependence({ workerAgentId: claim.workerAgentId, reviewerAgentId: identity }, meta)
    if (!independent.ok) return fail(independent.error, meta)
    const readOnly = assertReviewerReadOnly(grant.permissions ?? [], meta)
    if (!readOnly.ok) return fail(readOnly.error, meta)
    // §31: the domain invariant knows `workspace.write`; the contract also names
    // the other two ways a reviewer could change what it reviews — a commit
    // (`git.write`) and a shell — and a grant holding either is refused here, at
    // the admission point, rather than trusted to a prompt.
    const held = grant.permissions ?? []
    const writes = held.filter(permission => IMPLEMENTATION_WRITE_PERMISSIONS.includes(permission))
    if (writes.length > 0) {
      return refuse(
        'SECURITY_DENIED',
        `dsh-mywork: a reviewer must not hold ${writes.join(', ')}; that would let it change the implementation it reviews (§31)`,
        { reviewId: claim.reviewId, path, permissions: [...held], refused: Object.freeze(writes) },
        meta,
      )
    }
    return ok(Object.freeze({ ...grant, agentId: identity }), meta)
  }

  /** The review scope the session starter composes the reviewer's session from. */
  function scopeOfClaim(tx: MyWorkTransaction, claim: ReviewClaim): ReviewRunScope | undefined {
    if (claim.reviewerId === undefined) return undefined
    const evidence = evidenceOfClaim(tx, claim)
    if (evidence === undefined) return undefined
    return Object.freeze({
      reviewId: claim.reviewId,
      taskId: claim.taskId,
      attemptId: claim.attemptId,
      workspaceId: claim.workspaceId,
      reviewerId: claim.reviewerId,
      workerAgentId: claim.workerAgentId,
      agentPreset: REVIEW_AGENT_PRESET,
      pool: REVIEW_POOL,
      purpose: REVIEW_SESSION_PURPOSE,
      permission: REVIEW_HARNESS_POLICY,
      permissions: REVIEWER_DEFAULT_PERMISSIONS,
      fresh: true,
      carriesTranscript: false,
      evidence,
    })
  }

  /**
 * Artifact identity of one approval (§19, E-23).
 *
 * The identity is a function of the review and the exact artifact the approval
 * covers, so the same approval composes the same id — which is what makes a
 * repeat approval read the stored record instead of writing a second one — while
 * another head or another diff composes another id, so two approvals never
 * collide on one artifact. The reviewed SHAs are folded into a fingerprint
 * instead of being spelled out because the evidence schema caps an artifact id
 * at {@link ARTIFACT_ID_MAX_LENGTH} characters and a head plus a diff hash alone
 * is longer than that.
 * @param reviewId - review the approval belongs to.
 * @param artifact - artifact the approval covers.
 * @returns the artifact id, or `undefined` when the review leaves no room for one.
 */
function approvalArtifactId(reviewId: ReviewId, artifact: ReviewedArtifact): string | undefined {
  const prefix = `${APPROVAL_ARTIFACT_PREFIX}${reviewId}:`
  const room = ARTIFACT_ID_MAX_LENGTH - prefix.length
  if (room < APPROVAL_FINGERPRINT_MIN_CHARS) return undefined
  const fingerprint = createHash('sha256')
    .update(`${reviewId}:${artifact.headSha}:${artifact.diffHash}`)
    .digest('hex')
  return `${prefix}${fingerprint.slice(0, Math.min(APPROVAL_FINGERPRINT_CHARS, room))}`
}

/** Write the approval record and remember its identity in the row. */
  function recordApproval(
    tx: MyWorkTransaction,
    claim: ReviewClaim,
    artifact: ReviewedArtifact,
    at: EpochMs,
    meta: OperationMeta,
  ): Result<ArtifactRef> {
    if (claim.reviewerId === undefined) {
      return refuse(
        'TASK_CONFLICT',
        `dsh-mywork: review "${claim.reviewId}" has no reviewer, so no approval can be recorded`,
        { reviewId: claim.reviewId },
        meta,
      )
    }
    const artifactId = approvalArtifactId(claim.reviewId, artifact)
    if (artifactId === undefined) {
      return refuse(
        'TASK_CONFLICT',
        `dsh-mywork: the artifact id of review "${claim.reviewId}" does not fit ${ARTIFACT_ID_MAX_LENGTH} characters, so its approval cannot be stored`,
        { reviewId: claim.reviewId },
        meta,
      )
    }
    const written = writeArtifact(
      tx,
      {
        artifactId,
        contentType: REVIEW_APPROVAL_CONTENT_TYPE,
        payload: Object.freeze({
          schema: REVIEW_APPROVAL_SCHEMA,
          reviewId: claim.reviewId,
          taskId: claim.taskId,
          attemptId: claim.attemptId,
          reviewerId: claim.reviewerId,
          reviewed: artifact,
          at,
        }),
      },
      claim,
      at,
      meta,
    )
    if (!written.ok) return fail(written.error, meta)
    const stored = JSON.stringify({ artifactId: written.value.artifactId, hash: written.value.hash })
    const changed = tx.run(`UPDATE ${REVIEW_CLAIM_TABLE} SET approval = ? WHERE review_id = ?`, stored, claim.reviewId)
    if (changed !== 1) {
      throw new ExecutionError('conflict', `dsh-mywork: the approval of review "${claim.reviewId}" could not be recorded`, {
        details: { reviewId: claim.reviewId },
      })
    }
    return ok(written.value, meta)
  }

  /** How many reviews of a task were rejected, this one included. */
  function rejectedCount(tx: MyWorkTransaction, taskId: TaskId): number {
    const row = tx.get(
      `SELECT COUNT(*) AS rejected FROM ${REVIEW_CLAIM_TABLE} WHERE task_id = ? AND state = 'rejected'`,
      taskId,
    )
    return row === undefined ? 0 : Number(row['rejected'])
  }

  /** Read a task from the graph, turning an unreachable adapter into a typed refusal. */
  async function readTask(taskId: TaskId, meta: OperationMeta): Promise<Result<Task>> {
    try {
      return ok(await graph.get(taskId), meta)
    } catch (error) {
      return refuse(
        'ADAPTER_UNAVAILABLE',
        `dsh-mywork: the task graph could not answer about "${taskId}": ${String((error as Error)?.message ?? error)}`,
        { taskId },
        meta,
      )
    }
  }

  /** Move the task through the graph, tolerating a retry that already moved it. */
  async function moveTask(taskId: TaskId, to: TaskState, meta: OperationMeta): Promise<Result<Task>> {
    const current = await readTask(taskId, meta)
    if (!current.ok) return fail(current.error, meta)
    if (current.value.state === to) return ok(current.value, meta)
    try {
      const moved = await graph.transition({ id: taskId, to, meta, expectedRevision: current.value.revision })
      return ok(moved, meta)
    } catch (error) {
      return refuse(
        'ADAPTER_UNAVAILABLE',
        `dsh-mywork: task "${taskId}" could not be moved to "${to}": ${String((error as Error)?.message ?? error)}`,
        { taskId, to, state: current.value.state },
        meta,
      )
    }
  }

  /**
   * Move a stored claim one edge to `reviewing`, inside a transaction.
   *
   * The transition is the §18.3 machine's, so the edge is legal only from
   * `claimed`/`needs-evidence`; a review with no reviewer is refused (the machine
   * names one, and `toReview` throws without it — a queued review has to be claimed
   * by a reviewer, not started on its own). Shared by {@link ReviewQueue.beginReviewing}
   * and {@link ReviewQueue.escalateUnresolvedReview}, which walks a failed run's
   * claim to the state its escalation can leave from.
   * @param reviewId - review to move.
   * @param expectedRevision - revision the caller observed.
   * @param meta - operation identity carried by the refusal.
   */
  function moveReviewing(
    reviewId: ReviewId,
    expectedRevision: Revision,
    meta: OperationMeta,
  ): Result<ReviewProgress> {
    return store.transaction(tx => {
      assertSchema(tx)
      const claim = readClaim(tx, reviewId)
      if (claim === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${reviewId}" does not exist`, { reviewId }, meta)
      }
      if (claim.reviewerId === undefined) {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${claim.reviewId}" has no reviewer; claim it before starting`,
          { reviewId: claim.reviewId, state: claim.state },
          meta,
        )
      }
      return applyTransition(tx, claim, { to: 'reviewing', expectedRevision, at: clock.now() }, meta)
    })
  }

  /**
   * Claim a queued review for the reviewer whose run failed, trustedly.
   *
   * `claimReview` is the only ordinary way into `claimed`, and it admits a reviewer
   * grant: independence, read-only permission, and the refusals after them. A terminal
   * failure **before** the claim (the queue refused that admission) leaves a queued
   * review beside a failed `review_run`; no later admission can run it — the book
   * answers `duplicate` and only retryable unbound failures reopen — so the review
   * would be stranded with its task in `awaiting-review` and no human ever told.
   *
   * This walk is the escalation path out of that state, not a second way to run a
   * review. Its caller is the controller's own review runner (the only caller of the
   * escalation path); it records the failed run's reviewer as the holder so the
   * machine can apply `queued → claimed`, and the only transitions it enables are the
   * immediate `→ reviewing → escalated` escalation — no verdict, approval, rejection
   * or session grant is reachable from it, and the caller then calls
   * {@link escalateWalked}, which only moves the task to `needs-attention` and stores
   * the catalogue `AttentionRequest`. The reviewer identity is the durable trace of
   * which failed run the review belongs to.
   * @param claim - the queued claim, read by the caller.
   * @param reviewerId - reviewer of the failed run; the trusted holder.
   * @param meta - operation identity.
   */
  function claimQueuedTrustedly(
    claim: ReviewClaim,
    reviewerId: AgentId,
    meta: OperationMeta,
  ): Result<ReviewProgress> {
    return store.transaction(tx => {
      assertSchema(tx)
      const stored = readClaim(tx, claim.reviewId)
      if (stored === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${claim.reviewId}" does not exist`, { reviewId: claim.reviewId }, meta)
      }
      if (stored.state !== 'queued') {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${stored.reviewId}" is "${stored.state}", not "queued"; the trusted pre-claim walk cannot take it`,
          { reviewId: stored.reviewId, state: stored.state },
          meta,
        )
      }
      if (stored.reviewerId !== undefined) {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${stored.reviewId}" is held by "${String(stored.reviewerId)}"; the trusted pre-claim walk does not replace a holder`,
          { reviewId: stored.reviewId, reviewerId: stored.reviewerId },
          meta,
        )
      }
      const changed = tx.run(
        `UPDATE ${REVIEW_CLAIM_TABLE}
            SET reviewer_id = ?, state = 'claimed', revision = revision + 1, updated_at = ?
          WHERE review_id = ? AND state = 'queued' AND revision = ? AND reviewer_id IS NULL`,
        reviewerId,
        clock.now(),
        stored.reviewId,
        stored.revision,
      )
      if (changed !== 1) {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${stored.reviewId}" moved while the trusted pre-claim walk held it`,
          { reviewId: stored.reviewId, expectedRevision: stored.revision },
          meta,
        )
      }
      // The row now carries the failed run's reviewer; the contract value the machine
      // would have produced for `queued → claimed` is rebuilt from the stored row.
      const claimed = settledClaim(tx, stored.reviewId, 'was trustedly claimed')
      return ok(Object.freeze({ claim: claimed, review: toReview(claimed, findingsOf(tx, claimed)) }), meta)
    })
  }

  /**
   * Move one review that is under way to `escalated` and its task to `needs-attention`.
   *
   * The shared half of the queue's two escalations (T05-D2b): the reviewer's own
   * `escalate` verdict, which named a §28 gate, and the runner's unresolved failure,
   * which has none. The task is moved first and idempotently — `moveTask` answers a
   * task already in `needs-attention` as it is — then one transaction settles the
   * review and stores the {@link AttentionRequest}. `gate` is written only when one
   * was actually named: a failure has no §28 category to invent, and the five
   * categories `HUMAN_GATES` freezes in SQL need no sixth.
   * @param claim - the review, read by the caller.
   * @param expectedRevision - revision the caller observed after any walk.
   * @param reason - catalogue reason the task needs attention for.
   * @param gate - the §28 gate a reviewer named, when it named one.
   * @param detail - what the human is being asked, in one line.
   * @param meta - operation identity.
   */
  async function escalateWalked(
    claim: ReviewClaim,
    expectedRevision: Revision,
    reason: NeedsAttentionReason,
    gate: HumanGate | undefined,
    detail: string,
    meta: OperationMeta,
  ): Promise<Result<ReviewEscalationOutcome>> {
    const moved = await moveTask(claim.taskId, 'needs-attention', meta)
    if (!moved.ok) return fail(moved.error, meta)
    const at = clock.now()
    const attention: AttentionRequest = Object.freeze({
      taskId: claim.taskId,
      reason,
      ...(gate === undefined ? {} : { gate }),
      detail,
      requestedAt: at,
    })
    return store.transaction(tx => {
      assertSchema(tx)
      const stored = readClaim(tx, claim.reviewId)
      if (stored === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${claim.reviewId}" does not exist`, { reviewId: claim.reviewId }, meta)
      }
      const escalated = applyTransition(
        tx,
        stored,
        { to: 'escalated', expectedRevision, at },
        meta,
      )
      if (!escalated.ok) return fail(escalated.error, meta)
      tx.run(
        `UPDATE ${REVIEW_CLAIM_TABLE} SET escalation = ? WHERE review_id = ?`,
        JSON.stringify(attention),
        stored.reviewId,
      )
      return ok(
        Object.freeze({
          claim: settledClaim(tx, stored.reviewId, 'was escalated'),
          review: escalated.value.review,
          attention,
        }),
        meta,
      )
    })
  }

  /** Re-verify stored non-diff review evidence refs before letting a non-Git approval land. */
  function verifyNonDiffEvidence(tx: SqlExecutor, stored: ReviewEvidencePackage | undefined, claim: ReviewClaim, meta: OperationMeta): Result<ReviewedArtifact> {
    if (
      stored === undefined
      || stored.reviewed.headSha !== claim.headSha
      || stored.reviewed.diffHash !== claim.diffHash
    ) {
      return refuse(
        'STALE_APPROVAL',
        `dsh-mywork: review "${claim.reviewId}" has no current non-diff evidence package`,
        { reviewId: claim.reviewId },
        meta,
      )
    }
    const refs: readonly (readonly [string, ArtifactRef])[] = [
      ['evidence.workerReport', stored.workerReport],
      ['evidence.contextSnapshot', stored.contextSnapshot],
      ...(stored.diff === undefined ? [] : [['evidence.diff', stored.diff] as const]),
      ...(stored.checkpoint === undefined ? [] : [['evidence.checkpoint', stored.checkpoint] as const]),
      ...stored.gates.map((gate, index) => [`evidence.gates[${index}]`, gate] as const),
    ]
    for (const [field, ref] of refs) {
      const verified = readArtifactRef(tx, ref, field, meta)
      if (!verified.ok) {
        return refuse(
          'STALE_APPROVAL',
          `dsh-mywork: non-diff evidence "${field}" for review "${claim.reviewId}" failed verification: ${verified.error.message}`,
          { reviewId: claim.reviewId, field },
          meta,
        )
      }
    }
    return ok(Object.freeze({ headSha: stored.reviewed.headSha, diffHash: stored.reviewed.diffHash }), meta)
  }

  return {
    async requestReview(command: RequestReviewCommand): Promise<Result<ReviewRequestOutcome>> {
      const meta = command.meta
      const attempt = store.transaction(tx => {
        assertSchema(tx)
        return requireAttempt(tx, command.attemptId, meta)
      })
      if (!attempt.ok) return fail(attempt.error, meta)
      const reviewed = readReviewedArtifact(command?.evidence?.reviewed, 'evidence.reviewed', meta)
      if (!reviewed.ok) return fail(reviewed.error, meta)

      // Full T09 (plan 28 §E1; Lead-approved slice-E scope extension): the §19
      // gate admission verifies the *code* plan. The five non-Git plans record no
      // workspace gate verdicts by design — their worker runs the code gates only
      // for a `git-merge` plan (`worker.ts`'s `gateVerdictsFor`) because their
      // verification is their own required evidence plus the work-acceptance
      // question — so a non-Git attempt can only ever satisfy the strict check by
      // refusing every review. The plan is read from the **durable** attempt row
      // (absent/`NULL` is `code`, the documented back-compat) and only the
      // `git-merge` plan keeps the unchanged gate-results check: the relaxation
      // is plan-scoped and cannot leak to `code`.
      const plan = resolveWorkTypePlan(attempt.value.workType)
      const requireDiff = plan.integration === 'git-merge'
      let admittedGates: readonly GateAdmission['results'][number][] = Object.freeze([])
      if (plan.integration === 'git-merge') {
        // §19, E-17: no passing required gate for this exact head means no review.
        // The gate check is called from here — the review queue is its only caller
        // on the admission path — and a malformed argument is refused rather than
        // thrown, so this method keeps its `Result` contract.
        const gateResults = readGateResults(store, attempt.value.id)
        if (!gateResults.ok) return fail(gateResults.error, meta)
        let gates: Result<GateAdmission>
        try {
          gates = assertGatesSatisfied(attempt.value.id, reviewed.value.headSha, gateResults.value)
        } catch (error) {
          return refuse(
            'CONTRACT_MISMATCH',
            `dsh-mywork: the gates of attempt "${attempt.value.id}" could not be judged for head ${reviewed.value.headSha}: ${String((error as Error)?.message ?? error)}`,
            { attemptId: attempt.value.id, headSha: reviewed.value.headSha },
            meta,
          )
        }
        if (!gates.ok) return fail(gates.error, meta)
        admittedGates = gates.value.results
      }

      // The graph is the authority for the task's state (§7): the queue reads it
      // and refuses, rather than moving the task into a state the worker owns.
      const task = await readTask(attempt.value.taskId, meta)
      if (!task.ok) return fail(task.error, meta)
      if (task.value.state !== 'awaiting-review') {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: task "${attempt.value.taskId}" is in "${task.value.state}"; a review is requested from "awaiting-review"`,
          { taskId: attempt.value.taskId, state: task.value.state },
          meta,
        )
      }

      const at = clock.now()
      return store.transaction(tx => {
        assertSchema(tx)
        const existing = tx.get(
          `SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE attempt_id = ? AND head_sha = ?`,
          attempt.value.id,
          reviewed.value.headSha,
        )
        if (existing !== undefined) {
          const claim = rowToClaim(existing as unknown as ClaimRow)
          const stored = evidenceOfClaim(tx, claim)
          // The offered package is assembled at the stored instant, so a retry of
          // the same request compares its content rather than its assembling time.
          const offered = assembleEvidence(tx, claim, command.evidence, stored?.assembledAt ?? at, meta, requireDiff)
          if (!offered.ok) return fail(offered.error, meta)
          if (stored === undefined || stored.fingerprint !== offered.value.fingerprint) {
            return refuse(
              'TASK_CONFLICT',
              `dsh-mywork: review "${claim.reviewId}" is already queued for this attempt and head with another evidence package; evidence is immutable (§32)`,
              {
                reviewId: claim.reviewId,
                storedFingerprint: stored?.fingerprint ?? null,
                offeredFingerprint: offered.value.fingerprint,
              },
              meta,
            )
          }
          return ok(Object.freeze({ claim, evidence: stored, gates: admittedGates, created: false }), meta)
        }

        const claim: ReviewClaim = Object.freeze({
          reviewId: `R-${randomUUID()}`,
          attemptId: attempt.value.id,
          taskId: attempt.value.taskId,
          workspaceId: attempt.value.workspaceId,
          workerAgentId: attempt.value.agentId,
          headSha: reviewed.value.headSha,
          diffHash: reviewed.value.diffHash,
          state: 'queued',
          revision: 1,
          requestedAt: at,
          updatedAt: at,
        })
        const evidence = assembleEvidence(tx, claim, command.evidence, at, meta, requireDiff)
        if (!evidence.ok) return fail(evidence.error, meta)
        tx.run(
          `INSERT INTO ${REVIEW_CLAIM_TABLE}
             (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash,
              state, revision, reviewer_id, evidence, verdict, escalation, handoff, approval,
              requested_at, settled_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, ?, NULL, ?)`,
          claim.reviewId,
          claim.attemptId,
          claim.taskId,
          claim.workspaceId,
          claim.workerAgentId,
          claim.headSha,
          claim.diffHash,
          claim.state,
          claim.revision,
          JSON.stringify(evidence.value),
          claim.requestedAt,
          claim.updatedAt,
        )
        return ok(Object.freeze({ claim, evidence: evidence.value, gates: admittedGates, created: true }), meta)
      })
    },

    claimReview(command: ClaimReviewCommand): Result<ReviewProgress> {
      const meta = command.meta
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        if (claim === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        // The revision is checked before the state, exactly as `transitionReview`
        // does: a caller that read an older revision is answered with the code
        // that tells it to re-read, not with a conflict it cannot resolve.
        if (command.expectedRevision !== claim.revision) return staleRevision(tx, claim, command.expectedRevision, meta)
        if (claim.state !== 'queued') {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: review "${claim.reviewId}" is in "${claim.state}"; only a queued review is claimed`,
            { reviewId: claim.reviewId, state: claim.state },
            meta,
          )
        }
        if (!canTransitionReview(claim.state, 'claimed')) {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: the review state machine does not move "${claim.state}" to "claimed"`,
            { reviewId: claim.reviewId, from: claim.state },
            meta,
          )
        }
        // E-19 (е): a live worker attempt and a live review of one task are
        // mutually exclusive. The worker side is enforced by the attempt index
        // (§17); this is the review side of the same rule.
        const liveAttempt = readLiveAttempt(tx, claim.taskId)
        if (liveAttempt !== undefined) {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: task "${claim.taskId}" still holds live attempt "${liveAttempt.id}"; a review and a worker attempt are never live at once`,
            { taskId: claim.taskId, attemptId: liveAttempt.id, reviewId: claim.reviewId },
            meta,
          )
        }
        const grant = admitReviewer(command.actor, claim, 'claim', meta)
        if (!grant.ok) return fail(grant.error, meta)
        if (!casClaim(tx, claim, 'claimed', clock.now(), { reviewerId: grant.value.agentId })) {
          return staleRevision(tx, claim, command.expectedRevision, meta)
        }
        const stored = settledClaim(tx, claim.reviewId, 'was claimed')
        return ok(Object.freeze({ claim: stored, review: toReview(stored, findingsOf(tx, stored)) }), meta)
      })
    },

    beginReviewing(command: ReviewRevisionCommand): Result<ReviewProgress> {
      return moveReviewing(command.reviewId, command.expectedRevision, command.meta)
    },

    async submitVerdict(command: SubmitVerdictCommand): Promise<Result<ReviewVerdictOutcome>> {
      const meta = command.meta
      const draft = readReviewVerdictDraft(command.draft, meta)
      if (!draft.ok) return fail(draft.error, meta)
      const at = clock.now()
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        if (claim === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        if (claim.reviewerId === undefined) {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: review "${claim.reviewId}" has no reviewer, so no verdict can be recorded`,
            { reviewId: claim.reviewId, state: claim.state },
            meta,
          )
        }
        const to = verdictTarget(draft.value.verdict)
        const findings = draft.value.findings ?? []
        const machineFindings: ReviewFindings | undefined =
          findings.length === 0
            ? undefined
            : Object.freeze({
                summary: verdictSummary({
                  schema: REVIEW_VERDICT_SCHEMA,
                  reviewId: claim.reviewId,
                  taskId: claim.taskId,
                  attemptId: claim.attemptId,
                  reviewerId: claim.reviewerId,
                  verdict: draft.value.verdict,
                  reviewed: { headSha: claim.headSha, diffHash: claim.diffHash },
                  justification: draft.value.justification,
                  commands: [],
                  findings,
                  unverified: [],
                  limitations: [],
                  at,
                }),
                artifactRef: `review-verdict:${claim.reviewId}:r${command.expectedRevision}`,
              })
        // The state machine decides first: a refusal must leave the row, and the
        // artifact store, exactly as they were (E-22 (д), (е)).
        const moved = applyTransition(
          tx,
          claim,
          {
            to,
            expectedRevision: command.expectedRevision,
            at,
            ...(machineFindings === undefined ? {} : { findings: machineFindings }),
            ...(to === 'approved'
              ? {
                  artifact: Object.freeze({ headSha: claim.headSha, diffHash: claim.diffHash }),
                  workerAgentId: claim.workerAgentId,
                  reviewerPermissions: REVIEWER_DEFAULT_PERMISSIONS,
                }
              : {}),
          },
          meta,
        )
        if (!moved.ok) return fail(moved.error, meta)

        const payload: ReviewVerdictPayload = Object.freeze({
          schema: REVIEW_VERDICT_SCHEMA,
          reviewId: claim.reviewId,
          taskId: claim.taskId,
          attemptId: claim.attemptId,
          reviewerId: claim.reviewerId,
          verdict: draft.value.verdict,
          reviewed: Object.freeze({ headSha: claim.headSha, diffHash: claim.diffHash }),
          justification: draft.value.justification,
          commands: draft.value.commands ?? Object.freeze([]),
          findings: Object.freeze([...findings]),
          unverified: draft.value.unverified ?? Object.freeze([]),
          limitations: draft.value.limitations ?? Object.freeze([]),
          at,
        })
        const artifact = writeArtifact(
          tx,
          {
            artifactId: `review-verdict:${claim.reviewId}:r${command.expectedRevision}`,
            payload,
            contentType: REVIEW_VERDICT_CONTENT_TYPE,
          },
          claim,
          at,
          meta,
        )
        if (!artifact.ok) return fail(artifact.error, meta)
        const recorded = tx.run(
          `UPDATE ${REVIEW_CLAIM_TABLE} SET verdict = ? WHERE review_id = ?`,
          JSON.stringify(payload),
          claim.reviewId,
        )
        if (recorded !== 1) {
          throw new ExecutionError('conflict', `dsh-mywork: the verdict of review "${claim.reviewId}" could not be recorded`, {
            details: { reviewId: claim.reviewId },
          })
        }
        return ok(
          Object.freeze({
            claim: settledClaim(tx, claim.reviewId, 'recorded its verdict'),
            review: moved.value.review,
            payload,
            artifact: artifact.value,
          }),
          meta,
        )
      })
    },

    requestMoreEvidence(command: ReviewFindingsCommand): Result<ReviewProgress> {
      const meta = command.meta
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        if (claim === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        return applyTransition(
          tx,
          claim,
          { to: 'needs-evidence', expectedRevision: command.expectedRevision, at: clock.now(), findings: command.findings },
          meta,
        )
      })
    },

    provideEvidence(command: ReviewRevisionCommand): Result<ReviewProgress> {
      const meta = command.meta
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        if (claim === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        return applyTransition(tx, claim, { to: 'reviewing', expectedRevision: command.expectedRevision, at: clock.now() }, meta)
      })
    },

    async approveReview(command: ApproveReviewCommand): Promise<Result<ReviewApprovalOutcome>> {
      const meta = command.meta
      const loaded = store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        const attempt = claim === undefined ? undefined : readAttempt(tx, claim.attemptId)
        return { claim, attempt }
      })
      const claim = loaded.claim
      if (claim === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
      }
      if (claim.reviewerId === undefined) {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${claim.reviewId}" has no reviewer, so nothing can be approved`,
          { reviewId: claim.reviewId, state: claim.state },
          meta,
        )
      }
      const admitted = admitReviewer(command.actor, claim, 'approve', meta)
      if (!admitted.ok) return fail(admitted.error, meta)
      if (command.actor.kind === 'agent' && admitted.value.agentId !== claim.reviewerId) {
        return refuse(
          'SECURITY_DENIED',
          `dsh-mywork: review "${claim.reviewId}" is held by "${claim.reviewerId}"; "${admitted.value.agentId}" may not approve it`,
          { reviewId: claim.reviewId, reviewerId: claim.reviewerId, approver: admitted.value.agentId },
          meta,
        )
      }

      const plan = resolveWorkTypePlan(loaded.attempt?.workType)
      let gitCurrent: ReviewedArtifact | undefined
      if (plan.integration === 'git-merge') {
        if (git === undefined) {
          return refuse(
            'ADAPTER_UNAVAILABLE',
            "dsh-mywork: approving a review needs the git port, because the artifact is re-read from the checkout rather than taken on the caller's word (§19)",
            { reviewId: command.reviewId },
            meta,
          )
        }
        if (command.worktree === undefined) {
          return refuse(
            'CONTRACT_MISMATCH',
            `dsh-mywork: approving code review "${command.reviewId}" requires the checkout worktree`,
            { reviewId: command.reviewId },
            meta,
          )
        }
        const head = await git.resolveHead(command.worktree.cwd, meta)
        if (!head.ok) return fail(head.error, meta)
        const diff = await git.diffHash(command.worktree.cwd, command.worktree.baseSha, head.value, meta)
        if (!diff.ok) return fail(diff.error, meta)
        gitCurrent = Object.freeze({ headSha: head.value, diffHash: diff.value })
      }
      const at = clock.now()

      return store.transaction(tx => {
        assertSchema(tx)
        const stored = readClaim(tx, command.reviewId)
        if (stored === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        if (command.expectedRevision !== stored.revision) {
          return staleRevision(tx, stored, command.expectedRevision, meta)
        }
        let current: ReviewedArtifact
        if (gitCurrent !== undefined) {
          current = gitCurrent
        } else {
          const verified = verifyNonDiffEvidence(tx, evidenceOfClaim(tx, stored), stored, meta)
          if (!verified.ok) return fail(verified.error, meta)
          current = verified.value
        }
        const review = toReview(stored, findingsOf(tx, stored))

        if (stored.state === 'approved') {
          if (!isReviewApprovalCurrent(review, current)) {
            return refuse(
              'STALE_APPROVAL',
              `dsh-mywork: the approval of review "${stored.reviewId}" covers ${stored.headSha}/${stored.diffHash}, but the checkout is at ${current.headSha}/${current.diffHash}; the work must be reviewed again (§19)`,
              {
                reviewId: stored.reviewId,
                reviewed: { headSha: stored.headSha, diffHash: stored.diffHash },
                current,
              },
              meta,
            )
          }
          const existing = readDocument<StoredApproval>(tx, stored.reviewId, 'approval')
          if (existing !== undefined) {
            return ok(
              Object.freeze({
                claim: stored,
                review,
                artifact: current,
                approval: Object.freeze({ artifactId: existing.artifactId, hash: existing.hash }),
                created: false,
              }),
              meta,
            )
          }
          const recorded = recordApproval(tx, stored, current, at, meta)
          if (!recorded.ok) return fail(recorded.error, meta)
          return ok(
            Object.freeze({ claim: stored, review, artifact: current, approval: recorded.value, created: true }),
            meta,
          )
        }

        if (current.headSha !== stored.headSha || current.diffHash !== stored.diffHash) {
          return refuse(
            'STALE_APPROVAL',
            `dsh-mywork: review "${stored.reviewId}" was requested for ${stored.headSha}/${stored.diffHash}, but the checkout is at ${current.headSha}/${current.diffHash}`,
            {
              reviewId: stored.reviewId,
              reviewed: { headSha: stored.headSha, diffHash: stored.diffHash },
              current,
            },
            meta,
          )
        }
        const moved = applyTransition(
          tx,
          stored,
          {
            to: 'approved',
            expectedRevision: command.expectedRevision,
            at,
            artifact: current,
            workerAgentId: stored.workerAgentId,
            reviewerPermissions: REVIEWER_DEFAULT_PERMISSIONS,
          },
          meta,
        )
        if (!moved.ok) return fail(moved.error, meta)
        const recorded = recordApproval(tx, stored, current, at, meta)
        if (!recorded.ok) return fail(recorded.error, meta)
        return ok(
          Object.freeze({
            claim: moved.value.claim,
            review: moved.value.review,
            artifact: current,
            approval: recorded.value,
            created: true,
          }),
          meta,
        )
      })
    },

    async rejectReview(command: RejectReviewCommand): Promise<Result<ReviewRejectionOutcome>> {
      const meta = command.meta
      const claim = store.transaction(tx => {
        assertSchema(tx)
        return readClaim(tx, command.reviewId)
      })
      if (claim === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
      }
      if (claim.state !== 'reviewing' && claim.state !== 'needs-evidence') {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${claim.reviewId}" is in "${claim.state}"; only a review under way is rejected`,
          { reviewId: claim.reviewId, state: claim.state },
          meta,
        )
      }
      if (command.actor.kind === 'automatic') {
        const door = admitAutomaticChangeRequest(command.actor, claim, meta)
        if (!door.ok) return fail(door.error, meta)
      } else {
        const granted = admitReviewer(command.actor, claim, 'reject', meta)
        if (!granted.ok) return fail(granted.error, meta)
        if (granted.value.agentId !== claim.reviewerId) {
          return refuse(
            'SECURITY_DENIED',
            `dsh-mywork: review "${claim.reviewId}" is held by "${claim.reviewerId}"; "${granted.value.agentId}" may not reject it`,
            { reviewId: claim.reviewId, reviewerId: claim.reviewerId, actor: granted.value.agentId },
            meta,
          )
        }
      }

      const reviewedMeta = store.transaction(tx => {
        assertSchema(tx)
        const reviewedAttempt = readAttempt(tx, claim.attemptId)
        return {
          attempts: tx.all('SELECT attempt_id FROM attempt WHERE task_id = ? ORDER BY created_at, attempt_id', claim.taskId).length,
          reviewedAttempt,
        }
      })
      const needsWorktree = requiresWorktree(reviewedMeta.reviewedAttempt?.workType)
      if (needsWorktree && command.worktree === undefined) {
        return refuse(
          'CONTRACT_MISMATCH',
          `dsh-mywork: rejecting review "${claim.reviewId}" requires the checkout worktree for isolated-session work`,
          { reviewId: claim.reviewId },
          meta,
        )
      }
      const attempts = reviewedMeta.attempts
      const loopLimit = resolveReviewLoopLimit(command.budget, deps.maxReviewLoops)
      const exhausted = attempts >= loopLimit
      const requestedReason = command.attentionReason ?? 'retry-budget-exhausted'
      if (!(NEEDS_ATTENTION_REASONS as readonly string[]).includes(requestedReason)) {
        throw new TypeError(`dsh-mywork: "${String(requestedReason)}" is not a needs-attention reason (v0.2 §5.7)`)
      }
      const at = clock.now()
      const targetState: TaskState = exhausted ? 'needs-attention' : 'changes-requested'
      const moved = await moveTask(claim.taskId, targetState, meta)
      if (!moved.ok) return fail(moved.error, meta)

      const evidence = store.transaction(tx => {
        assertSchema(tx)
        const stored = readClaim(tx, claim.reviewId)
        return stored === undefined ? undefined : evidenceOfClaim(tx, stored)
      })
      const handoff = buildHandoff(claim, command.findings, evidence?.checkpoint, at)

      // The explicit type argument is load-bearing and is erased at runtime: the
      // callback returns a different object literal on each branch (the loop limit,
      // and the registered successor), and without a contextual
      // `Result<ReviewRejectionOutcome>` the two literals infer `unknown`, which the
      // spread below cannot accept and the return type cannot name.
      const settled = store.transaction<Result<ReviewRejectionOutcome>>(tx => {
        assertSchema(tx)
        const stored = readClaim(tx, claim.reviewId)
        if (stored === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        const rejected = applyTransition(
          tx,
          stored,
          { to: 'rejected', expectedRevision: command.expectedRevision, at, findings: command.findings },
          meta,
        )
        if (!rejected.ok) return fail(rejected.error, meta)
        tx.run(
          `UPDATE ${REVIEW_CLAIM_TABLE} SET handoff = ? WHERE review_id = ?`,
          JSON.stringify({ candidates: handoff, bodies: handoffBodies(handoff) } satisfies StoredHandoff),
          stored.reviewId,
        )

        if (exhausted) {
          const attention: AttentionRequest = Object.freeze({
            taskId: stored.taskId,
            reason: requestedReason,
            detail: `task "${stored.taskId}" consumed ${attempts} of ${loopLimit} review loops; a human decides whether the work continues`,
            requestedAt: at,
          })
          tx.run(
            `UPDATE ${REVIEW_CLAIM_TABLE} SET escalation = ? WHERE review_id = ?`,
            JSON.stringify(attention),
            stored.reviewId,
          )
          return ok(
            Object.freeze({
              claim: settledClaim(tx, stored.reviewId, 'was rejected'),
              review: rejected.value.review,
              taskState: targetState,
              ...(command.worktree === undefined ? {} : { worktree: command.worktree }),
              // The limit was reached, so no successor exists and no row was written
              // for one: the field reports a missing successor binding, never a copy.
              worktreeBinding: 'absent' as const,
              handoff,
              attention,
              rejected: rejectedCount(tx, stored.taskId),
              loopLimit,
            }),
            meta,
          )
        }

        // Full T09 (plan 28 §B2/B3): the successor continues the same task's work,
        // so it **inherits** the plan the reviewed attempt recorded durably rather
        // than being defaulted to `code`. Without this, a non-Git task whose review
        // is rejected would resume under a durable code plan while its admission
        // carries the task's real work type, and the worker's durable-vs-admission
        // cross-check would refuse the successor with `work-type-plan-mismatch`.
        // Absent stays absent: a legacy attempt records no plan, and `code` is the
        // documented reading of that.
        const reviewedAttempt = readAttempt(tx, stored.attemptId)
        const attempt: AttemptRecord = Object.freeze({
          id: command.newAttemptId ?? `A-${randomUUID()}`,
          taskId: stored.taskId,
          workspaceId: stored.workspaceId,
          agentId: stored.workerAgentId,
          state: 'created',
          revision: 1,
          fence: allocateFence(tx, stored.taskId, at),
          controllerEpoch: command.controllerEpoch,
          leaseExpiresAt: at + command.leaseMs,
          // The operation this successor is claimed and settled under, and therefore
          // the id the §9 saga derives its audit artifacts from (`record` composes
          // `${auditId}-artifact`, `service.ts`). That derivation caps the id: the
          // longest audit suffix is `-recovered-complete-XXXXXXXX` (28), so
          // `operationId + 37 <= 64` (`evidence/src/metadata.ts:37-40`). The review's
          // own operation id is `review-reject:<reviewId>` — 52 characters, because a
          // review id is `R-<uuid>` and not a bare uuid — and the
          // continuation died on the saga's very first durable write; twelve
          // characters of the review id keep the key deterministic (a repeat of the
          // same rejection is the same operation) and recognisable, because the
          // `review-reject:` prefix the continuation is found by does not move.
          operationId: `review-reject:${stored.reviewId.replace(/-/g, '').slice(0, 12)}`,
          createdAt: at,
          ...(reviewedAttempt?.workType === undefined ? {} : { workType: reviewedAttempt.workType }),
        })
        insertAttempt(tx, attempt)
        // R-81а: the successor is registered with the checkout of the attempt it
        // replaces, so the continuation runs in the same directory rather than in a
        // freshly invented one. The copy is taken from the durable row — the command
        // is not asked, because a `ReviewWorktree` carries no branch — and it is
        // written after `insertAttempt`, never before: `attempt_worktree.attempt_id`
        // is a foreign key and `PRAGMA foreign_keys = ON` (`storage/src/sql.ts`) makes
        // the order load-bearing. A reviewed attempt that holds no row leaves the
        // successor without one: the queue does not fabricate a directory, and the
        // outcome says so.
        const reviewedBinding = needsWorktree ? readAttemptWorktree(tx, stored.attemptId) : undefined
        if (reviewedBinding !== undefined) {
          insertAttemptWorktree(tx, {
            attemptId: attempt.id,
            path: reviewedBinding.path,
            branch: reviewedBinding.branch,
            baseSha: reviewedBinding.baseSha,
            createdAt: at,
          })
        }
        return ok(
          Object.freeze({
            claim: settledClaim(tx, stored.reviewId, 'was rejected'),
            review: rejected.value.review,
            taskState: targetState,
            attempt,
            fence: attempt.fence,
            ...(command.worktree === undefined ? {} : { worktree: command.worktree }),
            worktreeBinding: reviewedBinding === undefined ? ('absent' as const) : ('copied' as const),
            session: freshSessionPlan(),
            handoff,
            rejected: rejectedCount(tx, stored.taskId),
            loopLimit,
          }),
          meta,
        )
      })
      if (!settled.ok) return fail(settled.error, meta)
      // A1 (falsification): the hop below belongs to the non-exhausted branch only.
      // At the limit the task stands in `needs-attention`, no successor exists, and
      // moving it to `ready` would silently withdraw the human escalation `E-24` (ж)
      // requires. The domain allows `needs-attention → ready`, so nothing but this
      // guard stops it.
      if (exhausted) return settled
      // A worktree-isolated successor with no binding row has nothing to be
      // continued into — a worker would refuse it with `NO_WORKTREE`. A
      // `no-worktree` successor holds no row intentionally and reopens cleanly.
      if (needsWorktree && settled.value.worktreeBinding === 'absent') return settled

      // R-81б: the named writer of `changes-requested → ready`. It runs **after** the
      // transaction above has committed, and that order is load-bearing: a scheduler
      // tick that saw the task in `ready` while the successor row was still
      // uncommitted would claim the task and fall over `attempt_task_live_lease`
      // (§17: one live attempt per task) after the task had already moved, leaving a
      // rejected review whose continuation can never start. The hop goes through
      // `moveTask`, which is what makes it idempotent — it returns the task untouched
      // when it already stands in `ready` — and its compare-and-set reads the revision
      // hop (1) produced, since nothing else moves a task out of `changes-requested`.
      const reopened = await moveTask(claim.taskId, 'ready', meta)
      if (!reopened.ok) {
        // The reject is committed and the successor is registered, but the task was
        // not reopened. This is reported as a refusal rather than as a success that
        // pretends the loop continues: no pass enumerates `changes-requested` (the
        // port offers only `ready()`/`blocked()`), so the limitation is named here
        // and in the report rather than hidden.
        return refuse(
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: review "${claim.reviewId}" was rejected and its successor is registered, but task "${claim.taskId}" could not be moved back to "ready": ${reopened.error.message}`,
          { taskId: claim.taskId, reviewId: claim.reviewId, reason: 'continuation-not-moved' },
          meta,
        )
      }
      return ok(Object.freeze({ ...settled.value, taskState: 'ready' as const }), meta)
    },

    async escalateReview(command: EscalateReviewCommand): Promise<Result<ReviewEscalationOutcome>> {
      const meta = command.meta
      if (!(NEEDS_ATTENTION_REASONS as readonly string[]).includes(command.reason)) {
        throw new TypeError(`dsh-mywork: "${String(command.reason)}" is not a needs-attention reason (v0.2 §5.7)`)
      }
      const claim = store.transaction(tx => {
        assertSchema(tx)
        return readClaim(tx, command.reviewId)
      })
      if (claim === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
      }
      return await escalateWalked(
        claim,
        command.expectedRevision,
        command.reason,
        command.gate,
        command.detail,
        meta,
      )
    },

    /**
     * Record a terminal reviewer failure as a human escalation (T05-D2b).
     *
     * The observed revision is enforced first, before any walk and before the task
     * move: the sweep passes the revision it just read, so the main path is unchanged,
     * while a stale caller gets `STALE_REVISION` and nothing moves.
     *
     * The ownership rule is the heart of the held-review path: a claim held by another
     * reviewer belongs to that reviewer's run, so the failure says nothing about this
     * caller's right to move it (`TASK_CONFLICT`, recorded as skipped by the sweep).
     * A **queued** review is the pre-claim failure — no holder exists because the
     * admission itself was refused — and it is escalated through the trusted
     * pre-claim walk ({@link claimQueuedTrustedly}), which requires the failed run's
     * reviewer identity; leaving it queued would strand the review forever.
     *
     * A review that is already past `reviewing` is likewise a conflict: the machine
     * would refuse the edge anyway, but the refusal here says why *before* the task
     * is moved (the one irreversible half of the escalation).
     */
    async escalateUnresolvedReview(command: EscalateUnresolvedReviewCommand): Promise<Result<ReviewEscalationOutcome>> {
      const meta = command.meta
      if (!(NEEDS_ATTENTION_REASONS as readonly string[]).includes(command.reason)) {
        throw new TypeError(`dsh-mywork: "${String(command.reason)}" is not a needs-attention reason (v0.2 §5.7)`)
      }
      const claim = store.transaction(tx => {
        assertSchema(tx)
        return readClaim(tx, command.reviewId)
      })
      if (claim === undefined) {
        return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
      }
      // The command extends `ReviewRevisionCommand`, so the observed revision is a
      // precondition like every other queue command's: a caller that saw another
      // revision is told so before anything moves.
      if (claim.revision !== command.expectedRevision) {
        return refuse(
          'STALE_REVISION',
          `dsh-mywork: review "${claim.reviewId}" is at revision ${claim.revision} in state "${claim.state}", not at the `
            + `revision ${String(command.expectedRevision)} the caller observed; re-read it and escalate again`,
          {
            reviewId: claim.reviewId,
            expectedRevision: command.expectedRevision,
            currentRevision: claim.revision,
            currentState: claim.state,
          },
          meta,
        )
      }
      let revision: Revision = claim.revision
      let state: Review['state'] = claim.state
      if (state === 'queued') {
        // Pre-claim failure: the review must be taken by the trusted walk, which can
        // only happen for the failed run's own reviewer identity.
        const reviewerId = command.expectedReviewerId
        if (reviewerId === undefined) {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: review "${claim.reviewId}" is "queued" and a pre-claim failure is escalated only for the failed run's reviewer; the request names none`,
            { reviewId: claim.reviewId, state: claim.state, reason: 'expected-reviewer-required' },
            meta,
          )
        }
        const trusted = claimQueuedTrustedly(claim, reviewerId, meta)
        if (!trusted.ok) return fail(trusted.error, meta)
        revision = trusted.value.claim.revision
        state = trusted.value.claim.state
      } else if (command.expectedReviewerId !== undefined && claim.reviewerId !== command.expectedReviewerId) {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${claim.reviewId}" is held by "${String(claim.reviewerId ?? '')}", not by the failed run's reviewer "${command.expectedReviewerId}"; its failure is not this review's`,
          { reviewId: claim.reviewId, reviewerId: claim.reviewerId ?? null, expectedReviewerId: command.expectedReviewerId, state: claim.state },
          meta,
        )
      }
      if (state === 'claimed' || state === 'needs-evidence') {
        const began = moveReviewing(claim.reviewId, revision, meta)
        if (!began.ok) return fail(began.error, meta)
        revision = began.value.claim.revision
        state = began.value.claim.state
      }
      if (state !== 'reviewing') {
        return refuse(
          'TASK_CONFLICT',
          `dsh-mywork: review "${claim.reviewId}" is "${state}" and not under way, so a failed run cannot escalate it`,
          { reviewId: claim.reviewId, state },
          meta,
        )
      }
      return await escalateWalked(claim, revision, command.reason, undefined, command.detail, meta)
    },

    cancelReview(command: CancelReviewCommand): Result<ReviewClaim> {
      const meta = command.meta
      if (typeof command.reason !== 'string' || command.reason.trim() === '') {
        return refuse(
          'CONTRACT_MISMATCH',
          `dsh-mywork: withdrawing review "${String(command.reviewId)}" needs a reason`,
          { reviewId: String(command.reviewId), reason: 'cancel-reason-required' },
          meta,
        )
      }
      const at = clock.now()
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        if (claim === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        // A review already withdrawn answers its stored claim: the request is
        // satisfied and the row is the record of the call that won.
        if (claim.state === 'cancelled') return ok(claim, meta)
        // An approval may already be integrated; cancelling it afterwards would
        // misstate the repository. This refusal is the queue's, not the caller's.
        if (claim.state === 'approved') {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: review "${claim.reviewId}" is approved and may already be integrated; it cannot be withdrawn`,
            { reviewId: claim.reviewId, state: claim.state, reason: 'review-approved' },
            meta,
          )
        }
        // Any other terminal state is a review this command is too late for; it
        // is answered as it stands rather than refused (AF design §3.5).
        if (claim.state === 'rejected' || claim.state === 'escalated') return ok(claim, meta)
        // Defence in depth: the edge comes from the §18.3 dictionary, so a state
        // it does not allow to reach `cancelled` is a refusal, not a raw UPDATE.
        if (!canTransitionReview(claim.state, 'cancelled')) {
          return refuse(
            'TASK_CONFLICT',
            `dsh-mywork: review "${claim.reviewId}" cannot move from "${claim.state}" to "cancelled"`,
            { reviewId: claim.reviewId, from: claim.state, to: 'cancelled' },
            meta,
          )
        }
        if (claim.revision !== command.expectedRevision) return staleRevision(tx, claim, command.expectedRevision, meta)
        if (!casClaim(tx, claim, 'cancelled', at, { settle: true })) {
          return staleRevision(tx, claim, command.expectedRevision, meta)
        }
        return ok(settledClaim(tx, claim.reviewId, 'was withdrawn'), meta)
      })
    },

    ruleOnAutomaticVerdict(command: AutomaticVerdictCommand): Result<AutomaticVerdictOutcome> {
      const meta = command.meta
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, command.reviewId)
        if (claim === undefined) {
          return refuse('TASK_CONFLICT', `dsh-mywork: review "${command.reviewId}" does not exist`, { reviewId: command.reviewId }, meta)
        }
        const ruling = ruleOnAutoReview({ verdict: command.verdict, autoReviewActive: command.autoReviewActive })
        return ok(Object.freeze({ ruling, claim }), meta)
      })
    },

    reviewOf(reviewId: ReviewId): ReviewClaim | undefined {
      return store.transaction(tx => {
        assertSchema(tx)
        return readClaim(tx, reviewId)
      })
    },

    queueOf(taskId: TaskId): readonly ReviewClaim[] {
      return store.transaction(tx => {
        assertSchema(tx)
        return Object.freeze(
          tx
            .all(`SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE task_id = ? ORDER BY requested_at, review_id`, taskId)
            .map(row => rowToClaim(row as unknown as ClaimRow)),
        )
      })
    },

    liveReviews(workspaceId?: WorkspaceId): readonly ReviewClaim[] {
      return store.transaction(tx => {
        assertSchema(tx)
        const rows =
          workspaceId === undefined
            ? tx.all(
                `SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE state IN ${LIVE_REVIEW_STATES} ORDER BY requested_at, review_id`,
              )
            : tx.all(
                `SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE state IN ${LIVE_REVIEW_STATES} AND workspace_id = ? ORDER BY requested_at, review_id`,
                workspaceId,
              )
        return Object.freeze(rows.map(row => rowToClaim(row as unknown as ClaimRow)))
      })
    },

    approvedReviews(workspaceId?: WorkspaceId): readonly ReviewClaim[] {
      return store.transaction(tx => {
        assertSchema(tx)
        const rows =
          workspaceId === undefined
            ? tx.all(
                `SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE state = 'approved' ORDER BY requested_at, review_id`,
              )
            : tx.all(
                `SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE state = 'approved' AND workspace_id = ? ORDER BY requested_at, review_id`,
                workspaceId,
              )
        return Object.freeze(rows.map(row => rowToClaim(row as unknown as ClaimRow)))
      })
    },

    evidenceOf(reviewId: ReviewId): ReviewEvidencePackage | undefined {
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, reviewId)
        return claim === undefined ? undefined : evidenceOfClaim(tx, claim)
      })
    },

    verdictOf(reviewId: ReviewId): ReviewVerdictPayload | undefined {
      return store.transaction(tx => {
        assertSchema(tx)
        return readDocument<ReviewVerdictPayload>(tx, reviewId, 'verdict')
      })
    },

    approvalOf(reviewId: ReviewId): ArtifactRef | undefined {
      return store.transaction(tx => {
        assertSchema(tx)
        const stored = readDocument<StoredApproval>(tx, reviewId, 'approval')
        if (stored === undefined || typeof stored.artifactId !== 'string' || stored.artifactId === '') return undefined
        return Object.freeze({ artifactId: stored.artifactId, hash: String(stored.hash ?? '') })
      })
    },

    scopeOf(reviewId: ReviewId): ReviewRunScope | undefined {
      return store.transaction(tx => {
        assertSchema(tx)
        const claim = readClaim(tx, reviewId)
        return claim === undefined ? undefined : scopeOfClaim(tx, claim)
      })
    },

    attemptsOf(taskId: TaskId): readonly AttemptRecord[] {
      return store.transaction(tx => {
        assertSchema(tx)
        const ids = tx
          .all(
            // Fence is the causal attempt sequence for one task. created_at may
            // tie under a fake clock (or a coarse real clock), and attempt_id is
            // identity rather than chronology, so neither can satisfy the
            // public "oldest first" contract as a tie-breaker.
            'SELECT attempt_id FROM attempt WHERE task_id = ? ORDER BY fence, created_at, attempt_id',
            taskId,
          )
          .map(row => String(row['attempt_id']))
        const attempts: AttemptRecord[] = []
        for (const id of ids) {
          const attempt = readAttempt(tx, id)
          if (attempt === undefined) {
            throw new ExecutionError('conflict', `dsh-mywork: attempt "${id}" vanished mid-read`, { details: { attemptId: id } })
          }
          attempts.push(attempt)
        }
        return Object.freeze(attempts)
      })
    },

    attemptsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, readonly AttemptRecord[]> {
      // One statement for the whole batch (T10): the board reads up to 200 cards
      // per snapshot, so a per-task call here would be 200 transactions and, with
      // `attemptsOf`'s row-by-row re-read, hundreds of statements per poll.
      return store.transaction(tx => {
        assertSchema(tx)
        return attemptsForTasks(tx, taskIds)
      })
    },

    latestClaimsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, ReviewClaim> {
      const ids = [...new Set(taskIds)]
      const latest = new Map<TaskId, ReviewClaim>()
      if (ids.length === 0) return latest
      return store.transaction(tx => {
        assertSchema(tx)
        const rows = tx.all(
          `SELECT * FROM ${REVIEW_CLAIM_TABLE} WHERE task_id IN (${placeholdersOf(ids)})
            ORDER BY requested_at, review_id`,
          ...ids,
        )
        for (const row of rows) {
          const claim = rowToClaim(row as unknown as ClaimRow)
          const before = latest.get(claim.taskId)
          // The same "last updated wins" rule the board's review fact uses.
          if (before === undefined || claim.updatedAt >= before.updatedAt) latest.set(claim.taskId, claim)
        }
        return latest
      })
    },

    evidenceForReviews(reviewIds: readonly ReviewId[]): ReadonlyMap<ReviewId, ReviewEvidencePackage> {
      const ids = [...new Set(reviewIds)]
      const packages = new Map<ReviewId, ReviewEvidencePackage>()
      if (ids.length === 0) return packages
      return store.transaction(tx => {
        assertSchema(tx)
        const rows = tx.all(
          `SELECT review_id, evidence FROM ${REVIEW_CLAIM_TABLE} WHERE review_id IN (${placeholdersOf(ids)})`,
          ...ids,
        )
        for (const row of rows) {
          const text = row['evidence']
          if (text === undefined || text === null) continue
          const reviewId = String(row['review_id'])
          packages.set(reviewId, verifiedEvidence(reviewId, parseStored<ReviewEvidencePackage>(`review "${reviewId}"`, 'evidence', String(text))))
        }
        return packages
      })
    },

    approvalsForReviews(reviewIds: readonly ReviewId[]): ReadonlyMap<ReviewId, ArtifactRef> {
      const ids = [...new Set(reviewIds)]
      const approvals = new Map<ReviewId, ArtifactRef>()
      if (ids.length === 0) return approvals
      return store.transaction(tx => {
        assertSchema(tx)
        const rows = tx.all(
          `SELECT review_id, approval FROM ${REVIEW_CLAIM_TABLE} WHERE review_id IN (${placeholdersOf(ids)})`,
          ...ids,
        )
        for (const row of rows) {
          const text = row['approval']
          if (text === undefined || text === null) continue
          const reviewId = String(row['review_id'])
          const stored = parseStored<StoredApproval>(`review "${reviewId}"`, 'approval', String(text))
          if (typeof stored.artifactId !== 'string' || stored.artifactId === '') continue
          approvals.set(reviewId, Object.freeze({ artifactId: stored.artifactId, hash: String(stored.hash ?? '') }))
        }
        return approvals
      })
    },

    liveAttemptOf(taskId: TaskId): AttemptRecord | undefined {
      return store.transaction(tx => {
        assertSchema(tx)
        return readLiveAttempt(tx, taskId)
      })
    },

    handoff(): ContextProviderPort {
      return Object.freeze({
        capabilities: async (): Promise<ContextProviderCapabilities> =>
          Object.freeze({
            levels: Object.freeze(['L1', 'L2'] as const),
            onDemandMaterialization: true,
            classes: Object.freeze([HANDOFF_FINDINGS_KIND, HANDOFF_CHECKPOINT_KIND]),
            scopeKinds: Object.freeze(['task', 'attempt', 'review']),
          }),
        discover: async (request: ContextDiscoveryRequest): Promise<readonly ContextCandidate[]> => {
          const taskScope = request.scopes.find(scope => scope.kind === 'task')
          if (taskScope === undefined) return Object.freeze([])
          return store.transaction(tx => {
            assertSchema(tx)
            const rows = tx.all(
              `SELECT handoff FROM ${REVIEW_CLAIM_TABLE} WHERE task_id = ? AND handoff IS NOT NULL ORDER BY requested_at, review_id`,
              taskScope.id,
            )
            const candidates: ContextCandidate[] = []
            for (const row of rows) {
              const document = parseStored<StoredHandoff>(
                `task "${taskScope.id}"`,
                'handoff',
                String(row['handoff']),
              )
              for (const candidate of document.candidates ?? []) {
                if (request.classes !== undefined && !request.classes.includes(candidate.kind)) continue
                candidates.push(candidate)
              }
            }
            return Object.freeze(candidates)
          })
        },
        materialize: async (request: ContextMaterializeRequest): Promise<ContextMaterialized> => {
          const body = store.transaction(tx => {
            assertSchema(tx)
            for (const row of tx.all(`SELECT review_id, handoff FROM ${REVIEW_CLAIM_TABLE} WHERE handoff IS NOT NULL`)) {
              const document = parseStored<StoredHandoff>(
                `review "${String(row['review_id'])}"`,
                'handoff',
                String(row['handoff']),
              )
              const text = document.bodies?.[request.uri]
              if (text !== undefined) return text
            }
            return undefined
          })
          if (body === undefined) {
            throw new ExecutionError('not-found', `dsh-mywork: no review handoff carries "${request.uri}"`, {
              details: { uri: request.uri, level: request.level },
            })
          }
          return Object.freeze({
            uri: request.uri,
            level: request.level,
            contentHash: fingerprintOf(body),
            content: Object.freeze({ mediaType: 'application/json', text: body }),
            provenance: Object.freeze([Object.freeze({ source: 'review-reject', uri: request.uri })]),
          })
        },
      })
    },
  }
}
