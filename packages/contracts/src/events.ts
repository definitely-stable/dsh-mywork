/**
 * Event envelope (architecture §43). Pure transitions produce
 * {@link DomainEvent}s; the event bus stamps the envelope identity
 * (`eventId`, `sequence`, `occurredAt`) when it appends to the stream.
 * @module
 */

import type { CorrelationId, EpochMs, EventId, WorkspaceId } from './ids.ts'

/** Schema identifier carried by every MyWork event. */
export const MYWORK_EVENT_SCHEMA = 'mywork.event/v1'

/** Event types the domain currently produces. */
export type MyWorkEventType =
  /** A task moved from one state to another. */
  | 'task.state.changed'
  /** An attempt was admitted for a task (task became `assigned`). */
  | 'task.attempt.admitted'
  /** A task entered `awaiting-review`. */
  | 'task.review.requested'
  /** An attempt moved from one state to another. */
  | 'attempt.state.changed'
  /** A review moved from one state to another. */
  | 'review.state.changed'
  /** An agent instance moved from one state to another. */
  | 'agent.instance.state.changed'
  /** A workflow definition was revised (ADR020, §5.18). */
  | 'workflow.revised'
  /** A typed gate was decided by a human or an admitted policy (§5.18). */
  | 'gate.decided'
  /** A human decision was opened and waits for a person (ADR-034). */
  | 'gate.asked'
  /** A staged plan mutation was applied (ADR024). */
  | 'plan.mutation.applied'
  /** A staged plan mutation was rolled back or recovered (ADR024). */
  | 'plan.mutation.recovered'
  /** A staged plan mutation was journalled and the queue paused (ADR024). */
  | 'plan.mutation.staged'
  /** Admission was paused, by a staged plan mutation or a manual workflow pause (ADR020, ADR024). */
  | 'admission.paused'
  /** Admission was resumed after the pause was settled (ADR020, ADR024). */
  | 'admission.resumed'
  /** An imported legacy board was committed (ADR025). */
  | 'import.committed'
  /** Evidence was discarded and is no longer retrievable (§5.18). */
  | 'evidence.discarded'
  /** A card was moved on the board projection (ADR017). */
  | 'board.placement.changed'
  /** A board view definition was revised (ADR017). */
  | 'board.view.revised'
  /** A claim saga recorded its intent before touching the graph (§9 step 1). */
  | 'claim.intent.recorded'
  /** A claim saga issued an attempt with its lease and fence token (§9 step 3, §17). */
  | 'attempt.lease.granted'
  /** A claim saga finished: intent, claim, attempt, and projection agree (§9 step 5). */
  | 'claim.completed'
  /** A claim saga was settled after an interruption (§9, §49). */
  | 'claim.recovered'
  /** A lease was taken away from an attempt: revocation or a newer fence (§17, §49). */
  | 'attempt.lease.revoked'
  /** A workspace or an agent was declared at a new revision (T05-A). */
  | 'team.declared'
  /** A configuration layer document was declared at a new revision (T05-A). */
  | 'config.declared'
  /**
   * An answered decision owes its waiting session one continuation prompt
   * (T08-D). The event id **is** the delivery key, so the outbox row is the
   * recoverable record of the intent: a delivery row lost to a corrupt write is
   * rebuilt from it.
   *
   * No other consumer may act on this event — the delivery pass consumes it and
   * must not re-emit it.
   */
  | 'gate.delivery.requested'

/** Every event type, so consumers and the outbox can enumerate them. */
export const MYWORK_EVENT_TYPES: readonly MyWorkEventType[] = Object.freeze([
  'task.state.changed',
  'task.attempt.admitted',
  'task.review.requested',
  'attempt.state.changed',
  'review.state.changed',
  'agent.instance.state.changed',
  'workflow.revised',
  'gate.decided',
  'gate.asked',
  'plan.mutation.applied',
  'plan.mutation.recovered',
  'plan.mutation.staged',
  'admission.paused',
  'admission.resumed',
  'import.committed',
  'evidence.discarded',
  'board.placement.changed',
  'board.view.revised',
  'claim.intent.recorded',
  'attempt.lease.granted',
  'claim.completed',
  'claim.recovered',
  'attempt.lease.revoked',
  'team.declared',
  'config.declared',
  'gate.delivery.requested',
])

/**
 * Payload of one `gate.delivery.requested` event (T08-D).
 *
 * Written by the answer transaction in the same transaction as the decision; the
 * delivery row is the state machine and this event is the intent record, which is
 * what lets the pass rebuild a row a corrupt write lost. The text is not carried:
 * `promptDigest` names the continuation the pass re-renders from the decision.
 */
export interface GateDeliveryRequestedPayload {
  /** Stable key of the delivery; it is also the event id (`EventEnvelope.eventId`). */
  readonly deliveryKey: string
  /** The decision whose answer is owed to the session. */
  readonly decisionId: string
  /** Decision revision the answer produced. */
  readonly revision: number
  /** Task the decision belongs to. */
  readonly taskId: string
  /** Attempt that asked, and whose session receives the continuation. */
  readonly attemptId: string
  /** Run whose session receives the continuation; `attemptRunId(attemptId)`. */
  readonly runId: string
  /** Digest of the rendered continuation text the delivery carries. */
  readonly promptDigest: string
}

/**
 * What a pure transition emits: type plus plain payload. No clock, no id
 * generator, and no store take part, which is what keeps transitions testable
 * and replayable.
 */
export interface DomainEvent {
  /** Event type from {@link MYWORK_EVENT_TYPES}. */
  readonly type: MyWorkEventType
  /** Lossless JSON payload; never holds live objects. */
  readonly payload: Readonly<Record<string, unknown>>
}

/** Envelope appended to the MyWork event stream (§43). */
export interface EventEnvelope<P = Readonly<Record<string, unknown>>> {
  /** Always {@link MYWORK_EVENT_SCHEMA}. */
  readonly schema: typeof MYWORK_EVENT_SCHEMA
  /** Unique identifier of this event. */
  readonly eventId: EventId
  /** Monotonic position on the workspace stream. */
  readonly sequence: number
  /** Workspace the event belongs to. */
  readonly workspaceId: WorkspaceId
  /** Event type. */
  readonly type: MyWorkEventType
  /** Correlation of the workflow that caused this event (§9). */
  readonly correlationId: CorrelationId
  /** Event that directly caused this one; absent for a root event. */
  readonly causationId?: EventId
  /** Clock reading of the append, in epoch milliseconds. */
  readonly occurredAt: EpochMs
  /** Event payload. */
  readonly payload: P
}

/**
 * Envelope fields every event carries, in the order the architecture lists
 * them. It is runtime data so the event bus can validate an envelope and tests
 * can pin the shape instead of re-declaring it.
 */
export const MYWORK_ENVELOPE_FIELDS: readonly string[] = Object.freeze([
  'schema',
  'eventId',
  'sequence',
  'workspaceId',
  'type',
  'correlationId',
  'causationId',
  'occurredAt',
  'payload',
])
