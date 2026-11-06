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

import type { CardCapabilities } from './attention.ts'
import type { EpochMs, Revision, SessionId, TaskId, WorkspaceId } from './ids.ts'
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

/** One evidence item linked to a task, as the board shows it. */
export interface EvidenceSummary {
  /** Artifact the item points at. */
  readonly artifactId: string
  /** Kind of evidence, for grouping and icons. */
  readonly kind: 'diff' | 'test' | 'log' | 'review' | 'build'
  /** Short label for the card. */
  readonly label: string
  /** Clock reading the evidence was produced. */
  readonly at: EpochMs
  /** True when the artifact is still retrievable. */
  readonly available: boolean
}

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
  /** Role the run acted as, for the chip on the card. */
  readonly roleId?: string
  /** True while the session is still the live one for the card. */
  readonly active: boolean
  /** Clock reading the session was started. */
  readonly startedAt: EpochMs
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
