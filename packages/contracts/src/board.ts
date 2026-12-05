/**
 * Task Board projection contracts (architecture §8, §12; ADR017, ADR018).
 *
 * The board is a **projection and control surface**, never a competing
 * authority: losing it loses no work, and it is rebuilt from the Task Graph plus
 * MyWork DB. Two rules follow and both are visible in the shapes below:
 *
 * - a zone is a **UI grouping**, not a `TaskState`. Sixteen domain states map
 *   onto nine zones, and the card always shows the exact state as a chip
 *   (ADR018);
 * - drag-and-drop writes nothing. It builds a {@link DropIntent}, which resolves
 *   into a MyWork command and can be refused (ADR017).
 *
 * The mapping table and the projection itself are pure domain logic in
 * `@dsh-mywork/core`; this package carries the vocabulary only.
 * @module
 */

import type { ArtifactKind } from './artifact.ts'
import type { AttemptState } from './attempt.ts'
import type { CardCapabilities } from './attention.ts'
import type { HumanDecisionState } from './human-decision.ts'
import type { EpochMs, Revision, SessionId, TaskId, WorkspaceId } from './ids.ts'
import type { ReviewState } from './review.ts'
import type { TaskState } from './task.ts'

/**
 * The nine visual zones (ADR018, v0.2 §1). The order is the reading order, the
 * keyboard traversal order, and the row semantics of the default 3×3 grid.
 */
export type BoardZone =
  /** Intake: ideas, which are `Idea` entities and never tasks. */
  | 'ideas'
  /** Intake queue: captured and planned tasks. */
  | 'backlog'
  /** Intake queue: dependencies satisfied, an attempt may be admitted. */
  | 'ready'
  /** Active: an attempt owns the task. */
  | 'in-progress'
  /** Active: the work is being judged or applied. */
  | 'review'
  /** Active: waiting on a dependency, a gate, or a human. */
  | 'blocked'
  /** Terminal/exception: the work failed or must be redone. */
  | 'error'
  /** Terminal/exception: accepted and complete. */
  | 'done'
  /** Terminal/exception: abandoned or replaced. */
  | 'cancelled'

/**
 * The nine zones in reading order. Frozen and exhaustive: the projection, the
 * UI and the tests all iterate this constant instead of restating the list.
 */
export const BOARD_ZONES: readonly BoardZone[] = Object.freeze([
  'ideas',
  'backlog',
  'ready',
  'in-progress',
  'review',
  'blocked',
  'error',
  'done',
  'cancelled',
])

/**
 * The zone each `TaskState` is displayed in (ADR018).
 *
 * Total and single-valued by construction: every one of the sixteen states
 * appears exactly once, so {@link projectTaskZone} cannot be partial and no
 * state can render in two zones. `ideas` is deliberately absent here — it holds
 * `Idea` entities, not tasks.
 */
export const ZONE_BY_STATE: Readonly<Record<TaskState, BoardZone>> = Object.freeze({
  draft: 'backlog',
  planned: 'backlog',
  ready: 'ready',
  assigned: 'in-progress',
  executing: 'in-progress',
  'awaiting-review': 'review',
  reviewing: 'review',
  approved: 'review',
  integrating: 'review',
  done: 'done',
  blocked: 'blocked',
  'changes-requested': 'error',
  failed: 'error',
  cancelled: 'cancelled',
  superseded: 'cancelled',
  'needs-attention': 'blocked',
})

/**
 * Panel lifecycle of the board (v0.2 §5.17).
 *
 * The distinction that matters is `empty` versus `unavailable`: a healthy
 * workspace with no tasks and a board whose controller never mounted must not
 * look alike, or the user reads "no work" where the truth is "not connected".
 */
export type BoardPanelState =
  /** First load; the snapshot is not there yet. */
  | 'loading'
  /** Snapshot loaded; the selected view has no cards. */
  | 'ready'
  /** Snapshot loaded; the view is genuinely empty in a healthy workspace. */
  | 'empty'
  /** A frozen snapshot is shown, carrying the time it was taken. */
  | 'degraded'
  /** No controller or no registration for this workspace; never an empty board. */
  | 'unavailable'
  /** A recovery banner is in force. */
  | 'recovery'
  /** Admission is paused; the pause reason is shown. */
  | 'paused'

/** Every panel state, so the UI can prove its switch is exhaustive. */
export const BOARD_PANEL_STATES: readonly BoardPanelState[] = Object.freeze([
  'loading',
  'ready',
  'empty',
  'degraded',
  'unavailable',
  'recovery',
  'paused',
])

/**
 * A board view: the saved representation of one board (ADR017).
 *
 * The view owns layout, filters and ordering — pure presentation. It never
 * carries a task state, which is what keeps the projection from becoming a
 * second authority.
 */
export interface BoardView {
  /** Identifier of the view; the revision key is `(viewId, zone)`. */
  readonly viewId: string
  /** Workspace the view belongs to. */
  readonly workspaceId: WorkspaceId
  /** Human-readable name shown in the view switcher. */
  readonly name: string
  /**
   * Layout mode in force for this view. A presentation name (D02=C, B-02): the
   * UI package owns the modes; the contract only stores the name.
   */
  readonly mode: string
  /** Zones the view shows, in display order; every entry must be a real zone. */
  readonly zones: readonly BoardZone[]
  /** Board revision this view definition was read at. */
  readonly boardRevision: Revision
}

/**
 * One card's placement on the board (ADR017; supersedes `TaskBoardPlacement`).
 *
 * Keyed `(viewId, taskId)`. None of these fields is domain semantics: `zone` and
 * `exactState` are derived from the task, `order` is a string key, and a move
 * either changes the `TaskState` through a command or is refused.
 */
export interface BoardPlacement {
  /** View the placement belongs to. */
  readonly viewId: string
  /** Task the placement describes. */
  readonly taskId: TaskId
  /** Zone the card renders in; always {@link ZONE_BY_STATE} of {@link exactState}. */
  readonly zone: BoardZone
  /**
   * Exact domain state, shown as a chip. Carried here so the projection can
   * prove it did not collapse states; the authority for it stays the Task Graph.
   */
  readonly exactState: TaskState
  /**
   * The concrete `needs-attention` trigger, when the card carries one (B-03).
   * Absent everywhere else: a card never shows a generic "needs attention".
   */
  readonly attention?: BoardAttention
  /**
   * Ordering key inside the zone. A **string** by contract: insertion between two
   * neighbours writes one new key and no row moves (v0.2 §5.3).
   */
  readonly order: string
  /** True when the card is pinned to the front of its zone. */
  readonly pinned?: boolean
  /**
   * Revision of this zone, not of the whole board: a move in one zone must not
   * invalidate a reader of another (v0.2 §5.3).
   */
  readonly columnRevision: Revision
  /** Revision of the board-wide snapshot the row came from. */
  readonly boardRevision: Revision
}

/**
 * The states a drop may move a card **into** (B-06).
 *
 * A closed union, because a rezone is a `TaskState` change and the board may
 * only perform the changes nobody else owns. Every other state is produced by a
 * subsystem with checks of its own: `assigned`/`executing` by admission and the
 * run, the review states and `changes-requested` by the review, `integrating`
 * and `done` by integration, `failed` and `needs-attention` by the run's
 * outcome or its recovery, `superseded` by a plan revision. A drop that named
 * one of those would skip exactly the checks that make the state true.
 */
export type RezoneTarget = Extract<TaskState, 'planned' | 'ready' | 'blocked' | 'cancelled'>

/** Every rezone target, in `TASK_STATES` order. */
export const REZONE_TARGETS: readonly RezoneTarget[] = Object.freeze(['planned', 'ready', 'blocked', 'cancelled'])

/**
 * Rezone targets that need a stated reason (MW-050): a card parked as
 * `blocked` or closed as `cancelled` without one leaves the next reader
 * guessing why. A drop into either without a reason is `REASON_REQUIRED`.
 */
export const REASON_REQUIRED_TARGETS: readonly RezoneTarget[] = Object.freeze(['blocked', 'cancelled'])

/** Longest reason a rezone may carry, in UTF-16 code units. */
export const REZONE_REASON_MAX_LENGTH = 500

/**
 * What a drag-and-drop builds (ADR017). An intent is a *request*, not a write:
 * it is resolved into a MyWork command and may be refused with a typed error.
 */
export interface DropIntent {
  /**
   * Idempotency key of the gesture (B-35). A retry of the same request carries
   * the same id and is answered with the first outcome; a second gesture is a
   * new id, and the column revision then refuses a duplicate move.
   */
  readonly operationId: string
  /** View the drag happened in. */
  readonly viewId: string
  /** Task being dragged. */
  readonly taskId: TaskId
  /** Zone the card came from. */
  readonly fromZone: BoardZone
  /** Zone the pointer is over. */
  readonly toZone: BoardZone
  /**
   * State the card must reach, when the person chose one. Required when the
   * zone (or the lane the UI drew it in) admits more than one legal target:
   * the resolver never guesses (`TARGET_STATE_REQUIRED`). Its zone must be
   * `toZone`, or the intent contradicts itself (`CONTRACT_MISMATCH`).
   */
  readonly toState?: TaskState
  /**
   * Card the dragged card is dropped before, or absent when it lands at the end
   * of the zone. Together with `orderKeyOf` this names the insertion point.
   */
  readonly beforeTaskId?: TaskId
  /** Card the dragged card is dropped after, absent at the front of the zone. */
  readonly afterTaskId?: TaskId
  /** Zone revision the drag observed; a mismatch is `STALE_COLUMN_REVISION`. */
  readonly expectedColumnRevision: Revision
  /** Why the card moves; required for {@link REASON_REQUIRED_TARGETS}. */
  readonly reason?: string
}

/** The two placement commands a drop resolves into (B-06). */
export type BoardMoveCommand =
  /** Same zone, same state: only the order key changes. */
  | 'board.reorder'
  /** A state change into a {@link RezoneTarget}, placed at the drop point. */
  | 'board.rezone'

/**
 * What a board command did (B-14). Returned for a fresh move and, verbatim, for
 * a retry that carries the same `operationId` — then `replayed` is `true`.
 */
export interface BoardMoveResult {
  /** Idempotency key the move was recorded under. */
  readonly operationId: string
  /** Which command the drop resolved into. */
  readonly command: BoardMoveCommand
  /** Task that moved. */
  readonly taskId: TaskId
  /** State before the move. */
  readonly fromState: TaskState
  /** State after the move; equal to `fromState` for a reorder. */
  readonly toState: TaskState
  /** Zone the card now renders in. */
  readonly zone: BoardZone
  /** Order key the card was written with. */
  readonly order: string
  /** Board revision after the move was projected. */
  readonly boardRevision: Revision
  /** True when this answer is the recorded outcome of an earlier identical request. */
  readonly replayed: boolean
}

/**
 * The moves a board accepts, as data the UI highlights from (B-35).
 *
 * Carried on the snapshot so the UI never re-derives the state machine: a
 * target outside `rezoneTargets[state]` is not highlighted and cannot be
 * dropped on. Absent on a snapshot from a board that cannot write (no MyWork
 * store), which the UI shows as read-only.
 */
export interface BoardMoves {
  /** For each state, the states a drop may move a card in that state to; empty means reorder only. */
  readonly rezoneTargets: Readonly<Record<TaskState, readonly RezoneTarget[]>>
  /** Targets a move into needs a reason for. */
  readonly reasonRequired: readonly RezoneTarget[]
  /** The zone each target renders in, so a client builds `toZone` without a table of its own. */
  readonly targetZones: Readonly<Record<RezoneTarget, BoardZone>>
}

/** Commands a card's controls issue, all of them real domain mutations. */
export type CardCommand =
  /** Start work: admits an attempt (`admitAttempt`). */
  | 'task.admit'
  /** Stop a running card: attempt cancel plus the two task transitions (§5.4). */
  | 'task.stop-and-cancel'
  /** Retry a failed or rejected card: back to `ready`. */
  | 'task.retry'
  /** Cancel a card that holds no attempt. */
  | 'task.cancel'
  /** Approve the exact artifact the review saw. */
  | 'review.approve'
  /** Reject the reviewed attempt with findings. */
  | 'review.request-changes'
  /** Answer a `needs-attention` trigger. */
  | 'task.resolve-attention'
  /** Move the card inside its zone; writes the order key only. */
  | 'board.reorder'
  /** Change the card's state to a {@link RezoneTarget} and place it at the drop point. */
  | 'board.rezone'

/** Every card command, so the UI can bind controls exhaustively. */
export const CARD_COMMANDS: readonly CardCommand[] = Object.freeze([
  'task.admit',
  'task.stop-and-cancel',
  'task.retry',
  'task.cancel',
  'review.approve',
  'review.request-changes',
  'task.resolve-attention',
  'board.reorder',
  'board.rezone',
])

/**
 * Which part of a card the user acted on. Kept as data so the controller can
 * decide whether the interaction is a mutation at all.
 */
export interface CardInteraction {
  /** Card that was acted on. */
  readonly taskId: TaskId
  /** Command the control issues. */
  readonly command: CardCommand
  /** Zone the card was displayed in when the action was taken. */
  readonly zone: BoardZone
  /** Revision of that zone when the action was taken. */
  readonly columnRevision: Revision
  /** Clock reading of the interaction. */
  readonly at: EpochMs
}

/**
 * What a degraded snapshot is missing (ADR018, v0.2 §5.17).
 *
 * A frozen snapshot must say what it could not read, so the UI can label the
 * gap instead of presenting stale data as current.
 */
export interface DegradedProjection {
  /** Reason the projection is degraded. */
  readonly reason: 'adapter-unavailable' | 'reconciliation-pending' | 'partial-read'
  /** Human-readable detail; never parsed by callers. */
  readonly detail: string
  /** Clock reading the shown snapshot was taken at. */
  readonly snapshotAt: EpochMs
  /** Zones whose contents could not be refreshed. */
  readonly staleZones: readonly BoardZone[]
}

/**
 * The display class the board groups one evidence item by.
 *
 * The five original classes keep their meaning; the rest were added additively
 * for artifact kinds the board gained later. A display class is a grouping hint,
 * **never** a restatement of the artifact's own kind: the card's label carries
 * the stored kind verbatim, so a kind this build has no class for shows as
 * `other` rather than being mislabelled as one of the known ones (T10).
 */
export type EvidenceDisplayKind =
  /** A diff or a patch. */
  | 'diff'
  /** A test report. */
  | 'test'
  /** A log-like artifact: build log, worker report, context snapshot. */
  | 'log'
  /** A review verdict or gate decision. */
  | 'review'
  /** A build log produced by a build. */
  | 'build'
  /** A document artifact (T09 `design-doc`). */
  | 'document'
  /** A receipt artifact (T09 `manual-receipt`/`command-receipt`). */
  | 'receipt'
  /** A citation artifact (T09 `web-citation`). */
  | 'citation'
  /** An image artifact (a screenshot). */
  | 'image'
  /** A planner artifact (the dependency graph). */
  | 'plan'
  /** A verification gate's result. */
  | 'gate'
  /** A version-control artifact (a commit). */
  | 'vcs'
  /** A benchmark result. */
  | 'benchmark'
  /** A recovery checkpoint. */
  | 'checkpoint'
  /** A kind this build has no display class for. */
  | 'other'

/** Every display class, so a UI can prove its switch is exhaustive. */
export const EVIDENCE_DISPLAY_KINDS: readonly EvidenceDisplayKind[] = Object.freeze([
  'diff',
  'test',
  'log',
  'review',
  'build',
  'document',
  'receipt',
  'citation',
  'image',
  'plan',
  'gate',
  'vcs',
  'benchmark',
  'checkpoint',
  'other',
])

/**
 * Map one stored artifact kind onto its display class.
 *
 * Total over every string: an artifact kind this build does not know (a newer
 * store, or one of the additive T09 kinds read by an older board) maps to
 * `other` instead of crashing the read or borrowing a known class. The additive
 * T09 kinds are matched by name, so they display honestly as soon as they are
 * stored, even before this package declares them.
 * @param kind - the stored `ArtifactKind`.
 */
export function evidenceDisplayKindOf(kind: ArtifactKind | string): EvidenceDisplayKind {
  switch (kind) {
    case 'diff': return 'diff'
    case 'commit': return 'vcs'
    case 'build-log': return 'build'
    case 'test-report': return 'test'
    case 'screenshot': return 'image'
    case 'benchmark': return 'benchmark'
    case 'worker-report': return 'log'
    case 'review-verdict': return 'review'
    case 'planner-dag': return 'plan'
    case 'context-snapshot': return 'log'
    case 'checkpoint': return 'checkpoint'
    case 'gate-decision': return 'review'
    case 'gate-result': return 'gate'
    // Additive T09 kinds, matched by name rather than by the type union: an older
    // board must display them honestly when they arrive, and a kind it still does
    // not know stays `other`.
    case 'design-doc': return 'document'
    case 'manual-receipt': return 'receipt'
    case 'command-receipt': return 'receipt'
    case 'web-citation': return 'citation'
    default: return 'other'
  }
}

/** One evidence item linked to a task, as the board shows it. */
export interface EvidenceSummary {
  /** Artifact the item points at. */
  readonly artifactId: string
  /** Display class, for grouping and icons; see {@link EvidenceDisplayKind}. */
  readonly kind: EvidenceDisplayKind
  /**
   * The role the durable review package records the artifact under, verbatim (a
   * machine word, never localised server-side): the package names its refs by
   * role, not by the stored kind, and the card must not invent a kind it cannot
   * prove. The display class groups it; the label never claims more.
   */
  readonly label: string
  /**
   * Clock reading the evidence was produced, from the stored row (never a read
   * clock: a snapshot that re-read a clock would move its revisions on its own).
   */
  readonly at: EpochMs
  /**
   * True when a durable record still names the artifact. The evidence store is
   * append-only (§32/§34), so a reference a review package carries stays
   * retrievable; the on-demand body read re-verifies the stored hash before it
   * serves a byte, so this flag is a claim the body read can still refuse.
   */
  readonly available: boolean
}

/** Why a session link is, or is not, the live link of its card (T10). */
export type SessionLinkActiveReason =
  /** Open binding, live session, unsettled attempt: the link is live. */
  | 'live'
  /** The binding is open and the session is live, but its attempt already settled. */
  | 'attempt-settled'
  /** The binding is open, but the Host does not list the session as live. */
  | 'session-gone'
  /** The binding is open, but this deployment cannot answer the liveness question. */
  | 'liveness-unknown'

/**
 * Link from a card to the DSH session that worked on it.
 *
 * Sessions are the harness's data (§8: raw session events belong to the DSH
 * session store). This is a reference the board renders, never a copy.
 */
export interface SessionLink {
  /** Session the link points at. */
  readonly sessionId: SessionId
  /** Attempt the session belongs to, when the run was bound to one. */
  readonly attemptId?: string
  /** Role the run acted as, for the chip on the card. Omitted when no store records it. */
  readonly roleId?: string
  /**
   * True only when this deployment can prove all three facts of the truth table
   * (`T10`): the runtime binding is open, the Host reports the session live, and
   * the attempt is not settled. Any missing proof is `false` — the board never
   * claims a session is live it cannot prove.
   */
  readonly active: boolean
  /**
   * Why the link is (or is not) live, as the server could prove it. Additive:
   * an older reader ignores it, and `active` remains the one claim that matters.
   */
  readonly activeReason?: SessionLinkActiveReason
  /**
   * Clock reading the runtime binding was opened — the **binding write clock**,
   * not the session's own start (the platform does not expose that here). A
   * stored clock reading, never a read clock, so a snapshot stays reproducible.
   */
  readonly startedAt: EpochMs
}

/**
 * The attempt a card currently shows (T10): the current attempt and its state.
 *
 * Read from the review queue, the store that owns attempts; the card carries a
 * display fact, never an authority the board could write.
 */
export interface BoardAttemptFact {
  /** The attempt's identity. */
  readonly attemptId: string
  /** Its current state, from the §18.2 machine's own dictionary. */
  readonly state: AttemptState
  /** True while the attempt is unsettled: the run may still change it. */
  readonly live: boolean
  /** Clock reading the attempt row was created (stored clock, never a read clock). */
  readonly startedAt: EpochMs
  /** Clock reading the attempt settled; absent while it is live. */
  readonly settledAt?: EpochMs
}

/** The latest review of a card's work (T10), from the review queue. */
export interface BoardReviewFact {
  /** The review's identity. */
  readonly reviewId: string
  /** Its current state, from the §18.3 machine's own dictionary. */
  readonly state: ReviewState
  /** Aggregate revision of the review row. */
  readonly revision: Revision
  /** Clock reading the review was requested (stored clock). */
  readonly requestedAt: EpochMs
  /** Clock reading it reached a terminal state; absent while it is open. */
  readonly settledAt?: EpochMs
}

/** The latest owner decision about a card (T10), from the decision store. */
export interface BoardDecisionFact {
  /** The decision's identity. */
  readonly decisionId: string
  /** Its state, from the decision lifecycle's own dictionary. */
  readonly state: HumanDecisionState
  /** Aggregate revision of the decision row. */
  readonly revision: Revision
  /** The choice a person made, when the decision is answered. */
  readonly choice?: string
  /** Clock reading the decision is due (stored clock). */
  readonly deadlineAt: EpochMs
}

/** The card's latest integration operation (T10), from the integration ledger. */
export interface BoardIntegrationFact {
  /** Operation identity; the idempotency key of the whole integration. */
  readonly operationId: string
  /**
   * The ledger's own state name, shown as a machine word. The contract does not
   * restate the ledger's closed state union: the ledger owns that vocabulary.
   */
  readonly state: string
  /** Head after the integrator's commit, when a landing recorded one. */
  readonly landedHeadSha?: string
  /** Commit the integrator created, when one was recorded. */
  readonly commitSha?: string
  /** `needs-attention` reason of a settled escalation, when one was raised. */
  readonly attentionReason?: string
}

/**
 * The owning source one fact family of a card was read from on this read.
 *
 * `unavailable` means the read could not reach the source (or the deployment
 * composes none), so the family's fields are absent for an honest reason rather
 * than because the card has no such fact. `liveness-unknown` is the one
 * combination the session family needs: the bindings were read, but this
 * deployment cannot answer whether the sessions are live.
 */
export type BoardFactProvenance =
  /** Attempts, reviews and evidence: the durable review queue. */
  | 'review-queue'
  /** Owner decisions: the human-decision store. */
  | 'human-decisions'
  /** Integration operations: the integration ledger. */
  | 'integration-ledger'
  /** Session links: the durable instance bindings. */
  | 'instance-bindings'
  /** The bindings were read, but no liveness port is composed. */
  | 'liveness-unknown'
  /** The owning source could not be read this time. */
  | 'unavailable'

/**
 * Where each fact family of one card came from (T10): the inspector shows it, so
 * a person can tell "no attempt" from "the queue could not be read".
 */
export interface BoardTaskFactsProvenance {
  /** The current attempt and its count. */
  readonly attempt?: BoardFactProvenance
  /** The latest review. */
  readonly review?: BoardFactProvenance
  /** The latest owner decision. */
  readonly decision?: BoardFactProvenance
  /** The latest integration operation. */
  readonly integration?: BoardFactProvenance
  /** The evidence refs the latest review's package names. */
  readonly evidence?: BoardFactProvenance
  /** The sessions the durable bindings link to the card. */
  readonly sessions?: BoardFactProvenance
}

/**
 * Closed catalogue of `needs-attention` triggers (v0.2 §5.7).
 *
 * Every entry has a deterministic condition and a named source, because the
 * card must show the concrete trigger rather than a generic "needs attention",
 * and because `needs-attention` must never be entered without a reason.
 */
export type NeedsAttentionReason =
  /** Reconciliation found a divergence between the graph and MyWork DB. */
  | 'reconciliation-divergence'
  /** An adapter became unavailable while an attempt was live. */
  | 'adapter-unavailable-with-live-attempt'
  /** A budget ran out with no retry allowed. */
  | 'budget-exhausted'
  /** A human gate passed its deadline. */
  | 'human-gate-deadline-exceeded'
  /** The retry budget for the task is exhausted. */
  | 'retry-budget-exhausted'
  /** A dependency was voided and cannot be resolved. */
  | 'dependency-unresolvable-after-void'
  /** The lease was lost and no successor took over. */
  | 'lease-lost-without-successor'
  /** A live attempt produced no activity for longer than the stall threshold (§50). */
  | 'attempt-stalled'
  /** A claim intent could not be recovered: the saga refused and the intent stays open. */
  | 'claim-recovery-refused'
  /** A lapsed attempt could not be revoked or settled and still holds its slot. */
  | 'attempt-recovery-refused'
  /** A run stopped, but no turn end of that run says how it ended; the attempt stays live. */
  | 'attempt-end-unknown'
  /**
   * The reviewer run of a review ended without a verdict the review path can rule,
   * and the cause is terminal; a human resolves the review (T05-D2b).
   */
  | 'review-failed'
  /**
   * The reviewer stated the structured `escalate` verdict and named a §28 gate; the
   * decision is a human's (T05-D2b).
   */
  | 'review-escalated'
  /**
   * An answered decision could not be delivered to its attempt and the Host cannot
   * prove whether the continuation prompt was admitted; the answer is not lost, but
   * a human decides the attempt's fate (T08-D).
   */
  | 'decision-delivery-unknown'

/**
 * Why a card needs a human, carried on the placement (B-03).
 *
 * `reason` is the closed trigger; `originState` is the state the task left when
 * it entered `needs-attention`, so the card can say what was interrupted.
 */
export interface BoardAttention {
  /** The concrete trigger. */
  readonly reason: NeedsAttentionReason
  /** State the task was in before the trigger, when known. */
  readonly originState?: TaskState
  /** Decision record that holds the trigger, when one exists. */
  readonly decisionId?: string
}

/**
 * One card as a board snapshot carries it: the placement plus the display facts
 * the card renders. Every field is read from the Task Graph or MyWork's own
 * records; none of them is written through the board.
 */
export interface BoardCard extends BoardPlacement {
  /** Task title. */
  readonly title: string
  /**
   * Workspace the task belongs to, when the graph names one (T10). Carried so the
   * on-demand evidence read can be scoped to the artifact's workspace as well as
   * its task: the evidence store is shared per DSH home, and a task id alone is
   * not a sufficient scope (review fix F5).
   */
  readonly workspaceId?: WorkspaceId
  /** `Task.priority` as the graph reports it — higher first — when the task has one. */
  readonly priority?: number
  /** Role the task requires, when it names one. */
  readonly roleId?: string
  /** Identity currently holding the task, when one does. */
  readonly assignee?: string
  /** Attempt that owns the task while it runs. */
  readonly activeAttemptId?: string
  /** Attempts recorded for the task so far, when MyWork's records were readable. */
  readonly attemptCount?: number
  /** Ids the task depends on, as far as the snapshot read them. */
  readonly dependsOn: readonly TaskId[]
  /** Epic the task belongs to, when it has one. */
  readonly epicId?: string
  /** Clock reading the task was completed, for terminal cards. */
  readonly completedAt?: EpochMs
  /**
   * The reason given when the card was last moved into its current state on
   * the board (B-35). MyWork's own record, shown only while the task is still
   * in the state the reason was given for.
   */
  readonly moveReason?: string
  /**
   * What this card's operator may do, computed by the server (T08-A): the
   * actions of the closed `needs-attention` catalogue the card's durable trigger
   * allows, with the evidence still missing. Absent when the card carries no
   * operator command (a non-attention card, or a read-only projection). The UI
   * renders only what this field publishes and never derives a permission from a
   * state or zone name (plan 24 §T08:406).
   */
  readonly capabilities?: CardCapabilities
  /**
   * The attempt this card currently shows (T10), when the owning queue was
   * readable. Read through the batched facts seam, never from `board_placement`.
   */
  readonly attempt?: BoardAttemptFact
  /** The latest review of the card's work, when one was requested (T10). */
  readonly review?: BoardReviewFact
  /** The latest owner decision about the card, when one was asked (T10). */
  readonly decision?: BoardDecisionFact
  /** The card's latest integration operation, when one was started (T10). */
  readonly integration?: BoardIntegrationFact
  /**
   * Evidence the latest review's durable package names (T10), in the package's
   * own order and bounded by {@link BOARD_CARD_EVIDENCE_MAX}. Bodies never travel
   * in the snapshot: only the reference metadata is here, and a body is read on
   * demand.
   */
  readonly evidence?: readonly EvidenceSummary[]
  /**
   * Sessions the durable bindings link to the card (T10), newest first and
   * bounded by {@link BOARD_CARD_SESSIONS_MAX}. `active` is only ever true when
   * the server can prove the session is live for an unsettled attempt.
   */
  readonly sessions?: readonly SessionLink[]
  /**
   * Where each fact family of this card came from on this read (T10). A family
   * the read could not reach is named `unavailable`, so the inspector can say
   * why a row is missing instead of implying the card has no such fact.
   */
  readonly provenance?: BoardTaskFactsProvenance
}

/** One zone of a snapshot, with its cards in board order (B-11). */
export interface BoardSnapshotZone {
  /** The zone. */
  readonly zone: BoardZone
  /** Revision of this zone; it moves only when the zone's own contents change. */
  readonly columnRevision: Revision
  /** Cards in board order. */
  readonly cards: readonly BoardCard[]
}

/**
 * Where a deep-linked task stands (T10, D-31-4).
 *
 * A board snapshot contains only the tasks visible in its zones; a URL can name
 * a task that is not there. `archived` is a claim the **task graph** makes: its
 * own tombstone/archive status. A graph that cannot answer says `unknown`, and
 * the UI keeps the honest "not on this snapshot" text instead of inventing an
 * archive.
 */
export type BoardTaskAvailabilityState =
  /** The task is in the graph and visible on the snapshot. */
  | 'present'
  /** The graph reports the task as archived/tombstoned. */
  | 'archived'
  /** The graph answered and the task does not exist. */
  | 'absent'
  /** No source could answer; the UI must not claim archive or absence. */
  | 'unknown'

/** Answer of `GET /api/mywork/v1/board/task`. */
export interface BoardTaskAvailability {
  readonly taskId: TaskId
  readonly state: BoardTaskAvailabilityState
  /** Machine-readable observation source, for diagnostics. */
  readonly source: 'snapshot' | 'graph' | 'none'
  /** Stable reason when the state is `unknown`. */
  readonly reason?: string
}

/**
 * A board snapshot (B-11): what `GET …/v1/board/snapshot` returns.
 *
 * `boardRevision` moves only when the projected contents change — a read never
 * moves it — so a client that already holds a revision can skip the refetch.
 * `cursor` is opaque; it changes with the revision and with a projector restart.
 */
export interface BoardSnapshot {
  /** View the snapshot was built for. */
  readonly viewId: string
  /** Workspace the cards belong to, when the graph names one. */
  readonly workspaceId?: WorkspaceId
  /** Board-wide revision. */
  readonly boardRevision: Revision
  /** Opaque resume cursor. */
  readonly cursor: string
  /** Panel lifecycle the snapshot asks the UI to show. */
  readonly panelState: BoardPanelState
  /** Every task zone in reading order; empty only when `unavailable`. */
  readonly zones: readonly BoardSnapshotZone[]
  /** What the snapshot could not refresh, when it is `degraded`. */
  readonly degraded?: DegradedProjection
  /**
   * The moves this board accepts; absent when it cannot write, in which case
   * the board is read-only (B-35).
   */
  readonly moves?: BoardMoves
  /**
   * The operator commands this deployment accepts (T08-A). Published once per
   * snapshot rather than per card: it answers "does this controller accept the
   * command at all", which a card-level capability cannot. Absent on a read-only
   * projection, exactly as {@link BoardMoves} is.
   */
  readonly commands?: readonly CardCommand[]
  /** Clock reading the snapshot was produced. */
  readonly generatedAt: EpochMs
}

/**
 * One server-sent invalidation frame (B-15). It never carries cards: a client
 * that sees a new revision refetches the snapshot, one that sees the same
 * revision does nothing.
 */
export interface BoardEventFrame {
  /** Board-wide revision. */
  readonly boardRevision: Revision
  /** Opaque resume cursor. */
  readonly cursor: string
  /** Panel lifecycle. */
  readonly panelState: BoardPanelState
  /** Degradation in force, when there is one. */
  readonly degraded?: DegradedProjection
}

/** Every trigger, so "no path enters `needs-attention` without a reason" is checkable. */
export const NEEDS_ATTENTION_REASONS: readonly NeedsAttentionReason[] = Object.freeze([
  'reconciliation-divergence',
  'adapter-unavailable-with-live-attempt',
  'budget-exhausted',
  'human-gate-deadline-exceeded',
  'retry-budget-exhausted',
  'dependency-unresolvable-after-void',
  'lease-lost-without-successor',
  'attempt-stalled',
  'claim-recovery-refused',
  'attempt-recovery-refused',
  'attempt-end-unknown',
  // Appended by stage 5 (T05-D2b): a reviewer run ended without a ruleable verdict
  // on a terminal cause, and the reviewer's own `escalate` verdict names a human.
  // Both are appended for the same reason as every value above: a stored card names
  // one by value, so the order of the existing entries must not move.
  'review-failed',
  'review-escalated',
  // Appended by stage 5 (T08-D): an answered decision whose delivery to the
  // attempt is unknown. Appended last for the same reason as the two above.
  'decision-delivery-unknown',
])

/**
 * The board as a port (§36 `TaskBoardPort`): read the view's snapshot, apply
 * one drop. A move that is refused rejects with a typed refusal carrying a §42
 * code; it never resolves to a partial answer.
 */
export interface TaskBoardPort {
  /** The current snapshot of the adapter's view. */
  snapshot(): Promise<BoardSnapshot>
  /**
   * Apply one drop.
   * @param intent - the drop, decided against the snapshot the caller holds.
   */
  move(intent: DropIntent): Promise<BoardMoveResult>
}

/** Capability flag of each {@link TaskBoardPort} method, as an adapter manifest declares it. */
export const TASK_BOARD_CAPABILITIES: readonly (keyof TaskBoardPort)[] = Object.freeze(['snapshot', 'move'])

/**
 * Most cards one batched facts read answers for (T10).
 *
 * The same bound the attention facts have carried since T08-A2: a board larger
 * than this keeps rendering every card, but only the first {@link
 * BOARD_FACTS_MAX_TASKS} of them carry the MyWork-side facts. The rest keep
 * their lane and state chip — the honest degradation, never a failed snapshot
 * and never an unbounded per-card read.
 */
export const BOARD_FACTS_MAX_TASKS = 200

/** Most evidence refs one card carries; a review package may name more, the card shows the newest few. */
export const BOARD_CARD_EVIDENCE_MAX = 5

/** Most session links one card carries; a task normally has one live binding. */
export const BOARD_CARD_SESSIONS_MAX = 2
