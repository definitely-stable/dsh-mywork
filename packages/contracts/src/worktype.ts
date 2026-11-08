/**
 * Work types and work-type-specific finish criteria (ADR028, plan 26 §B, T09).
 *
 * ADR028 answers a real defect rather than adding a taxonomy for its own sake:
 * §18.1 gives one path `approved → integrating → done`, and §19/§20 describe
 * completion through Git. Research, a document, a manual operation, and an
 * analysis are not finished by merging a patch, so a single "the worker said it
 * is done" criterion would grade every kind of work by the code one. The
 * contract here states, for each of the six closed work types ADR028 names, what
 * evidence completion requires, which verification names apply, how the work is
 * integrated, and when a human accepts it.
 *
 * Two properties are load-bearing:
 *
 * - **The vocabulary is closed.** {@link WORK_TYPES} is exactly the six ADR028
 *   names, {@link VERIFICATION_NAMES} is a closed set of names rather than an
 *   executable, and every {@link FinishCriteria} field is an enum or a frozen
 *   list. Nothing here can express a shell, a command, or free text — §19's
 *   "verification is a typed value" holds for work types too.
 * - **Absence means `code`.** Before T09 a task carried no work type, and every
 *   accepted slice ran the code path. {@link resolveFinishCriteria} is total: an
 *   absent (or unreadable) work type resolves to the `code` criteria, which is
 *   the documented back-compatibility rule of plan 26 §B3. A deployment that
 *   never writes the metadata keeps exactly the behaviour it had.
 *
 * Full T09 (plan 28 §A) completes the picture: it adds the **execution plan**
 * vocabulary ({@link WorkTypeExecution} and {@link WorkTypePlan}), so the plan
 * for a task can be decided from its work type before the claim and recorded
 * once, and it adds the two ports the non-Git completion path reads
 * ({@link WorkAcceptancePort} for the separate human acceptance,
 * `ArtifactPublishPort` in `./publish.ts` for the immutable publication). The
 * criteria and the plan are the same truth: the plan is derived from
 * {@link FINISH_CRITERIA} and adds only the execution axis.
 * @module
 */

import type { ArtifactKind } from './artifact.ts'
import type { AttemptId, TaskId } from './ids.ts'
import type { OperationMeta, Result } from './operation.ts'

/**
 * The six work types of ADR028, in the order its table lists them.
 *
 * Closed on purpose: a seventh name is a contract change with its own criteria
 * row, not a value a caller may invent. `non-git-ops` is a single identifier
 * with a hyphen because the type is a name, not prose.
 */
export type WorkType =
  /** Code: an approved patch merged by Git (§19, §20). */
  | 'code'
  /** Research: a cited report published as an immutable artifact. */
  | 'research'
  /** Analysis: a report whose claims carry their provenance. */
  | 'analysis'
  /** A document: a structured deliverable, published as an artifact. */
  | 'document'
  /** A manual operation: an operator-attested receipt. */
  | 'manual'
  /** Work on a system without Git: an attested command receipt, never a checkout. */
  | 'non-git-ops'

/** Every work type, in the order ADR028 lists them. */
export const WORK_TYPES: readonly WorkType[] = Object.freeze([
  'code',
  'research',
  'analysis',
  'document',
  'manual',
  'non-git-ops',
])

/**
 * Whether a value is one of the six work types.
 * @param value - the value to test.
 */
export function isWorkType(value: unknown): value is WorkType {
  return typeof value === 'string' && (WORK_TYPES as readonly string[]).includes(value)
}

/**
 * The closed verification-name vocabulary (ADR028's `verification` column).
 *
 * A name, never a command: the criteria state *which* verification a work type
 * needs, and the deployment that can run one owns the mapping from the name to
 * its runner. A name that could carry arguments would be the executable surface
 * the architecture keeps out of the contract (§19).
 */
export type VerificationName =
  /** The project builds. */
  | 'build'
  /** The project's tests pass. */
  | 'test'
  /** The workspace boundary/layering checks pass. */
  | 'boundary'
  /** A claim names the source it rests on. */
  | 'source-citation'
  /** Each claim of the report is supported by its evidence. */
  | 'claim-support'
  /** The data a claim rests on is traceable to its origin. */
  | 'data-provenance'
  /** The document's structure holds. */
  | 'structure'
  /** The document uses the agreed terminology. */
  | 'terminology'
  /** The document's links resolve. */
  | 'link-check'
  /**
   * A person attested the checklist. ADR028 writes "operator-attested
   * checklist"; the closed name carries the phrase as one token.
   */
  | 'operator-attested-checklist'
  /** The command's receipt is present and matches the attested operation. */
  | 'command-receipt'

/** Every verification name, in a fixed order (the closure is what is pinned). */
export const VERIFICATION_NAMES: readonly VerificationName[] = Object.freeze([
  'build',
  'test',
  'boundary',
  'source-citation',
  'claim-support',
  'data-provenance',
  'structure',
  'terminology',
  'link-check',
  'operator-attested-checklist',
  'command-receipt',
])

/**
 * Whether a value is one of the verification names.
 * @param value - the value to test.
 */
export function isVerificationName(value: unknown): value is VerificationName {
  return typeof value === 'string' && (VERIFICATION_NAMES as readonly string[]).includes(value)
}

/**
 * How a work type's result reaches the workspace (ADR028's `integrationStrategy`).
 *
 * `git-merge` is the only strategy this build runs; the other three are declared
 * so the contract names them before their integrators exist.
 */
export type IntegrationStrategy =
  /** Land the approved patch through Git (§19/§20; the `code` path of this build). */
  | 'git-merge'
  /** Publish an immutable, versioned artifact instead of a patch. */
  | 'artifact-publish'
  /** Record a manual receipt instead of a patch. */
  | 'manual-receipt'
  /** No integration step at all; the criteria and the acceptance are the completion. */
  | 'none'

/** Every integration strategy. */
export const INTEGRATION_STRATEGIES: readonly IntegrationStrategy[] = Object.freeze([
  'git-merge',
  'artifact-publish',
  'manual-receipt',
  'none',
])

/**
 * When a human accepts the work (ADR028's `human acceptance` column).
 *
 * `on-integration` means the integration approval is the acceptance — the
 * mandatory durable `HumanDecision` the integrator already reads (T05-D2a).
 * `always` means the work type needs its own answered acceptance record: a
 * `work-acceptance` `HumanDecision` a composition requests and reads through
 * {@link WorkAcceptancePort}. `code` never needs the second record, because its
 * acceptance is the integration approval itself.
 */
export type HumanAcceptance = 'on-integration' | 'always'

/** Every human-acceptance mode. */
export const HUMAN_ACCEPTANCES: readonly HumanAcceptance[] = Object.freeze(['on-integration', 'always'])

/** The finish criteria of one work type (ADR028). */
export interface FinishCriteria {
  /** Artifact kinds the completion must show, additively per this build. */
  readonly requiredEvidence: readonly ArtifactKind[]
  /** Verification names the work type needs, from the closed vocabulary above. */
  readonly verification: readonly VerificationName[]
  /** How the result reaches the workspace. */
  readonly integrationStrategy: IntegrationStrategy
  /** When the human acceptance of the work happens. */
  readonly humanAcceptance: HumanAcceptance
}

/** Fields of {@link FinishCriteria}; the shape is closed. */
export const FINISH_CRITERIA_FIELDS: readonly string[] = Object.freeze([
  'requiredEvidence',
  'verification',
  'integrationStrategy',
  'humanAcceptance',
])

/**
 * The ADR028 table, one frozen row per work type.
 *
 * Every row is a literal transcription of `DSH-My-Work-Architecture-v0.2-decisions.md`
 * §ADR028 (`:383-390`). Two cells need a note because the ADR wrote an
 * alternative and this contract (like the plan) carries a flat list:
 *
 * - `manual`: "`manual-receipt` (или `screenshot`)" keeps `manual-receipt` as
 *   the required kind; the screenshot alternative is not expressible as a
 *   `requiredEvidence` list and remains outside this contract.
 * - `non-git-ops`: "`worker-report` (или `build-log`)" keeps `worker-report`
 *   for the same reason.
 *
 * `code`'s two kinds are the ones the accepted code path can actually prove:
 * the review evidence door stores the `diff` (R-74), and the workspace gate run
 * is this build's test evidence (`test-report`). The `verification` names are
 * `build`, `test`, `boundary`, exactly the gates §19 runs.
 */
export const FINISH_CRITERIA: Readonly<Record<WorkType, FinishCriteria>> = Object.freeze({
  code: Object.freeze({
    requiredEvidence: Object.freeze(['diff', 'test-report'] as const),
    verification: Object.freeze(['build', 'test', 'boundary'] as const),
    integrationStrategy: 'git-merge',
    humanAcceptance: 'on-integration',
  }),
  research: Object.freeze({
    requiredEvidence: Object.freeze(['worker-report', 'review-verdict'] as const),
    verification: Object.freeze(['source-citation', 'claim-support'] as const),
    integrationStrategy: 'artifact-publish',
    humanAcceptance: 'always',
  }),
  analysis: Object.freeze({
    requiredEvidence: Object.freeze(['worker-report', 'review-verdict'] as const),
    verification: Object.freeze(['claim-support', 'data-provenance'] as const),
    integrationStrategy: 'artifact-publish',
    humanAcceptance: 'always',
  }),
  document: Object.freeze({
    requiredEvidence: Object.freeze(['worker-report', 'design-doc'] as const),
    verification: Object.freeze(['structure', 'terminology', 'link-check'] as const),
    integrationStrategy: 'artifact-publish',
    humanAcceptance: 'always',
  }),
  manual: Object.freeze({
    requiredEvidence: Object.freeze(['manual-receipt'] as const),
    verification: Object.freeze(['operator-attested-checklist'] as const),
    integrationStrategy: 'manual-receipt',
    humanAcceptance: 'always',
  }),
  'non-git-ops': Object.freeze({
    requiredEvidence: Object.freeze(['worker-report'] as const),
    verification: Object.freeze(['command-receipt'] as const),
    integrationStrategy: 'none',
    humanAcceptance: 'always',
  }),
})

/**
 * Resolve the finish criteria of a work type. Total: an absent or unreadable
 * work type is `code` (plan 26 §B3 — the pre-T09 behaviour, documented).
 * @param workType - the task's work type, when it carries one.
 */
export function resolveFinishCriteria(workType: WorkType | undefined): FinishCriteria {
  return isWorkType(workType) ? FINISH_CRITERIA[workType] : FINISH_CRITERIA.code
}

/**
 * Where the human acceptance of one work type stands, as the completion path can
 * read it.
 *
 * `none` is the honest answer when the work type needs no separate acceptance
 * (`code` — its acceptance is the integration approval) or when none was ever
 * requested. `pending`, `answered`, and `expired` are what a composition
 * projects from a `work-acceptance` `HumanDecision` (see
 * `acceptanceFromDecision` in `@dsh-mywork/core`); `answered` is the only state
 * that satisfies an `always` acceptance.
 */
export type FinishAcceptanceState =
  /** The work type needs no separate acceptance, or none was ever requested. */
  | 'none'
  /** An acceptance decision is pending a human. */
  | 'pending'
  /** A human answered the acceptance. */
  | 'answered'
  /** The acceptance decision expired unanswered. */
  | 'expired'

/** Every acceptance state, in the order the evaluator recognises them. */
export const FINISH_ACCEPTANCE_STATES: readonly FinishAcceptanceState[] = Object.freeze([
  'none',
  'pending',
  'answered',
  'expired',
])

/**
 * What the completion path can prove about one task's finish criteria.
 *
 * The shape is deliberately two facts wide: which artifact kinds are present for
 * the task/attempt, and where the human acceptance stands. The completion layer
 * owns neither store, so a composition supplies this through
 * {@link FinishCriteriaPort} and the evaluation itself stays pure.
 */
export interface FinishCriteriaFacts {
  /** Artifact kinds the stores hold for the task/attempt, in any order. */
  readonly present: readonly ArtifactKind[]
  /** Where the human acceptance stands. */
  readonly acceptance: FinishAcceptanceState
}

/** Fields of {@link FinishCriteriaFacts}; the shape is closed. */
export const FINISH_CRITERIA_FACTS_FIELDS: readonly string[] = Object.freeze(['present', 'acceptance'])

/**
 * Where the integrator reads the finish-criteria facts of one finalized task.
 *
 * A port rather than a direct store read for the same reason every other
 * integration dependency is a port: `packages/execution` owns no artifact store,
 * so the deployment that does own one answers the two questions the criteria ask.
 *
 * **Required.** Both `IntegratorDeps` and `IntegrationCompositionDeps` declare it
 * as a required dependency and assert it where the composition is wired, so a
 * deployment that cannot answer these facts fails at wiring — never at `done`
 * with "the eight checks are enough". There is deliberately no fallback reading.
 */
export interface FinishCriteriaPort {
  /**
   * Read the facts of one task/attempt the completion is about.
   * @param taskId - task under completion.
   * @param attemptId - attempt whose result is being finalized.
   * @param meta - operation identity carried by the answer.
   */
  factsFor(
    taskId: TaskId,
    attemptId: AttemptId,
    meta: OperationMeta,
  ): Promise<Result<FinishCriteriaFacts>>
}

/**
 * The execution plan one work type runs under (full T09; plan 28 §A1).
 *
 * ADR028 fixes *what* each work type must show to finish; it does not say how
 * the deployment executes the work. Separating the two is what lets the plan be
 * decided from the task's work type **before** §9's claim and before a worktree
 * is prepared, and then stay fixed once it is recorded, instead of being
 * re-derived from mutable task metadata at every launch and resume.
 *
 * The vocabulary is closed and, in this build, has exactly one member: an
 * isolated worktree session. A deployment that can run work without a session
 * appends its own plan here — it never reinterprets this one.
 *
 * **Stated deployment deviation (ADR028 `:403`).** ADR028's test expectation
 * says `non-git-ops` does not create a worktree; this deployment still assigns
 * it `isolated-session`, because the run and review contracts of this build are
 * worktree/diff-bound (`AttemptRunRequest.worktree` and
 * `ReviewEvidenceInput.diff` are required, and `review_claim.head_sha`/
 * `diff_hash` are NOT NULL) while `worker-report` — a `non-git-ops` required
 * evidence kind — is written only by a run. Real no-worktree execution, and the
 * non-diff review path it needs, is a named T09 remainder (plan 28 §"Решение о
 * границах" 2/9). The deviation is recorded here and on
 * {@link WORK_TYPE_PLANS} so a reader of the contract cannot mistake it for
 * ADR028 compliance.
 */
export type WorkTypeExecution =
  /** Run one isolated worktree session: the execution plan this build runs for all six types. */
  | 'isolated-session'

/** Every execution plan the contract names, in the order they were added. */
export const WORK_TYPE_EXECUTIONS: readonly WorkTypeExecution[] = Object.freeze(['isolated-session'])

/**
 * Whether a value is a declared execution plan.
 * @param value - the value to test.
 */
export function isWorkTypeExecution(value: unknown): value is WorkTypeExecution {
  return typeof value === 'string' && (WORK_TYPE_EXECUTIONS as readonly string[]).includes(value)
}

/**
 * One work type's plan: how it executes, how its result is integrated, when a
 * human accepts it, and which evidence completion owes.
 *
 * The plan adds only the execution axis to {@link FinishCriteria}; its other
 * four fields are the criteria row's own values, so the two statements of one
 * truth cannot drift.
 */
export interface WorkTypePlan {
  /** The work type this plan belongs to. */
  readonly workType: WorkType
  /** How the work is executed in this deployment. */
  readonly execution: WorkTypeExecution
  /** How the result reaches the workspace (the criteria's `integrationStrategy`). */
  readonly integration: IntegrationStrategy
  /** When a human accepts the work (the criteria's `humanAcceptance`). */
  readonly acceptance: HumanAcceptance
  /** Artifact kinds completion must show (the criteria's `requiredEvidence`). */
  readonly requiredEvidence: readonly ArtifactKind[]
}

/** Fields of {@link WorkTypePlan}; the shape is closed. */
export const WORK_TYPE_PLAN_FIELDS: readonly string[] = Object.freeze([
  'workType',
  'execution',
  'integration',
  'acceptance',
  'requiredEvidence',
])

/**
 * The plan of each of the six work types, derived from {@link FINISH_CRITERIA}.
 *
 * Every type runs the one execution plan this build declares; what differs
 * between them is the integration strategy, the acceptance, and the evidence.
 * The single execution plan is the plan-level statement of plan 28's boundary:
 * no-worktree/no-session execution remains an explicit remainder, and no type
 * is silently executed as `code`.
 *
 * **ADR028 deviation for `non-git-ops`, stated rather than silent.** ADR028's
 * test expectation says `non-git-ops` does not create a worktree; this table
 * assigns it `isolated-session` like every other type. The reason is the
 * execution contract of this build, not a preference: a run is bound to a
 * worktree (`AttemptRunRequest.worktree`), the review evidence is bound to a
 * diff, and `worker-report` — a required kind for `non-git-ops` — is written
 * only by a run. Full no-worktree execution is the named T09 remainder (plan 28
 * §"Решение о границах" 2/9); keeping the value here makes the deviation a
 * recorded fact of the contract instead of an omission a later consumer would
 * silently widen.
 */
export const WORK_TYPE_PLANS: Readonly<Record<WorkType, WorkTypePlan>> = Object.freeze({
  code: Object.freeze({
    workType: 'code',
    execution: 'isolated-session',
    integration: FINISH_CRITERIA.code.integrationStrategy,
    acceptance: FINISH_CRITERIA.code.humanAcceptance,
    requiredEvidence: FINISH_CRITERIA.code.requiredEvidence,
  }),
  research: Object.freeze({
    workType: 'research',
    execution: 'isolated-session',
    integration: FINISH_CRITERIA.research.integrationStrategy,
    acceptance: FINISH_CRITERIA.research.humanAcceptance,
    requiredEvidence: FINISH_CRITERIA.research.requiredEvidence,
  }),
  analysis: Object.freeze({
    workType: 'analysis',
    execution: 'isolated-session',
    integration: FINISH_CRITERIA.analysis.integrationStrategy,
    acceptance: FINISH_CRITERIA.analysis.humanAcceptance,
    requiredEvidence: FINISH_CRITERIA.analysis.requiredEvidence,
  }),
  document: Object.freeze({
    workType: 'document',
    execution: 'isolated-session',
    integration: FINISH_CRITERIA.document.integrationStrategy,
    acceptance: FINISH_CRITERIA.document.humanAcceptance,
    requiredEvidence: FINISH_CRITERIA.document.requiredEvidence,
  }),
  manual: Object.freeze({
    workType: 'manual',
    execution: 'isolated-session',
    integration: FINISH_CRITERIA.manual.integrationStrategy,
    acceptance: FINISH_CRITERIA.manual.humanAcceptance,
    requiredEvidence: FINISH_CRITERIA.manual.requiredEvidence,
  }),
  'non-git-ops': Object.freeze({
    workType: 'non-git-ops',
    execution: 'isolated-session',
    integration: FINISH_CRITERIA['non-git-ops'].integrationStrategy,
    acceptance: FINISH_CRITERIA['non-git-ops'].humanAcceptance,
    requiredEvidence: FINISH_CRITERIA['non-git-ops'].requiredEvidence,
  }),
})

/**
 * Resolve one work type's plan. Total: an absent value resolves the `code` plan,
 * the same documented back-compatibility rule {@link resolveFinishCriteria}
 * states, so a deployment that never writes a work type keeps the accepted path
 * unchanged.
 *
 * An unreadable value is not silently planned as `code` by the paths that can
 * observe it: `workTypePlanMismatch` in `@dsh-mywork/core` refuses it with a
 * typed `CAPABILITY_UNSUPPORTED` before any claim or resume.
 * @param workType - the task's work type, when it carries one.
 */
export function resolveWorkTypePlan(workType: WorkType | undefined): WorkTypePlan {
  return isWorkType(workType) ? WORK_TYPE_PLANS[workType] : WORK_TYPE_PLANS.code
}

/**
 * Where the separate human acceptance of one work type stands (ADR028's
 * `human acceptance: always`; plan 28 §A1/C2, ADR-034).
 *
 * `state` is the existing {@link FinishAcceptanceState} projection, so the
 * completion path keeps one acceptance vocabulary; `decisionId` names the
 * durable `HumanDecision` the projection came from, so an operator can find the
 * question behind a `pending` or `answered` answer. Absent `decisionId` with
 * `state: 'none'` is the honest "no acceptance record".
 */
export interface WorkAcceptanceState {
  /** Durable decision the state was projected from, when one exists. */
  readonly decisionId?: string
  /** Where the acceptance stands. */
  readonly state: FinishAcceptanceState
}

/** Fields of {@link WorkAcceptanceState}; the shape is closed. */
export const WORK_ACCEPTANCE_STATE_FIELDS: readonly string[] = Object.freeze(['decisionId', 'state'])

/**
 * Where the integrator asks for, and reads back, one task's separate work
 * acceptance (ADR028's `always` types; plan 28 §C2).
 *
 * A port rather than a store read for the same reason every other integration
 * dependency is a port: `packages/execution` owns no decision store, so the
 * deployment that owns one asks the question and answers it. **Required** in
 * `IntegratorDeps` and `IntegrationCompositionDeps` and asserted where the
 * composition is wired — a deployment that cannot ask or answer the acceptance
 * fails at wiring, never at `done` with an acceptance nobody can produce. There
 * is deliberately no fallback reading.
 */
export interface WorkAcceptancePort {
  /**
   * Ask the task's acceptance question and answer where it now stands.
   *
   * Idempotent: requesting twice for the same attempt/operation answers the same
   * pending decision instead of opening a second one, so a retried finalize
   * never duplicates a person's inbox.
   * @param taskId - task whose work is being accepted.
   * @param attemptId - attempt whose result is being finalized.
   * @param workType - the work type whose plan requires the acceptance.
   * @param meta - operation identity carried by the answer.
   */
  request(
    taskId: TaskId,
    attemptId: AttemptId,
    workType: WorkType,
    meta: OperationMeta,
  ): Promise<Result<WorkAcceptanceState>>
  /**
   * Read where the task's acceptance stands without asking anything.
   * @param taskId - task whose work is being accepted.
   * @param attemptId - attempt whose result is being finalized.
   * @param meta - operation identity carried by the answer.
   */
  read(taskId: TaskId, attemptId: AttemptId, meta: OperationMeta): Promise<Result<WorkAcceptanceState>>
}
