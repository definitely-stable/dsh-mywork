/**
 * Attention-resolution vocabulary (T08-A1, §T08:406): what an operator may do
 * with a card in `needs-attention`, which server-read evidence each action
 * rests on, and what one accepted resolution answers.
 *
 * This module is **data**, not policy: the catalog below is the single authority
 * over which actions exist for every `NeedsAttentionReason`, and the pure
 * planner in `@dsh-mywork/core` reads it. A client renders the capabilities the
 * server publishes and never derives permission from a lane, a zone or a reason
 * name (`.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md:406`).
 *
 * Two rules the shapes encode:
 *
 * - an action's evidence is a set of **server-read predicates**, never
 *   something a request asserts (`.tmp/t08-design/MASTER.md` D-03);
 * - every **policy** refusal is an existing §42 code plus a `details.refusal`
 *   discriminant, so no error code is added for this surface (D-08, acceptance
 *   `:413`). The generic request checks keep their own `details` without that
 *   discriminant: a stale revision or an oversized note is not a statement about
 *   what the closed policy allows.
 *
 * The catalog is `Record<NeedsAttentionReason, …>`, so a reason without a row
 * is a compile error rather than a UI bug (D-01). It carries **14** rows: the
 * 11 original triggers, T05-D2b's `review-failed`/`review-escalated`, and the
 * appended `decision-delivery-unknown` (D-39); the last one offers no action.
 * @module
 */

import type { ControllerEpoch, OperationId, Revision, TaskId, WorkspaceId } from './ids.ts'
import type { NeedsAttentionReason } from './board.ts'
import type { TaskState } from './task.ts'

/**
 * States an attention card can legally move to. Every exit from
 * `needs-attention` is one of these (`packages/core/src/task.ts:63` allows
 * exactly these three plus `superseded`, which only a plan revision writes).
 */
export type AttentionTarget = Extract<TaskState, 'ready' | 'cancelled' | 'failed'>

/**
 * What an operator may do with a card that needs attention. Three actions, not
 * one: `retry` re-queues the work, `abandon` drops it, `fail` records that the
 * work's own attempt cannot be recovered.
 */
export type AttentionAction = 'retry' | 'abandon' | 'fail'

/** Every action, so a client can bind controls exhaustively. */
export const ATTENTION_ACTIONS: readonly AttentionAction[] = Object.freeze(['retry', 'abandon', 'fail'])

/** The one target each action produces; the catalog never names another. */
export const ATTENTION_ACTION_TARGET: Readonly<Record<AttentionAction, AttentionTarget>> = Object.freeze({
  retry: 'ready',
  abandon: 'cancelled',
  fail: 'failed',
})

/**
 * Evidence an action rests on. Each token is a **server-read predicate** over
 * durable state, never something the request asserts: a caller must not be able
 * to name the facts that authorise its own action (D-03).
 */
export type AttentionEvidence =
  /** No attempt of this task is unsettled (the queue's `attemptsOf`). */
  | 'no-live-attempt'
  /** No review claim of this task is in a live state. */
  | 'no-live-review'
  /** No integration operation of this task is in `landing|landed|gated`. */
  | 'no-open-integration'
  /** No decision of this task is `pending`. */
  | 'no-pending-decision'
  /** The gate-bound decision is `answered|expired|cancelled`. */
  | 'decision-terminal'
  /** The review the trigger names is `approved|rejected|escalated|cancelled`. */
  | 'review-terminal'
  /** The integration operation never recorded a landing or a commit. */
  | 'integration-not-committed'
  /** The trigger is recorded in durable state; without it only `abandon` is offered. */
  | 'durable-reason'

/** Longest note an operator command stores. Matches the board's own reason budget. */
export const ATTENTION_NOTE_MAX_LENGTH = 500 // = REZONE_REASON_MAX_LENGTH, packages/contracts/src/board.ts:212

/** Longest task id / workspace id an attention request accepts. */
export const ATTENTION_IDENTIFIER_MAX_LENGTH = 128

/** Most attention cards one board read computes facts for (§5.5 of the AF design). */
export const ATTENTION_FACTS_MAX_TASKS = 200

/** One action as the catalog allows it. */
export interface AttentionActionPolicy {
  /** The action. */
  readonly action: AttentionAction
  /** Always `ATTENTION_ACTION_TARGET[action]`; carried so a reader needs no second table. */
  readonly target: AttentionTarget
  /** Every predicate that must hold before the action is offered or accepted. */
  readonly evidence: readonly AttentionEvidence[]
  /** True when the request must carry a note (the terminal acts: `abandon`, `fail`). */
  readonly noteRequired: boolean
}

/** What the catalog allows for one recorded trigger. */
export interface AttentionReasonPolicy {
  /** Actions in display order; empty when nothing may be done from the board. */
  readonly actions: readonly AttentionActionPolicy[]
}

/**
 * Build one frozen catalog action. The target is derived from
 * {@link ATTENTION_ACTION_TARGET} so the catalog cannot restate a different one.
 * @param action - the action the row allows.
 * @param evidence - the predicates that must hold for it.
 * @param noteRequired - whether the request must carry a note.
 * @returns the frozen action policy.
 */
function policyAction(
  action: AttentionAction,
  evidence: readonly AttentionEvidence[],
  noteRequired: boolean,
): AttentionActionPolicy {
  return Object.freeze({
    action,
    target: ATTENTION_ACTION_TARGET[action],
    evidence: Object.freeze([...evidence]),
    noteRequired,
  })
}

/**
 * Build one frozen reason policy.
 * @param actions - the actions the reason allows, in display order.
 * @returns the frozen reason policy.
 */
function reasonPolicy(actions: readonly AttentionActionPolicy[]): AttentionReasonPolicy {
  return Object.freeze({ actions: Object.freeze([...actions]) })
}

/**
 * Every reason this build records, and what may be done with it (D-01).
 *
 * Keyed exhaustively by {@link NeedsAttentionReason}: a reason without a row is
 * a type error. `durable-reason` appears in every action's evidence because
 * only a recorded (or explicitly derived) trigger may be acted on; a card whose
 * reason was never recorded gets {@link ATTENTION_UNRECORDED_POLICY} instead.
 *
 * Row order follows `NEEDS_ATTENTION_REASONS`; `decision-delivery-unknown` is
 * the appended 14th reason and deliberately offers **no** action (D-39): its
 * remedy is the stop-and-cancel surface, then a fresh attempt.
 */
export const ATTENTION_RESOLUTION_CATALOG: Readonly<Record<NeedsAttentionReason, AttentionReasonPolicy>> =
  Object.freeze({
    'reconciliation-divergence': reasonPolicy([
      policyAction(
        'retry',
        ['durable-reason', 'no-live-attempt', 'no-live-review', 'no-open-integration', 'no-pending-decision'],
        false,
      ),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'adapter-unavailable-with-live-attempt': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
      policyAction('fail', ['durable-reason', 'no-live-attempt'], true),
    ]),
    'budget-exhausted': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-live-review', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'human-gate-deadline-exceeded': reasonPolicy([
      policyAction(
        'retry',
        ['durable-reason', 'decision-terminal', 'no-live-attempt', 'no-open-integration', 'no-live-review'],
        false,
      ),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'retry-budget-exhausted': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-live-review', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'dependency-unresolvable-after-void': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'lease-lost-without-successor': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-open-integration'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'attempt-stalled': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-live-review', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'claim-recovery-refused': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
      policyAction('fail', ['durable-reason', 'no-live-attempt'], true),
    ]),
    // A retry beside a live attempt would be a second run, so this row offers
    // no `retry` until the attempt row is settled (AF design §2.2 row 10).
    'attempt-recovery-refused': reasonPolicy([
      policyAction('abandon', ['durable-reason', 'no-live-attempt'], true),
      policyAction('fail', ['durable-reason', 'no-live-attempt'], true),
    ]),
    'attempt-end-unknown': reasonPolicy([
      policyAction('retry', ['durable-reason', 'no-live-attempt'], false),
      policyAction('abandon', ['durable-reason', 'no-live-attempt'], true),
      policyAction('fail', ['durable-reason', 'no-live-attempt'], true),
    ]),
    'review-failed': reasonPolicy([
      policyAction('retry', ['durable-reason', 'review-terminal', 'no-live-attempt', 'no-pending-decision'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    'review-escalated': reasonPolicy([
      policyAction('retry', ['durable-reason', 'decision-terminal', 'review-terminal', 'no-live-attempt'], false),
      policyAction('abandon', ['durable-reason'], true),
    ]),
    // Appended by T08-D (D-39): the answer's delivery state is unknown, so the
    // card offers nothing here; the remedy is `task.stop-and-cancel`, then retry.
    'decision-delivery-unknown': reasonPolicy([]),
  })

/**
 * What may be done when MyWork did not record why the card needs attention
 * (D-08, D-15). Cancelling work is the operator's prerogative and its safety is
 * fully machine-checkable (nothing open, nothing running). A `retry` needs the
 * reason's own evidence, which does not exist; offering it would let a caller
 * choose which closed-catalogue reason to satisfy. No `fail` either: recording
 * "the work failed" needs the reason that says so.
 */
export const ATTENTION_UNRECORDED_POLICY: AttentionReasonPolicy = reasonPolicy([
  policyAction('abandon', ['no-live-attempt', 'no-live-review', 'no-open-integration'], true),
])

/**
 * The integration facts the overlay reads.
 *
 * `AttentionEvidenceFacts` is built from the owning stores in
 * `@dsh-mywork/core` (MASTER §2 #14), and a contracts module may not import
 * core, so the overlay names the one fact it is allowed to read; a core fact
 * object is structurally assignable to this shape.
 */
export interface AttentionOverlayFacts {
  /** True when that operation recorded a landing or a commit. */
  readonly integrationCommitted: boolean
}

/**
 * Apply the integration overlay on top of a reason's policy (D-09, AF §2.2
 * Rule A).
 *
 * When the trigger came from an integration, `retry` and `fail` are removed:
 * leaving `needs-attention` towards integration is T08-E's
 * `resume-integration`, and a general retry would re-admit work whose Git
 * effect is unknown (`…:409-410`). `fail` is genuinely impossible, not merely
 * hidden: the integration ledger has no failed member, so a `failed` task would
 * strand a settlement. `abandon` survives, with the `integration-not-committed`
 * predicate added: an operation that already recorded a commit is not
 * abandonable, and the capability publishes exactly that as missing evidence.
 * The core planner owns the state-dependent evaluation of the added token; the
 * overlay only rewrites the policy, so it needs no branch on `facts` today.
 * `facts` stays in the frozen signature so a future state-dependent rule needs
 * no contract change.
 * @param policy - the recorded reason's policy.
 * @param facts - the integration facts; the token is evaluated by the planner,
 *   so the overlay itself needs no branch on them today.
 * @returns the overlaid policy.
 */
export function applyIntegrationOverlay(
  policy: AttentionReasonPolicy,
  facts: AttentionOverlayFacts,
): AttentionReasonPolicy {
  void facts
  const actions: AttentionActionPolicy[] = []
  for (const action of policy.actions) {
    if (action.action === 'retry' || action.action === 'fail') continue
    const evidence: AttentionEvidence[] = [...action.evidence]
    if (action.action === 'abandon' && !evidence.includes('integration-not-committed')) {
      evidence.push('integration-not-committed')
    }
    const overlaid: AttentionActionPolicy = Object.freeze({
      action: action.action,
      target: action.target,
      evidence: Object.freeze(evidence),
      noteRequired: action.noteRequired,
    })
    actions.push(overlaid)
  }
  return reasonPolicy(actions)
}

/** One action the server will accept for this card right now. */
export interface AttentionActionCapability {
  /** The action. */
  readonly action: AttentionAction
  /** The target the action produces. */
  readonly target: AttentionTarget
  /** True when the request must carry a note. */
  readonly noteRequired: boolean
}

/**
 * What the server will accept for one card's `task.resolve-attention`.
 *
 * The UI renders these actions and nothing else: it never reads the lane, the
 * zone, or the reason to decide whether a control exists (§T08:406 — the UI
 * gets server capabilities, it does not compute permission from a strip name).
 */
export interface ResolveAttentionCapability {
  /** The recorded trigger, when one is. */
  readonly reason?: NeedsAttentionReason
  /**
   * `recorded` from a durable trigger row, `derived` from durable state that
   * *is* the trigger's condition, `unrecorded` when neither exists.
   */
  readonly reasonSource: 'recorded' | 'derived' | 'unrecorded'
  /** Decision the card waits on, when one is open or was the last one closed. */
  readonly decisionId?: string
  /** Task revision the capability was computed at; the request echoes it back as `expectedRevision`. */
  readonly expectedRevision: Revision
  /** Controller epoch the capability was computed under; the request echoes it back as `controllerEpoch`. */
  readonly controllerEpoch: ControllerEpoch
  /** Actions accepted right now, in display order. Empty: the card offers none. */
  readonly actions: readonly AttentionActionCapability[]
  /** Evidence that was missing; the UI words each token so an absent action is explained. */
  readonly missing: readonly AttentionEvidence[]
}

/** Commands this card offers. One member today; T08-B adds `stopAndCancel` here. */
export interface CardCapabilities {
  /** What the card's resolve-attention surface accepts. */
  readonly resolveAttention?: ResolveAttentionCapability
}

/**
 * One operator resolution, as the handler accepts it. It names no actor: the
 * server adapter stamps the actor it established.
 */
export interface ResolveAttentionRequest {
  /** The task resolved. */
  readonly taskId: TaskId
  /** Workspace the caller acts in. A card of another workspace is not reachable. */
  readonly workspaceId: WorkspaceId
  /** Task revision the person saw; a mismatch is `STALE_REVISION`. */
  readonly expectedRevision: Revision
  /** Controller epoch the person's snapshot came from. */
  readonly controllerEpoch: ControllerEpoch
  /** What to do. */
  readonly action: AttentionAction
  /**
   * The trigger the person was shown. Required when the card has a recorded
   * trigger (a different value, or none, is `reason-mismatch`); **forbidden**
   * when it has none, because the operator does not get to name the trigger.
   */
  readonly reason?: NeedsAttentionReason
  /** Why. Required for `abandon` and `fail`; optional provenance for `retry`. */
  readonly note?: string
}

/** Open work one resolution closed, in the order it was closed. */
export type AttentionClosure =
  /** A pending human decision was withdrawn. */
  | 'decision-cancelled'
  /** A live review claim was cancelled. */
  | 'review-cancelled'
  /** An integration operation was left in a state the ledger already records. */
  | 'integration-left-terminal'

/** The answer of one accepted resolution. */
export interface ResolveAttentionResult {
  /** Operation identity of the request (the envelope's `operationId`). */
  readonly operationId: OperationId
  /** The task resolved. */
  readonly taskId: TaskId
  /** What was done. */
  readonly action: AttentionAction
  /** The recorded trigger; absent when MyWork had none to validate against. */
  readonly reason?: NeedsAttentionReason
  /** `needs-attention` on every accepted resolution; kept so a client need not assume it. */
  readonly fromState: Extract<TaskState, 'needs-attention'>
  /** The state the task moved to. */
  readonly toState: AttentionTarget
  /** Task revision after the transition. */
  readonly taskRevision: Revision
  /** Trigger provenance: a recorded trigger, a derived one, or none. */
  readonly reasonSource: 'recorded' | 'derived' | 'unrecorded'
  /** Decision the card was waiting on, when one existed. */
  readonly decisionId?: string
  /** Open work this call closed. */
  readonly closed: readonly AttentionClosure[]
  /** True when this answer is the recorded outcome of an earlier identical request. */
  readonly replayed: boolean
  /** The artifact that holds the outcome; the audit row names the same id. */
  readonly artifactId: string
}

/**
 * Why an action was refused. A discriminant of the §42 code, carried in
 * `details.refusal` so a caller never parses prose; no error code is added.
 */
export type AttentionRefusalReason =
  /** The task is not in `needs-attention` (another command won). */
  | 'not-in-attention'
  /** The request named a trigger the card does not carry. */
  | 'reason-mismatch'
  /** The recorded trigger does not allow the requested action. */
  | 'action-not-allowed'
  /** A predicate the action needs does not hold. */
  | 'evidence-missing'
  /** `abandon`/`fail` arrived without a note. */
  | 'note-required'
  /** The integration already recorded a commit, so cancelling would misstate it. */
  | 'integration-commit-recorded'
  /** The task belongs to another workspace. */
  | 'foreign-workspace'
  /** The effect may have landed; the answer could not be observed. */
  | 'unknown-outcome'

/** Fields the refusal puts in `MyWorkError.details`. */
export interface AttentionRefusalDetails {
  /** The refusal discriminant. */
  readonly refusal: AttentionRefusalReason
  /** The task the request named, when it was parsed. */
  readonly taskId?: TaskId
  /** State the task is in, for `not-in-attention`. */
  readonly state?: TaskState
  /** Revision the task is at now, for `stale-revision`-shaped answers. */
  readonly currentRevision?: Revision
  /** Evidence the server could not observe, for `evidence-missing`. */
  readonly missing?: readonly AttentionEvidence[]
  /** Actions the recorded reason does allow, for `action-not-allowed`. */
  readonly allowed?: readonly AttentionAction[]
  /** Work already closed when the outcome became unknown (`unknown-outcome`). */
  readonly closed?: readonly AttentionClosure[]
  /** True when the effect may have landed. */
  readonly stateUnknown?: boolean
  /** True when nothing was written. */
  readonly stateChanged?: boolean
}
