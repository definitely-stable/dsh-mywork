/**
 * Work-type plans: the deployment's answer to the plan vocabulary, and the two
 * pure projections full T09 adds beside it (ADR028; plan 28 §A5).
 *
 * The plan table itself is contract data (`WORK_TYPE_PLANS` in the contracts
 * package). This module owns the deployment's half: which plans
 * it can execute, the revalidation a resumed attempt runs, and the two mappings
 * the completion path needs.
 *
 * Three rules are load-bearing:
 *
 * - **All six declared types are runnable here.** Every declared plan's
 *   execution is `isolated-session`, the one execution plan this build runs, so
 *   {@link workTypePlanRefusal} refuses none of the six readable plans. It is a
 *   real guard rather than a comment: it compares a plan's execution with
 *   {@link RUNNABLE_WORK_TYPE_EXECUTIONS}, so a plan a later contract appends is
 *   refused until this deployment declares that it can run it, and any value
 *   outside the closed six is refused as unreadable with its own typed reason —
 *   the refusal is what keeps "declared" from silently meaning "executed".
 * - **A durable plan is compared, never re-derived.** The plan is decided from
 *   the task's work type at claim time and recorded on the attempt; on resume
 *   {@link workTypePlanMismatch} compares it with the task's current plan. A
 *   change, or an unreadable value on either side, is a typed
 *   `CAPABILITY_UNSUPPORTED` before anything is resumed — never a silent run
 *   under a plan the task no longer declares. Absent means `code` on both sides,
 *   the documented back-compatibility rule; SQLite `NULL`, the empty string, and
 *   a non-string defensive value count as absent too — the same three spellings
 *   the Beads projection treats as "no work type".
 * - **The projections are total.** A `HumanDecision` state maps onto the closed
 *   `FinishAcceptanceState`, and a work type maps onto the one artifact kind its
 *   deliverable publishes. Both answer for absent (and, defensively, unreadable)
 *   input instead of throwing, because they run inside refusal paths.
 *
 * The `runnableWorkTypeRefusal` function at the bottom is the accepted T09
 * milestone's pre-plan guard, kept only as a transitional bridge for call sites
 * that still use it; its own docblock states the boundary.
 * @module
 */

import {
  isWorkType,
  resolveWorkTypePlan,
  WORK_TYPES,
  type DeliverableKind,
  type FinishAcceptanceState,
  type HumanDecisionState,
  type MyWorkErrorShape,
  type WorkType,
  type WorkTypeExecution,
  type WorkTypePlan,
} from '@dsh-mywork/contracts'

/**
 * The execution plans this deployment can run.
 *
 * Includes both `'isolated-session'` (worktree-bound) and `'no-worktree'`
 * (`non-git-ops` workspace execution, ADR028 `:403`).
 */
export const RUNNABLE_WORK_TYPE_EXECUTIONS: readonly WorkTypeExecution[] = Object.freeze([
  'isolated-session',
  'no-worktree',
])

/**
 * Whether a work type or plan requires creating and binding an isolated git worktree.
 *
 * Single source of truth across claim, worker, launch, review, and continuation:
 * returns `true` for `'isolated-session'` and `false` for `'no-worktree'`.
 * @param input - a resolved {@link WorkTypePlan} or raw/optional {@link WorkType}.
 */
export function requiresWorktree(input: WorkTypePlan | WorkType | '' | null | undefined): boolean {
  const plan = typeof input === 'object' && input !== null && 'execution' in input
    ? input
    : planOf(input)
  return plan.execution === 'isolated-session'
}

/**
 * The work types this deployment can execute.
 *
 * All six ADR028 types, in ADR order: full T09 makes every declared type
 * runnable (each runs the one `isolated-session` plan), and what differs between
 * them is the plan's integration, acceptance, and evidence — not whether the
 * deployment may execute them.
 */
export const RUNNABLE_WORK_TYPES: readonly WorkType[] = Object.freeze([...WORK_TYPES])

/**
 * Whether this deployment can run the execution plan.
 * @param execution - the plan's execution, when it has one.
 */
export function isRunnableWorkTypeExecution(execution: WorkTypeExecution | undefined): boolean {
  return execution !== undefined && RUNNABLE_WORK_TYPE_EXECUTIONS.includes(execution)
}

/**
 * Whether this deployment can execute the work type.
 *
 * Absent — `undefined`, SQLite `NULL`, or the empty string — means `code` and is
 * runnable. That is the same rule the Beads projection applies to the reserved
 * metadata key (`workTypeOf`: absent, `null`, and `''` all mean "no work type"),
 * so the three representations a storage layer can produce cannot disagree.
 * A malformed value is **not** runnable: it is refused as unreadable by
 * {@link workTypePlanRefusal} and {@link workTypePlanMismatch}, never silently
 * treated as `code`.
 * @param workType - the task's work type; absent means `code`.
 */
export function isRunnableWorkType(workType: WorkType | '' | null | undefined): boolean {
  return workType === undefined
    || workType === null
    || workType === ''
    || (isWorkType(workType) && RUNNABLE_WORK_TYPES.includes(workType))
}

/**
 * The typed refusal of a work type this deployment may not run a plan for.
 *
 * Two distinct refusals share the `CAPABILITY_UNSUPPORTED` code, because both
 * answer "no plan may run for this value":
 *
 * - `work-type-not-runnable` — the value is a readable plan whose execution this
 *   deployment does not declare. No currently declared plan is refused.
 * - `work-type-unreadable` — the value is a non-empty string outside the closed
 *   six (a malformed value a caller handed over unvalidated, or a projection
 *   marker that never resolved). Refusing it here is deliberate: the accepted
 *   pre-plan guard refused malformed values too, and answering "runnable" for a
 *   value that has no plan would be the trap plan 28 §A5 closes.
 *
 * Absent — `undefined`, SQLite `NULL` for the dormant durable column, or the
 * empty string (the Beads projection's three "no work type" spellings) — means
 * `code`, which is runnable (the documented back-compatibility rule).
 * @param workType - the task's or attempt's work type; absent means `code`.
 * @returns the refusal, or `undefined` when the value carries a runnable plan.
 */
export function workTypePlanRefusal(workType: WorkType | '' | null | undefined): MyWorkErrorShape | undefined {
  if (workType === undefined || workType === null || workType === '') return undefined
  if (!isWorkType(workType)) {
    return Object.freeze({
      code: 'CAPABILITY_UNSUPPORTED',
      message:
        `dsh-mywork: ${JSON.stringify(workType)} is not one of the six ADR028 work types, `
        + 'so it carries an unreadable work type and no work-type plan may run for it',
      details: Object.freeze({
        workType,
        reason: 'work-type-unreadable',
      }),
    })
  }
  const plan = resolveWorkTypePlan(workType)
  if (isRunnableWorkTypeExecution(plan.execution)) return undefined
  return Object.freeze({
    code: 'CAPABILITY_UNSUPPORTED',
    message:
      `dsh-mywork: work type "${plan.workType}" needs the "${plan.execution}" execution plan, `
      + `which this deployment does not run (runnable: ${RUNNABLE_WORK_TYPE_EXECUTIONS.join(', ') || 'none'})`,
    details: Object.freeze({
      workType: plan.workType,
      execution: plan.execution,
      reason: 'work-type-not-runnable',
    }),
  })
}

/**
 * Compare the plan recorded on an attempt with the plan the task declares now.
 *
 * The check a resumed attempt runs before it is re-launched: the durable
 * `attempt.work_type` and the task graph's current `workType` must resolve to
 * the same plan. Absent means `code` on both sides, so a pre-T09 attempt and a
 * task without a work type still agree — and **absent is all three storage
 * spellings**: `undefined`, SQLite `NULL`, and the empty string, exactly the
 * rule the Beads projection applies to the reserved metadata key
 * (`workTypeOf`: absent/`null`/`''` mean "no work type"). A caller forwarding a
 * nullable column must not get an "unreadable" refusal for every pre-T09 row.
 *
 * Two distinct refusals, both `CAPABILITY_UNSUPPORTED`:
 *
 * - `work-type-plan-mismatch` — both sides are readable and name different
 *   plans;
 * - `work-type-unreadable` — a side carries the projection's per-card problem
 *   marker, or a **non-empty string** outside the closed six, so no plan can be
 *   compared at all. This is deliberately its own reason: "the metadata is
 *   broken" and "the plan changed" need different operator responses. A
 *   non-string, non-`null` value is treated as absent rather than unreadable:
 *   the typed contract has no such value, and the resolver is total over it.
 * @param durable - the work type recorded on the attempt; absent/NULL/'' means `code`.
 * @param durableProblem - why the attempt's work type is unreadable, when it is.
 * @param observed - the work type the task graph reports now; absent/NULL/'' means `code`.
 * @param observedProblem - why the task's work type is unreadable, when it is.
 * @returns the typed refusal, or `undefined` when both sides name one plan.
 */
export function workTypePlanMismatch(
  durable: WorkType | '' | null | undefined,
  durableProblem: string | undefined,
  observed: WorkType | '' | null | undefined,
  observedProblem: string | undefined,
): MyWorkErrorShape | undefined {
  const durableUnreadable = durableProblem !== undefined
    || (isReadableString(durable) && !isWorkType(durable))
  const observedUnreadable = observedProblem !== undefined
    || (isReadableString(observed) && !isWorkType(observed))
  if (durableUnreadable || observedUnreadable) {
    const sides: string[] = []
    if (durableUnreadable) sides.push(`recorded: ${describeWorkType(durable, durableProblem)}`)
    if (observedUnreadable) sides.push(`current: ${describeWorkType(observed, observedProblem)}`)
    return Object.freeze({
      code: 'CAPABILITY_UNSUPPORTED',
      message:
        'dsh-mywork: a work-type plan revalidation failed with an unreadable work type '
        + `(${sides.join('; ')}); refusing to resume or launch the attempt`,
      details: Object.freeze({
        durableWorkType: durable,
        durableWorkTypeProblem: durableProblem,
        observedWorkType: observed,
        observedWorkTypeProblem: observedProblem,
        reason: 'work-type-unreadable',
      }),
    })
  }

  const durablePlan = planOf(durable)
  const observedPlan = planOf(observed)
  if (durablePlan.workType === observedPlan.workType) return undefined
  return Object.freeze({
    code: 'CAPABILITY_UNSUPPORTED',
    message:
      `dsh-mywork: the work-type plan recorded on the attempt ("${durablePlan.workType}") `
      + `does not match the task's current work type ("${observedPlan.workType}"); `
      + 'the attempt is not resumed under a plan the task no longer declares',
    details: Object.freeze({
      durableWorkType: durablePlan.workType,
      observedWorkType: observedPlan.workType,
      reason: 'work-type-plan-mismatch',
    }),
  })
}

/**
 * One side of a mismatch refusal, as a short readable fact.
 * @param workType - the value the side carried.
 * @param problem - the problem marker it carried instead, when it carried one.
 */
function describeWorkType(workType: WorkType | '' | null | undefined, problem: string | undefined): string {
  if (problem !== undefined) return problem
  return JSON.stringify(workType ?? null)
}

/**
 * Whether a value is a non-empty string — the only shape a nullable text column
 * can carry that means "a work type was written".
 * @param value - the value to test.
 */
function isReadableString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * The plan one side names, with absent (`undefined` or SQLite `NULL`) resolving
 * `code` the way both total resolvers do.
 * @param workType - the side's value.
 */
function planOf(workType: WorkType | '' | null | undefined): WorkTypePlan {
  return resolveWorkTypePlan(workType === '' || workType === null ? undefined : workType)
}

/**
 * Project a `HumanDecision` state onto the finish-criteria acceptance state
 * (plan 28 §A5/C2, ADR-034).
 *
 * `answered` is the only state that satisfies an `always` acceptance;
 * `cancelled` and absent both mean **no acceptance record** (`none`), which the
 * evaluator refuses for those types rather than reporting a rejection it cannot
 * name. Total: a value outside the closed decision states is `none`, never
 * `answered`.
 * @param state - the decision's state, when a decision exists.
 */
export function acceptanceFromDecision(state: HumanDecisionState | undefined): FinishAcceptanceState {
  switch (state) {
    case 'answered':
      return 'answered'
    case 'pending':
      return 'pending'
    case 'expired':
      return 'expired'
    case 'cancelled':
      return 'none'
    default:
      return 'none'
  }
}

/**
 * The artifact kind a work type's deliverable publishes, when it publishes one.
 *
 * The single mapping place (plan 28 §A5), and its codomain is the closed
 * `DELIVERABLE_KINDS` of the publish contract: `code`'s deliverable is its diff
 * (used by the review evidence, not the publish path), the report types publish
 * the worker's report, `document` publishes its design document, `manual`
 * publishes its receipt, and `non-git-ops` publishes no deliverable through this
 * mapping (`undefined` — its integration is `none`). Absent/NULL/'' means
 * `code`; unreadable input resolves the code plan, because a refusal path must
 * not throw.
 * @param workType - the task's work type; absent means `code`.
 */
export function deliverableKindFor(workType: WorkType | '' | null | undefined): DeliverableKind | undefined {
  return DELIVERABLE_KIND_BY_WORK_TYPE[resolveWorkTypePlan(workType === '' || workType === null ? undefined : workType).workType]
}

/** The work-type-to-deliverable table; private so {@link deliverableKindFor} stays the one place. */
const DELIVERABLE_KIND_BY_WORK_TYPE: Readonly<Partial<Record<WorkType, DeliverableKind>>> = Object.freeze({
  code: 'diff',
  research: 'worker-report',
  analysis: 'worker-report',
  document: 'design-doc',
  manual: 'manual-receipt',
})

/** The pre-plan runnable set the accepted T09 milestone shipped; only the bridge below reads it. */
const PRE_PLAN_RUNNABLE_WORK_TYPES: readonly WorkType[] = Object.freeze(['code'])

/**
 * The typed refusal of a work type the **pre-plan** runtime cannot execute.
 *
 * @deprecated Transitional bridge, not a plan vocabulary. The accepted T09
 * milestone refused the five non-`code` types here, and the worker, the
 * integration admission and the launch precheck still call it while slices B/D
 * switch their call sites to {@link workTypePlanRefusal} and
 * {@link workTypePlanMismatch}. Keeping the old answer until then is deliberate:
 * this slice changes capability *data* and adds the plan API, and must not make
 * a non-Git type walk the Git-bound execution path before the plan-aware checks
 * land. Do not add call sites; delete it when the last consumer is migrated.
 * It applies the same "absent" rule as the plan helpers: `undefined`, `null`,
 * and `''` mean `code` (the Beads projection's three spellings), so the bridge
 * and the plan vocabulary cannot disagree about what absence is.
 * @param workType - the task's work type; absent means `code`.
 * @returns the refusal, or `undefined` when the accepted pre-plan path runs it.
 */
export function runnableWorkTypeRefusal(workType: WorkType | '' | null | undefined): MyWorkErrorShape | undefined {
  if (
    workType === undefined
    || workType === null
    || workType === ''
    || PRE_PLAN_RUNNABLE_WORK_TYPES.includes(workType)
  ) {
    return undefined
  }
  return Object.freeze({
    code: 'CAPABILITY_UNSUPPORTED',
    message:
      `dsh-mywork: work type "${String(workType)}" is not runnable in this deployment; `
      + `only ${PRE_PLAN_RUNNABLE_WORK_TYPES.join(', ')} is executed by this build`,
    details: Object.freeze({
      workType,
      runnable: PRE_PLAN_RUNNABLE_WORK_TYPES,
      reason: 'work-type-not-runnable',
    }),
  })
}
