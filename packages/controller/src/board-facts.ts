/**
 * The board's batched authoritative facts and its on-demand evidence body read
 * (T10; plan 26 §C1/§C2/§C4).
 *
 * Two rules shape this module, and both are what keeps the board a projection:
 *
 * - **Every fact comes from the store that owns it** (§10.1). The attempt and its
 *   count, the latest review and the evidence its package names come from the
 *   durable review queue; the latest decision from the human-decision store; the
 *   integration operation from the integration ledger; the session links from the
 *   durable instance bindings plus the platform's liveness port. The dead
 *   `board_placement` columns are not a source and never become one.
 * - **One seam, bounded, never fatal — and each family is one batched read.**
 *   The board calls {@link BoardFactsReader.readMany} once per read with every
 *   card it saw. The batch is bounded by {@link BOARD_FACTS_MAX_TASKS} like the
 *   attention facts, and every fact family is answered by a **single statement
 *   over the owning store's existing table and index** (`task_id IN (…)`,
 *   `review_id IN (…)`, or the one all-open-bindings read) — never one statement
 *   per card: a 200-card board must cost a constant number of statements, not
 *   hundreds, every poll. Each family is read in its own `try`, so one unreadable
 *   source costs that family's fields and nothing else. A card always carries a
 *   provenance entry per family — `unavailable` when its source could not be read
 *   — so the inspector can say why a row is missing instead of implying the card
 *   has no such fact.
 *
 * Nothing here reads a clock: every timestamp a fact carries is a clock reading
 * the owning store wrote, so a projection over the same rows is byte-identical
 * and never moves a revision by itself. Bodies are the one thing that must not
 * travel in the snapshot: {@link BoardEvidenceReader} serves one artifact's body
 * on demand, authenticated by the route fence, scoped to its task **and
 * workspace**, limited to an allowlist of text kinds and to
 * {@link BOARD_EVIDENCE_MAX_BYTES}.
 * @module
 */

import {
  BOARD_CARD_EVIDENCE_MAX,
  BOARD_CARD_SESSIONS_MAX,
  BOARD_FACTS_MAX_TASKS,
  evidenceDisplayKindOf,
  type BoardAttemptFact,
  type BoardDecisionFact,
  type BoardFactProvenance,
  type BoardIntegrationFact,
  type BoardReviewFact,
  type BoardTaskFactsProvenance,
  type AttemptRecord,
  type ControllerEpoch,
  type EvidenceSummary,
  type SessionLink,
  type SessionLinkActiveReason,
  type Task,
  type TaskId,
} from '@dsh-mywork/contracts'
import { type BoardTaskFacts } from '@dsh-mywork/core'
import type { ArtifactStore } from '@dsh-mywork/evidence'
import type { ReviewClaim, ReviewEvidencePackage, ReviewQueue } from '@dsh-mywork/execution'

import { attentionFactsOf, createAttentionReader, type AttentionReader } from './board-attention.ts'
import type { AgentLivenessPort } from './agent-liveness.ts'
import type { HumanDecisionStore } from './human-decision-store.ts'
import type { InstanceBindingStore } from './instance-binding.ts'
import type { IntegrationComposition } from './integration.ts'

/**
 * The owning stores the batched reader joins. Each is resolved per call, as
 * everywhere in this controller: a store that opens (or closes) after this
 * module is built must be the one the next read sees.
 */
export interface BoardFactsSources {
  /** The durable review queue: attempts, reviews and review evidence packages. */
  readonly queue: () => ReviewQueue | undefined
  /** The integration composition: the ledger row of a task's latest operation. */
  readonly integration: () => IntegrationComposition | undefined
  /** The decision store: the card's latest owner decision. */
  readonly decisions: () => HumanDecisionStore | undefined
  /** The durable session↔identity bindings: the open session links of a task. */
  readonly bindings: () => InstanceBindingStore | undefined
  /** The platform's live-agent port, or `undefined` when this deployment cannot answer liveness. */
  readonly liveness: () => AgentLivenessPort | undefined
  /** The leadership epoch; a capability is only published while this controller holds the lease. */
  readonly epoch: () => ControllerEpoch | undefined
  /** Published evidence/deliverable rows per task from `artifact_publish` (T10/T09). */
  readonly publications?: () => { publicationsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, readonly EvidenceSummary[]> } | undefined
  /** Most cards one batch answers for; default {@link BOARD_FACTS_MAX_TASKS}. */
  readonly maxTasks?: number
}

/** The batched facts seam the board read takes. */
export interface BoardFactsReader {
  /**
   * Read every fact family for the given cards, bounded and per-family isolated.
   *
   * Each family is one batched statement over its owning store (see the module
   * doc): the statement count per snapshot is constant, not proportional to the
   * card count. Attention facts keep their own T08 bound and are computed from
   * the **whole** task list, so a needs-attention card past the fact bound keeps
   * its trigger and capability.
   * @param tasks - every task of the read, in the graph's order.
   * @returns one entry per card in the bound (facts plus provenance), plus any
   *   needs-attention card past the bound that carries an attention fact; a card
   *   with no fact and no attention carries no entry, which the projector renders
   *   as no facts.
   */
  readMany(tasks: readonly Task[]): ReadonlyMap<TaskId, BoardTaskFacts>
}

/** One fact family's answer: the fields per task, and the provenance to record. */
interface FamilyRead<Fields> {
  readonly fields: ReadonlyMap<TaskId, Fields>
  readonly provenance: BoardFactProvenance
}

/** What the attempt family hands the session family: attempts per task. */
interface AttemptRead {
  readonly byTask: ReadonlyMap<TaskId, readonly AttemptRecord[]>
}

/** The latest review claim per task, as the review and evidence families read it. */
type LatestClaims = ReadonlyMap<TaskId, ReviewClaim>

/**
 * The display class of one review-package reference.
 *
 * A review package names its artifacts by role, not by stored kind: the diff,
 * the gate results, the worker report, the context snapshot, the checkpoint and
 * (when the review approved) the approval artifact. The role is the honest label
 * the card shows; the display class maps through the same table an artifact kind
 * would, so a package role and the stored kind group alike.
 * @param role - the package's own role name for the artifact.
 */
function displayKindOfRole(role: string): EvidenceSummary['kind'] {
  return evidenceDisplayKindOf(role)
}

/** One reference of a review package, as the card shows it. */
interface PackageRef {
  readonly artifactId: string
  /** The package's role name for the artifact (a machine word, never localised). */
  readonly role: string
  /** The package's assembly clock reading. */
  readonly at: number
}

/** Every reference a review package carries, in the order the card shows them. */
function packageRefsOf(packageValue: ReviewEvidencePackage, approvalId: string | undefined): readonly PackageRef[] {
  const at = packageValue.assembledAt
  const refs: PackageRef[] = [
    ...(packageValue.diff === undefined ? [] : [{ artifactId: packageValue.diff.artifactId, role: 'diff', at }]),
    ...packageValue.gates.map(gate => ({ artifactId: gate.artifactId, role: 'gate-result', at })),
    { artifactId: packageValue.workerReport.artifactId, role: 'worker-report', at },
    { artifactId: packageValue.contextSnapshot.artifactId, role: 'context-snapshot', at },
    ...(packageValue.checkpoint === undefined ? [] : [{ artifactId: packageValue.checkpoint.artifactId, role: 'checkpoint', at }]),
    ...(approvalId === undefined ? [] : [{ artifactId: approvalId, role: 'gate-decision', at }]),
  ]
  return refs
}

/** One card's evidence facts: the package's refs, bounded, never its bodies. */
function evidenceOfPackage(refs: readonly PackageRef[]): readonly EvidenceSummary[] {
  return Object.freeze(
    refs.slice(0, BOARD_CARD_EVIDENCE_MAX).map(ref => Object.freeze({
      artifactId: ref.artifactId,
      kind: displayKindOfRole(ref.role),
      label: ref.role,
      at: ref.at,
      // The package is a durable row and the evidence store is append-only, so a
      // reference it carries stays retrievable; the on-demand body read still
      // re-verifies the stored hash before serving a byte.
      available: true,
    })),
  )
}

/**
 * The attempt family: the current attempt and the count, from the review queue.
 *
 * One batched statement for the whole read (`attemptsForTasks`): the board
 * answers for up to {@link BOARD_FACTS_MAX_TASKS} cards per snapshot, and a
 * per-task call would be one statement per attempt plus one per task. A task the
 * batch did not answer for loses its attempt facts; a family that cannot be read
 * at all throws, so the caller marks it `unavailable` instead of publishing
 * "zero attempts" for a store nobody read (review fix F2).
 * @param queue - the owning queue, when it is readable.
 * @param tasks - the bounded cards.
 */
function readAttempts(queue: ReviewQueue | undefined, tasks: readonly Task[]): FamilyRead<{
  readonly attemptCount: number
  readonly attempt?: BoardAttemptFact
}> & AttemptRead {
  if (queue === undefined) throw new TypeError('dsh-mywork: the review queue is not readable')
  const byTask = queue.attemptsForTasks(tasks.map(task => task.id))
  const fields = new Map<TaskId, { readonly attemptCount: number; readonly attempt?: BoardAttemptFact }>()
  for (const task of tasks) {
    const attempts = byTask.get(task.id) ?? []
    // The current attempt is the unsettled one when there is one; otherwise the
    // latest row the queue returned (attempts are read in creation order).
    const current = attempts.find(attempt => attempt.settledAt === undefined) ?? attempts[attempts.length - 1]
    const attemptFact: BoardAttemptFact | undefined = current === undefined
      ? undefined
      : Object.freeze({
          attemptId: current.id,
          state: current.state,
          live: current.settledAt === undefined,
          startedAt: current.createdAt,
          ...(current.settledAt === undefined ? {} : { settledAt: current.settledAt }),
        })
    fields.set(task.id, Object.freeze({
      attemptCount: attempts.length,
      ...(attemptFact === undefined ? {} : { attempt: attemptFact }),
    }))
  }
  return { fields, provenance: 'review-queue', byTask }
}

/**
 * The review family: the latest claim of each card, from the queue.
 *
 * One batched statement (`latestClaimsForTasks`), not one per card. "Latest" is
 * the row with the greatest `updated_at` — "last touched", not "last requested":
 * an escalation moves the `updated_at` of an older claim and thereby makes it the
 * latest, so a newer *requested* review can lose to it. The store method resolves
 * that same rule, and the suite pins a case where the two orders diverge
 * (review fix N5).
 * @param queue - the owning queue, when it is readable.
 * @param tasks - the bounded cards.
 */
function readReviews(queue: ReviewQueue | undefined, tasks: readonly Task[]): FamilyRead<{
  readonly review: BoardReviewFact
}> & {
  readonly claims: LatestClaims
} {
  if (queue === undefined) throw new TypeError('dsh-mywork: the review queue is not readable')
  const claims = queue.latestClaimsForTasks(tasks.map(task => task.id))
  const fields = new Map<TaskId, { readonly review: BoardReviewFact }>()
  for (const [taskId, latest] of claims) {
    fields.set(taskId, Object.freeze({
      review: Object.freeze({
        reviewId: latest.reviewId,
        state: latest.state,
        revision: latest.revision,
        requestedAt: latest.requestedAt,
        ...(latest.settledAt === undefined ? {} : { settledAt: latest.settledAt }),
      }),
    }))
  }
  return { fields, provenance: 'review-queue', claims }
}

/**
 * The decision family: the latest owner decision of each card.
 *
 * One batched statement (`latestDecisionsForTasks`) over the decision table's
 * task index, not one per card; the store resolves the same "pending first, then
 * newest" precedence as its single-task read.
 * @param decisions - the owning decision store, when it is readable.
 * @param tasks - the bounded cards.
 */
function readDecisions(
  decisions: HumanDecisionStore | undefined,
  tasks: readonly Task[],
): FamilyRead<{ readonly decision: BoardDecisionFact }> {
  if (decisions === undefined) throw new TypeError('dsh-mywork: the human-decision store is not readable')
  const latest = decisions.latestDecisionsForTasks(tasks.map(task => task.id))
  const fields = new Map<TaskId, { readonly decision: BoardDecisionFact }>()
  for (const [taskId, decision] of latest) {
    fields.set(taskId, Object.freeze({
      decision: Object.freeze({
        decisionId: decision.decisionId,
        state: decision.state,
        revision: decision.revision,
        deadlineAt: decision.deadlineAt,
        ...(decision.answer === undefined ? {} : { choice: decision.answer.choice }),
      }),
    }))
  }
  return { fields, provenance: 'human-decisions' }
}

/**
 * The integration family: the latest operation of each card, from the ledger.
 *
 * One batched statement (`operationsForTasks`) over the ledger's task index, not
 * one per card.
 * @param integration - the owning composition, when it is readable.
 * @param tasks - the bounded cards.
 */
function readIntegrations(
  integration: IntegrationComposition | undefined,
  tasks: readonly Task[],
): FamilyRead<{ readonly integration: BoardIntegrationFact }> {
  if (integration === undefined) throw new TypeError('dsh-mywork: the integration ledger is not readable')
  const latest = integration.operationsForTasks(tasks.map(task => task.id))
  const fields = new Map<TaskId, { readonly integration: BoardIntegrationFact }>()
  for (const [taskId, operation] of latest) {
    fields.set(taskId, Object.freeze({
      integration: Object.freeze({
        operationId: operation.operationId,
        state: operation.state,
        ...(operation.landedHeadSha === null ? {} : { landedHeadSha: operation.landedHeadSha }),
        ...(operation.commitSha === null ? {} : { commitSha: operation.commitSha }),
        ...(operation.attentionReason === null ? {} : { attentionReason: operation.attentionReason }),
      }),
    }))
  }
  return { fields, provenance: 'integration-ledger' }
}

/**
 * The evidence family: the refs the latest review's durable package names.
 *
 * Bodies are not read here and never enter the snapshot; the card carries the
 * reference metadata only, and the inspector asks for one body on demand through
 * the bounded route. Two batched statements serve the family — one for the
 * packages (`evidenceForReviews`) and one for the approval records
 * (`approvalsForReviews`) — over the claim table's review-id key, never one query
 * per card. A package whose fingerprint no longer holds fails the family rather
 * than being dropped silently.
 *
 * The family depends on the review family's answer: with no readable claims there
 * is no review to name evidence for, and `undefined` (the reviews could not be
 * read) is **not** "the cards have no reviews" (review fix N1) — it makes the
 * evidence family `unavailable` rather than "read and empty".
 * @param queue - the owning queue, when it is readable.
 * @param claims - the latest claim per card from the review family, or `undefined`
 *   when that family could not be read.
 */
function readEvidence(
  queue: ReviewQueue | undefined,
  claims: LatestClaims | undefined,
): FamilyRead<{ readonly evidence: readonly EvidenceSummary[] }> {
  if (queue === undefined) throw new TypeError('dsh-mywork: the review queue is not readable')
  if (claims === undefined) throw new TypeError('dsh-mywork: the reviews were not read, so evidence has no review to name')
  const fields = new Map<TaskId, { readonly evidence: readonly EvidenceSummary[] }>()
  const reviewIds = [...claims.values()].map(claim => claim.reviewId)
  if (reviewIds.length === 0) return { fields, provenance: 'review-queue' }
  const packages = queue.evidenceForReviews(reviewIds)
  const approvals = queue.approvalsForReviews(reviewIds)
  for (const [taskId, claim] of claims) {
    const packageValue = packages.get(claim.reviewId)
    if (packageValue === undefined) continue
    const evidence = evidenceOfPackage(packageRefsOf(packageValue, approvals.get(claim.reviewId)?.artifactId))
    if (evidence.length > 0) fields.set(taskId, Object.freeze({ evidence }))
  }
  return { fields, provenance: 'review-queue' }
}

/**
 * The session family: the open durable bindings of a card's attempts, with the
 * liveness truth table of plan 26 §C2.
 *
 * `active` is true only when all three facts are proven: the binding is open, the
 * Host reports the session live, and the attempt is unsettled. A closed binding
 * is not a link at all (the run is over and the session is history, not a live
 * link); a binding of another task's attempt is attributed to that task by the
 * attempt mapping, never to this card. A liveness port that cannot answer is
 * never read as "gone": the link says `liveness-unknown` and `active` is false.
 * @param bindings - the owning binding store, when it is readable.
 * @param liveness - the platform liveness port, or `undefined` when not composed.
 * @param attempts - the attempt read, for the attempt→task mapping and settledness.
 * @param tasks - the bounded cards.
 */
function readSessions(
  bindings: InstanceBindingStore | undefined,
  liveness: AgentLivenessPort | undefined,
  attempts: AttemptRead,
  tasks: readonly Task[],
): FamilyRead<{ readonly sessions: readonly SessionLink[] }> {
  if (bindings === undefined) throw new TypeError('dsh-mywork: the instance bindings are not readable')
  // The binding carries the attempt, not the task: without the attempt read there
  // is no honest way to attribute a session to a card.
  if (attempts.byTask.size === 0) throw new TypeError('dsh-mywork: the attempts were not read')
  const open = bindings.openBindings()
  /** Newest open binding per attempt; a session is bound once while it is open. */
  const byAttempt = new Map<string, { readonly sessionId: string; readonly openedAt: number }>()
  for (const binding of open) {
    if (binding.attemptId === undefined) continue
    const before = byAttempt.get(binding.attemptId)
    if (before === undefined || binding.openedAt > before.openedAt) {
      byAttempt.set(binding.attemptId, { sessionId: binding.sessionId, openedAt: binding.openedAt })
    }
  }
  const fields = new Map<TaskId, { readonly sessions: readonly SessionLink[] }>()
  for (const task of tasks) {
    const links: SessionLink[] = []
    for (const attempt of attempts.byTask.get(task.id) ?? []) {
      const binding = byAttempt.get(attempt.id)
      if (binding === undefined) continue
      let live: boolean | undefined
      if (liveness !== undefined) {
        try {
          live = liveness.isLive(binding.sessionId)
        } catch {
          live = undefined
        }
      }
      const settled = attempt.settledAt !== undefined
      const active = live === true && !settled
      const activeReason: SessionLinkActiveReason = active
        ? 'live'
        : settled ? 'attempt-settled' : live === undefined ? 'liveness-unknown' : 'session-gone'
      links.push(Object.freeze({
        sessionId: binding.sessionId,
        attemptId: attempt.id,
        active,
        activeReason,
        startedAt: binding.openedAt,
      }))
    }
    if (links.length === 0) continue
    // Newest first, bounded: a task normally has one open binding.
    links.sort((left, right) => right.startedAt - left.startedAt)
    fields.set(task.id, Object.freeze({ sessions: Object.freeze(links.slice(0, BOARD_CARD_SESSIONS_MAX)) }))
  }
  return { fields, provenance: liveness === undefined ? 'liveness-unknown' : 'instance-bindings' }
}

/**
 * Merge one family's fields into a card's fact entry.
 * @param facts - the accumulating per-task facts.
 * @param fields - the family's answer.
 */
function mergeFamily<Fields extends object>(
  facts: Map<TaskId, BoardTaskFacts>,
  fields: ReadonlyMap<TaskId, Fields>,
): void {
  for (const [taskId, entry] of fields) {
    const before = facts.get(taskId)
    facts.set(taskId, before === undefined ? entry as BoardTaskFacts : { ...before, ...entry })
  }
}

/**
 * Create the batched facts reader over the owning stores.
 * @param sources - per-call resolvers of the owner stores, the liveness port and the epoch.
 */
export function createBoardFactsReader(sources: BoardFactsSources): BoardFactsReader {
  const maxTasks = sources.maxTasks ?? BOARD_FACTS_MAX_TASKS
  const attention: AttentionReader = createAttentionReader({
    queue: sources.queue,
    integration: sources.integration,
    decisions: sources.decisions,
  })
  return Object.freeze({
    readMany(tasks: readonly Task[]): ReadonlyMap<TaskId, BoardTaskFacts> {
      const bounded = tasks.slice(0, maxTasks)
      const facts = new Map<TaskId, BoardTaskFacts>()
      if (tasks.length === 0) return facts
      const provenance: { -readonly [K in keyof BoardTaskFactsProvenance]: BoardFactProvenance } = {
        attempt: 'unavailable',
        review: 'unavailable',
        decision: 'unavailable',
        integration: 'unavailable',
        evidence: 'unavailable',
        sessions: 'unavailable',
      }

      // Attempts first: the session family maps a binding's attempt to its task,
      // so it reads what this family already read instead of querying twice.
      let attempts: AttemptRead = { byTask: new Map() }
      try {
        const read = readAttempts(sources.queue(), bounded)
        attempts = { byTask: read.byTask }
        mergeFamily(facts, read.fields)
        provenance.attempt = read.provenance
      } catch {
        // The queue is unreadable: attempts, reviews and evidence are all its
        // children, and each family below fails on its own for the same reason.
      }

      let claims: LatestClaims | undefined
      try {
        const read = readReviews(sources.queue(), bounded)
        claims = read.claims
        mergeFamily(facts, read.fields)
        provenance.review = read.provenance
      } catch {
        // Unreadable review facts: those cards show no review row, and the
        // evidence family below is `unavailable` because it has no review to name
        // (review fix N1 — an empty map here would claim "read and empty").
      }

      try {
        const read = readDecisions(sources.decisions(), bounded)
        mergeFamily(facts, read.fields)
        provenance.decision = read.provenance
      } catch {
        // Unreadable decision facts: those cards show no decision row.
      }

      try {
        const read = readIntegrations(sources.integration(), bounded)
        mergeFamily(facts, read.fields)
        provenance.integration = read.provenance
      } catch {
        // Unreadable integration facts: those cards show no integration row.
      }

      let reviewEvidenceRead = false
      const reviewEvidence = new Map<TaskId, readonly EvidenceSummary[]>()
      try {
        const read = readEvidence(sources.queue(), claims)
        for (const [taskId, entry] of read.fields) reviewEvidence.set(taskId, entry.evidence)
        provenance.evidence = read.provenance
        reviewEvidenceRead = true
      } catch {
        // Unreadable review evidence: published artifacts (if any) may still render below.
      }

      const publishedByTask = new Map<TaskId, readonly EvidenceSummary[]>()
      try {
        const pubReader = sources.publications?.()
        if (pubReader !== undefined) {
          for (const [taskId, items] of pubReader.publicationsForTasks(bounded.map(task => task.id))) {
            if (items.length > 0) publishedByTask.set(taskId, items)
          }
          if (!reviewEvidenceRead && publishedByTask.size > 0) provenance.evidence = 'review-queue'
        }
      } catch {
        // Unreadable publication ledger: fall back to review-package refs alone.
      }

      if (reviewEvidence.size > 0 || publishedByTask.size > 0) {
        const merged = new Map<TaskId, { readonly evidence: readonly EvidenceSummary[] }>()
        for (const task of bounded) {
          const pubItems = publishedByTask.get(task.id) ?? []
          const revItems = reviewEvidence.get(task.id) ?? []
          if (pubItems.length === 0 && revItems.length === 0) continue
          const seen = new Set<string>()
          const combined: EvidenceSummary[] = []
          for (const item of [...pubItems, ...revItems]) {
            if (seen.has(item.artifactId)) continue
            seen.add(item.artifactId)
            combined.push(item)
            if (combined.length >= BOARD_CARD_EVIDENCE_MAX) break
          }
          merged.set(task.id, Object.freeze({ evidence: Object.freeze(combined) }))
        }
        mergeFamily(facts, merged)
      }

      try {
        let liveness: AgentLivenessPort | undefined
        try {
          liveness = sources.liveness()
        } catch {
          liveness = undefined
        }
        const read = readSessions(sources.bindings(), liveness, attempts, bounded)
        mergeFamily(facts, read.fields)
        provenance.sessions = read.provenance
      } catch {
        // Unreadable session links: those cards show no session chip.
      }

      // Attention facts keep their T08 contract: only `needs-attention` cards get
      // a trigger and a capability, and their own bound (`ATTENTION_FACTS_MAX_TASKS`)
      // applies independently of this reader's fact bound (review fix F4). Passing
      // the whole task list means a needs-attention card beyond position 200 keeps
      // its trigger and its `resolveAttention` capability — the operator command
      // must not disappear because an unrelated card pushed it past a facts bound.
      try {
        mergeFamily(facts, attentionFactsOf(attention, sources.epoch)(tasks))
      } catch {
        // Unreadable attention facts: those cards show their lane and state only.
      }

      // Every card of the fact bound carries its provenance, even when it has no
      // fact at all: "the queue was read and this task has no attempt" and "the
      // queue could not be read" are different answers, and the inspector shows
      // which. A needs-attention card beyond the fact bound may still carry its
      // attention fact and capability (its own bound above); it carries no
      // provenance because the per-card fact families were not read for it.
      const frozen = Object.freeze({ ...provenance })
      for (const task of bounded) {
        const before = facts.get(task.id) ?? {}
        facts.set(task.id, Object.freeze({ ...before, provenance: frozen }))
      }
      return facts
    },
  })
}

/** Default byte bound of one evidence body served on demand (T10). */
export const BOARD_EVIDENCE_MAX_BYTES = 256 * 1024

/** Longest artifact id or task id the evidence route accepts; a longer value is not a stored id. */
export const BOARD_EVIDENCE_ID_MAX_LENGTH = 256

/**
 * The artifact kinds whose bodies the board serves on demand.
 *
 * A closed allowlist of text-like evidence: the route never serves a binary
 * artifact, and it refuses a kind this build does not list instead of guessing
 * how to display it. The T09 document kinds are listed by name so they are
 * readable as soon as they are stored, without this package depending on that
 * slice's contract change.
 */
export const BOARD_EVIDENCE_KINDS: readonly string[] = Object.freeze([
  'diff',
  'build-log',
  'test-report',
  'worker-report',
  'review-verdict',
  'gate-decision',
  'gate-result',
  'planner-dag',
  'context-snapshot',
  'benchmark',
  'design-doc',
  'manual-receipt',
  'command-receipt',
  'web-citation',
])

/** One evidence body, as the route returns it. */
export interface BoardEvidenceBody {
  /** Artifact the body belongs to. */
  readonly artifactId: string
  /** Task the caller scoped the read to; the artifact must belong to it. */
  readonly taskId: string
  /** Workspace the caller scoped the read to; the artifact must belong to it. */
  readonly workspaceId: string
  /** The artifact's own stored kind (a machine word). */
  readonly kind: string
  /** Stored media type. */
  readonly contentType: string
  /** Size of the stored bytes. */
  readonly size: number
  /** The body decoded as UTF-8 text. */
  readonly text: string
}

/** Why one evidence body could not be served. */
export type BoardEvidenceRefusal =
  /** No artifact store is readable right now. */
  | 'unavailable'
  /** No artifact is stored under the id, or it no longer matches its hash. */
  | 'not-found'
  /** The artifact does not belong to the named task (or to any task). */
  | 'forbidden'
  /** The artifact's kind is not on the readable allowlist. */
  | 'kind-not-allowed'
  /** The stored body exceeds the served byte bound. */
  | 'payload-too-large'
  /** The body is not UTF-8 text. */
  | 'not-text'

/** One evidence body request, after the route has parsed and fenced it. */
export interface BoardEvidenceRequest {
  /** Task the caller claims the artifact belongs to. */
  readonly taskId: string
  /**
   * Workspace the caller claims the artifact belongs to (T10, review fix F5).
   *
   * The evidence store is shared per DSH home, so a task id alone would let a
   * caller read a foreign workspace's artifact by naming a task id it guessed.
   * The read refuses an artifact whose stored workspace is not this one.
   */
  readonly workspaceId: string
  /** Artifact to read. */
  readonly artifactId: string
}

/** The result of one evidence body read: a body or a stable refusal. */
export type BoardEvidenceOutcome =
  | { readonly ok: true; readonly value: BoardEvidenceBody }
  | { readonly ok: false; readonly code: BoardEvidenceRefusal }

/** The on-demand evidence read, as the HTTP route consumes it. */
export interface BoardEvidenceReads {
  /** Read one artifact body, scoped to its task and bounded. */
  read(request: BoardEvidenceRequest): BoardEvidenceOutcome
}

/** Options of {@link createBoardEvidenceReader}. */
export interface BoardEvidenceReaderOptions {
  /** The artifact store resolver; `undefined` while no store is open. */
  readonly artifacts: () => ArtifactStore | undefined
  /** Byte bound; default {@link BOARD_EVIDENCE_MAX_BYTES}. */
  readonly maxBytes?: number
  /** Kind allowlist; default {@link BOARD_EVIDENCE_KINDS}. */
  readonly kinds?: readonly string[]
}

/** A UTF-8 decoder that refuses invalid sequences instead of substituting them. */
function decodeText(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/**
 * Create the on-demand evidence body reader.
 *
 * The read is bounded in four ways and honest in all of them: the artifact must
 * belong to the task **and workspace** the caller named (a cross-task, cross-
 * workspace or global artifact is refused, never served — the store is shared per
 * DSH home, so a task id alone is not a scope), its kind must be on the text
 * allowlist, and its stored size must fit {@link BoardEvidenceBody}'s bound. The
 * store's `find` re-verifies the stored hash, so an artifact whose bytes no
 * longer match its identity is refused as `not-found` rather than served as
 * evidence.
 * @param options - the store resolver and the bounds.
 */
export function createBoardEvidenceReader(options: BoardEvidenceReaderOptions): BoardEvidenceReads {
  const maxBytes = options.maxBytes ?? BOARD_EVIDENCE_MAX_BYTES
  const kinds = options.kinds ?? BOARD_EVIDENCE_KINDS
  return Object.freeze({
    read(request: BoardEvidenceRequest): BoardEvidenceOutcome {
      if (
        typeof request.taskId !== 'string' || request.taskId === '' || request.taskId.length > BOARD_EVIDENCE_ID_MAX_LENGTH
        || typeof request.workspaceId !== 'string' || request.workspaceId === '' || request.workspaceId.length > BOARD_EVIDENCE_ID_MAX_LENGTH
        || typeof request.artifactId !== 'string' || request.artifactId === '' || request.artifactId.length > BOARD_EVIDENCE_ID_MAX_LENGTH
      ) {
        return Object.freeze({ ok: false, code: 'not-found' })
      }
      let store: ArtifactStore | undefined
      try {
        store = options.artifacts()
      } catch {
        store = undefined
      }
      if (store === undefined) return Object.freeze({ ok: false, code: 'unavailable' })
      let artifact: ReturnType<ArtifactStore['find']>
      try {
        artifact = store.find(request.artifactId)
      } catch {
        // A hash mismatch or an unreadable row is a refusal, never a body: the
        // route does not tell a caller which of the two it hit.
        return Object.freeze({ ok: false, code: 'not-found' })
      }
      if (artifact === undefined) return Object.freeze({ ok: false, code: 'not-found' })
      const metadata = artifact.metadata
      // Scope is task AND workspace (review fix F5): naming a task id of another
      // workspace must not reach that workspace's artifact.
      if (metadata.taskId === undefined || metadata.taskId !== request.taskId) {
        return Object.freeze({ ok: false, code: 'forbidden' })
      }
      if (metadata.workspaceId !== request.workspaceId) {
        return Object.freeze({ ok: false, code: 'forbidden' })
      }
      if (!kinds.includes(metadata.kind)) return Object.freeze({ ok: false, code: 'kind-not-allowed' })
      if (metadata.size > maxBytes) return Object.freeze({ ok: false, code: 'payload-too-large' })
      const text = decodeText(artifact.bytes)
      if (text === undefined) return Object.freeze({ ok: false, code: 'not-text' })
      return Object.freeze({
        ok: true,
        value: Object.freeze({
          artifactId: metadata.artifactId,
          taskId: metadata.taskId,
          workspaceId: metadata.workspaceId,
          kind: metadata.kind,
          contentType: metadata.contentType,
          size: metadata.size,
          text,
        }),
      })
    },
  })
}
