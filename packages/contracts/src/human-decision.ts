/**
 * `HumanDecision` (ADR-034, MW-030): a question a person answers, kept as a
 * durable record rather than a blocked call.
 *
 * `HumanGate` stays what it is — the §28 category an operation is refused for —
 * and a decision names one in its `gate` field. The record lives in MyWork's
 * database, so it survives a restart, carries its own revision for
 * compare-and-set, and remembers the operation that opened and the one that
 * closed it, so a retried request is answered from the record.
 * @module
 */

import type {
  AgentId,
  AttemptId,
  ControllerEpoch,
  EpochMs,
  OperationId,
  Revision,
  TaskId,
  WorkspaceId,
} from './ids.ts'
import type { HumanGate } from './security.ts'

/**
 * Lifecycle of one decision (ADR-034). `pending` is the only open state; the
 * other three are terminal. A decision replaced by a newer one is `cancelled`
 * with `replacedBy`, not a fifth state.
 */
export type HumanDecisionState =
  /** Waiting for a person. */
  | 'pending'
  /** A person answered before the deadline. */
  | 'answered'
  /** The deadline passed without an answer. */
  | 'expired'
  /** Withdrawn — the work it was about stopped, or a newer decision replaced it. */
  | 'cancelled'

/** Every decision state, in lifecycle order. */
export const HUMAN_DECISION_STATES: readonly HumanDecisionState[] = Object.freeze([
  'pending',
  'answered',
  'expired',
  'cancelled',
])

/** States a decision never leaves. */
export const HUMAN_DECISION_TERMINAL_STATES: readonly HumanDecisionState[] = Object.freeze([
  'answered',
  'expired',
  'cancelled',
])

/**
 * Who answered, as the server established it — never as the request body
 * claims. The first delivery has one principal: the deployment's owner, reached
 * through the owner/operator route. Attribution to several people needs a
 * principal port and is not promised.
 */
export interface DecisionActor {
  /** The only kind this build stamps. */
  readonly kind: 'owner'
  /** Stable identity of the owner, as the server adapter knows it. */
  readonly id: string
}

/** Every actor kind this build accepts. */
export const DECISION_ACTOR_KINDS: readonly DecisionActor['kind'][] = Object.freeze(['owner'])

/** What a decision is about: the work its answer applies to. */
export interface HumanDecisionBindings {
  /** Task the decision belongs to. */
  readonly taskId: TaskId
  /** Attempt that asked, when an attempt did. */
  readonly attemptId?: AttemptId
  /** Agent that asked; it can never answer its own question. */
  readonly requestedBy?: AgentId
  /** Commit the question is about; an answer is refused once the work moved past it. */
  readonly headSha?: string
  /** Configuration revision the question was asked under. */
  readonly configRevision?: Revision
}

/** Longest question text a decision stores. */
export const HUMAN_DECISION_QUESTION_MAX_LENGTH = 4_000

/** Longest reason an answer or a withdrawal stores. */
export const HUMAN_DECISION_REASON_MAX_LENGTH = 2_000

/** Most choices one decision offers. */
export const HUMAN_DECISION_MAX_CHOICES = 8

/** Shape of one choice id: short, lowercase, no spaces. */
export const HUMAN_DECISION_CHOICE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** A request to open a decision. */
export interface HumanDecisionRequest {
  /** Identity of the decision; stable across retries of the same request. */
  readonly decisionId: string
  /** Workspace the decision belongs to. */
  readonly workspaceId: WorkspaceId
  /** §28 category of the decision. */
  readonly gate: HumanGate
  /** The question, as the person reads it. */
  readonly question: string
  /** The closed set of answers, as choice ids. */
  readonly choices: readonly string[]
  /** Choices whose answer must carry a reason. */
  readonly reasonRequired?: readonly string[]
  /** Clock reading at which the decision expires; an answer at or after it is refused. */
  readonly deadlineAt: EpochMs
  /** The work the answer applies to. */
  readonly bindings: HumanDecisionBindings
}

/** A person's answer. */
export interface HumanDecisionAnswer {
  /** One of the decision's choices. */
  readonly choice: string
  /** Why; required for the choices the decision says need one. */
  readonly reason?: string
}

/**
 * An answer command. It carries no actor: the server adapter passes the actor
 * it established next to it, and a body that names one is refused.
 */
export interface HumanDecisionCommand {
  /** The decision answered. */
  readonly decisionId: string
  /** Workspace the caller acts in; a decision of another workspace is not reachable. */
  readonly workspaceId: WorkspaceId
  /** Revision the person saw. */
  readonly expectedRevision: Revision
  /** Epoch of the controller the person's view came from. */
  readonly controllerEpoch: ControllerEpoch
  /** The answer. */
  readonly answer: HumanDecisionAnswer
}

/** One decision as stored. */
export interface HumanDecision {
  readonly decisionId: string
  readonly workspaceId: WorkspaceId
  readonly gate: HumanGate
  readonly question: string
  readonly choices: readonly string[]
  readonly reasonRequired: readonly string[]
  readonly bindings: HumanDecisionBindings
  readonly state: HumanDecisionState
  /** Moves by one on every transition. */
  readonly revision: Revision
  readonly deadlineAt: EpochMs
  readonly createdAt: EpochMs
  /** Operation that opened the decision. */
  readonly requestOperationId: OperationId
  /** The answer, once answered. */
  readonly answer?: HumanDecisionAnswer
  /** Who answered, once answered. */
  readonly answeredBy?: DecisionActor
  /** When it was answered. */
  readonly answeredAt?: EpochMs
  /** Operation that closed the decision — answer, withdrawal, or expiry. */
  readonly closeOperationId?: OperationId
  /** When it left `pending`. */
  readonly closedAt?: EpochMs
  /** Why it was cancelled. */
  readonly closeReason?: string
  /** The decision that replaced this one, when one did. */
  readonly replacedBy?: string
}

/** Fields a stored decision may carry, in record order. */
export const HUMAN_DECISION_FIELDS: readonly (keyof HumanDecision)[] = Object.freeze([
  'decisionId',
  'workspaceId',
  'gate',
  'question',
  'choices',
  'reasonRequired',
  'bindings',
  'state',
  'revision',
  'deadlineAt',
  'createdAt',
  'requestOperationId',
  'answer',
  'answeredBy',
  'answeredAt',
  'closeOperationId',
  'closedAt',
  'closeReason',
  'replacedBy',
])
