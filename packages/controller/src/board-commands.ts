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
} from '@dsh-mywork/contracts'
import {
  defineOperationMeta,
  isMyWorkError,
  renumberKeys,
  resolveDropIntent,
  resolveInsertion,
  transitionTask,
  type OrderedCard,
  type ResolvedDrop,
} from '@dsh-mywork/core'
import type { BoardPlacementRow, BoardPersistence } from './board-store.ts'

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
}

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
}

const ZONES = new Set<string>(BOARD_ZONES)
const STATES = new Set<string>(TASK_STATES)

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

/** A refusal outcome. */
function refused(
  code: BoardMoveRefusal['code'],
  message: string,
  details?: Readonly<Record<string, unknown>>,
): BoardMoveOutcome {
  return { ok: false, error: Object.freeze({ code, message, ...(details === undefined ? {} : { details }) }) }
}

/**
 * A thrown failure as a refusal. A typed domain error keeps its code, but not
 * its message or details: an adapter's message may quote a backend's output,
 * and a refusal is shown to the person who dragged the card.
 */
function refusalOf(error: unknown, message: string): BoardMoveOutcome {
  return refused(isMyWorkError(error) ? error.code : 'ADAPTER_UNAVAILABLE', message)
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
function slotOf(others: readonly BoardCard[], drop: ResolvedDrop): Slot | undefined {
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
  /** Tail of the queue: every move starts after the previous one settled. */
  let queue: Promise<unknown> = Promise.resolve()

  const resolve = (): { readonly graph: TaskGraphPort; readonly persistence: BoardPersistence } | undefined => {
    try {
      const graph = options.resolveGraph()
      const persistence = options.persistence()
      return graph === undefined || persistence === undefined ? undefined : { graph, persistence }
    } catch {
      return undefined
    }
  }

  const apply = async (requested: DropIntent, batch?: BatchZones): Promise<BoardMoveOutcome> => {
    let intent = requested
    const parts = resolve()
    if (parts === undefined) {
      return refused('ADAPTER_UNAVAILABLE', 'the board cannot accept moves: no task graph or no MyWork store is available')
    }
    const { graph, persistence } = parts
    if (intent.viewId !== viewId) {
      return refused('CONTRACT_MISMATCH', `the board has no view "${intent.viewId}"`, { viewId: intent.viewId })
    }
    const digest = requestDigest(intent)
    const recorded = persistence.operation(intent.operationId)
    if (recorded !== undefined) {
      return recorded.fingerprint === digest
        ? { ok: true, value: Object.freeze({ ...recorded.outcome, replayed: true }) }
        : refused('idempotency-key-reused', `operation "${intent.operationId}" was already used for a different move`)
    }

    const snapshot = await board.fresh()
    if (snapshot.panelState === 'degraded' || snapshot.panelState === 'unavailable' || snapshot.moves === undefined) {
      return refused('ADAPTER_UNAVAILABLE', 'the board is not current, so it accepts no move until it is', {
        panelState: snapshot.panelState,
      })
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
    if (drop.command === 'board.rezone') {
      // Read the task the graph holds now, run the pure machine over it, and
      // move it with the revision that was read: three guards, one per way the
      // board's picture can be older than the graph.
      let task
      try {
        task = await graph.get(card.taskId)
      } catch (error) {
        return refusalOf(error, `task "${card.taskId}" could not be read`)
      }
      if (task.state !== drop.fromState) {
        return refused('STALE_COLUMN_REVISION', `task "${card.taskId}" is "${task.state}" now, not "${drop.fromState}"`, {
          taskId: card.taskId,
          state: task.state,
        })
      }
      const pure = transitionTask(task, { to: drop.toState, expectedRevision: task.revision, at: clock.now() }, meta)
      if (!pure.ok) return refused(pure.error.code, pure.error.message, pure.error.details)
      try {
        await graph.transition({ id: card.taskId, to: drop.toState, meta, expectedRevision: task.revision })
      } catch (error) {
        return refusalOf(error, `task "${card.taskId}" could not be moved to "${drop.toState}"`)
      }
    }

    // Place the card. The target zone's current order is written whole on every
    // move — the rows are few, and a zone whose keys were only derived must not
    // let a later newcomer slip between them; a gap that cannot be split
    // renumbers the zone.
    const reason = drop.command === 'board.rezone' ? drop.reason : card.moveReason
    const columnRevision = target?.columnRevision ?? 0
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
    const ordered = (cards: readonly BoardCard[]): readonly OrderedCard[] => cards.map(other => ({ taskId: other.taskId, order: other.order }))
    const [lower] = ordered(slot.lower === undefined ? [] : [slot.lower])
    const [upper] = ordered(slot.upper === undefined ? [] : [slot.upper])
    const insertion = resolveInsertion(lower, upper)
    let rows: BoardPlacementRow[]
    let order: string
    if (insertion.ok) {
      order = insertion.order
      rows = others.map(other => rowOf(other, other.order))
    } else {
      const keys = renumberKeys(others.length + 1)
      order = keys[slot.index] ?? ''
      rows = others.map((other, index) => rowOf(other, keys[index < slot.index ? index : index + 1] ?? ''))
    }
    rows.push(Object.freeze({
      taskId: card.taskId,
      zone: drop.zone,
      exactState: toState,
      order,
      ...(reason === undefined ? {} : { reason }),
      columnRevision,
      boardRevision: snapshot.boardRevision,
    }))
    // The record of the move lands in the same transaction as its rows, so a move
    // whose place was saved is always answered from the record on a retry. Its
    // board revision is the one decided against until the projection below
    // tells the real one.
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
    try {
      persistence.writePlacements(viewId, rows, { fingerprint: digest, outcome: decided, at: clock.now() })
    } catch {
      // The state change (if any) already landed in the graph: the card shows in
      // its new zone, at the end of it, without its reason. The answer says so —
      // `stateChanged` — instead of reading as "nothing moved".
      return refused('ADAPTER_UNAVAILABLE', `task "${card.taskId}" changed state, but its place in zone "${drop.zone}" could not be saved`, {
        taskId: card.taskId,
        stateChanged: drop.command === 'board.rezone',
      })
    }

    const after = await board.fresh()
    if (batch !== undefined) {
      for (const zone of after.zones) {
        const before = snapshot.zones.find(entry => entry.zone === zone.zone)?.columnRevision
        if (before === undefined || before === zone.columnRevision) continue
        if (!batch.origin.has(zone.zone)) batch.origin.set(zone.zone, before)
        batch.last.set(zone.zone, zone.columnRevision)
      }
    }
    const outcome: BoardMoveResult = Object.freeze({ ...decided, boardRevision: after.boardRevision })
    try {
      persistence.updateOperation(outcome)
    } catch {
      // The record stands with the revision the move was decided against; a
      // replay then reports that one. The move itself is done.
    }
    return { ok: true, value: outcome }
  }

  const enqueue = (intent: DropIntent, batch?: BatchZones): Promise<BoardMoveOutcome> => {
    const next = queue.then(() => apply(intent, batch)).catch((error: unknown) => refusalOf(error, 'the move could not be applied'))
    queue = next
    return next
  }

  return Object.freeze({
    available: () => resolve() !== undefined,
    move: (intent: DropIntent) => enqueue(intent),
    async moveMany(intents: readonly DropIntent[]): Promise<readonly BoardMoveOutcome[]> {
      const outcomes: BoardMoveOutcome[] = []
      const batch: BatchZones = { origin: new Map(), last: new Map() }
      for (const intent of intents) outcomes.push(await enqueue(intent, batch))
      return Object.freeze(outcomes)
    },
  })
}
