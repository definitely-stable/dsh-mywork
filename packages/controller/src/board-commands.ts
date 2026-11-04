/**
 * The board's command service (B-14): a drop becomes a reorder or a rezone,
 * with a compare-and-set on the zone revision and idempotency by `operationId`.
 *
 * The drag never writes. The UI sends the {@link DropIntent} it built; this
 * service decides it against a projection read **after** the request arrived,
 * through the same resolver the snapshot's `moves` are derived from, and only
 * then writes — the task's state through the Task Graph, the card's place
 * through the board's own table.
 *
 * Four rules, each closing one way the board could lie:
 *
 * - **One writer at a time.** Moves run one after another in this process, so
 *   two drops observed at the same zone revision cannot both pass the check:
 *   the first moves the revision, the second is `STALE_COLUMN_REVISION`.
 * - **The same request answers the same.** An accepted move is recorded under
 *   its `operationId`; a retry gets the recorded outcome with `replayed: true`
 *   and changes nothing. The same key with a different body is refused
 *   (`idempotency-key-reused`) instead of being taken for a retry.
 * - **The graph moves first.** A rezone transitions the task with the revision
 *   it read (`expectedRevision`), after the pure state machine accepted the
 *   edge. Only then is the placement written: a placement without its state
 *   change would show a card where the graph says it is not, while a state
 *   change without its placement only lands the card at the end of its zone.
 * - **A degraded board takes no move.** It is showing cards it could not
 *   confirm; a move decided against them could undo somebody else's.
 * @module
 */

import { createHash } from 'node:crypto'
import {
  API_OPERATION_ID_MAX_LENGTH,
  BOARD_ZONES,
  TASK_STATES,
  type BoardCard,
  type BoardMoveResult,
  type BoardSnapshot,
  type BoardZone,
  type ClockPort,
  type DropIntent,
  type MyWorkErrorCode,
  type TaskGraphPort,
  type TaskState,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import {
  defineOperationMeta,
  isMyWorkError,
  MyWorkError,
  projectTaskZone,
  renumberKeys,
  resolveDropIntent,
  resolveInsertion,
  transitionTask,
  type OrderedCard,
  type ResolvedDrop,
} from '@dsh-mywork/core'
import type { OutboxAppendInput } from '@dsh-mywork/storage'
import type {
  BoardColumnChange,
  BoardPendingMove,
  BoardPlacementRow,
  BoardPersistence,
  BoardUnresolvedOperation,
  BoardUnresolvedPage,
} from './board-store.ts'
import { BOARD_TIMER_MAX_MS, isTimerBudget } from './board-read.ts'

/** A refusal: a domain code, or the API's `idempotency-key-reused`. */
export interface BoardMoveRefusal {
  /** Stable code: a `MyWorkErrorCode`, or `idempotency-key-reused`. */
  readonly code: MyWorkErrorCode | 'idempotency-key-reused'
  /** Plain text for a person; names tasks and states, never a path. */
  readonly message: string
  /** What the caller can repair the drop with (legal targets, candidates). */
  readonly details?: Readonly<Record<string, unknown>>
}

/** The answer to one move. */
export type BoardMoveOutcome =
  | { readonly ok: true; readonly value: BoardMoveResult }
  | { readonly ok: false; readonly error: BoardMoveRefusal }

/** The surface of the read service the commands need. */
export interface BoardCommandBoard {
  /** A projection that started after the call (see `BoardReadService.fresh`). */
  fresh(): Promise<BoardSnapshot>
}

/** Options of {@link createBoardCommandService}. */
export interface BoardCommandOptions {
  /** The live board. */
  readonly board: BoardCommandBoard
  /** The resolved task graph, or `undefined` when none is registered. */
  readonly resolveGraph: () => TaskGraphPort | undefined
  /** The board's tables, or `undefined` while there are none. */
  readonly persistence: () => BoardPersistence | undefined
  /** Time source of the transitions and the records. */
  readonly clock: ClockPort
  /** View the moves act on; default `'default'`. */
  readonly viewId?: string
  /**
   * Whether this controller may write the board now: it holds the MyWork lease.
   * The queue makes the compare-and-set safe inside one process; the lease is
   * what keeps a second controller sharing the home from writing beside it.
   * Default: always (tests, a single embedded controller without a lease).
   */
  readonly writer?: () => boolean
  /** Deadline of one task-graph call; default {@link BOARD_GRAPH_TIMEOUT_MS}. */
  readonly graphTimeoutMs?: number
  /**
   * Absolute deadline of one move, from the moment it is queued: the wait behind
   * earlier moves, the board read, the task read and the transition all spend
   * the same budget, which no await extends. Default {@link BOARD_COMMAND_TIMEOUT_MS}.
   */
  readonly commandTimeoutMs?: number
  /** How long move records are kept; default {@link BOARD_OPERATION_RETENTION_MS}. */
  readonly retentionMs?: number
  /**
   * Monotonic time and one-shot timers of the deadlines, so a test drives them
   * without real time. Default: `performance.now()` and platform timers, unref'd
   * so a move waiting on a hung backend never holds the process open.
   */
  readonly timers?: BoardCommandTimers
}

/** Time seam of the move deadlines. */
export interface BoardCommandTimers {
  /** A monotonic clock reading in milliseconds; never the wall clock, which can jump. */
  now(): number
  /**
   * Run `callback` once after `ms` milliseconds.
   * @returns an opaque handle for {@link BoardCommandTimers.clearTimeout}.
   */
  setTimeout(callback: () => void, ms: number): unknown
  /** Cancel a pending {@link BoardCommandTimers.setTimeout}. */
  clearTimeout(handle: unknown): void
}

/** An operator's decision about a move record retention keeps (see `BoardCommandService.unresolved`). */
export interface BoardResolveDecision {
  /** Idempotency key of the record. */
  readonly operationId: string
  /** Digest the record must still carry, as `unresolved()` listed it. */
  readonly fingerprint: string
  /**
   * `finish` — place a pending rezone whose state change landed, at the end of
   * its zone and with its reason; `discard` — delete a pending or unreadable record.
   */
  readonly decision: 'finish' | 'discard'
}

/** The answer to {@link BoardResolveDecision}. */
export type BoardResolveOutcome =
  | { readonly ok: true; readonly value: { readonly operationId: string; readonly decision: 'finished' | 'discarded'; readonly move?: BoardMoveResult } }
  | { readonly ok: false; readonly error: BoardMoveRefusal }

/** Deadline of one task-graph call made by a move. */
export const BOARD_GRAPH_TIMEOUT_MS = 30_000

/** Absolute deadline of one move, queue wait included (S5-02). */
export const BOARD_COMMAND_TIMEOUT_MS = 30_000

/**
 * How long a move record answers retries: far beyond any client retry, short
 * enough that the table does not grow with every drag forever.
 */
export const BOARD_OPERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Longest order key a move leaves in a zone before the zone is renumbered.
 * Newcomers get keys after the highest stored one and every move rewrites the
 * zone, so without a bound a busy zone's keys would grow by a few characters
 * per cycle forever.
 */
export const BOARD_ORDER_KEY_MAX_LENGTH = 16

/** The command service. */
export interface BoardCommandService {
  /** Whether moves can be accepted at all: a graph and the board's tables exist. */
  available(): boolean
  /**
   * Decide and apply one drop.
   * @param intent - the drop; its `operationId` is the idempotency key.
   */
  move(intent: DropIntent): Promise<BoardMoveOutcome>
  /**
   * Decide and apply drops one by one, in order (B-34). Not all-or-nothing:
   * every drop gets its own outcome, and a refusal does not undo the others.
   * @param intents - the drops.
   */
  moveMany(intents: readonly DropIntent[]): Promise<readonly BoardMoveOutcome[]>
  /**
   * Move records the retention window has passed but that are not finished —
   * started rezones still pending, rows this build cannot read — for the
   * operator's recovery queue (Q-40). Retention never deletes them; a retry of
   * the same move finishes a pending one, anything else needs a decision
   * ({@link BoardCommandService.resolve}). Empty when the board has no tables.
   * @param page - page size and the record to continue after.
   * @throws {MyWorkError} `ADAPTER_UNAVAILABLE` when the tables exist but cannot
   *   be read: an unreadable queue is not an empty one.
   */
  unresolved(page?: BoardUnresolvedPage): readonly BoardUnresolvedOperation[]
  /**
   * Apply an operator's decision to one record `unresolved()` listed. It runs in
   * the move queue under the same lease and deadline as a move. `finish` asks
   * the graph first: a state change that never landed, or was overtaken, is
   * refused — discard such a record instead.
   * @param decision - the record and what to do with it.
   */
  resolve(decision: BoardResolveDecision): Promise<BoardResolveOutcome>
}

const ZONES = new Set<string>(BOARD_ZONES)
const STATES = new Set<string>(TASK_STATES)

/** Monotonic time and unref'd platform timers: a deadline never keeps the host alive. */
const platformTimers: BoardCommandTimers = Object.freeze({
  now: () => performance.now(),
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms)
    handle.unref()
    return handle
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout)
  },
})

/** A text field, trimmed, or `undefined`. */
function field(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Read a drop intent from an untrusted body, or `undefined` when it is not one.
 *
 * Only the shape is checked here — that zones and states are real words and
 * the revision is a number; whether the drop is *legal* is the resolver's.
 * @param value - parsed JSON.
 */
export function parseDropIntent(value: unknown): DropIntent | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const operationId = field(raw.operationId)
  const viewId = field(raw.viewId)
  const taskId = field(raw.taskId)
  const fromZone = field(raw.fromZone)
  const toZone = field(raw.toZone)
  const revision = raw.expectedColumnRevision
  if (operationId === undefined || operationId.length > API_OPERATION_ID_MAX_LENGTH) return undefined
  if (viewId === undefined || taskId === undefined) return undefined
  if (fromZone === undefined || !ZONES.has(fromZone) || toZone === undefined || !ZONES.has(toZone)) return undefined
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return undefined
  const toState = raw.toState
  if (toState !== undefined && (typeof toState !== 'string' || !STATES.has(toState))) return undefined
  for (const key of ['beforeTaskId', 'afterTaskId', 'reason'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string') return undefined
  }
  const beforeTaskId = field(raw.beforeTaskId)
  const afterTaskId = field(raw.afterTaskId)
  const reason = typeof raw.reason === 'string' ? raw.reason : undefined
  return Object.freeze({
    operationId,
    viewId,
    taskId,
    fromZone: fromZone as BoardZone,
    toZone: toZone as BoardZone,
    ...(toState === undefined ? {} : { toState: toState as DropIntent['toState'] & string }),
    ...(beforeTaskId === undefined ? {} : { beforeTaskId }),
    ...(afterTaskId === undefined ? {} : { afterTaskId }),
    expectedColumnRevision: revision,
    ...(reason === undefined ? {} : { reason }),
  }) as DropIntent
}

/**
 * The digest a recorded move is matched against: every field that decides it.
 * SHA-256, not the projector's change-detection hash: an idempotency key that
 * matched a different request by collision would replay the wrong answer.
 */
function requestDigest(intent: DropIntent): string {
  return createHash('sha256').update(JSON.stringify([
    intent.viewId,
    intent.taskId,
    intent.fromZone,
    intent.toZone,
    intent.toState ?? null,
    intent.beforeTaskId ?? null,
    intent.afterTaskId ?? null,
    intent.expectedColumnRevision,
    intent.reason?.trim() ?? null,
  ])).digest('hex').slice(0, 32)
}

/** A refusal: the failing half every answer of this service shares. */
type Refused = { readonly ok: false; readonly error: BoardMoveRefusal }

/** A refusal outcome. */
function refused(
  code: BoardMoveRefusal['code'],
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Refused {
  return { ok: false, error: Object.freeze({ code, message, ...(details === undefined ? {} : { details }) }) }
}

/**
 * A thrown failure as a refusal. A typed domain error keeps its code, but not
 * its message or details: an adapter's message may quote a backend's output,
 * and a refusal is shown to the person who dragged the card.
 */
function refusalOf(error: unknown, message: string): Refused {
  return refused(isMyWorkError(error) ? error.code : 'ADAPTER_UNAVAILABLE', message)
}

/**
 * The refusal of a decided move whose place could not be saved. A rezone's
 * state change already landed, so it says so; a retry with the same key
 * finishes the placement.
 */
function unsaved(decided: BoardMoveResult): Refused {
  const rezone = decided.command === 'board.rezone'
  return refused('ADAPTER_UNAVAILABLE', rezone
    ? `task "${decided.taskId}" changed state, but its place in zone "${decided.zone}" could not be saved yet; retry the same move`
    : `the new place of task "${decided.taskId}" in zone "${decided.zone}" could not be saved; retry the same move`, {
    taskId: decided.taskId,
    stateChanged: rezone,
  })
}

/**
 * The outbox event announcing a finished move (§48, ADR017). It names the
 * zones and the order key, never the task's exact state, title or body: a
 * consumer that needs the task reads the graph, which owns it.
 *
 * The event id derives from the move's idempotency key, so the event and the
 * record it rides with are findable by one id.
 */
function placementChanged(viewId: string, decided: BoardMoveResult, workspaceId: WorkspaceId): OutboxAppendInput {
  return Object.freeze({
    event: Object.freeze({
      type: 'board.placement.changed' as const,
      payload: Object.freeze({
        viewId,
        operationId: decided.operationId,
        command: decided.command,
        taskId: decided.taskId,
        fromZone: projectTaskZone(decided.fromState),
        toZone: decided.zone,
        order: decided.order,
      }),
    }),
    workspaceId,
    correlationId: `board:${viewId}`,
    eventId: `board.placement:${decided.operationId}`,
  })
}

/** Whether a failure is a graph call that ran out of time (see the service's `timed`). */
function isTimeout(error: unknown): boolean {
  return isMyWorkError(error) && (error.details as { timedOut?: unknown } | undefined)?.timedOut === true
}

/** Where the card lands among the other cards of its target zone. */
interface Slot {
  /** Neighbour above, or none at the front. */
  readonly lower?: BoardCard
  /** Neighbour below, or none at the end. */
  readonly upper?: BoardCard
  /** Index the moved card takes in the zone's new order. */
  readonly index: number
}

/**
 * The drop point among `others`, or `undefined` when the neighbours the UI
 * named are not adjacent any more (somebody moved them since).
 */
function slotOf(others: readonly BoardCard[], drop: Pick<ResolvedDrop, 'beforeTaskId' | 'afterTaskId'>): Slot | undefined {
  const indexOf = (taskId: string): number => others.findIndex(card => card.taskId === taskId)
  if (drop.beforeTaskId !== undefined) {
    const at = indexOf(drop.beforeTaskId)
    if (at < 0) return undefined
    if (drop.afterTaskId !== undefined && others[at - 1]?.taskId !== drop.afterTaskId) return undefined
    const lower = others[at - 1]
    const upper = others[at]
    return { ...(lower === undefined ? {} : { lower }), ...(upper === undefined ? {} : { upper }), index: at }
  }
  if (drop.afterTaskId !== undefined) {
    const at = indexOf(drop.afterTaskId)
    if (at < 0) return undefined
    const lower = others[at]
    const upper = others[at + 1]
    return { ...(lower === undefined ? {} : { lower }), ...(upper === undefined ? {} : { upper }), index: at + 1 }
  }
  const lower = others[others.length - 1]
  return { ...(lower === undefined ? {} : { lower }), index: others.length }
}

/**
 * What a batch remembers about the zones its own moves changed (B-34).
 *
 * Every drop of a batch was built against one snapshot, so the second drop out
 * of a zone carries a revision the first drop just moved. A zone whose only
 * change since that snapshot is this batch's own moves is still the zone the
 * person saw, and its revision is rebased; one that somebody else touched in
 * between is not, and the drop is stale as usual.
 */
interface BatchZones {
  /** Zone → revision before the batch first changed it. */
  readonly origin: Map<BoardZone, number>
  /** Zone → revision after the batch last changed it. */
  readonly last: Map<BoardZone, number>
}

/**
 * Create the command service.
 * @param options - the board, the graph, the tables and the clock.
 */
export function createBoardCommandService(options: BoardCommandOptions): BoardCommandService {
  const viewId = options.viewId ?? 'default'
  const { board, clock } = options
  const graphTimeoutMs = options.graphTimeoutMs ?? BOARD_GRAPH_TIMEOUT_MS
  const commandTimeoutMs = options.commandTimeoutMs ?? BOARD_COMMAND_TIMEOUT_MS
  const retentionMs = options.retentionMs ?? BOARD_OPERATION_RETENTION_MS
  // A NaN or oversized budget would turn every deadline into "now" (or keep no
  // record past it), so the numbers are refused here, not discovered per move.
  for (const [name, value] of [['graphTimeoutMs', graphTimeoutMs], ['commandTimeoutMs', commandTimeoutMs]] as const) {
    if (!isTimerBudget(value)) {
      throw new TypeError(`dsh-mywork: ${name} must be a positive integer of at most ${String(BOARD_TIMER_MAX_MS)} ms, received ${String(value)}`)
    }
  }
  if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) {
    throw new TypeError(`dsh-mywork: retentionMs must be a positive integer, received ${String(retentionMs)}`)
  }
  const timers = options.timers ?? platformTimers
  const writer = options.writer ?? (() => true)
  /** Tail of the queue: every move starts after the previous one settled. */
  let queue: Promise<unknown> = Promise.resolve()
  /** When records were last pruned, per persistence. */
  let pruned: { readonly persistence: BoardPersistence; readonly at: number } | undefined

  const resolve = (): { readonly graph: TaskGraphPort; readonly persistence: BoardPersistence } | undefined => {
    try {
      const graph = options.resolveGraph()
      const persistence = options.persistence()
      return graph === undefined || persistence === undefined ? undefined : { graph, persistence }
    } catch {
      return undefined
    }
  }

  /**
   * One awaited call with a deadline: the shorter of `cap` and what is left of
   * the move's own `deadline` (a {@link BoardCommandTimers.now} reading). A `bd`
   * process that hangs — or a board read stuck behind one — would otherwise hold
   * the queue, and with it every later move, forever. An answer that arrives
   * after the deadline is a timeout too, whichever callback ran first. A call
   * that times out may still land; every caller of a *write* re-reads the task
   * before it decides what happened.
   * @param cap - budget of one graph call; a board read passes none and is
   *   bounded by the move's deadline and its own read budget.
   */
  const timed = <T>(work: Promise<T>, what: string, deadline: number, cap = graphTimeoutMs): Promise<T> => new Promise<T>((done, fail) => {
    const ms = Math.max(0, Math.min(cap, deadline - timers.now()))
    const expiry = Math.min(deadline, timers.now() + ms)
    const timeout = (): MyWorkError => new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the task graph did not answer ${what} within ${String(ms)} ms`, {
      details: { timedOut: true },
    })
    const timer = timers.setTimeout(() => {
      fail(timeout())
    }, ms)
    work.then(value => {
      timers.clearTimeout(timer)
      if (timers.now() > expiry) fail(timeout())
      else done(value)
    }, (error: unknown) => {
      timers.clearTimeout(timer)
      fail(error)
    })
  })

  /** The task's state now, or `undefined` when the graph cannot say. */
  const stateNow = async (graph: TaskGraphPort, taskId: string, deadline: number): Promise<TaskState | undefined> => {
    try {
      return (await timed(graph.get(taskId), `reading task "${taskId}"`, deadline)).state
    } catch {
      return undefined
    }
  }

  /** Drop records past the retention window, at most once an hour. */
  const prune = (persistence: BoardPersistence): void => {
    const now = clock.now()
    if (pruned !== undefined && pruned.persistence === persistence && now - pruned.at < 3_600_000) return
    pruned = { persistence, at: now }
    try {
      persistence.pruneOperations(now - retentionMs)
    } catch {
      // A failed prune only leaves old records; the next window retries.
    }
  }

  /** Whether a snapshot confirms the board: a move may be decided against it. */
  const current = (snapshot: BoardSnapshot): boolean =>
    snapshot.panelState !== 'degraded'
    && snapshot.panelState !== 'unavailable'
    && snapshot.panelState !== 'recovery'
    && snapshot.moves !== undefined

  /** Delete a record that can never finish; a failure only leaves it for the operator's queue. */
  const discard = (persistence: BoardPersistence, operationId: string, fingerprint: string): boolean => {
    try {
      return persistence.discardOperation(operationId, fingerprint)
    } catch {
      return false
    }
  }

  /** A refusal when this controller may not write the board now (another one leads). */
  const notWriter = (): Refused | undefined => {
    let leading: boolean
    try {
      leading = writer()
    } catch {
      leading = false
    }
    return leading
      ? undefined
      : refused('LEASE_LOST', 'this controller does not hold the MyWork lease, so another one owns the board; read it again')
  }

  /**
   * The rows that place `card` at `slot` in the target zone, and its order key.
   * The target zone's current order is written whole — the rows are few, and a
   * zone whose keys were only derived must not let a later newcomer slip between
   * them. A gap that cannot be split, or a key that has grown past
   * {@link BOARD_ORDER_KEY_MAX_LENGTH}, renumbers the zone.
   */
  const placeRows = (
    snapshot: BoardSnapshot,
    card: BoardCard,
    zone: BoardZone,
    exactState: TaskState,
    reason: string | undefined,
    slot: Slot,
    others: readonly BoardCard[],
  ): { readonly rows: BoardPlacementRow[]; readonly order: string } => {
    const columnRevision = snapshot.zones.find(entry => entry.zone === zone)?.columnRevision ?? 0
    const rowOf = (other: BoardCard, order: string): BoardPlacementRow => Object.freeze({
      taskId: other.taskId,
      zone: other.zone,
      exactState: other.exactState,
      order,
      ...(other.pinned === true ? { pinned: true } : {}),
      ...(other.moveReason === undefined ? {} : { reason: other.moveReason }),
      columnRevision,
      boardRevision: snapshot.boardRevision,
    })
    const ordered = (neighbour: BoardCard | undefined): OrderedCard | undefined =>
      neighbour === undefined ? undefined : { taskId: neighbour.taskId, order: neighbour.order }
    const insertion = resolveInsertion(ordered(slot.lower), ordered(slot.upper))
    const tooLong = (keys: readonly string[]): boolean => keys.some(key => key.length > BOARD_ORDER_KEY_MAX_LENGTH)
    let rows: BoardPlacementRow[]
    let order: string
    if (insertion.ok && !tooLong([insertion.order, ...others.map(other => other.order)])) {
      order = insertion.order
      rows = others.map(other => rowOf(other, other.order))
    } else {
      const keys = renumberKeys(others.length + 1)
      order = keys[slot.index] ?? ''
      rows = others.map((other, index) => rowOf(other, keys[index < slot.index ? index : index + 1] ?? ''))
    }
    rows.push(Object.freeze({
      taskId: card.taskId,
      zone,
      exactState,
      order,
      // A pin belongs to the card, not to where it was dropped.
      ...(card.pinned === true ? { pinned: true } : {}),
      ...(reason === undefined ? {} : { reason }),
      columnRevision,
      boardRevision: snapshot.boardRevision,
    }))
    return { rows, order }
  }

  /** Feed the zone changes of a finished move into a batch's rebase memory. */
  const noteColumns = (batch: BatchZones | undefined, columns: readonly BoardColumnChange[] | undefined): void => {
    if (batch === undefined || columns === undefined) return
    for (const [zone, before, after] of columns) {
      if (!batch.origin.has(zone)) batch.origin.set(zone, before)
      batch.last.set(zone, after)
    }
  }

  /**
   * Write the rows with the finished record, project, and answer. A rezone's
   * pending record (if any) is upgraded by the same transaction that saves the
   * place, so a retry can never find the rows without their record.
   */
  const finish = async (
    graph: TaskGraphPort,
    persistence: BoardPersistence,
    snapshot: BoardSnapshot,
    rows: readonly BoardPlacementRow[],
    decided: BoardMoveResult,
    digest: string,
    batch: BatchZones | undefined,
    deadline: number,
    known?: WorkspaceId,
  ): Promise<BoardMoveOutcome> => {
    const rezone = decided.command === 'board.rezone'
    // The event joins the moved task's workspace stream. A board of one
    // workspace names it on the snapshot; a mixed one is asked about this task.
    let workspaceId = known ?? snapshot.workspaceId
    if (workspaceId === undefined) {
      try {
        workspaceId = (await timed(graph.get(decided.taskId), `reading task "${decided.taskId}"`, deadline)).workspaceId
      } catch {
        return unsaved(decided)
      }
    }
    // A controller that lost the lease writes nothing more. A rezone that already
    // landed keeps its pending record, so the leader's retry finishes it.
    const stop = notWriter()
    if (stop !== undefined) {
      return rezone
        ? refused(stop.error.code, stop.error.message, { taskId: decided.taskId, stateChanged: true })
        : stop
    }
    try {
      persistence.writePlacements(
        viewId,
        rows,
        { fingerprint: digest, outcome: decided, at: clock.now() },
        placementChanged(viewId, decided, workspaceId),
      )
    } catch {
      // A rezone's state change already landed in the graph: the card shows in
      // its new zone, at the end of it. Its pending record stays, so a retry with
      // the same key finishes the placement — reason included — instead of
      // being refused as stale.
      return unsaved(decided)
    }
    // The move is done; the read after it only reports the new revisions. A read
    // that does not come back in time, or that could not confirm the board, leaves
    // the record with the revision the move was decided against, as a failed
    // update below does: a degraded picture's revisions are not this move's. A
    // batch then cannot rebase on this member's zones; its next drop out of them
    // is refused as stale and the client reads the board again — the
    // compare-and-set is never loosened to spare that read.
    let after: BoardSnapshot
    try {
      after = await timed(board.fresh(), 'reading the board after the move', deadline, Number.POSITIVE_INFINITY)
    } catch {
      return { ok: true, value: decided }
    }
    if (!current(after)) return { ok: true, value: decided }
    const columns: BoardColumnChange[] = []
    for (const zone of after.zones) {
      const before = snapshot.zones.find(entry => entry.zone === zone.zone)?.columnRevision
      if (before !== undefined && before !== zone.columnRevision) columns.push([zone.zone, before, zone.columnRevision])
    }
    noteColumns(batch, columns)
    const outcome: BoardMoveResult = Object.freeze({ ...decided, boardRevision: after.boardRevision })
    try {
      persistence.updateOperation(outcome, columns)
    } catch {
      // The record stands with the revision the move was decided against; a
      // replay then reports that one. The move itself is done.
    }
    return { ok: true, value: outcome }
  }

  /**
   * Finish a rezone a previous attempt started: its record is pending. Answers
   * `undefined` when the state change never landed, so the move runs again
   * from the top, as if new.
   */
  const recover = async (
    graph: TaskGraphPort,
    persistence: BoardPersistence,
    snapshot: BoardSnapshot,
    neighbours: Pick<DropIntent, 'beforeTaskId' | 'afterTaskId'>,
    pending: BoardPendingMove,
    digest: string,
    batch: BatchZones | undefined,
    deadline: number,
  ): Promise<BoardMoveOutcome | undefined> => {
    const state = await stateNow(graph, pending.taskId, deadline)
    if (state === undefined) {
      // The earlier attempt may have moved the task: unknown, never "not moved".
      return refused('ADAPTER_UNAVAILABLE', `task "${pending.taskId}" could not be read to finish its move`, { taskId: pending.taskId, stateUnknown: true })
    }
    if (state === pending.fromState) return undefined
    if (state !== pending.toState) {
      // Another writer moved the task on: this move can never finish, and its
      // record would only wait forever for a retry that is always stale.
      discard(persistence, pending.operationId, digest)
      return refused('STALE_COLUMN_REVISION', `task "${pending.taskId}" is "${state}" now, so its unfinished move to "${pending.toState}" no longer applies`, {
        taskId: pending.taskId,
        state,
      })
    }
    // The state change landed; only the place is missing. The neighbours the
    // request named are used when they are still adjacent, the end otherwise.
    const target = snapshot.zones.find(zone => zone.zone === pending.zone)
    const card = target?.cards.find(candidate => candidate.taskId === pending.taskId)
    if (card === undefined) {
      return refused('STALE_COLUMN_REVISION', `task "${pending.taskId}" is not in zone "${pending.zone}" on the board`, { taskId: pending.taskId })
    }
    const others = (target?.cards ?? []).filter(other => other.taskId !== pending.taskId)
    const slot = slotOf(others, {
      ...(neighbours.beforeTaskId === undefined ? {} : { beforeTaskId: neighbours.beforeTaskId }),
      ...(neighbours.afterTaskId === undefined ? {} : { afterTaskId: neighbours.afterTaskId }),
    }) ?? slotOf(others, {})
    if (slot === undefined) return undefined
    const { rows, order } = placeRows(snapshot, card, pending.zone, pending.toState, pending.reason, slot, others)
    const decided: BoardMoveResult = Object.freeze({
      operationId: pending.operationId,
      command: 'board.rezone',
      taskId: pending.taskId,
      fromState: pending.fromState,
      toState: pending.toState,
      zone: pending.zone,
      order,
      boardRevision: snapshot.boardRevision,
      replayed: false,
    })
    return finish(graph, persistence, snapshot, rows, decided, digest, batch, deadline)
  }

  const apply = async (requested: DropIntent, deadline: number, batch?: BatchZones): Promise<BoardMoveOutcome> => {
    let intent = requested
    const parts = resolve()
    if (parts === undefined) {
      return refused('ADAPTER_UNAVAILABLE', 'the board cannot accept moves: no task graph or no MyWork store is available')
    }
    const { graph, persistence } = parts
    const stop = notWriter()
    if (stop !== undefined) return stop
    if (intent.viewId !== viewId) {
      return refused('CONTRACT_MISMATCH', `the board has no view "${intent.viewId}"`, { viewId: intent.viewId })
    }
    prune(persistence)
    const digest = requestDigest(intent)
    let recorded: ReturnType<BoardPersistence['operation']>
    try {
      recorded = persistence.operation(intent.operationId)
    } catch {
      // The record could not be read (a locked store, say): whether this key was
      // used is unknown, so nothing is decided — the caller may retry it as is.
      return refused('ADAPTER_UNAVAILABLE', 'the board could not read its move records; retry the same move', { stateUnknown: true })
    }
    if (recorded !== undefined && recorded.fingerprint !== digest) {
      return refused('idempotency-key-reused', `operation "${intent.operationId}" was already used for a different move`)
    }
    if (recorded?.outcome !== undefined) {
      noteColumns(batch, recorded.columns)
      return { ok: true, value: Object.freeze({ ...recorded.outcome, replayed: true }) }
    }
    if (recorded !== undefined && recorded.pending === undefined) {
      return refused('ADAPTER_UNAVAILABLE', `operation "${intent.operationId}" has an unreadable record; resolve it before retrying`, { stateUnknown: true })
    }

    // From here on a pending record means an earlier attempt may already have
    // moved the task: a refusal before the graph is asked again says "unknown".
    const pendingBefore = recorded?.pending !== undefined
    const outOfTime = (message: string): BoardMoveOutcome => refused('ADAPTER_UNAVAILABLE', message, {
      ...(pendingBefore ? { stateUnknown: true } : { stateChanged: false }),
      timedOut: true,
    })
    let snapshot: BoardSnapshot
    try {
      snapshot = await timed(board.fresh(), 'reading the board', deadline, Number.POSITIVE_INFINITY)
    } catch {
      // Nothing was started by this request: a stuck read only delays the
      // decision, so the move is refused, and the queue moves on.
      return outOfTime('the board could not be read in time, so the move was not applied; retry it')
    }
    if (timers.now() >= deadline) return outOfTime('the move ran out of time before it could be decided; retry it')
    if (!current(snapshot)) {
      return refused('ADAPTER_UNAVAILABLE', 'the board is not current, so it accepts no move until it is', {
        panelState: snapshot.panelState,
      })
    }
    if (recorded?.pending !== undefined) {
      const recovered = await recover(graph, persistence, snapshot, intent, recorded.pending, digest, batch, deadline)
      if (recovered !== undefined) return recovered
    }
    if (batch !== undefined) {
      const current = snapshot.zones.find(zone => zone.zone === intent.fromZone)?.columnRevision
      if (
        current !== undefined
        && batch.origin.get(intent.fromZone) === intent.expectedColumnRevision
        && batch.last.get(intent.fromZone) === current
      ) {
        intent = { ...intent, expectedColumnRevision: current }
      }
    }
    const card = snapshot.zones.flatMap(zone => zone.cards).find(candidate => candidate.taskId === intent.taskId)
    if (card === undefined) {
      return refused('STALE_COLUMN_REVISION', `task "${intent.taskId}" is not on the board any more`, { taskId: intent.taskId })
    }
    const meta = defineOperationMeta({ operationId: intent.operationId, correlationId: `board:${viewId}` })
    const resolved = resolveDropIntent(card, intent, meta)
    if (!resolved.ok) return refused(resolved.error.code, resolved.error.message, resolved.error.details)
    const drop = resolved.value

    const target = snapshot.zones.find(zone => zone.zone === drop.zone)
    const others = (target?.cards ?? []).filter(other => other.taskId !== card.taskId)
    const slot = slotOf(others, drop)
    if (slot === undefined) {
      return refused('STALE_COLUMN_REVISION', `the cards around the drop point in zone "${drop.zone}" moved; read the board again`, {
        zone: drop.zone,
      })
    }

    const toState = drop.command === 'board.rezone' ? drop.toState : card.exactState
    let workspaceId: WorkspaceId | undefined
    if (drop.command === 'board.rezone') {
      // Read the task the graph holds now, run the pure machine over it, and
      // move it with the revision that was read: three guards, one per way the
      // board's picture can be older than the graph.
      let task
      try {
        task = await timed(graph.get(card.taskId), `reading task "${card.taskId}"`, deadline)
      } catch (error) {
        return refusalOf(error, `task "${card.taskId}" could not be read`)
      }
      workspaceId = task.workspaceId
      if (task.state !== drop.fromState) {
        return refused('STALE_COLUMN_REVISION', `task "${card.taskId}" is "${task.state}" now, not "${drop.fromState}"`, {
          taskId: card.taskId,
          state: task.state,
        })
      }
      const pure = transitionTask(task, { to: drop.toState, expectedRevision: task.revision, at: clock.now() }, meta)
      if (!pure.ok) return refused(pure.error.code, pure.error.message, pure.error.details)
      // Out of time before anything was written: refuse cleanly rather than start
      // a transition whose answer this move could no longer wait for.
      if (deadline - timers.now() <= 0) {
        return refused('ADAPTER_UNAVAILABLE', `task "${card.taskId}" was not moved: the move ran out of time before it started`, {
          taskId: card.taskId,
          stateChanged: false,
          timedOut: true,
        })
      }
      // The pending record lands before the graph is asked: whatever happens
      // after this line, a retry with the same key can tell what to finish.
      try {
        persistence.beginOperation(viewId, {
          fingerprint: digest,
          pending: Object.freeze({
            operationId: intent.operationId,
            taskId: card.taskId,
            fromState: drop.fromState,
            toState: drop.toState,
            zone: drop.zone,
            ...(drop.reason === undefined ? {} : { reason: drop.reason }),
          }),
          at: clock.now(),
        })
      } catch {
        return refused('ADAPTER_UNAVAILABLE', `task "${card.taskId}" was not moved: the board could not record the move first`, {
          taskId: card.taskId,
          stateChanged: false,
        })
      }
      const late = notWriter()
      if (late !== undefined) return late
      try {
        await timed(graph.transition({ id: card.taskId, to: drop.toState, meta, expectedRevision: task.revision }), `moving task "${card.taskId}"`, deadline)
      } catch (error) {
        // A transition can fail after it landed (the backend wrote, then its
        // read-back failed or timed out). Ask the graph instead of guessing.
        const landed = await stateNow(graph, card.taskId, deadline)
        if (landed !== drop.toState) {
          const failure = refusalOf(error, `task "${card.taskId}" could not be moved to "${drop.toState}"`)
          // A call that ran out of time may still be writing: the state read just
          // now proves nothing yet. Say "unknown", never "not moved"; the pending
          // record lets a retry with the same key finish or redo it.
          const unknown = landed === undefined || isTimeout(error)
          // The backend answered, and the task is not where this move sends it:
          // nothing is left to finish, so the record does not wait for a retry
          // that may never come (the next gesture carries a new key).
          if (!unknown) discard(persistence, intent.operationId, digest)
          return refused(failure.error.code, failure.error.message, {
            taskId: card.taskId,
            ...(unknown ? { stateUnknown: true } : { stateChanged: false }),
          })
        }
      }
    }

    const reason = drop.command === 'board.rezone' ? drop.reason : card.moveReason
    const { rows, order } = placeRows(snapshot, card, drop.zone, toState, reason, slot, others)
    const decided: BoardMoveResult = Object.freeze({
      operationId: intent.operationId,
      command: drop.command,
      taskId: card.taskId,
      fromState: card.exactState,
      toState,
      zone: drop.zone,
      order,
      boardRevision: snapshot.boardRevision,
      replayed: false,
    })
    return finish(graph, persistence, snapshot, rows, decided, digest, batch, deadline, workspaceId)
  }

  /**
   * Apply an operator's decision to an unfinished record. `finish` is the
   * retry the client never sent: the stored pending move, placed at the end of
   * its zone — the neighbours the drop named are not stored.
   */
  const settle = async (decision: BoardResolveDecision, deadline: number): Promise<BoardResolveOutcome> => {
    const parts = resolve()
    if (parts === undefined) {
      return refused('ADAPTER_UNAVAILABLE', 'the board cannot resolve records: no task graph or no MyWork store is available')
    }
    const { graph, persistence } = parts
    const stop = notWriter()
    if (stop !== undefined) return stop
    let recorded: ReturnType<BoardPersistence['operation']>
    try {
      recorded = persistence.operation(decision.operationId)
    } catch {
      return refused('ADAPTER_UNAVAILABLE', 'the board could not read its move records', { stateUnknown: true })
    }
    if (recorded?.outcome !== undefined) {
      return refused('TASK_CONFLICT', `operation "${decision.operationId}" is finished; there is nothing to resolve`)
    }
    if (decision.decision === 'discard') {
      return discard(persistence, decision.operationId, decision.fingerprint)
        ? { ok: true, value: Object.freeze({ operationId: decision.operationId, decision: 'discarded' as const }) }
        : refused('TASK_CONFLICT', `operation "${decision.operationId}" is not an unfinished record with that fingerprint, or its outbox event still reserves the key`)
    }
    const pending = recorded?.pending
    if (pending === undefined || recorded?.fingerprint !== decision.fingerprint) {
      return refused('TASK_CONFLICT', `operation "${decision.operationId}" is not a pending move with that fingerprint`)
    }
    let snapshot: BoardSnapshot
    try {
      snapshot = await timed(board.fresh(), 'reading the board', deadline, Number.POSITIVE_INFINITY)
    } catch {
      return refused('ADAPTER_UNAVAILABLE', 'the board could not be read in time; the record is unchanged', { stateUnknown: true, timedOut: true })
    }
    if (!current(snapshot)) {
      return refused('ADAPTER_UNAVAILABLE', 'the board is not current, so the record is unchanged', { panelState: snapshot.panelState })
    }
    const finished = await recover(graph, persistence, snapshot, {}, pending, recorded.fingerprint, undefined, deadline)
    if (finished === undefined) {
      return refused('STALE_COLUMN_REVISION', `task "${pending.taskId}" never left "${pending.fromState}", so there is no move to finish; discard the record`, {
        taskId: pending.taskId,
        stateChanged: false,
      })
    }
    return finished.ok
      ? { ok: true, value: Object.freeze({ operationId: decision.operationId, decision: 'finished' as const, move: finished.value }) }
      : finished
  }

  /** The answer to a move whose deadline passed before its turn: what is recorded, else "not applied". */
  const expiredMove = (intent: DropIntent, batch: BatchZones | undefined): BoardMoveOutcome => {
    let recorded: ReturnType<BoardPersistence['operation']>
    try {
      recorded = options.persistence()?.operation(intent.operationId)
    } catch {
      return refused('ADAPTER_UNAVAILABLE', 'the move was not applied: it waited too long behind other moves', { stateUnknown: true, timedOut: true })
    }
    // A retry of a move that already finished answers what it answered before,
    // even when this copy of it never got its turn.
    if (recorded !== undefined && recorded.fingerprint !== requestDigest(intent)) {
      return refused('idempotency-key-reused', `operation "${intent.operationId}" was already used for a different move`)
    }
    if (recorded?.outcome !== undefined) {
      noteColumns(batch, recorded.columns)
      return { ok: true, value: Object.freeze({ ...recorded.outcome, replayed: true }) }
    }
    return refused('ADAPTER_UNAVAILABLE', 'the move was not applied: it waited too long behind other moves', {
      ...(recorded === undefined ? { stateChanged: false } : { stateUnknown: true }),
      timedOut: true,
    })
  }

  /**
   * Run `work` in the queue under an absolute deadline that starts now, before
   * the wait behind earlier work. Work still waiting when the deadline passes is
   * answered by `expired()` and never starts later; work that began is bounded
   * by its own timed awaits and answers what really happened.
   */
  const enqueue = <T extends { readonly ok: boolean }>(
    work: (deadline: number) => Promise<T>,
    expired: () => T,
  ): Promise<T> => {
    const deadline = timers.now() + commandTimeoutMs
    let started = false
    let dropped = false
    // A typed failure is a refusal like any other; anything else is a defect and
    // propagates, so the route answers `500 internal` instead of blaming the graph.
    const next = queue.then((): Promise<T> | T => {
      // Its timer may not have run yet when the deadline passed: the clock decides.
      if (dropped || timers.now() >= deadline) return expired()
      started = true
      return work(deadline)
    }).catch((error: unknown) => {
      if (isMyWorkError(error)) return refused(error.code, 'the request could not be applied') as unknown as T
      throw error
    })
    queue = next.catch(() => undefined)
    return new Promise<T>((done, fail) => {
      const timer = timers.setTimeout(() => {
        if (started) return
        dropped = true
        done(expired())
      }, Math.max(0, deadline - timers.now()))
      next.then(value => {
        timers.clearTimeout(timer)
        done(value)
      }, (error: unknown) => {
        timers.clearTimeout(timer)
        fail(error)
      })
    })
  }

  const enqueueMove = (intent: DropIntent, batch?: BatchZones): Promise<BoardMoveOutcome> =>
    enqueue(deadline => apply(intent, deadline, batch), () => expiredMove(intent, batch))

  return Object.freeze({
    available: () => resolve() !== undefined,
    move: (intent: DropIntent) => enqueueMove(intent),
    async moveMany(intents: readonly DropIntent[]): Promise<readonly BoardMoveOutcome[]> {
      const outcomes: BoardMoveOutcome[] = []
      const batch: BatchZones = { origin: new Map(), last: new Map() }
      for (const intent of intents) outcomes.push(await enqueueMove(intent, batch))
      return Object.freeze(outcomes)
    },
    unresolved(page?: BoardUnresolvedPage): readonly BoardUnresolvedOperation[] {
      // The tables alone answer this; a missing graph does not hide what waits.
      // Tables that exist but cannot be read are a failure, never an empty queue.
      try {
        const persistence = options.persistence()
        return persistence === undefined ? Object.freeze([]) : persistence.unresolvedOperations(clock.now() - retentionMs, page)
      } catch (error) {
        throw new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the board could not read its unfinished move records', { cause: error })
      }
    },
    resolve: (decision: BoardResolveDecision): Promise<BoardResolveOutcome> =>
      enqueue(deadline => settle(decision, deadline), () => refused('ADAPTER_UNAVAILABLE', 'the decision was not applied: it waited too long behind moves', {
        stateChanged: false,
        timedOut: true,
      })),
  })
}
