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
 * - **Work-type plans are decided elsewhere.** `./worktype-plan.ts` owns which
 *   work types this deployment can execute, the plan revalidation a resumed
 *   attempt runs, and the projections from a decision state and a work type.
 *   This module stays the criteria evaluator: it grades **any** of the six work
 *   types against the two facts a composition can prove, with no I/O and no
 *   receipt-status knowledge.
 * - **`on-integration` acceptance is the integration approval.** The eight
 *   checks the integrator already performs include the mandatory durable human
 *   approval of the landing (T05-D2a), so `code` does not need a second record.
 *   `always` acceptance requires an answered `work-acceptance` decision, which
 *   a composition projects into `FinishCriteriaFacts.acceptance`; the evaluator
 *   refuses it until that projection says `answered`.
 * @module
 */

import {
  isWorkType,
  resolveFinishCriteria,
  WORK_TYPES,
  type ArtifactKind,
  type FinishCriteria,
  type FinishCriteriaFacts,
  type OperationMeta,
  type Result,
  type VerificationName,
  type WorkType,
} from '@dsh-mywork/contracts'

import { fail, MyWorkError, ok } from './errors.ts'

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
 * Every required verification name that `facts.verified` does not prove, in
 * `criteria.verification` order. When `facts.verified` is omitted (`undefined`),
 * returns an empty list so legacy two-field callers remain compatible.
 * @param criteria - the work type's criteria.
 * @param facts - what the completion path can prove.
 */
export function missingFinishVerifications(
  criteria: FinishCriteria,
  facts: FinishCriteriaFacts,
): readonly VerificationName[] {
  if (facts.verified === undefined) return Object.freeze([])
  const verified = facts.verified
  return Object.freeze(criteria.verification.filter(name => !verified.includes(name)))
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
  const missingVerifications = missingFinishVerifications(criteria, facts)
  if (missingEvidence.length === 0 && !missingAcceptance && missingVerifications.length === 0) return ok(criteria, meta)

  const parts: string[] = []
  if (missingEvidence.length > 0) parts.push(`missing evidence ${missingEvidence.join(', ')}`)
  if (missingVerifications.length > 0) parts.push(`missing verification ${missingVerifications.join(', ')}`)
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
        ...(facts.verified === undefined ? {} : { missingVerifications }),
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
