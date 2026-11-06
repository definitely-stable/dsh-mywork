/**
 * The board's attention facts (T08-A2, plan 24 §T08:406-408): one read per
 * owning store, joined into the trigger a card carries and the evidence its
 * capability and the resolve handler both need.
 *
 * Three rules decide the shape:
 *
 * - **Every fact comes from the store that owns it** (§10.1): the review queue
 *   for claims and attempts, the integration composition for the ledger, the
 *   human-decision store for decisions. The dead `board_placement.attention_json`
 *   column is not a source and never becomes one.
 * - **A trigger is recorded, derived, or absent.** The precedence is integration
 *   ledger → review escalation → the one derivation the durable state itself
 *   supports (an expired decision *is* the condition of
 *   `human-gate-deadline-exceeded`). Where none exists the card says so, rather
 *   than inventing a reason (§5.4 of the AF design lists the nine such reasons).
 * - **Bounded and never fatal.** The board passes only the `needs-attention`
 *   cards, at most {@link ATTENTION_FACTS_MAX_TASKS} of them, and a source that
 *   throws costs its card's fact, never the snapshot.
 *
 * Nothing here moves a revision by itself: the facts become visible only through
 * the projector, which fingerprints them like every other card field.
 * @module
 */

import {
  ATTENTION_FACTS_MAX_TASKS,
  NEEDS_ATTENTION_REASONS,
  REVIEW_TERMINAL_STATES,
  type BoardAttention,
  type ControllerEpoch,
  type NeedsAttentionReason,
  type Task,
  type TaskId,
} from '@dsh-mywork/contracts'
import {
  attentionCapability,
  type AttentionEvidenceFacts,
  type BoardTaskFacts,
} from '@dsh-mywork/core'
import {
  INTEGRATION_TERMINAL_STATES,
  type IntegrationOperationRecord,
  type ReviewClaim,
  type ReviewQueue,
} from '@dsh-mywork/execution'

import type { HumanDecisionStore } from './human-decision-store.ts'
import type { IntegrationComposition } from './integration.ts'

/**
 * One card's attention read: the trigger (when the durable state yields one) and
 * the evidence facts the capability and the handler evaluate.
 */
export interface AttentionRead {
  /** The trigger the card carries, when the durable state yields one. */
  readonly recorded?: BoardAttention
  /** How it was obtained; absent when `recorded` is. */
  readonly source?: 'recorded' | 'derived'
  /** The evidence the capability and the handler both need. */
  readonly facts: AttentionEvidenceFacts
}

/** The attention read, as the board and the command surface consume it. */
export interface AttentionReader {
  /** One card. Bounded: at most one query per owning source. */
  read(task: Pick<Task, 'id' | 'state'>): AttentionRead
  /** The board's batch: only `needs-attention` tasks are read, at most `maxTasks` of them. */
  readMany(tasks: readonly Pick<Task, 'id' | 'state'>[]): ReadonlyMap<TaskId, AttentionRead>
}

/** The owning stores the reader joins; each is resolved per call, as everywhere in this module. */
export interface AttentionReaderSources {
  /** The durable review queue: the source of live claims, attempts and the escalation record. */
  readonly queue: () => ReviewQueue | undefined
  /** The integration composition: the source of the ledger row, its state and its attention reason. */
  readonly integration: () => IntegrationComposition | undefined
  /** The decision store: the source of the card's latest decision. */
  readonly decisions: () => HumanDecisionStore | undefined
  /** Most cards one batch reads; default {@link ATTENTION_FACTS_MAX_TASKS}. */
  readonly maxTasks?: number
}

/** The facts of a card nothing could be read for: every predicate true, no trigger. */
const NO_FACTS: AttentionEvidenceFacts = Object.freeze({
  liveAttempts: 0,
  liveReviews: 0,
  openIntegration: false,
  integrationCommitted: false,
  integration: false,
})

/** One decision as a fact, without the prose the decision record carries. */
function decisionFactOf(decision: ReturnType<HumanDecisionStore['latestDecision']>): AttentionEvidenceFacts['decision'] {
  if (decision === undefined) return undefined
  const choice = decision.answer?.choice
  return Object.freeze({
    decisionId: decision.decisionId,
    state: decision.state,
    revision: decision.revision,
    ...(choice === undefined ? {} : { choice }),
  })
}

/** The review the escalation names, as a fact. */
function reviewFactOf(claim: ReviewClaim): NonNullable<AttentionEvidenceFacts['review']> {
  return Object.freeze({ reviewId: claim.reviewId, state: claim.state, revision: claim.revision })
}

/**
 * The trigger the durable state records, in precedence order (AF design §5.2).
 *
 * The integration ledger wins because its row is what escalated the task into
 * `needs-attention`; the review escalation is next, and it is read from the
 * **latest claim that recorded one** — not only from an `escalated` claim,
 * because the retry-budget escalation writes its request on the `rejected` claim
 * that hit the loop limit. The single derivation comes last.
 * @param state - the three durable reads of one task.
 * @returns the trigger and provenance, or an empty object when none is recorded.
 */
function recordedFor(state: {
  readonly operation: IntegrationOperationRecord | undefined
  readonly claims: readonly ReviewClaim[]
  readonly latestDecision: ReturnType<HumanDecisionStore['latestDecision']>
}): Pick<AttentionRead, 'recorded' | 'source'> & {
  readonly integration: boolean
  readonly review?: AttentionEvidenceFacts['review']
} {
  const { operation, claims, latestDecision } = state
  const decisionId = latestDecision?.decisionId
  const withDecision = (reason: NeedsAttentionReason): BoardAttention =>
    Object.freeze({ reason, ...(decisionId === undefined ? {} : { decisionId }) })
  // 1. Integration ledger: the row that settled into `needs-attention` records
  //    the reason it escalated with (integration-attention.ts writes it).
  if (
    operation !== undefined
    && operation.state === 'needs-attention'
    && operation.attentionReason !== null
    && (NEEDS_ATTENTION_REASONS as readonly string[]).includes(operation.attentionReason)
  ) {
    return {
      recorded: withDecision(operation.attentionReason as NeedsAttentionReason),
      source: 'recorded',
      integration: true,
    }
  }
  // 2. Review escalation: the queue wrote the §28 request on the claim it
  //    escalated. Latest wins, so an older escalation cannot photograph a newer
  //    state of the same task.
  const escalated = [...claims].reverse().find(claim => claim.escalation !== undefined)
  if (escalated?.escalation !== undefined) {
    return {
      recorded: withDecision(escalated.escalation.reason),
      source: 'recorded',
      integration: false,
      review: reviewFactOf(escalated),
    }
  }
  // 3. Derived: an expired decision on a task in `needs-attention` *is* the
  //    catalogue's condition for `human-gate-deadline-exceeded`, so the durable
  //    row is the condition, not a guess. No other reason has such a state.
  if (latestDecision?.state === 'expired') {
    return {
      recorded: Object.freeze({
        reason: 'human-gate-deadline-exceeded' as NeedsAttentionReason,
        decisionId: latestDecision.decisionId,
      }),
      source: 'derived',
      integration: false,
    }
  }
  return { integration: false }
}

/**
 * Create the attention reader over the owning stores.
 * @param sources - per-call resolvers of the three owner stores, and the batch bound.
 * @returns the reader the board and the handler share.
 */
export function createAttentionReader(sources: AttentionReaderSources): AttentionReader {
  const maxTasks = sources.maxTasks ?? ATTENTION_FACTS_MAX_TASKS

  function read(task: Pick<Task, 'id' | 'state'>): AttentionRead {
    // Only `needs-attention` carries the facts at all; another state costs no query.
    if (task.state !== 'needs-attention') return { facts: NO_FACTS }
    const queue = sources.queue()
    const integration = sources.integration()
    const decisions = sources.decisions()
    const latestDecision = decisions?.latestDecision(task.id)
    const claims = queue?.queueOf(task.id) ?? []
    const attempts = queue?.attemptsOf(task.id) ?? []
    const operation = integration?.operationForTask(task.id)
    const trigger = recordedFor({ operation, claims, latestDecision })
    const decision = decisionFactOf(latestDecision)
    const facts: AttentionEvidenceFacts = Object.freeze({
      liveAttempts: attempts.filter(attempt => attempt.settledAt === undefined).length,
      liveReviews: claims.filter(claim => !REVIEW_TERMINAL_STATES.includes(claim.state)).length,
      openIntegration: operation !== undefined && !INTEGRATION_TERMINAL_STATES.includes(operation.state),
      integrationCommitted: operation !== undefined && (operation.landedHeadSha !== null || operation.commitSha !== null),
      integration: trigger.integration,
      ...(decision === undefined ? {} : { decision }),
      ...(trigger.review === undefined ? {} : { review: trigger.review }),
    })
    return Object.freeze({
      ...(trigger.recorded === undefined ? {} : { recorded: trigger.recorded }),
      ...(trigger.source === undefined ? {} : { source: trigger.source }),
      facts,
    })
  }

  return Object.freeze({
    read,
    readMany(tasks: readonly Pick<Task, 'id' | 'state'>[]): ReadonlyMap<TaskId, AttentionRead> {
      const reads = new Map<TaskId, AttentionRead>()
      for (const task of tasks) {
        if (task.state !== 'needs-attention') continue
        if (reads.size >= maxTasks) break
        try {
          reads.set(task.id, read(task))
        } catch {
          // One unreadable card loses its fact, not the rest of the board's.
        }
      }
      return reads
    },
  })
}

/**
 * Adapt one {@link AttentionReader} to the board read's batched facts seam
 * (T08-A2): the board passes the `needs-attention` cards, this produces both the
 * card's trigger and the capability the server publishes for it.
 *
 * The capability is computed here, not in the read, because it needs the
 * leadership epoch — which is a fact about this controller, not about the card.
 * @param reader - the attention reader over the owning stores.
 * @param epoch - the leadership epoch, or `undefined` while this controller holds no lease.
 * @returns the seam `BoardReadOptions.attentionOf` takes.
 */
export function attentionFactsOf(
  reader: AttentionReader,
  epoch: () => ControllerEpoch | undefined,
): (tasks: readonly Task[]) => ReadonlyMap<TaskId, BoardTaskFacts> {
  return tasks => {
    const facts = new Map<TaskId, BoardTaskFacts>()
    let controllerEpoch: ControllerEpoch | undefined
    try {
      controllerEpoch = epoch()
    } catch {
      controllerEpoch = undefined
    }
    // The design bound of this seam (T08-A2, D-14): at most
    // `ATTENTION_FACTS_MAX_TASKS` attention cards are read and given a
    // capability per board read. A card past the bound simply carries no fact —
    // it keeps its lane and state chip — which is the honest degradation and
    // never a failed snapshot. The bound lives here, on the production seam,
    // because the board read passes every needs-attention card it saw.
    const attentionTasks = tasks
      .filter(task => task.state === 'needs-attention')
      .slice(0, ATTENTION_FACTS_MAX_TASKS)
    const reads = reader.readMany(attentionTasks)
    for (const task of attentionTasks) {
      const read = reads.get(task.id)
      if (read === undefined) continue
      const capability = attentionCapability({
        task: { id: task.id, state: task.state, revision: task.revision },
        ...(read.recorded === undefined ? {} : { recorded: read.recorded }),
        ...(read.source === undefined ? {} : { source: read.source }),
        facts: read.facts,
        epoch: controllerEpoch,
      })
      const entry: BoardTaskFacts = Object.freeze({
        ...(read.recorded === undefined ? {} : { attention: read.recorded }),
        ...(capability === undefined
          ? {}
          : { capabilities: Object.freeze({ resolveAttention: capability }) }),
      })
      if (read.recorded !== undefined || capability !== undefined) facts.set(task.id, entry)
    }
    return facts
  }
}
