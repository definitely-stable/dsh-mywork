/**
 * Reads and writes of the board's tables (B-12, B-14), over one store's
 * transaction port.
 *
 * Structural on purpose, like the migration allocator: the controller imports
 * the storage package for types only, and anything with `transaction(tx => …)`
 * and `read(reader => …)` — the MyWork store, a test double — can back it.
 *
 * Reads take no write lock (`store.read`, R-56): the board reads its placements
 * on every projection, and a projection must not queue behind — or time out
 * against — a claim saga holding the writer. Writes are one transaction each, so
 * a zone's placements land whole, together with the record of the move that
 * wrote them, or not at all.
 *
 * Rows are validated on the way out. A row this build cannot read (an unknown
 * zone or state, a memo that is not the projector's shape) is skipped or reset —
 * never repaired into a different fact — because the board is a projection and
 * the graph is still the authority for every task the row describes.
 * @module
 */

import {
  BOARD_ZONES,
  TASK_STATES,
  type BoardMoveResult,
  type BoardZone,
  type TaskId,
  type TaskState,
} from '@dsh-mywork/contracts'
import type { BoardProjectionState, BoardStoredPlacement, BoardZoneMemo } from '@dsh-mywork/core'
import type { OutboxAppendInput, OutboxWriter, SqlExecutor, SqlReader, SqlRow } from '@dsh-mywork/storage'

/**
 * A write transaction of the board's store: statements plus the outbox (§48),
 * so a move's rows and the event announcing them commit together or not at all.
 */
export interface BoardTransaction extends SqlExecutor {
  /** Outbox writes of this transaction. */
  readonly outbox: Pick<OutboxWriter, 'append'>
}

/** A store the board can work inside; `MyWorkStore` satisfies it. */
export interface BoardStoreBackend {
  /**
   * Run one write transaction.
   * @param body - synchronous body; its return value is returned after the commit.
   */
  transaction<T>(body: (tx: BoardTransaction) => T): T
  /**
   * Read without a transaction and without the write lock.
   * @param body - synchronous body over a read-only statement surface.
   */
  read<T>(body: (reader: SqlReader) => T): T
}

/** What a view's revision row holds. */
export interface BoardViewRecord {
  /** Epoch of the view's counters; a new one tells clients revisions restarted. */
  readonly epoch: string
  /** The projector's memo as last saved, when it could be read back. */
  readonly state?: BoardProjectionState
}

/** One placement row to write. */
export interface BoardPlacementRow extends BoardStoredPlacement {
  /** Task the row describes. */
  readonly taskId: TaskId
  /** Zone revision the row was written against. */
  readonly columnRevision: number
  /** Board revision the row was written against. */
  readonly boardRevision: number
}

/**
 * A rezone whose state change was started but whose place is not saved yet.
 *
 * Written **before** the graph is asked to move the task, so a crash, a thrown
 * placement write or a transition that answered with an error after it landed
 * leaves a record a retry can finish from: it carries everything the rows need
 * that the graph does not keep — above all the reason a `blocked` or
 * `cancelled` drop must have.
 */
export interface BoardPendingMove {
  /** Idempotency key of the move. */
  readonly operationId: string
  /** Task being moved. */
  readonly taskId: TaskId
  /** State the task was moved from. */
  readonly fromState: TaskState
  /** State the task is being moved to. */
  readonly toState: TaskState
  /** Zone the card lands in. */
  readonly zone: BoardZone
  /** Reason the drop carried, when it had one. */
  readonly reason?: string
}

/** A stored row as a reader saw it: enough to touch it only if it is still that row. */
export interface BoardStaleRow {
  /** Task the row describes. */
  readonly taskId: TaskId
  /** Zone the row held. */
  readonly zone: BoardZone
  /** State the row held. */
  readonly exactState: TaskState
  /** Order key the row held: a row rewritten since, even to the same zone and state, is a different row. */
  readonly order: string
}

/** One zone revision a move changed: `[zone, before, after]`. */
export type BoardColumnChange = readonly [zone: BoardZone, before: number, after: number]

/**
 * A move as recorded under its `operationId`: either finished (`outcome`) or
 * started and not finished (`pending`) — never both. An unreadable record
 * retains only its fingerprint and timestamp, so it still reserves its key.
 */
export interface BoardOperationRecord {
  /** Digest of the request the record answers; a different one is a reused key. */
  readonly fingerprint: string
  /** The outcome as first answered, once the move finished. */
  readonly outcome?: BoardMoveResult
  /** The started rezone, while it has not finished. */
  readonly pending?: BoardPendingMove
  /**
   * Zone revisions the finished move changed. A retried batch replays its
   * finished members from here so the members that failed the first time are
   * judged against the zones as the batch itself left them.
   */
  readonly columns?: readonly BoardColumnChange[]
  /** Clock reading of the record. */
  readonly at: number
}

/** A move record retention keeps because it is not finished. */
export interface BoardUnresolvedOperation {
  /** Idempotency key of the move. */
  readonly operationId: string
  /** View the move acted on. */
  readonly viewId: string
  /** Task the move named. */
  readonly taskId: TaskId
  /** Digest of the request the record answers; a decision about the record names it. */
  readonly fingerprint: string
  /** Clock reading of the record. */
  readonly at: number
  /**
   * `pending` — a started rezone, finished by a retry of the same move or by an
   * operator's decision; `unreadable` — a row this build cannot read, left for
   * an operator.
   */
  readonly status: 'pending' | 'unreadable'
  /** The started rezone, when the record is pending. */
  readonly pending?: BoardPendingMove
}

/** One page of {@link BoardPersistence.unresolvedOperations}. */
export interface BoardUnresolvedPage {
  /** Most records to list; default 100. */
  readonly limit?: number
  /** List only records after this one in `(at, operationId)` order — the last record of the previous page. */
  readonly after?: Pick<BoardUnresolvedOperation, 'at' | 'operationId'>
}

/** The board's persistence port. */
export interface BoardPersistence {
  /**
   * The view's revision row, created under `mintEpoch()` when absent. A memo that
   * cannot be read back is replaced by a fresh epoch, so restarted counters can
   * never repeat a cursor a client already holds.
   * @param viewId - the view.
   * @param mintEpoch - a new epoch, for a view seen for the first time.
   */
  openView(viewId: string, mintEpoch: () => string): BoardViewRecord
  /**
   * Read the view's revision row without creating or repairing anything (T11).
   * A follower uses this instead of {@link openView}: a follower must never
   * reset a memo it cannot read, because the leader owns that decision.
   * @param viewId - the view.
   * @returns the row, or `undefined` when the view does not exist or is unreadable.
   */
  readView?(viewId: string): BoardViewRecord | undefined
  /**
   * Save the projector's memo for the view.
   * @param viewId - the view.
   * @param epoch - the epoch the memo belongs to; a row under another epoch is left alone.
   * @param state - the memo.
   * @returns whether this write advanced the epoch's memo; `false` means another
   *   writer's newer revision or another epoch won.
   */
  saveProjection(viewId: string, epoch: string, state: BoardProjectionState): boolean
  /**
   * Every readable placement of the view, by task id.
   * @param viewId - the view.
   */
  placements(viewId: string): ReadonlyMap<TaskId, BoardStoredPlacement>
  /**
   * Write placement rows in one transaction, together with the record of the
   * move that wrote them when one is given: a move whose rows landed is always
   * replayable, and a record never names rows that did not land.
   *
   * The event, when given, joins the outbox in the same transaction — and only
   * when this write is the one that finished the record, so a move is announced
   * once however many times its rows are written.
   * @param viewId - the view.
   * @param rows - rows to upsert.
   * @param record - the accepted move, if the write is one.
   * @param event - the event announcing the move; ignored without a record.
   */
  writePlacements(viewId: string, rows: readonly BoardPlacementRow[], record?: BoardOperationRecord, event?: OutboxAppendInput): void
  /**
   * Record a started rezone before the graph is asked to move the task. An
   * existing record under the key — pending or finished — is left as it is.
   * @param viewId - the view.
   * @param record - the pending record.
   */
  beginOperation(viewId: string, record: BoardOperationRecord & { readonly pending: BoardPendingMove }): void
  /**
   * Replace a recorded outcome (the board revision and the zone revisions are
   * known only after the write is projected). A missing record is left missing.
   * @param outcome - the outcome, keyed by its `operationId`.
   * @param columns - the zone revisions the move changed.
   */
  updateOperation(outcome: BoardMoveResult, columns?: readonly BoardColumnChange[]): void
  /**
   * The record of a move, if one was recorded. An unreadable one has neither
   * outcome nor pending; it must be explicitly discarded before its key is reused.
   * @param operationId - the move's idempotency key.
   */
  operation(operationId: string): BoardOperationRecord | undefined
  /**
   * Delete **finished** move records older than `before` once their outbox event
   * is gone too: its deterministic id must not suppress a later move's event.
   *
   * A pending record is never deleted here, however old: it is the only place
   * the reason of a started rezone lives, and without it a retry of a move
   * whose state change already landed is refused as stale. A row this build
   * cannot read is kept too — deleting it would decide what it was. Both stay
   * for {@link unresolvedOperations} to report.
   * @param before - clock reading; strictly older finished records go.
   * @returns how many records were deleted.
   */
  pruneOperations(before: number): number
  /** Count finished move records that {@link pruneOperations} would remove. */
  countPrunableOperations(before: number): number
  /**
   * Records retention keeps because they are not finished: started rezones
   * still pending, and rows this build cannot read. Oldest first, a page at a
   * time. A pending one is finished by a retry of the same move; anything else
   * waits for an operator's decision.
   * @param before - clock reading; only records strictly older are listed.
   * @param page - page size and the record to continue after.
   */
  unresolvedOperations(before: number, page?: BoardUnresolvedPage): readonly BoardUnresolvedOperation[]
  /**
   * Delete one record that is **not** finished — a pending move, or a row this
   * build cannot read — when it still answers `fingerprint`. A finished record
   * is never deleted here: it is a retry's answer until retention takes it.
   * A record whose outbox event remains also stays, so the event id cannot be reused.
   * @param operationId - the move's idempotency key.
   * @param fingerprint - the digest the record must still carry.
   * @returns whether a record was deleted.
   */
  discardOperation(operationId: string, fingerprint: string): boolean
  /**
   * Delete placement rows that no longer describe a card: its task left the
   * graph, or it now renders in another zone. Such a row is already ignored by
   * the projection; deleting it keeps an old order or reason from coming back
   * when the task returns to that zone by another path.
   *
   * Conditional on the row being the one the caller saw: a projection reads the
   * rows and the graph at different moments, and a move can write a fresh row
   * for the same task in between — that row must survive the tidy.
   * @param viewId - the view.
   * @param rows - the stale rows, as read.
   */
  forgetPlacements(viewId: string, rows: readonly BoardStaleRow[]): void
  /**
   * Clear the stored reason of rows whose task changed state inside the same
   * zone: the order stays the person's, but a reason given for the old state
   * must not be shown for the new one. Conditional like {@link forgetPlacements}.
   * @param viewId - the view.
   * @param rows - the rows, as read.
   */
  clearReasons(viewId: string, rows: readonly BoardStaleRow[]): void
}

const ZONES = new Set<string>(BOARD_ZONES)
const STATES = new Set<string>(TASK_STATES)

/** A text column, or `undefined`. */
function text(row: SqlRow, column: string): string | undefined {
  const value = row[column]
  return typeof value === 'string' ? value : undefined
}

/** The memo read back, or `undefined` when it is not the projector's shape. */
function memoOf(json: string | undefined): BoardProjectionState | undefined {
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const candidate = parsed as { boardRevision?: unknown; envelopeFingerprint?: unknown; zones?: unknown }
  if (!Number.isSafeInteger(candidate.boardRevision) || (candidate.boardRevision as number) < 1) return undefined
  if (typeof candidate.envelopeFingerprint !== 'string') return undefined
  if (candidate.zones === null || typeof candidate.zones !== 'object') return undefined
  const zones: Partial<Record<BoardZone, BoardZoneMemo>> = {}
  for (const [zone, memo] of Object.entries(candidate.zones as Record<string, unknown>)) {
    if (!ZONES.has(zone) || memo === null || typeof memo !== 'object') return undefined
    const { fingerprint, columnRevision } = memo as { fingerprint?: unknown; columnRevision?: unknown }
    if (typeof fingerprint !== 'string' || !Number.isSafeInteger(columnRevision) || (columnRevision as number) < 1) return undefined
    zones[zone as BoardZone] = Object.freeze({ fingerprint, columnRevision: columnRevision as number })
  }
  return Object.freeze({
    boardRevision: candidate.boardRevision as number,
    envelopeFingerprint: candidate.envelopeFingerprint,
    zones: Object.freeze(zones),
  })
}

/**
 * SQL predicate of a record that is finished and readable: valid JSON, no
 * pending move, and a move outcome's identifying fields — the shape
 * {@link recordOf} reads as an outcome. `CASE` guards `json_extract`, which
 * fails on malformed JSON instead of answering false, and `IS 1` keeps the
 * answer two-valued: a missing field yields NULL, and a NULL predicate would
 * leave a row neither pruned nor listed as unresolved.
 */
const FINISHED_RECORD = `((CASE WHEN json_valid(outcome_json) AND json_type(outcome_json) = 'object' THEN
  json_type(outcome_json, '$.pending') IS NULL
  AND json_extract(outcome_json, '$.command') IN ('board.reorder', 'board.rezone')
  AND json_type(outcome_json, '$.operationId') = 'text'
  AND json_type(outcome_json, '$.taskId') = 'text'
ELSE 0 END) IS 1)`

/**
 * SQL predicate of a readable pending record: what a finished outcome may
 * replace. A row with malformed JSON is neither, and is never touched by JSON
 * functions that would fail on it.
 * @param column - the qualified outcome column.
 */
function pendingRecord(column: string): string {
  return `((CASE WHEN json_valid(${column}) THEN json_type(${column}, '$.pending') = 'object' ELSE 0 END) IS 1)`
}

/** The stored JSON of a record: a finished outcome (with its zone changes) or a pending move. */
function recordJson(record: BoardOperationRecord): string {
  if (record.outcome !== undefined) {
    return JSON.stringify(record.columns === undefined ? record.outcome : { ...record.outcome, columns: record.columns })
  }
  return JSON.stringify({ pending: record.pending })
}

/**
 * Insert a move record. A pending record never replaces anything; a finished
 * one replaces only the **pending** record of the same request — so the first
 * finished outcome stays the answer, and a pending record is upgraded by the
 * write that finishes its move.
 */
/** Insert a record, or finish a pending one under the same fingerprint; answers the rows changed. */
function insertOperation(tx: SqlExecutor, viewId: string, record: BoardOperationRecord): number {
  const operationId = record.outcome?.operationId ?? record.pending?.operationId
  const taskId = record.outcome?.taskId ?? record.pending?.taskId
  if (operationId === undefined || taskId === undefined) throw new TypeError('dsh-mywork: a board operation record needs an outcome or a pending move')
  return tx.run(
    record.outcome === undefined
      ? `INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(operation_id) DO NOTHING`
      : `INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(operation_id) DO UPDATE SET outcome_json = excluded.outcome_json, recorded_at = excluded.recorded_at
         WHERE board_operation.fingerprint = excluded.fingerprint
           AND ${pendingRecord('board_operation.outcome_json')}`,
    operationId,
    viewId,
    taskId,
    record.fingerprint,
    recordJson(record),
    record.at,
  )
}

/** The readable parts of a stored record, or `undefined` when it is not this build's shape. */
function recordOf(json: string | undefined): Pick<BoardOperationRecord, 'outcome' | 'pending' | 'columns'> | undefined {
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const raw = parsed as Record<string, unknown>
  if (raw.pending !== undefined) {
    const pending = raw.pending as Partial<BoardPendingMove> | null
    if (pending === null || typeof pending !== 'object') return undefined
    if (typeof pending.operationId !== 'string' || typeof pending.taskId !== 'string') return undefined
    if (!STATES.has(String(pending.fromState)) || !STATES.has(String(pending.toState)) || !ZONES.has(String(pending.zone))) return undefined
    return Object.freeze({
      pending: Object.freeze({
        operationId: pending.operationId,
        taskId: pending.taskId,
        fromState: pending.fromState as TaskState,
        toState: pending.toState as TaskState,
        zone: pending.zone as BoardZone,
        ...(typeof pending.reason === 'string' && pending.reason !== '' ? { reason: pending.reason } : {}),
      }),
    })
  }
  if (typeof raw.taskId !== 'string' || typeof raw.operationId !== 'string') return undefined
  if (raw.command !== 'board.reorder' && raw.command !== 'board.rezone') return undefined
  const { columns, ...outcome } = raw
  const changes = Array.isArray(columns)
    ? columns.filter((entry): entry is BoardColumnChange => Array.isArray(entry)
      && entry.length === 3
      && ZONES.has(String(entry[0]))
      && Number.isSafeInteger(entry[1])
      && Number.isSafeInteger(entry[2]))
    : undefined
  return Object.freeze({
    outcome: Object.freeze(outcome as unknown as BoardMoveResult),
    ...(changes === undefined ? {} : { columns: Object.freeze(changes) }),
  })
}

/**
 * Create the board's persistence over one store.
 * @param backend - the store (or anything with its transaction port).
 */
export function createBoardPersistence(backend: BoardStoreBackend): BoardPersistence {
  const readViewRecord = (reader: SqlReader, viewId: string): BoardViewRecord | undefined => {
    const row = reader.get('SELECT epoch, state_json FROM board_revision WHERE view_id = ?', viewId)
    const epoch = row === undefined ? undefined : text(row, 'epoch')
    const json = row === undefined ? undefined : text(row, 'state_json')
    const state = memoOf(json)
    return epoch !== undefined && epoch !== '' && (json === undefined || state !== undefined)
      ? Object.freeze({ epoch, ...(state === undefined ? {} : { state }) })
      : undefined
  }
  return Object.freeze({
    openView(viewId: string, mintEpoch: () => string): BoardViewRecord {
      // The common case — a view seen before — reads without the write lock.
      const known = backend.read(reader => readViewRecord(reader, viewId))
      if (known !== undefined) return known
      return backend.transaction(tx => {
        // Re-read under the lock: another writer may have minted it meanwhile.
        const raced = readViewRecord(tx, viewId)
        if (raced !== undefined) return raced
        // First sight of the view, or a memo this build cannot read: new counters
        // under a new epoch, never old counters that could repeat a cursor.
        const minted = mintEpoch()
        tx.run(
          `INSERT INTO board_revision (view_id, epoch, board_revision, state_json) VALUES (?, ?, 0, NULL)
           ON CONFLICT(view_id) DO UPDATE SET epoch = excluded.epoch, board_revision = 0, state_json = NULL`,
          viewId,
          minted,
        )
        tx.run(
          `INSERT INTO board_view (view_id, workspace_id, name, mode, zones_json, include_closed, board_revision)
           VALUES (?, NULL, ?, 'board', ?, 1, 0) ON CONFLICT(view_id) DO NOTHING`,
          viewId,
          viewId,
          JSON.stringify(BOARD_ZONES),
        )
        return Object.freeze({ epoch: minted })
      })
    },

    readView(viewId: string): BoardViewRecord | undefined {
      return backend.read(reader => readViewRecord(reader, viewId))
    },

    saveProjection(viewId: string, epoch: string, state: BoardProjectionState): boolean {
      return backend.transaction(tx => {
        const changed = tx.run(
          `UPDATE board_revision SET board_revision = ?, state_json = ?
            WHERE view_id = ? AND epoch = ? AND board_revision <= ?`,
          state.boardRevision,
          JSON.stringify(state),
          viewId,
          epoch,
          state.boardRevision,
        )
        // `board_revision` is the epoch-scoped memo; `board_view` is the view's
        // public counter. A stale epoch matches no memo row, so it must not move
        // the public counter either (T11): the two would otherwise disagree and
        // an older reader could overwrite a newer view revision. The monotonic
        // predicate refuses a lower same-epoch revision as well.
        if (changed === 0) return false
        tx.run('UPDATE board_view SET board_revision = ? WHERE view_id = ?', state.boardRevision, viewId)
        return true
      })
    },

    placements(viewId: string): ReadonlyMap<TaskId, BoardStoredPlacement> {
      return backend.read(tx => {
        const found = new Map<TaskId, BoardStoredPlacement>()
        for (const row of tx.all(
          'SELECT task_id, zone, exact_state, order_key, pinned, reason FROM board_placement WHERE view_id = ?',
          viewId,
        )) {
          const taskId = text(row, 'task_id')
          const zone = text(row, 'zone')
          const exactState = text(row, 'exact_state')
          const order = text(row, 'order_key')
          if (taskId === undefined || zone === undefined || exactState === undefined || order === undefined) continue
          if (!ZONES.has(zone) || !STATES.has(exactState)) continue
          const reason = text(row, 'reason')
          found.set(taskId, Object.freeze({
            zone: zone as BoardZone,
            exactState: exactState as TaskState,
            order,
            ...(Number(row.pinned) === 1 ? { pinned: true } : {}),
            ...(reason === undefined || reason === '' ? {} : { reason }),
          }))
        }
        return found
      })
    },

    writePlacements(viewId: string, rows: readonly BoardPlacementRow[], record?: BoardOperationRecord, event?: OutboxAppendInput): void {
      backend.transaction(tx => {
        if (record !== undefined) {
          if (insertOperation(tx, viewId, record) === 0) return
          if (event !== undefined) tx.outbox.append(event)
        }
        for (const row of rows) {
          tx.run(
            `INSERT INTO board_placement
               (view_id, task_id, zone, exact_state, order_key, pinned, reason, attention_json, column_revision, board_revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
             ON CONFLICT(view_id, task_id) DO UPDATE SET
               zone = excluded.zone, exact_state = excluded.exact_state, order_key = excluded.order_key,
               pinned = excluded.pinned, reason = excluded.reason,
               column_revision = excluded.column_revision, board_revision = excluded.board_revision`,
            viewId,
            row.taskId,
            row.zone,
            row.exactState,
            row.order,
            row.pinned === true ? 1 : 0,
            row.reason ?? null,
            row.columnRevision,
            row.boardRevision,
          )
        }
      })
    },

    beginOperation(viewId: string, record: BoardOperationRecord & { readonly pending: BoardPendingMove }): void {
      backend.transaction(tx => {
        insertOperation(tx, viewId, { fingerprint: record.fingerprint, pending: record.pending, at: record.at })
      })
    },

    operation(operationId: string): BoardOperationRecord | undefined {
      return backend.read(reader => {
        const row = reader.get('SELECT fingerprint, outcome_json, recorded_at FROM board_operation WHERE operation_id = ?', operationId)
        if (row === undefined) return undefined
        const fingerprint = text(row, 'fingerprint')
        const parts = recordOf(text(row, 'outcome_json'))
        return fingerprint === undefined
          ? undefined
          : Object.freeze({ fingerprint, ...parts, at: Number(row.recorded_at) })
      })
    },

    updateOperation(outcome: BoardMoveResult, columns?: readonly BoardColumnChange[]): void {
      backend.transaction(tx => {
        tx.run(
          // Only a finished record is updated; a pending one is finished by the
          // placement write, never by this.
          `UPDATE board_operation SET outcome_json = ?
           WHERE operation_id = ? AND ${FINISHED_RECORD}`,
          JSON.stringify(columns === undefined ? outcome : { ...outcome, columns }),
          outcome.operationId,
        )
      })
    },

    pruneOperations(before: number): number {
      return backend.transaction(tx => tx.run(
        `DELETE FROM board_operation WHERE recorded_at < ? AND ${FINISHED_RECORD}
         AND NOT EXISTS (SELECT 1 FROM outbox WHERE event_id = 'board.placement:' || board_operation.operation_id)`,
        before,
      ))
    },

    countPrunableOperations(before: number): number {
      return backend.read(reader => {
        const row = reader.get(
          `SELECT COUNT(*) AS count FROM board_operation WHERE recorded_at < ? AND ${FINISHED_RECORD}
           AND NOT EXISTS (SELECT 1 FROM outbox WHERE event_id = 'board.placement:' || board_operation.operation_id)`,
          before,
        )
        return Number(row?.count ?? 0)
      })
    },

    unresolvedOperations(before: number, page: BoardUnresolvedPage = {}): readonly BoardUnresolvedOperation[] {
      const limit = Math.max(1, Math.floor(page.limit ?? 100))
      const after = page.after
      return backend.read(reader => Object.freeze(reader.all(
        `SELECT operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at FROM board_operation
         WHERE recorded_at < ? AND NOT ${FINISHED_RECORD}
           AND (? IS NULL OR recorded_at > ? OR (recorded_at = ? AND operation_id > ?))
         ORDER BY recorded_at, operation_id LIMIT ?`,
        before,
        after?.at ?? null,
        after?.at ?? null,
        after?.at ?? null,
        after?.operationId ?? null,
        limit,
      ).map(row => {
        const pending = recordOf(text(row, 'outcome_json'))?.pending
        return Object.freeze({
          operationId: text(row, 'operation_id') ?? '',
          viewId: text(row, 'view_id') ?? '',
          taskId: text(row, 'task_id') ?? '',
          fingerprint: text(row, 'fingerprint') ?? '',
          at: Number(row.recorded_at),
          status: pending === undefined ? 'unreadable' as const : 'pending' as const,
          ...(pending === undefined ? {} : { pending }),
        })
      })))
    },

    discardOperation(operationId: string, fingerprint: string): boolean {
      return backend.transaction(tx => tx.run(
        `DELETE FROM board_operation WHERE operation_id = ? AND fingerprint = ? AND NOT ${FINISHED_RECORD}
         AND NOT EXISTS (SELECT 1 FROM outbox WHERE event_id = 'board.placement:' || board_operation.operation_id)`,
        operationId,
        fingerprint,
      )) > 0
    },

    forgetPlacements(viewId: string, rows: readonly BoardStaleRow[]): void {
      if (rows.length === 0) return
      backend.transaction(tx => {
        for (const row of rows) {
          tx.run(
            'DELETE FROM board_placement WHERE view_id = ? AND task_id = ? AND zone = ? AND exact_state = ? AND order_key = ?',
            viewId,
            row.taskId,
            row.zone,
            row.exactState,
            row.order,
          )
        }
      })
    },

    clearReasons(viewId: string, rows: readonly BoardStaleRow[]): void {
      if (rows.length === 0) return
      backend.transaction(tx => {
        for (const row of rows) {
          tx.run(
            'UPDATE board_placement SET reason = NULL WHERE view_id = ? AND task_id = ? AND zone = ? AND exact_state = ? AND order_key = ?',
            viewId,
            row.taskId,
            row.zone,
            row.exactState,
            row.order,
          )
        }
      })
    },
  })
}
