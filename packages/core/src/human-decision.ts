/**
 * The lifecycle of a human decision (ADR-034, MW-030), as pure functions.
 *
 * No store, no clock, no id generator: every function takes the decision as it
 * was read and the time of the operation, and answers the next record or a
 * typed refusal. The store owns idempotency (the operation ids and digests it
 * keeps) and the compare-and-set that makes one of two racing writers win; this
 * module decides what one writer may do.
 * @module
 */

import {
  DECISION_ACTOR_KINDS,
  HUMAN_DECISION_CHOICE_PATTERN,
  HUMAN_DECISION_MAX_CHOICES,
  HUMAN_DECISION_QUESTION_MAX_LENGTH,
  HUMAN_DECISION_REASON_MAX_LENGTH,
  HUMAN_GATES,
  type ControllerEpoch,
  type DecisionActor,
  type EpochMs,
  type HumanDecision,
  type HumanDecisionAnswer,
  type HumanDecisionCommand,
  type HumanDecisionRequest,
  type HumanDecisionState,
  type OperationMeta,
  type Result,
} from '@dsh-mywork/contracts'

import { MyWorkError, fail, ok } from './errors.ts'
import { assertControllerEpoch, assertRevision, isCounter } from './guards.ts'

/** Allowed transitions: out of `pending` only (ADR-034 table). */
export const HUMAN_DECISION_TRANSITIONS: Readonly<Record<HumanDecisionState, readonly HumanDecisionState[]>> =
  Object.freeze({
    pending: Object.freeze(['answered', 'expired', 'cancelled'] as const),
    answered: Object.freeze([]),
    expired: Object.freeze([]),
    cancelled: Object.freeze([]),
  })

/**
 * Whether a decision may move from one state to another.
 * @param from - current state.
 * @param to - requested state.
 */
export function isAllowedHumanDecisionTransition(from: HumanDecisionState, to: HumanDecisionState): boolean {
  return HUMAN_DECISION_TRANSITIONS[from].includes(to)
}

/** A refusal with this module's shape. */
function refuse<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** Whether a value is a non-blank string of at most `max` characters. */
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

/** Whether a clock reading is one this module accepts. */
function stamp(value: unknown): value is EpochMs {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/**
 * Open a decision.
 * @param request - what to ask, of whom, about what, until when.
 * @param at - clock reading of the request.
 * @param meta - the request's operation identity.
 * @returns the pending decision at revision 1, or `CONTRACT_MISMATCH` naming the field that is wrong.
 */
export function openHumanDecision(request: HumanDecisionRequest, at: EpochMs, meta: OperationMeta): Result<HumanDecision> {
  const invalid = (field: string, why: string): Result<HumanDecision> =>
    refuse('CONTRACT_MISMATCH', `a decision request needs ${why}`, { field }, meta)
  if (!text(request.decisionId, 128)) return invalid('decisionId', 'a decision id')
  if (!text(request.workspaceId, 128)) return invalid('workspaceId', 'a workspace')
  if (!HUMAN_GATES.includes(request.gate)) return invalid('gate', 'a §28 gate')
  if (!text(request.question, HUMAN_DECISION_QUESTION_MAX_LENGTH)) {
    return invalid('question', `a question of at most ${HUMAN_DECISION_QUESTION_MAX_LENGTH} characters`)
  }
  const choices = request.choices
  if (
    !Array.isArray(choices)
    || choices.length === 0
    || choices.length > HUMAN_DECISION_MAX_CHOICES
    || !choices.every(choice => typeof choice === 'string' && HUMAN_DECISION_CHOICE_PATTERN.test(choice))
    || new Set(choices).size !== choices.length
  ) {
    return invalid('choices', `1 to ${HUMAN_DECISION_MAX_CHOICES} distinct choice ids`)
  }
  const reasonRequired = request.reasonRequired ?? []
  if (!Array.isArray(reasonRequired) || !reasonRequired.every(choice => choices.includes(choice))) {
    return invalid('reasonRequired', 'reason requirements that name its own choices')
  }
  if (!stamp(at)) return invalid('at', 'a clock reading')
  if (!stamp(request.deadlineAt) || request.deadlineAt <= at) return invalid('deadlineAt', 'a deadline after now')
  const bindings = request.bindings as Partial<HumanDecisionRequest['bindings']> | undefined
  if (bindings === undefined || bindings === null || !text(bindings.taskId, 128)) return invalid('bindings.taskId', 'the task it is about')
  for (const field of ['attemptId', 'requestedBy', 'headSha'] as const) {
    if (bindings[field] !== undefined && !text(bindings[field], 128)) return invalid(`bindings.${field}`, `a valid ${field}`)
  }
  if (bindings.configRevision !== undefined && !(Number.isSafeInteger(bindings.configRevision) && bindings.configRevision >= 0)) {
    return invalid('bindings.configRevision', 'a valid configuration revision')
  }
  return ok(Object.freeze({
    decisionId: request.decisionId,
    workspaceId: request.workspaceId,
    gate: request.gate,
    question: request.question,
    choices: Object.freeze([...choices]),
    reasonRequired: Object.freeze([...reasonRequired]),
    bindings: Object.freeze({
      taskId: bindings.taskId,
      ...(bindings.attemptId === undefined ? {} : { attemptId: bindings.attemptId }),
      ...(bindings.requestedBy === undefined ? {} : { requestedBy: bindings.requestedBy }),
      ...(bindings.headSha === undefined ? {} : { headSha: bindings.headSha }),
      ...(bindings.configRevision === undefined ? {} : { configRevision: bindings.configRevision }),
    }),
    state: 'pending' as const,
    revision: 1,
    deadlineAt: request.deadlineAt,
    createdAt: at,
    requestOperationId: meta.operationId,
  }), meta)
}

/**
 * The refusal a closed decision gives a new operation: which state closed it,
 * and, for an answer, who won.
 * @param decision - a decision that is not pending.
 * @param meta - the refused operation's identity.
 */
export function closedDecisionRefusal<T>(decision: HumanDecision, meta: OperationMeta): Result<T> {
  const base = { decisionId: decision.decisionId, state: decision.state, revision: decision.revision }
  switch (decision.state) {
    case 'answered':
      return refuse('GATE_ALREADY_ANSWERED', `decision "${decision.decisionId}" is already answered`, {
        ...base,
        answeredBy: decision.answeredBy,
        answer: decision.answer,
        winner: decision.closeOperationId,
      }, meta)
    case 'expired':
      return refuse('GATE_EXPIRED', `decision "${decision.decisionId}" expired at ${decision.deadlineAt}`, {
        ...base,
        deadlineAt: decision.deadlineAt,
      }, meta)
    case 'cancelled':
      return refuse('GATE_CANCELLED', `decision "${decision.decisionId}" was withdrawn`, {
        ...base,
        ...(decision.closeReason === undefined ? {} : { reason: decision.closeReason }),
        ...(decision.replacedBy === undefined ? {} : { replacedBy: decision.replacedBy }),
      }, meta)
    case 'pending':
      throw new TypeError('dsh-mywork: a pending decision is not closed')
  }
}

/** What an answer is checked against besides the decision itself. */
export interface HumanDecisionAnswerContext {
  /** Epoch of the controller that holds the lease now; `undefined` when none does. */
  readonly currentEpoch: ControllerEpoch | undefined
  /**
   * Head of the work the decision is bound to, as it stands now. A decision bound
   * to a head is not answered without it: an approval is about that head.
   */
  readonly currentHeadSha?: string
}

/** Fields an answer command may carry; anything else — an actor above all — is refused. */
const COMMAND_FIELDS = new Set(['decisionId', 'workspaceId', 'expectedRevision', 'controllerEpoch', 'answer'])
const ANSWER_FIELDS = new Set(['choice', 'reason'])

/**
 * Answer a decision, for a **new** operation: replay of an operation already
 * recorded is the store's, before this is called. Checks run in the order Q-14
 * fixes for a new operation: shape, workspace, actor, state, revision, epoch,
 * head, deadline, then the answer itself.
 * @param decision - the decision as read.
 * @param command - the person's command.
 * @param actor - who answered, as the server established it.
 * @param at - clock reading of the answer.
 * @param context - the lease epoch and the head as they stand.
 * @param meta - the answer's operation identity.
 */
export function answerHumanDecision(
  decision: HumanDecision,
  command: HumanDecisionCommand,
  actor: DecisionActor,
  at: EpochMs,
  context: HumanDecisionAnswerContext,
  meta: OperationMeta,
): Result<HumanDecision> {
  const shape = commandShapeRefusal<HumanDecision>(command, meta)
  if (shape !== undefined) return shape
  const scope = scopeRefusal<HumanDecision>(decision, command.workspaceId, meta)
  if (scope !== undefined) return scope
  if (
    actor === null
    || typeof actor !== 'object'
    || !DECISION_ACTOR_KINDS.includes(actor.kind)
    || !text(actor.id, 128)
  ) {
    return refuse('SECURITY_DENIED', 'an answer needs the owner the server established', { decisionId: decision.decisionId }, meta)
  }
  if (decision.bindings.requestedBy !== undefined && actor.id === decision.bindings.requestedBy) {
    return refuse('SECURITY_DENIED', `"${actor.id}" asked decision "${decision.decisionId}" and cannot answer it`, {
      decisionId: decision.decisionId,
      reason: 'self-approval',
    }, meta)
  }
  if (decision.state !== 'pending') return closedDecisionRefusal(decision, meta)
  const revision = assertRevision(command.expectedRevision, decision.revision, meta)
  if (!revision.ok) return fail(revision.error, meta)
  if (context.currentEpoch === undefined) {
    return refuse('LEASE_LOST', 'no controller holds the lease, so no answer is taken', { decisionId: decision.decisionId }, meta)
  }
  const epoch = assertControllerEpoch(command.controllerEpoch, context.currentEpoch, meta)
  if (!epoch.ok) return fail(epoch.error, meta)
  const bound = decision.bindings.headSha
  if (bound !== undefined && context.currentHeadSha === undefined) {
    return refuse('ADAPTER_UNAVAILABLE', `decision "${decision.decisionId}" is about ${bound}, and the head of the work cannot be read now`, {
      decisionId: decision.decisionId,
      expected: bound,
      reason: 'head-unread',
    }, meta)
  }
  if (bound !== undefined && context.currentHeadSha !== bound) {
    return refuse('STALE_APPROVAL', `decision "${decision.decisionId}" was asked about ${bound}, and the work is at ${context.currentHeadSha} now`, {
      decisionId: decision.decisionId,
      expected: bound,
      actual: context.currentHeadSha,
    }, meta)
  }
  if (!stamp(at)) return refuse('CONTRACT_MISMATCH', 'an answer needs a clock reading', { field: 'at' }, meta)
  if (at >= decision.deadlineAt) {
    return refuse('GATE_EXPIRED', `decision "${decision.decisionId}" expired at ${decision.deadlineAt}`, {
      decisionId: decision.decisionId,
      state: decision.state,
      revision: decision.revision,
      deadlineAt: decision.deadlineAt,
    }, meta)
  }
  const { choice, reason } = command.answer
  if (!decision.choices.includes(choice)) {
    return refuse('CONTRACT_MISMATCH', `"${String(choice)}" is not a choice of decision "${decision.decisionId}"`, {
      field: 'answer.choice',
      choices: [...decision.choices],
    }, meta)
  }
  const trimmed = typeof reason === 'string' ? reason.trim() : undefined
  if (reason !== undefined && (trimmed === undefined || trimmed.length > HUMAN_DECISION_REASON_MAX_LENGTH)) {
    return refuse('CONTRACT_MISMATCH', `a reason is text of at most ${HUMAN_DECISION_REASON_MAX_LENGTH} characters`, { field: 'answer.reason' }, meta)
  }
  if (decision.reasonRequired.includes(choice) && (trimmed === undefined || trimmed === '')) {
    return refuse('REASON_REQUIRED', `answering "${choice}" needs a reason`, { decisionId: decision.decisionId, choice }, meta)
  }
  const answer: HumanDecisionAnswer = Object.freeze({
    choice,
    ...(trimmed === undefined || trimmed === '' ? {} : { reason: trimmed }),
  })
  return ok(Object.freeze({
    ...decision,
    state: 'answered' as const,
    revision: decision.revision + 1,
    answer,
    answeredBy: Object.freeze({ kind: actor.kind, id: actor.id }),
    answeredAt: at,
    closeOperationId: meta.operationId,
    closedAt: at,
  }), meta)
}

/**
 * Expire a pending decision whose deadline is reached (`now >= deadlineAt`).
 * @param decision - the decision as read.
 * @param at - clock reading of the expiry.
 * @param meta - the expiry's operation identity.
 * @returns the expired decision; a decision not yet due is `CONTRACT_MISMATCH`, a closed one its closed refusal.
 */
export function expireHumanDecision(decision: HumanDecision, at: EpochMs, meta: OperationMeta): Result<HumanDecision> {
  if (decision.state !== 'pending') return closedDecisionRefusal(decision, meta)
  if (!stamp(at) || at < decision.deadlineAt) {
    return refuse('CONTRACT_MISMATCH', `decision "${decision.decisionId}" is not due before ${decision.deadlineAt}`, {
      decisionId: decision.decisionId,
      deadlineAt: decision.deadlineAt,
    }, meta)
  }
  return ok(Object.freeze({
    ...decision,
    state: 'expired' as const,
    revision: decision.revision + 1,
    closeOperationId: meta.operationId,
    closedAt: at,
  }), meta)
}

/** Why a decision is withdrawn. */
export interface HumanDecisionWithdrawal {
  /** Workspace the caller acts in. */
  readonly workspaceId: string
  /** Revision the caller saw; omit for a system withdrawal that follows the work. */
  readonly expectedRevision?: number
  /** Why, in a sentence. */
  readonly reason: string
  /** The decision that replaces this one, when one does. */
  readonly replacedBy?: string
}

/**
 * Withdraw a pending decision: the work stopped, or a newer decision replaces it.
 * @param decision - the decision as read.
 * @param withdrawal - why, and the replacement if any.
 * @param at - clock reading of the withdrawal.
 * @param meta - the withdrawal's operation identity.
 */
export function cancelHumanDecision(
  decision: HumanDecision,
  withdrawal: HumanDecisionWithdrawal,
  at: EpochMs,
  meta: OperationMeta,
): Result<HumanDecision> {
  const scope = scopeRefusal<HumanDecision>(decision, withdrawal.workspaceId, meta)
  if (scope !== undefined) return scope
  if (decision.state !== 'pending') return closedDecisionRefusal(decision, meta)
  const revision = assertRevision(withdrawal.expectedRevision, decision.revision, meta)
  if (!revision.ok) return fail(revision.error, meta)
  if (!text(withdrawal.reason, HUMAN_DECISION_REASON_MAX_LENGTH)) {
    return refuse('REASON_REQUIRED', 'a withdrawal needs a reason', { decisionId: decision.decisionId }, meta)
  }
  if (withdrawal.replacedBy !== undefined && (!text(withdrawal.replacedBy, 128) || withdrawal.replacedBy === decision.decisionId)) {
    return refuse('CONTRACT_MISMATCH', 'a replacement is another decision', { field: 'replacedBy' }, meta)
  }
  if (!stamp(at)) return refuse('CONTRACT_MISMATCH', 'a withdrawal needs a clock reading', { field: 'at' }, meta)
  return ok(Object.freeze({
    ...decision,
    state: 'cancelled' as const,
    revision: decision.revision + 1,
    closeOperationId: meta.operationId,
    closedAt: at,
    closeReason: withdrawal.reason.trim(),
    ...(withdrawal.replacedBy === undefined ? {} : { replacedBy: withdrawal.replacedBy }),
  }), meta)
}

/**
 * Pending decisions, oldest deadline first, optionally of one workspace or task.
 * @param decisions - decisions as read.
 * @param filter - workspace and task to keep.
 */
export function pendingHumanDecisions(
  decisions: readonly HumanDecision[],
  filter: { readonly workspaceId?: string; readonly taskId?: string } = {},
): readonly HumanDecision[] {
  return Object.freeze(decisions
    .filter(decision => decision.state === 'pending')
    .filter(decision => filter.workspaceId === undefined || decision.workspaceId === filter.workspaceId)
    .filter(decision => filter.taskId === undefined || decision.bindings.taskId === filter.taskId)
    .sort((left, right) => left.deadlineAt - right.deadlineAt || left.decisionId.localeCompare(right.decisionId)))
}

/** A decision of another workspace is not reachable: refused as if absent, never answered. */
function scopeRefusal<T>(decision: HumanDecision, workspaceId: unknown, meta: OperationMeta): Result<T> | undefined {
  if (workspaceId === decision.workspaceId) return undefined
  return refuse('SECURITY_DENIED', `decision "${decision.decisionId}" is not in workspace "${String(workspaceId)}"`, {
    decisionId: decision.decisionId,
    reason: 'foreign-workspace',
  }, meta)
}

/** An answer command whose shape is not the contract's — a body naming an actor above all. */
function commandShapeRefusal<T>(command: HumanDecisionCommand, meta: OperationMeta): Result<T> | undefined {
  if (command === null || typeof command !== 'object') {
    return refuse('CONTRACT_MISMATCH', 'an answer is an object', { field: 'command' }, meta)
  }
  const extra = Object.keys(command).filter(key => !COMMAND_FIELDS.has(key))
  const answer = command.answer as unknown
  const extraAnswer = answer !== null && typeof answer === 'object' ? Object.keys(answer).filter(key => !ANSWER_FIELDS.has(key)) : []
  if (extra.length > 0 || extraAnswer.length > 0) {
    return refuse('CONTRACT_MISMATCH', 'an answer carries only the decision, the revision, the epoch and the answer; the actor is the server\'s', {
      field: [...extra, ...extraAnswer.map(key => `answer.${key}`)].join(','),
    }, meta)
  }
  if (answer === null || typeof answer !== 'object' || typeof (answer as HumanDecisionAnswer).choice !== 'string') {
    return refuse('CONTRACT_MISMATCH', 'an answer needs a choice', { field: 'answer.choice' }, meta)
  }
  // The revision and the epoch are the answer's compare-and-set: a body without
  // them would pass the checks Q-14 puts them under, so it is not an answer.
  for (const field of ['expectedRevision', 'controllerEpoch'] as const) {
    if (!isCounter(command[field])) return refuse('CONTRACT_MISMATCH', `an answer needs its ${field}`, { field }, meta)
  }
  return undefined
}
