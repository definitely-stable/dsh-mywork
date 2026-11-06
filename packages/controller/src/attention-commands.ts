/**
 * `task.resolve-attention`, the operator's one application command over a
 * `needs-attention` card (T08-A1, plan 24 §T08:406-408).
 *
 * The handler is a sequence, not a policy: the closed catalogue lives in
 * `@dsh-mywork/contracts`, the validation in `@dsh-mywork/core`, and this module
 * owns the order of the durable effects. That order is chosen so a crash between
 * any two steps leaves a state a retry can finish, and so nothing runs beside a
 * live worker:
 *
 * 1. shape (no state read at all);
 * 2. availability (store + graph);
 * 3. **replay** — before the epoch check, so a lost HTTP reply is not punished
 *    by a leader change (Q-14, plan 24 `:395`);
 * 4. lease epoch;
 * 5. task read; 6. workspace; 7. trigger + evidence facts; 8. the pure planner;
 * 9. lease/store re-check after every await;
 * 10. effects: close decision → close review → graph transition → one
 *    transaction with artifact + audit + outbox;
 * 11. answer, with the repair branch of the AF design §4.6 for a crash between
 *    the transition and the outcome.
 *
 * The actor is the server's: the caller passes the one it established, and the
 * request itself names none. Nothing here adds an error code — every refusal is
 * an existing §42 code plus a `details.refusal` discriminant of the closed
 * attention vocabulary.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  ATTENTION_ACTIONS,
  ATTENTION_ACTION_TARGET,
  ATTENTION_IDENTIFIER_MAX_LENGTH,
  ATTENTION_NOTE_MAX_LENGTH,
  AUDIT_SCHEMA,
  MYWORK_ERROR_CODES,
  NEEDS_ATTENTION_REASONS,
  REVIEW_TERMINAL_STATES,
  type AttentionAction,
  type AttentionClosure,
  type ClockPort,
  type ControllerEpoch,
  type DecisionActor,
  type DomainEvent,
  type EpochMs,
  type MyWorkErrorCode,
  type NeedsAttentionReason,
  type OperationMeta,
  type ResolveAttentionRequest,
  type ResolveAttentionResult,
  type Result,
  type Revision,
  type Task,
  type TaskGraphPort,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  fail,
  isMyWorkError,
  ok,
  planAttentionResolution,
  transitionTask,
  type AttentionPlan,
  type HumanDecisionWithdrawal,
} from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, findArtifact, isEvidenceError, putArtifact } from '@dsh-mywork/evidence'
import type { ReviewClaim, ReviewQueue } from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type { AttentionRead } from './board-attention.ts'
import type { HumanDecisionCommands } from './human-decision-commands.ts'

/** Schema id of the artifact that holds one resolution's outcome. */
export const ATTENTION_RESOLUTION_SCHEMA = 'mywork.attention-resolution/v1'

/** Prefix of the operation id the task transition is recorded under. */
const TRANSITION_OPERATION_PREFIX = 'attention-resolve:'

/** Prefix of the operation id a decision withdrawal is recorded under. */
const DECISION_CLOSE_PREFIX = 'attention-close:'

/** Prefix of the operation id a review withdrawal is recorded under. */
const REVIEW_CLOSE_PREFIX = 'attention-review-cancel:'

/** Characters of the content digest kept in a deterministic id (R-84 budget). */
const KEY_CHARS = 32

/** Most live reviews one resolution closes; more is a recovery case, not a routine one. */
const ATTENTION_CLOSURES_MAX = 8

/** The operator's application commands. Adapters (HTTP, UI) call exactly these. */
export interface AttentionCommands {
  /**
   * Resolve one `needs-attention` card. Replay-safe per `operationId`; the actor
   * is stamped by the server, never read from the request.
   * @param request - what the person asked for.
   * @param actor - who the server established as the actor.
   * @param meta - the operation identity of the request.
   */
  resolveAttention(
    request: ResolveAttentionRequest,
    actor: DecisionActor,
    meta: OperationMeta,
  ): Promise<Result<ResolveAttentionResult>>
  /** Whether the surface exists right now (store + graph + lease). The snapshot's `commands` reads it. */
  available(): boolean
}

/** Everything the handler reads and writes through. */
export interface AttentionCommandsOptions {
  /** The open controller store, resolved per call. */
  readonly store: () => MyWorkStore | undefined
  /** The task graph, resolved per call: the graph may mount after this service. */
  readonly graph: () => TaskGraphPort | undefined
  /** Leadership epoch, or `undefined` when this controller holds no lease. */
  readonly currentEpoch: () => ControllerEpoch | undefined
  /** Time source of the transition and of the outcome. */
  readonly clock: Pick<ClockPort, 'now'>
  /** The decision commands the answer route already uses. */
  readonly decisions: HumanDecisionCommands
  /** The durable review queue, resolved per call. */
  readonly queue: () => ReviewQueue | undefined
  /** Durable trigger + evidence for one task; the same reader the board uses. */
  readonly attention: (task: Task) => AttentionRead
}

/** The document one resolution stores. `digest` is the request, so a replay can tell a retry from a reuse. */
interface StoredOutcome {
  /** Always {@link ATTENTION_RESOLUTION_SCHEMA}. */
  readonly schema: string
  /** Digest of the canonical request; the same operation id with another one is `OPERATION_ID_REUSED`. */
  readonly digest: string
  /** The actor the server established. */
  readonly actor: DecisionActor
  /** The request as received. */
  readonly request: ResolveAttentionRequest
  /** The plan the handler executed. */
  readonly plan: AttentionPlan
  /** Task revision after the transition. */
  readonly taskRevision: Revision
  /** Open work the call closed, in closure order. */
  readonly closed: readonly AttentionClosure[]
  /** Clock reading of the outcome. */
  readonly at: EpochMs
  /** True when the repair branch reconstructed this outcome (`…§4.6`). */
  readonly repaired?: boolean
  /** The answer, stored so a replay returns exactly what the first call answered. */
  readonly result: ResolveAttentionResult
  /**
   * How each open decision the plan named actually reached a terminal state.
   *
   * `result.closed` is the frozen contract vocabulary and says only that the
   * question is closed; this record says **who** closed it. A decision answered
   * or expired by someone else between planning and the effect is closed work
   * (AF design §4.6), but recording it as a withdrawal would misstate the
   * question's history — so the artifact carries the observed outcome.
   */
  readonly decisionClosures?: readonly DecisionClosureProvenance[]
}

/** How one open decision was closed while a card was being resolved. */
interface DecisionClosureProvenance {
  /** The decision. */
  readonly decisionId: string
  /**
   * `cancelled` — this command withdrew it; `answered`/`expired` — the person or
   * the deadline closed it first; `already-cancelled` — another withdrawal won;
   * `moved` — its revision moved and the terminal state could not be named.
   */
  readonly outcome: 'cancelled' | 'answered' | 'expired' | 'already-cancelled' | 'moved'
  /** The command the person's action took, when one existed (decisions own no review verdict). */
  readonly choice?: string
}

/** The transition metadata one resolution carries: the escalators' shape plus what the operator decided. */
interface AttentionTransitionMeta extends OperationMeta {
  /** The recorded trigger, when there was one. */
  readonly reason?: NeedsAttentionReason
  /** The action the operator chose. */
  readonly action: AttentionAction
  /** The note, as stored. */
  readonly detail: string
}

/** §42 code an arbitrary thrown value carries, when it carries a string code. */
function thrownCode(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | undefined)?.code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

/** One line describing a thrown value, for a refusal's message. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/** Shape detail of a thrown §42 value, when it carries one. */
function detailsOf(error: unknown): Readonly<Record<string, unknown>> {
  const details = (error as { readonly details?: unknown } | undefined)?.details
  return typeof details === 'object' && details !== null ? (details as Readonly<Record<string, unknown>>) : Object.freeze({})
}

/** The thrown value as a §42 refusal, when it is one of the closed vocabulary. */
function refusalError(error: unknown): MyWorkError | undefined {
  const code = thrownCode(error)
  if (code === undefined || !(MYWORK_ERROR_CODES as readonly string[]).includes(code)) return undefined
  return new MyWorkError(code as MyWorkErrorCode, messageOf(error), { details: detailsOf(error) })
}

/** Canonical JSON of a value: object keys sorted, `undefined` dropped, so a digest does not depend on key order. */
function canonical(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(entry => canonical(entry)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

/** SHA-256 hex of a text, truncated to the id budget. */
function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, KEY_CHARS)
}

/** SHA-256 hex of a request's canonical form, full length: identity, not an id. */
function requestDigestOf(request: ResolveAttentionRequest): string {
  return createHash('sha256').update(canonical(request), 'utf8').digest('hex')
}

/** The artifact id of one resolution's outcome. */
function outcomeArtifactId(operationId: string): string {
  return evidenceIdentifier(`attention-resolved-${digestOf(`${'attention-resolved'}:${operationId}`)}`)
}

/** The audit id of one resolution's outcome. */
function outcomeAuditId(artifactId: string): string {
  return evidenceIdentifier(`audit-${artifactId}`)
}

/** The §42 refusal of this handler's own, with the attention discriminant in `details`. */
function refuse<T>(
  code: MyWorkErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
  meta: OperationMeta,
): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: Object.freeze(details) }), meta)
}

/** Add one closure to the ordered list, once. */
function addClosure(closed: AttentionClosure[], closure: AttentionClosure): void {
  if (!closed.includes(closure)) closed.push(closure)
}

/** The terminal decision state a refusal's details name, in closure-provenance words. */
function observedDecisionState(
  details: Readonly<Record<string, unknown>>,
): DecisionClosureProvenance['outcome'] | undefined {
  if (details.state === 'answered') return 'answered'
  if (details.state === 'expired') return 'expired'
  if (details.state === 'cancelled') return 'already-cancelled'
  return undefined
}

/** The answer choice a `GATE_ALREADY_ANSWERED` refusal carries, when it does. */
function choiceOf(details: Readonly<Record<string, unknown>>): string | undefined {
  const answer = details.answer
  if (answer === null || typeof answer !== 'object') return undefined
  const choice = (answer as { readonly choice?: unknown }).choice
  return typeof choice === 'string' ? choice : undefined
}

/** Whether a value is a usable identifier of an attention request. */
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= ATTENTION_IDENTIFIER_MAX_LENGTH
}

/** The shape check of step 1: cheap, and it reads no state. */
function shapeRefusal<T>(request: ResolveAttentionRequest, meta: OperationMeta): Result<T> | undefined {
  const invalid = (field: string): Result<T> =>
    refuse('CONTRACT_MISMATCH', `the request is missing a usable "${field}"`, { field, reason: 'invalid-request' }, meta)
  if (request === null || typeof request !== 'object') {
    return refuse('CONTRACT_MISMATCH', 'the request must be an object', { reason: 'invalid-request' }, meta)
  }
  if (!isIdentifier(request.taskId)) return invalid('taskId')
  if (!isIdentifier(request.workspaceId)) return invalid('workspaceId')
  if (!(ATTENTION_ACTIONS as readonly string[]).includes(request.action as string)) return invalid('action')
  if (request.reason !== undefined && !(NEEDS_ATTENTION_REASONS as readonly string[]).includes(request.reason as string)) {
    return refuse('CONTRACT_MISMATCH', `"${String(request.reason)}" is not a needs-attention reason`, {
      field: 'reason',
      reason: 'invalid-request',
    }, meta)
  }
  if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1) return invalid('expectedRevision')
  if (!Number.isSafeInteger(request.controllerEpoch)) return invalid('controllerEpoch')
  if (request.note !== undefined && (typeof request.note !== 'string' || request.note.length > ATTENTION_NOTE_MAX_LENGTH)) {
    return refuse('CONTRACT_MISMATCH', `the note must be a string of at most ${ATTENTION_NOTE_MAX_LENGTH} characters`, {
      field: 'note',
      maxLength: ATTENTION_NOTE_MAX_LENGTH,
      reason: 'invalid-request',
    }, meta)
  }
  return undefined
}

/** The transition metadata one resolution carries to the graph. */
function transitionMetaOf(
  plan: AttentionPlan,
  taskId: string,
  epoch: ControllerEpoch,
  meta: OperationMeta,
): AttentionTransitionMeta {
  return Object.freeze({
    operationId: `${TRANSITION_OPERATION_PREFIX}${meta.operationId}`,
    correlationId: `attention:${taskId}`,
    controllerEpoch: epoch,
    ...(plan.reason === undefined ? {} : { reason: plan.reason }),
    action: plan.action,
    detail: plan.note,
  })
}

/**
 * Create the operator's attention commands.
 * @param options - the store, graph, lease, clock, decisions, queue and the shared facts reader.
 * @returns the frozen command surface the HTTP route and the composition call.
 */
export function createAttentionCommands(options: AttentionCommandsOptions): AttentionCommands {
  /** Whether this deployment can execute a resolution at all. */
  function available(): boolean {
    try {
      return options.store() !== undefined && options.graph() !== undefined && options.currentEpoch() !== undefined
    } catch {
      return false
    }
  }

  /** Read the stored outcome of one operation, when one was written. */
  function storedOutcome(store: MyWorkStore, artifactId: string, meta: OperationMeta): Result<StoredOutcome | undefined> {
    const unreadable = (message: string): Result<StoredOutcome | undefined> =>
      refuse('ADAPTER_UNAVAILABLE', message, { refusal: 'unknown-outcome', artifactId, stateUnknown: true }, meta)
    let artifact
    try {
      artifact = store.read(reader => findArtifact(reader, artifactId))
    } catch (error) {
      return unreadable(`the outcome "${artifactId}" could not be read: ${messageOf(error)}`)
    }
    if (artifact === undefined) return ok(undefined, meta)
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder().decode(artifact.bytes))
    } catch {
      return unreadable(`the outcome "${artifactId}" is not readable JSON`)
    }
    if (parsed === null || typeof parsed !== 'object') return unreadable(`the outcome "${artifactId}" is not a document`)
    const document = parsed as StoredOutcome
    if (
      document.schema !== ATTENTION_RESOLUTION_SCHEMA
      || typeof document.digest !== 'string'
      || document.result === null
      || typeof document.result !== 'object'
    ) {
      return unreadable(`the outcome "${artifactId}" is not the documented shape`)
    }
    return ok(Object.freeze(document), meta)
  }

  /** Write one outcome: the artifact, its audit row, and the domain's own task event, in one transaction. */
  function writeOutcome(
    store: MyWorkStore,
    artifactId: string,
    document: StoredOutcome,
    events: readonly DomainEvent[],
    workspaceId: WorkspaceId,
    meta: OperationMeta,
  ): Result<true> {
    const auditId = outcomeAuditId(artifactId)
    const correlationId = `attention:${document.request.taskId}`
    try {
      store.transaction(tx => {
        putArtifact(tx, {
          artifactId,
          kind: 'gate-decision',
          workspaceId,
          correlationId,
          contentType: 'application/json',
          bytes: new TextEncoder().encode(JSON.stringify(document)),
          taskId: document.request.taskId,
        }, document.at)
        // `human.override` is §34's own type for an operator overriding
        // automation; the prose — why, what was closed — lives in the artifact.
        appendAuditEntry(tx, {
          schema: AUDIT_SCHEMA,
          auditId,
          type: 'human.override',
          workspaceId,
          correlationId,
          occurredAt: document.at,
          taskId: document.request.taskId,
          artifactId,
        })
        // The domain's own `task.state.changed`, reused rather than added: the
        // event vocabulary is closed (D-12) and the board already reacts to it.
        for (const [index, event] of events.entries()) {
          tx.outbox.append({
            event,
            workspaceId,
            correlationId,
            eventId: `attention-resolved:${meta.operationId}${events.length > 1 ? `:${String(index)}` : ''}`,
          })
        }
      })
    } catch (error) {
      const code = thrownCode(error)
      if (isEvidenceError(error) && (error.code === 'audit-conflict' || error.code === 'artifact-conflict')) {
        return refuse('OPERATION_ID_REUSED', 'the outcome of this operation was written by another call', {
          operationId: meta.operationId,
          artifactId,
        }, meta)
      }
      if (code === 'conflict') {
        return refuse('OPERATION_ID_REUSED', 'the outcome of this operation collides with a different one', {
          operationId: meta.operationId,
          artifactId,
        }, meta)
      }
      return refuse('ADAPTER_UNAVAILABLE', `the outcome of the resolution could not be written: ${messageOf(error)}`, {
        refusal: 'unknown-outcome',
        taskId: document.request.taskId,
        stateUnknown: true,
        stateChanged: true,
        closed: document.closed,
      }, meta)
    }
    return ok(true, meta)
  }

  /** Build, store, and answer one outcome; the single writer of the artifact document. */
  function outcomeOf(input: {
    readonly store: MyWorkStore
    readonly workspaceId: WorkspaceId
    readonly artifactId: string
    readonly digest: string
    readonly actor: DecisionActor
    readonly request: ResolveAttentionRequest
    readonly plan: AttentionPlan
    readonly events: readonly DomainEvent[]
    readonly closed: readonly AttentionClosure[]
    readonly at: EpochMs
    readonly meta: OperationMeta
    readonly taskRevision: Revision
    readonly replayed: boolean
    readonly repaired?: boolean
    /** How each plan closure actually ended, when it was a decision (see {@link DecisionClosureProvenance}). */
    readonly decisionClosures?: readonly DecisionClosureProvenance[]
  }): Result<ResolveAttentionResult> {
    const result: ResolveAttentionResult = Object.freeze({
      operationId: input.meta.operationId,
      taskId: input.request.taskId,
      action: input.plan.action,
      ...(input.plan.reason === undefined ? {} : { reason: input.plan.reason }),
      fromState: 'needs-attention',
      toState: input.plan.target,
      taskRevision: input.taskRevision,
      reasonSource: input.plan.reasonSource,
      ...(input.plan.decisionId === undefined ? {} : { decisionId: input.plan.decisionId }),
      closed: Object.freeze([...input.closed]),
      replayed: input.replayed,
      artifactId: input.artifactId,
    })
    const document: StoredOutcome = Object.freeze({
      schema: ATTENTION_RESOLUTION_SCHEMA,
      digest: input.digest,
      actor: input.actor,
      request: input.request,
      plan: input.plan,
      taskRevision: input.taskRevision,
      closed: result.closed,
      at: input.at,
      ...(input.repaired === true ? { repaired: true } : {}),
      ...(input.decisionClosures === undefined || input.decisionClosures.length === 0
        ? {}
        : { decisionClosures: Object.freeze([...input.decisionClosures]) }),
      result,
    })
    const written = writeOutcome(input.store, input.artifactId, document, input.events, input.workspaceId, input.meta)
    return written.ok ? ok(result, input.meta) : written
  }

  /** Close the open decision, when the plan says one is open. */
  function closeDecision(
    read: AttentionRead,
    plan: AttentionPlan,
    task: Task,
    epoch: ControllerEpoch,
    meta: OperationMeta,
    closed: AttentionClosure[],
    decisionClosures: DecisionClosureProvenance[],
  ): Result<true> | undefined {
    if (!plan.closures.includes('decision-cancelled')) return undefined
    const decision = read.facts.decision
    // The fact moved between planning and the effect: the decision is already
    // closed, which is the state this closure wanted, so there is nothing to do.
    if (decision === undefined || decision.state !== 'pending') return undefined
    const withdrawal: HumanDecisionWithdrawal = Object.freeze({
      workspaceId: task.workspaceId,
      expectedRevision: decision.revision,
      reason: `attention:${plan.action}`,
    })
    const closeMeta: OperationMeta = Object.freeze({
      operationId: `${DECISION_CLOSE_PREFIX}${decision.decisionId}`,
      correlationId: `attention:${task.id}`,
      controllerEpoch: epoch,
    })
    const cancelled = options.decisions.cancel(decision.decisionId, withdrawal, closeMeta)
    if (cancelled.ok) {
      decisionClosures.push(Object.freeze({ decisionId: decision.decisionId, outcome: 'cancelled' }))
      addClosure(closed, 'decision-cancelled')
      return ok(true, meta)
    }
    // A decision someone else closed is closed work, not a failure (AF §4.6): the
    // answer is not lost — the record names its own terminal state. The plan's
    // closure stays in `closed` (the frozen vocabulary has no finer word), and
    // the artifact records what actually closed the question.
    const code = cancelled.error.code
    const details = cancelled.error.details
    const outcome = observedDecisionState(details) ?? (code === 'STALE_REVISION' ? 'moved' as const : undefined)
    if (outcome === undefined) return fail(cancelled.error, meta)
    const choice = choiceOf(details)
    decisionClosures.push(Object.freeze({
      decisionId: decision.decisionId,
      outcome,
      ...(choice === undefined ? {} : { choice }),
    }))
    addClosure(closed, 'decision-cancelled')
    return ok(true, meta)
  }

  /** Close every live review claim, when the plan says the task has work under review. */
  function closeReviews(
    queue: ReviewQueue | undefined,
    plan: AttentionPlan,
    task: Task,
    epoch: ControllerEpoch,
    meta: OperationMeta,
    closed: AttentionClosure[],
  ): Result<true> | undefined {
    if (!plan.closures.includes('review-cancelled')) return undefined
    if (queue === undefined) {
      return refuse('ADAPTER_UNAVAILABLE', 'a live review must be closed, but no review queue is composed', {
        refusal: 'unknown-outcome',
        taskId: task.id,
        stateUnknown: false,
        stateChanged: false,
        closed,
      }, meta)
    }
    let live: readonly ReviewClaim[]
    try {
      live = queue.queueOf(task.id).filter(claim => !REVIEW_TERMINAL_STATES.includes(claim.state))
    } catch (error) {
      return refuse('ADAPTER_UNAVAILABLE', `the reviews of task "${task.id}" could not be read: ${messageOf(error)}`, {
        refusal: 'unknown-outcome',
        taskId: task.id,
        stateUnknown: false,
        stateChanged: false,
        closed,
      }, meta)
    }
    if (live.length > ATTENTION_CLOSURES_MAX) {
      return refuse('TASK_CONFLICT', `task "${task.id}" has ${String(live.length)} live reviews, more than one resolution closes`, {
        refusal: 'evidence-missing',
        taskId: task.id,
        missing: ['no-live-review'],
        liveReviews: live.length,
      }, meta)
    }
    for (const claim of live) {
      const outcome = queue.cancelReview({
        reviewId: claim.reviewId,
        expectedRevision: claim.revision,
        reason: `attention:${plan.action}`,
        meta: Object.freeze({
          operationId: `${REVIEW_CLOSE_PREFIX}${claim.reviewId}`,
          correlationId: `attention:${task.id}`,
          controllerEpoch: epoch,
        }),
      })
      if (outcome.ok) {
        addClosure(closed, 'review-cancelled')
        continue
      }
      // The claim moved under us: re-read once, exactly as a concurrent reviewer
      // would have, and only an approval is a reason to stop.
      let current: ReviewClaim | undefined
      try {
        current = queue.reviewOf(claim.reviewId)
      } catch {
        current = undefined
      }
      if (current !== undefined && REVIEW_TERMINAL_STATES.includes(current.state)) {
        if (current.state === 'approved') {
          return refuse('TASK_CONFLICT', `review "${claim.reviewId}" was approved while the card was being resolved; the work must continue`, {
            refusal: 'evidence-missing',
            taskId: task.id,
            missing: ['no-live-review'],
            reviewId: claim.reviewId,
            reviewState: current.state,
          }, meta)
        }
        addClosure(closed, 'review-cancelled')
        continue
      }
      return refuse('ADAPTER_UNAVAILABLE', `review "${claim.reviewId}" changed while the resolution was running`, {
        refusal: 'unknown-outcome',
        taskId: task.id,
        stateUnknown: true,
        stateChanged: false,
        closed,
      }, meta)
    }
    return ok(true, meta)
  }

  /**
   * The repair branch (AF design §4.6): a previous call moved the task but could
   * not write the outcome. The effect is identified by the target state plus the
   * revision the request expected — a *new* command on a resolved card carries
   * the new revision and is answered `not-in-attention` by the caller.
   * @returns the repaired answer, or `undefined` when this is not a repair.
   */
  async function repairOutcome(input: {
    readonly store: MyWorkStore
    readonly request: ResolveAttentionRequest
    readonly actor: DecisionActor
    readonly meta: OperationMeta
    readonly task: Task
    readonly artifactId: string
    readonly digest: string
  }): Promise<Result<ResolveAttentionResult> | undefined> {
    const { request, task, meta } = input
    const target = ATTENTION_ACTION_TARGET[request.action]
    if (task.state !== target || task.revision !== request.expectedRevision + 1) return undefined
    // The artifact may have appeared between the read at step 3 and this point.
    const stored = storedOutcome(input.store, input.artifactId, meta)
    if (!stored.ok) return stored
    if (stored.value !== undefined) {
      if (stored.value.digest !== input.digest) {
        return refuse('OPERATION_ID_REUSED', `operation "${meta.operationId}" was used for a different request`, {
          operationId: meta.operationId,
          artifactId: input.artifactId,
        }, meta)
      }
      return ok(Object.freeze({ ...stored.value.result, replayed: true }), meta)
    }
    const at = options.clock.now()
    const plan: AttentionPlan = Object.freeze({
      action: request.action,
      target,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      // The provenance of a trigger whose record we no longer have: a request
      // that named one had been shown one, and an unrecorded card may not name.
      reasonSource: request.reason === undefined ? 'unrecorded' : 'recorded',
      note: (request.note ?? '').trim(),
      expectedRevision: request.expectedRevision,
      // The closures already ran before the crash; a second pass over the current
      // facts would see none pending, so nothing is claimed a second time.
      closures: Object.freeze([]),
    })
    // Reconstruct the domain's own event by replaying the transition on the state
    // the task was in when the lost call ran: the outbox must still learn about
    // the move, and the event vocabulary is the domain's.
    const previous: Task = Object.freeze({ ...task, state: 'needs-attention', revision: request.expectedRevision })
    const synthetic = transitionTask(previous, {
      to: target,
      expectedRevision: request.expectedRevision,
      at,
    }, transitionMetaOf(plan, task.id, request.controllerEpoch, meta))
    if (!synthetic.ok) {
      return refuse('ADAPTER_UNAVAILABLE', `the interrupted resolution of task "${task.id}" cannot be repaired`, {
        refusal: 'unknown-outcome',
        taskId: task.id,
        stateUnknown: true,
      }, meta)
    }
    return outcomeOf({
      store: input.store,
      workspaceId: task.workspaceId,
      artifactId: input.artifactId,
      digest: input.digest,
      actor: input.actor,
      request,
      plan,
      events: synthetic.value.events,
      closed: Object.freeze([]),
      at,
      meta,
      taskRevision: task.revision,
      replayed: true,
      repaired: true,
    })
  }

  return Object.freeze({
    available,

    async resolveAttention(
      request: ResolveAttentionRequest,
      actor: DecisionActor,
      meta: OperationMeta,
    ): Promise<Result<ResolveAttentionResult>> {
      // 1. Shape: no state is read before the request is understood.
      const shape = shapeRefusal<ResolveAttentionResult>(request, meta)
      if (shape !== undefined) return shape
      // 2. Availability.
      const store = options.store()
      if (store === undefined) {
        return refuse('ADAPTER_UNAVAILABLE', 'the controller store is not open, so no resolution is recorded', {
          refusal: 'unknown-outcome',
          stateUnknown: false,
          stateChanged: false,
        }, meta)
      }
      const graph = options.graph()
      if (graph === undefined) {
        return refuse('ADAPTER_UNAVAILABLE', 'no task graph is registered, so no card can be resolved', {
          refusal: 'unknown-outcome',
          stateUnknown: false,
          stateChanged: false,
        }, meta)
      }
      // 3. Replay before the lease: a lost reply must not be punished by a leader
      //    change, and the recorded outcome is the whole answer.
      const artifactId = outcomeArtifactId(meta.operationId)
      const digest = requestDigestOf(request)
      const replayedOutcome = storedOutcome(store, artifactId, meta)
      if (!replayedOutcome.ok) return replayedOutcome
      if (replayedOutcome.value !== undefined) {
        if (replayedOutcome.value.digest !== digest) {
          return refuse('OPERATION_ID_REUSED', `operation "${meta.operationId}" was used for a different request`, {
            operationId: meta.operationId,
            artifactId,
          }, meta)
        }
        return ok(Object.freeze({ ...replayedOutcome.value.result, replayed: true }), meta)
      }
      // 4. Lease.
      const epoch = options.currentEpoch()
      if (epoch === undefined || epoch !== request.controllerEpoch) {
        return refuse('LEASE_LOST', `the request names controller epoch ${String(request.controllerEpoch)}, but this controller holds ${String(epoch)}`, {
          expectedEpoch: request.controllerEpoch,
          currentEpoch: epoch ?? null,
        }, meta)
      }
      // 5. Task read. A typed §42 refusal is passed through; an untyped throw
      //    means the graph could not be read, and nothing was written yet.
      let task: Task
      try {
        task = await graph.get(request.taskId)
      } catch (error) {
        const refused = isMyWorkError(error) ? error : refusalError(error)
        if (refused !== undefined) return fail(refused, meta)
        return refuse('ADAPTER_UNAVAILABLE', `task "${request.taskId}" could not be read: ${messageOf(error)}`, {
          refusal: 'unknown-outcome',
          taskId: request.taskId,
          stateUnknown: false,
          stateChanged: false,
        }, meta)
      }
      // 6. Workspace: the scope comes from the task, never from the request.
      if (task.workspaceId !== request.workspaceId) {
        return refuse('SECURITY_DENIED', `task "${request.taskId}" is not in workspace "${request.workspaceId}"`, {
          refusal: 'foreign-workspace',
          taskId: request.taskId,
        }, meta)
      }
      // 6b. Repair branch for a retry of an operation whose transition landed but
      //     whose outcome did not (AF design §4.6).
      if (task.state !== 'needs-attention') {
        const repaired = await repairOutcome({ store, request, actor, meta, task, artifactId, digest })
        if (repaired !== undefined) return repaired
        return refuse('TASK_CONFLICT', `task "${request.taskId}" is "${task.state}", not "needs-attention"`, {
          refusal: 'not-in-attention',
          taskId: request.taskId,
          state: task.state,
        }, meta)
      }
      // 7. Recorded trigger + evidence facts, from the owner stores.
      let read: AttentionRead
      try {
        read = options.attention(task)
      } catch (error) {
        return refuse('ADAPTER_UNAVAILABLE', `the attention facts of task "${request.taskId}" could not be read: ${messageOf(error)}`, {
          refusal: 'unknown-outcome',
          taskId: request.taskId,
          stateUnknown: false,
          stateChanged: false,
        }, meta)
      }
      // 8. The pure planner; its refusal is the answer, unchanged.
      const planned = planAttentionResolution({
        task,
        ...(read.recorded === undefined ? {} : { recorded: read.recorded }),
        ...(read.source === undefined ? {} : { source: read.source }),
        facts: read.facts,
        request,
        meta,
      })
      if (!planned.ok) return fail(planned.error, meta)
      const plan = planned.value
      // 9. Lease and store re-check after the awaits of steps 5 and 7.
      const epochAfter = options.currentEpoch()
      if (options.store() !== store || epochAfter === undefined || epochAfter !== epoch) {
        return refuse('LEASE_LOST', 'the controller lost its lease while the resolution was being planned', {
          expectedEpoch: epoch,
          currentEpoch: epochAfter ?? null,
        }, meta)
      }
      // 10. Effects, in the order a crash can recover from.
      const at = options.clock.now()
      const closed: AttentionClosure[] = []
      const decisionClosures: DecisionClosureProvenance[] = []
      const decisionClosed = closeDecision(read, plan, task, epoch, meta, closed, decisionClosures)
      if (decisionClosed !== undefined && !decisionClosed.ok) return decisionClosed
      const reviewClosed = closeReviews(options.queue(), plan, task, epoch, meta, closed)
      if (reviewClosed !== undefined && !reviewClosed.ok) return reviewClosed
      const transitionMeta = transitionMetaOf(plan, task.id, epoch, meta)
      const pure = transitionTask(task, {
        to: plan.target,
        expectedRevision: plan.expectedRevision,
        at,
      }, transitionMeta)
      if (!pure.ok) return fail(pure.error, meta)
      let moved = false
      try {
        await graph.transition({ id: task.id, to: plan.target, meta: transitionMeta, expectedRevision: plan.expectedRevision })
        moved = true
      } catch (error) {
        const refused = refusalError(error)
        // A §42 refusal from the graph is an answer, not an unknown outcome: the
        // transition did not happen, and the closures above stay as closed work.
        if (refused !== undefined) return fail(refused, meta)
        // An untyped failure may have landed. Re-read once: the target state plus
        // the expected revision identifies this operation's effect.
        let observed: Task | undefined
        try {
          observed = await graph.get(task.id)
        } catch {
          observed = undefined
        }
        if (observed !== undefined && observed.state === plan.target) {
          // The effect landed; the outcome is written now and this answer is the
          // record of it.
          moved = false
        } else if (observed !== undefined && observed.state === 'needs-attention' && observed.revision === plan.expectedRevision) {
          return refuse('ADAPTER_UNAVAILABLE', `the transition of task "${task.id}" did not complete: ${messageOf(error)}`, {
            refusal: 'unknown-outcome',
            taskId: task.id,
            stateUnknown: false,
            stateChanged: false,
            closed,
          }, meta)
        } else {
          return refuse('ADAPTER_UNAVAILABLE', `the state of task "${task.id}" is unknown after its transition failed: ${messageOf(error)}`, {
            refusal: 'unknown-outcome',
            taskId: task.id,
            stateUnknown: true,
            stateChanged: false,
            closed,
          }, meta)
        }
      }
      return outcomeOf({
        store,
        workspaceId: task.workspaceId,
        artifactId,
        digest,
        actor,
        request,
        plan,
        events: pure.value.events,
        closed,
        decisionClosures,
        at,
        meta,
        taskRevision: pure.value.task.revision,
        // The graph call failed but the effect was observed: the stored outcome is
        // the answer, and it is the recorded one for a later retry as well.
        replayed: !moved,
      })
    },
  })
}
