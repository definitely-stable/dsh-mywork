/**
 * Finish-criteria evaluation: the pure half of T09's `done` gate (ADR028; plan 26
 * §B2/§B4).
 *
 * ADR028 makes completion work-type-specific and puts one rule at the centre:
 * the engine **refuses** `done` while the evidence a work type requires is
 * missing (`FINISH_CRITERIA_UNMET`). This module evaluates that rule. It owns no
 * store, reads no clock, and performs no I/O of any kind: it receives the two
 * facts a composition can prove — which artifact kinds are present for the task
 * and where the human acceptance stands — and answers with the typed refusal that
 * names **every** missing evidence kind and the missing acceptance.
 *
 * Two boundaries are stated here rather than implied:
 *
 * - **Only `code` is runnable in this build.** The other five work types are
 *   declared by the contract (plan 26 §B1/§B5) and must be refused as "not
 *   runnable in this deployment" instead of silently running the code path.
 *   {@link runnableWorkTypeRefusal} is that refusal, and both the worker
 *   admission and the integration admission call it before touching a worktree,
 *   a repository, or a session.
 * - **`on-integration` acceptance is the integration approval.** The eight
 *   checks the integrator already performs include the mandatory durable human
 *   approval of the landing (T05-D2a), so `code` does not need a second record.
 *   `always` acceptance does need one, and this build has no `work-acceptance`
 *   `HumanDecision` trigger yet (T09-remainder), so an `always` work type can
 *   never be reported as satisfied here — which is what the refusal says.
 * @module
 */

import {
  isWorkType,
  resolveFinishCriteria,
  WORK_TYPES,
  type ArtifactKind,
  type FinishCriteria,
  type FinishCriteriaFacts,
  type MyWorkErrorShape,
  type OperationMeta,
  type Result,
  type WorkType,
} from '@dsh-mywork/contracts'

import { fail, MyWorkError, ok } from './errors.ts'

/**
 * The work types this deployment can execute.
 *
 * Exactly one. The partial T09 milestone plan 26 §B5 allows: five types are
 * declared by the contract and refused as not runnable, and the full T09 (their
 * non-Git integrators, publish/receipt runtime, and work-acceptance gate) stays
 * open rather than being claimed.
 */
export const RUNNABLE_WORK_TYPES: readonly WorkType[] = Object.freeze(['code'])

/**
 * Whether this deployment can execute the work type.
 * @param workType - the task's work type; absent means `code`.
 */
export function isRunnableWorkType(workType: WorkType | undefined): boolean {
  return workType === undefined || RUNNABLE_WORK_TYPES.includes(workType)
}

/**
 * The typed refusal of a work type this deployment cannot execute.
 *
 * `CAPABILITY_UNSUPPORTED` is the §42 code for "the deployment does not declare
 * the capability the operation needs"; the details name the work type and the
 * runnable set, so a caller can escalate without parsing the message. A malformed
 * work type is refused the same way: it is not a name this deployment can run.
 * @param workType - the task's work type; absent means `code`.
 * @returns the refusal, or `undefined` when the type is runnable.
 */
export function runnableWorkTypeRefusal(workType: WorkType | undefined): MyWorkErrorShape | undefined {
  if (isRunnableWorkType(workType)) return undefined
  return Object.freeze({
    code: 'CAPABILITY_UNSUPPORTED',
    message:
      `dsh-mywork: work type "${String(workType)}" is not runnable in this deployment; `
      + `only ${RUNNABLE_WORK_TYPES.join(', ')} is executed by this build`,
    details: Object.freeze({
      workType,
      runnable: RUNNABLE_WORK_TYPES,
      reason: 'work-type-not-runnable',
    }),
  })
}

/**
 * Every required kind the facts do not show, in the criteria's own order.
 *
 * A kind that is absent stays absent whatever else is present: substituting a
 * different `ArtifactKind` never satisfies a requirement (the negative control
 * plan 26 §B6 asks for).
 * @param criteria - the work type's criteria.
 * @param facts - what the completion path can prove.
 */
export function missingFinishEvidence(
  criteria: FinishCriteria,
  facts: FinishCriteriaFacts,
): readonly ArtifactKind[] {
  return Object.freeze(criteria.requiredEvidence.filter(kind => !facts.present.includes(kind)))
}

/**
 * Whether the work type's human acceptance is not yet satisfied.
 *
 * `on-integration` is already carried by the integration approval the completion
 * path re-verifies, so it is never "missing" here; `always` requires an answered
 * acceptance record.
 * @param criteria - the work type's criteria.
 * @param facts - what the completion path can prove.
 */
export function missingFinishAcceptance(criteria: FinishCriteria, facts: FinishCriteriaFacts): boolean {
  return criteria.humanAcceptance === 'always' && facts.acceptance !== 'answered'
}

/**
 * Evaluate one work type's finish criteria against the proven facts.
 *
 * Pure: the answer is a function of `(workType, facts)` alone. A refusal carries
 * the complete missing set — every absent {@link ArtifactKind} and the human
 * acceptance, when that is what is missing — in `details`, so a caller can show
 * the card exactly what completion still owes without re-deriving the criteria.
 *
 * A value outside the closed six is refused with its own typed
 * `CONTRACT_MISMATCH` (T09 review F8): the evaluator is exported from the core
 * barrel, so an untyped caller must not be answered with `code`'s criteria under
 * the malformed name. Absent (`undefined`) is the only value that means `code`.
 * @param workType - the task's work type; absent means `code`.
 * @param facts - the evidence kinds present and the acceptance state.
 * @param meta - operation identity carried by the answer.
 * @returns the criteria that were satisfied, or `FINISH_CRITERIA_UNMET`.
 */
export function evaluateFinishCriteria(
  workType: WorkType | undefined,
  facts: FinishCriteriaFacts,
  meta: OperationMeta,
): Result<FinishCriteria> {
  if (workType !== undefined && !isWorkType(workType)) {
    return fail(
      new MyWorkError(
        'CONTRACT_MISMATCH',
        `dsh-mywork: ${JSON.stringify(workType)} is not one of the six ADR028 work types, so no finish criteria can be resolved`,
        {
          details: Object.freeze({
            workType,
            allowed: WORK_TYPES,
            reason: 'work-type-malformed',
          }),
        },
      ),
      meta,
    )
  }
  const criteria = resolveFinishCriteria(workType)
  const resolved: WorkType = workType ?? 'code'
  const missingEvidence = missingFinishEvidence(criteria, facts)
  const missingAcceptance = missingFinishAcceptance(criteria, facts)
  if (missingEvidence.length === 0 && !missingAcceptance) return ok(criteria, meta)

  const parts: string[] = []
  if (missingEvidence.length > 0) parts.push(`missing evidence ${missingEvidence.join(', ')}`)
  if (missingAcceptance) {
    parts.push(
      `missing human acceptance (required "${criteria.humanAcceptance}", observed "${facts.acceptance}")`,
    )
  }
  return fail(
    new MyWorkError('FINISH_CRITERIA_UNMET', `dsh-mywork: work type "${resolved}" cannot finish: ${parts.join('; ')}`, {
      details: Object.freeze({
        workType: resolved,
        requiredEvidence: criteria.requiredEvidence,
        missingEvidence,
        verification: criteria.verification,
        integrationStrategy: criteria.integrationStrategy,
        humanAcceptance: Object.freeze({
          required: criteria.humanAcceptance,
          observed: facts.acceptance,
          missing: missingAcceptance,
        }),
      }),
    }),
    meta,
  )
}
