/**
 * Attention resolution, purely: what the server accepts for a `needs-attention`
 * card, and what one accepted action would do (T08-A1, §T08:406).
 *
 * Two functions, both free of clocks, stores and id generators (the discipline
 * of `./task.ts`):
 *
 * - {@link attentionCapability} publishes the actions a card accepts **now**,
 *   computed from the recorded trigger and from durable evidence facts, so a UI
 *   never derives permission from a lane, a zone or a reason name;
 * - {@link planAttentionResolution} validates one operator request in the Q-14
 *   order and returns the plan the controller executes, or a typed refusal.
 *
 * The reason → action policy is data in `@dsh-mywork/contracts`
 * ({@link ATTENTION_RESOLUTION_CATALOG}); this module only evaluates it. The two
 * state-dependent rules are also applied here: the integration overlay (a trigger
 * that came from the ledger loses `retry`/`fail`, and `abandon` gains
 * `integration-not-committed`) and the unrecorded-trigger policy (only
 * `abandon`).
 * @module
 */

import {
  ATTENTION_ACTION_TARGET,
  ATTENTION_NOTE_MAX_LENGTH,
  ATTENTION_RESOLUTION_CATALOG,
  ATTENTION_UNRECORDED_POLICY,
  HUMAN_DECISION_TERMINAL_STATES,
  NEEDS_ATTENTION_REASONS,
  REVIEW_TERMINAL_STATES,
  applyIntegrationOverlay,
  type AttentionAction,
  type AttentionActionCapability,
  type AttentionClosure,
  type AttentionEvidence,
  type AttentionReasonPolicy,
  type AttentionTarget,
  type BoardAttention,
  type ControllerEpoch,
  type HumanDecisionState,
  type NeedsAttentionReason,
  type OperationMeta,
  type ResolveAttentionCapability,
  type ResolveAttentionRequest,
  type Result,
  type ReviewState,
  type Revision,
  type Task,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from './errors.ts'
import { canTransitionTask } from './task.ts'

/**
 * Durable predicates about one task, read by the controller through the owning
 * store of each source and passed here as plain values.
 *
 * Every member is a fact some authority already established — this layer cannot
 * read a store — so the evaluation below is a pure function of what the caller
 * could see.
 */
export interface AttentionEvidenceFacts {
  /** Unsettled attempts of the task. */
  readonly liveAttempts: number
  /** Review claims of the task in `queued|claimed|reviewing|needs-evidence`. */
  readonly liveReviews: number
  /** True when the task's latest integration operation is in an in-progress state. */
  readonly openIntegration: boolean
  /** True when that operation recorded a landing or a commit. */
  readonly integrationCommitted: boolean
  /**
   * True when the recorded trigger came from the task's integration ledger row,
   * i.e. the state-dependent overlay applies (AF design §2.2 Rule A).
   *
   * It is a fact rather than something this layer derives: the reason alone
   * cannot tell an integration trigger from a graph/DB divergence (the
   * integration escalations reuse `reconciliation-divergence`), so only the
   * reader that followed the precedence integration → review → derived knows.
   */
  readonly integration: boolean
  /**
   * The task's latest decision, when any exists (pending first, else the most
   * recent closed).
   *
   * `revision` rides the fact because the effect that withdraws an open decision
   * is a compare-and-set on it (AF design §4.4); without it the handler would
   * have to re-read the record and race the person answering it.
   */
  readonly decision?: {
    readonly decisionId: string
    readonly state: HumanDecisionState
    readonly revision: Revision
    readonly choice?: string
  }
  /**
   * The review the recorded trigger names, when the trigger names one.
   *
   * `revision` rides the fact for the same reason as the decision's: closing the
   * claim is a compare-and-set on the revision the planner validated.
   */
  readonly review?: { readonly reviewId: string; readonly state: ReviewState; readonly revision: Revision }
}

/**
 * Evidence tokens in the order the published capability lists the missing ones.
 *
 * Frozen and fixed so the capability is byte-stable: the projection fingerprints
 * the card body, and a set iterated in insertion order would move the board
 * revision for the same facts. The order runs from the most fundamental fact
 * (`durable-reason`) to the most specific.
 */
export const ATTENTION_EVIDENCE_ORDER: readonly AttentionEvidence[] = Object.freeze([
  'durable-reason',
  'no-live-attempt',
  'no-live-review',
  'no-open-integration',
  'no-pending-decision',
  'decision-terminal',
  'review-terminal',
  'integration-not-committed',
])

/** Whether one evidence predicate holds, exhaustive over the closed union. */
function holds(evidence: AttentionEvidence, facts: AttentionEvidenceFacts): boolean {
  switch (evidence) {
    case 'no-live-attempt':
      return facts.liveAttempts === 0
    case 'no-live-review':
      return facts.liveReviews === 0
    case 'no-open-integration':
      return !facts.openIntegration
    case 'no-pending-decision':
      return facts.decision === undefined || facts.decision.state !== 'pending'
    case 'decision-terminal':
      return facts.decision === undefined || HUMAN_DECISION_TERMINAL_STATES.includes(facts.decision.state)
    case 'review-terminal':
      return facts.review === undefined || REVIEW_TERMINAL_STATES.includes(facts.review.state)
    case 'integration-not-committed':
      return !facts.integrationCommitted
    case 'durable-reason':
      // The caller only evaluates actions while it holds a recorded (or
      // explicitly derived) trigger, which is what this predicate names.
      return true
  }
}

/** Sort a set of missing evidence tokens into {@link ATTENTION_EVIDENCE_ORDER}. */
function orderEvidence(missing: ReadonlySet<AttentionEvidence>): readonly AttentionEvidence[] {
  const ordered: AttentionEvidence[] = []
  for (const evidence of ATTENTION_EVIDENCE_ORDER) {
    if (missing.has(evidence)) ordered.push(evidence)
  }
  return Object.freeze(ordered)
}

/**
 * The policy in force for one recorded (or unrecorded) trigger.
 *
 * The integration overlay is applied exactly when the trigger came from the
 * ledger: `retry`/`fail` disappear (leaving `needs-attention` towards
 * integration is the resume command's job, and a general retry would re-admit
 * work whose Git effect is unknown), and `abandon` is conditioned on
 * `integration-not-committed`.
 * @param recorded - the trigger the card carries, when one was recorded or derived.
 * @param facts - durable evidence facts.
 * @returns the policy the capability and the planner evaluate.
 */
function policyFor(recorded: BoardAttention | undefined, facts: AttentionEvidenceFacts): AttentionReasonPolicy {
  if (recorded === undefined) return ATTENTION_UNRECORDED_POLICY
  const policy = ATTENTION_RESOLUTION_CATALOG[recorded.reason]
  if (!facts.integration) return policy
  return applyIntegrationOverlay(policy, { integrationCommitted: facts.integrationCommitted })
}

/**
 * What the server accepts for one card right now, or `undefined` when the card
 * is not in `needs-attention` (the fact is "absent everywhere else", exactly as
 * `BoardAttention` is) or when this controller holds no lease.
 *
 * A card with no recorded trigger publishes {@link ATTENTION_UNRECORDED_POLICY}:
 * only `abandon`, and `durable-reason` in `missing` so the UI can say why.
 * @param input - the task, its trigger (when any), the durable facts, and the epoch.
 * @returns the capability, or `undefined` when there is nothing to publish.
 */
export function attentionCapability(input: {
  readonly task: Pick<Task, 'id' | 'state' | 'revision'>
  /** The trigger the card carries, when the reader found one. */
  readonly recorded?: BoardAttention
  /** How that trigger was obtained; default `'recorded'`. */
  readonly source?: 'recorded' | 'derived'
  /** Durable evidence facts. */
  readonly facts: AttentionEvidenceFacts
  /** Leadership epoch the capability is published under; `undefined` while this controller holds no lease. */
  readonly epoch: ControllerEpoch | undefined
}): ResolveAttentionCapability | undefined {
  if (input.task.state !== 'needs-attention') return undefined
  if (input.epoch === undefined) return undefined
  const { facts, recorded } = input
  const policy = policyFor(recorded, facts)
  const actions: AttentionActionCapability[] = []
  const missing = new Set<AttentionEvidence>()
  for (const entry of policy.actions) {
    const failed = entry.evidence.filter(evidence => !holds(evidence, facts))
    if (failed.length > 0) {
      for (const evidence of failed) missing.add(evidence)
      continue
    }
    actions.push(
      Object.freeze({
        action: entry.action,
        target: entry.target,
        noteRequired: entry.noteRequired,
      }),
    )
  }
  if (recorded === undefined) missing.add('durable-reason')
  const decisionId = facts.decision?.decisionId ?? recorded?.decisionId
  return Object.freeze({
    ...(recorded === undefined ? {} : { reason: recorded.reason }),
    reasonSource: recorded === undefined ? 'unrecorded' : (input.source ?? 'recorded'),
    ...(decisionId === undefined ? {} : { decisionId }),
    expectedRevision: input.task.revision,
    controllerEpoch: input.epoch,
    actions: Object.freeze(actions),
    missing: orderEvidence(missing),
  })
}

/** A validated resolution the controller may execute. */
export interface AttentionPlan {
  /** What to do. */
  readonly action: AttentionAction
  /** The state the action produces. */
  readonly target: AttentionTarget
  /** The recorded trigger; absent when none was recorded. */
  readonly reason?: NeedsAttentionReason
  /** Trigger provenance: a recorded trigger, a derived one, or none. */
  readonly reasonSource: 'recorded' | 'derived' | 'unrecorded'
  /** Decision the card was waiting on, when one existed. */
  readonly decisionId?: string
  /** The trimmed note the outcome records. */
  readonly note: string
  /** Task revision the plan was validated at. */
  readonly expectedRevision: Revision
  /** Open work to close, in this order, before the transition. */
  readonly closures: readonly AttentionClosure[]
}

/** Open work one resolution closes, in the order the effects close it. */
export function attentionClosuresOf(facts: AttentionEvidenceFacts): readonly AttentionClosure[] {
  const closures: AttentionClosure[] = []
  if (facts.decision?.state === 'pending') closures.push('decision-cancelled')
  if (facts.liveReviews > 0) closures.push('review-cancelled')
  // Unreachable after the evidence step: an action that is offered never runs
  // beside an open integration. Kept because the effect order must be total.
  if (facts.openIntegration) closures.push('integration-left-terminal')
  return Object.freeze(closures)
}

/**
 * Validate one operator resolution in the Q-14 order and return the plan the
 * controller executes (AF design §3.3). Each step refuses before the next reads
 * anything; on an accepted request every refusal the handler can produce has
 * already been ruled out.
 *
 * The order is the security argument:
 * state → revision → reason echo → policy → action → evidence → note → edge.
 * @param input - the task, its trigger, the durable facts, the request, and the operation identity.
 * @returns the plan, or the typed refusal of the first step that failed.
 */
export function planAttentionResolution(input: {
  readonly task: Pick<Task, 'id' | 'state' | 'revision' | 'workspaceId'>
  /** The trigger the card carries, when one is available. */
  readonly recorded?: BoardAttention
  /** How that trigger was obtained; default `'recorded'`. */
  readonly source?: 'recorded' | 'derived'
  /** Durable evidence facts. */
  readonly facts: AttentionEvidenceFacts
  /** The request, stripped of the fields the handler already checked. */
  readonly request: Pick<ResolveAttentionRequest, 'action' | 'reason' | 'note' | 'expectedRevision'>
  /** Operation identity carried by every refusal. */
  readonly meta: OperationMeta
}): Result<AttentionPlan> {
  const { task, facts, request, recorded, meta } = input
  const refuse = (
    code: 'TASK_CONFLICT' | 'STALE_REVISION' | 'CONTRACT_MISMATCH' | 'REASON_REQUIRED',
    message: string,
    details: Readonly<Record<string, unknown>>,
  ): Result<AttentionPlan> => fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)

  // 1. State. A card another command already resolved is not this command's.
  if (task.state !== 'needs-attention') {
    return refuse('TASK_CONFLICT', `task "${task.id}" is "${task.state}", not "needs-attention"`, {
      refusal: 'not-in-attention',
      taskId: task.id,
      state: task.state,
    })
  }
  // 2. Revision, before the reason: a stale view is not told why it is stale.
  if (request.expectedRevision !== task.revision) {
    return refuse('STALE_REVISION', `task "${task.id}" is at revision ${task.revision}, not ${String(request.expectedRevision)}`, {
      taskId: task.id,
      expectedRevision: request.expectedRevision,
      currentRevision: task.revision,
    })
  }
  // 3. Reason echo. A recorded/derived trigger must be echoed exactly; an
  //    unrecorded card's request may not name a trigger it was not shown.
  if (recorded !== undefined) {
    if (request.reason !== recorded.reason) {
      return refuse('TASK_CONFLICT', `the card's trigger is "${recorded.reason}", not "${String(request.reason)}"`, {
        refusal: 'reason-mismatch',
        taskId: task.id,
      })
    }
  } else if (request.reason !== undefined) {
    return refuse('CONTRACT_MISMATCH', `task "${task.id}" has no recorded trigger, so the request may not name one`, {
      refusal: 'reason-mismatch',
      taskId: task.id,
    })
  }
  // 4. The policy in force (reason catalogue, integration overlay, unrecorded).
  const policy = policyFor(recorded, facts)
  // 5. The recorded trigger must allow the requested action.
  const entry = policy.actions.find(action => action.action === request.action)
  if (entry === undefined) {
    // An unrecorded card offers only `abandon`; a `retry`/`fail` on one is
    // refused for the fact it lacks — the recorded trigger — not for a policy
    // choice the operator could argue with (AF design §2.2 Rule B, acceptance 8).
    if (recorded === undefined && (request.action === 'retry' || request.action === 'fail')) {
      return refuse('TASK_CONFLICT', `task "${task.id}" has no recorded trigger, so "${request.action}" cannot be justified`, {
        refusal: 'evidence-missing',
        taskId: task.id,
        missing: ['durable-reason'],
      })
    }
    return refuse('TASK_CONFLICT', `"${request.action}" is not an action of this card`, {
      refusal: 'action-not-allowed',
      taskId: task.id,
      allowed: policy.actions.map(action => action.action),
    })
  }
  // 6. Every predicate the action rests on must hold.
  const missing = entry.evidence.filter(evidence => !holds(evidence, facts))
  if (missing.length > 0) {
    if (missing.includes('integration-not-committed')) {
      // A different remedy: the work may already be in the repository, so
      // cancelling it would misstate what the repository holds.
      return refuse('TASK_CONFLICT', `the integration of task "${task.id}" already recorded a commit`, {
        refusal: 'integration-commit-recorded',
        taskId: task.id,
        missing,
      })
    }
    return refuse('TASK_CONFLICT', `task "${task.id}" cannot be resolved yet: ${missing.join(', ')}`, {
      refusal: 'evidence-missing',
      taskId: task.id,
      missing,
    })
  }
  // 7. The note the terminal actions require, and its budget.
  const note = (request.note ?? '').trim()
  if (entry.noteRequired && note === '') {
    return refuse('REASON_REQUIRED', `"${entry.action}" needs a note`, {
      refusal: 'note-required',
      taskId: task.id,
      action: entry.action,
    })
  }
  if (note.length > ATTENTION_NOTE_MAX_LENGTH) {
    return refuse('CONTRACT_MISMATCH', `the note of task "${task.id}" exceeds ${ATTENTION_NOTE_MAX_LENGTH} characters`, {
      taskId: task.id,
      field: 'note',
      maxLength: ATTENTION_NOTE_MAX_LENGTH,
    })
  }
  // 8. Defence in depth: the catalogue's target comes from the task machine's
  //    own table, and a target it refuses is a catalogue defect, not a request.
  if (!canTransitionTask('needs-attention', entry.target)) {
    return refuse('CONTRACT_MISMATCH', `the catalogue names "${entry.target}" as a target of "needs-attention", which the task machine does not allow`, {
      taskId: task.id,
      target: entry.target,
    })
  }
  // 9. What the handler closes before it moves the task.
  const decisionId = facts.decision?.decisionId ?? recorded?.decisionId
  return ok(
    Object.freeze({
      action: entry.action,
      target: entry.target,
      ...(recorded === undefined ? {} : { reason: recorded.reason }),
      reasonSource: recorded === undefined ? 'unrecorded' : (input.source ?? 'recorded'),
      ...(decisionId === undefined ? {} : { decisionId }),
      note,
      expectedRevision: task.revision,
      closures: attentionClosuresOf(facts),
    }),
    meta,
  )
}

/**
 * Proof obligations the catalogue carries, checked once at module load (AF
 * design §3.4) and asserted by `tests/attention-catalog.test.mjs`.
 *
 * The compile-time `Record<NeedsAttentionReason, …>` already makes a missing
 * reason a type error; the runtime list turns a catalogue defect into a named
 * message, and covers the four rules TypeScript cannot state.
 */
export const ATTENTION_CATALOG_INVARIANTS: { readonly ok: boolean; readonly violations: readonly string[] } =
  (() => {
    const violations: string[] = []
    const keys = Object.keys(ATTENTION_RESOLUTION_CATALOG)
    const expected = [...NEEDS_ATTENTION_REASONS]
    for (const reason of expected) {
      if (!keys.includes(reason)) violations.push(`the catalogue has no row for "${reason}"`)
    }
    for (const key of keys) {
      if (!(NEEDS_ATTENTION_REASONS as readonly string[]).includes(key)) {
        violations.push(`the catalogue has a row for "${key}", which is not a needs-attention reason`)
      }
    }
    for (const reason of expected) {
      const policy = ATTENTION_RESOLUTION_CATALOG[reason]
      const seen = new Set<AttentionAction>()
      for (const entry of policy.actions) {
        if (seen.has(entry.action)) violations.push(`"${reason}" offers "${entry.action}" twice`)
        seen.add(entry.action)
        if (entry.target !== ATTENTION_ACTION_TARGET[entry.action]) {
          violations.push(`"${reason}.${entry.action}" targets "${entry.target}", not "${ATTENTION_ACTION_TARGET[entry.action]}"`)
        }
        if (!canTransitionTask('needs-attention', entry.target)) {
          violations.push(`"${reason}.${entry.action}" targets "${entry.target}", which "needs-attention" cannot reach`)
        }
        if (entry.action === 'retry' && entry.evidence.includes('integration-not-committed')) {
          violations.push(`"${reason}.retry" rests on "integration-not-committed", which can only refuse it`)
        }
        const terminalAct = entry.action === 'abandon' || entry.action === 'fail'
        if (entry.noteRequired !== terminalAct) {
          violations.push(`"${reason}.${entry.action}" has noteRequired=${String(entry.noteRequired)}`)
        }
      }
    }
    if (violations.length > 0) {
      return Object.freeze({ ok: false, violations: Object.freeze(violations) })
    }
    return Object.freeze({ ok: true, violations: Object.freeze([] as string[]) })
  })()

if (!ATTENTION_CATALOG_INVARIANTS.ok) {
  throw new TypeError(`dsh-mywork: the attention catalogue is inconsistent: ${ATTENTION_CATALOG_INVARIANTS.violations.join('; ')}`)
}
