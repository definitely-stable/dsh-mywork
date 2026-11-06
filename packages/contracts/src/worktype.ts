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
 * What this slice does *not* do is make the other five types runnable: only
 * `code` has an execution and integration path in this build. The five declared
 * types exist so the contract, the criteria, and the refusal are honest now; the
 * non-Git integrators, the publish/receipt runtime, and the work-acceptance
 * `HumanDecision` gate remain the open T09-remainder (plan 26 §B5).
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
 * `always` means the work type needs its own answered acceptance record, which
 * this build does not have yet (T09-remainder): the `work-acceptance`
 * `HumanDecision` trigger and its migration are plan 26 §B5's boundary.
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
 *   `requiredEvidence` list and belongs to the T09-remainder runtime.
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
 * `none` is the honest answer of this build for every type: no work-acceptance
 * record exists yet, and `code` does not need one (its acceptance is the
 * integration approval). `pending`, `answered`, and `expired` are the states a
 * future `work-acceptance` `HumanDecision` will project.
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
