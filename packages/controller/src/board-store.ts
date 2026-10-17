/**
 * Reads and writes of the board's tables (B-12, B-14), over one store's
 * transaction port.
 *
 * Structural on purpose, like the migration allocator: the controller imports
 * the storage package for types only, and anything with
 * `transaction(tx => …)` — the MyWork store, a test double — can back it. Every
 * method is one transaction, so a write of a zone's placements lands whole or
 * not at all.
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
import type { SqlExecutor, SqlRow } from '@dsh-mywork/storage'

/** A store the board can work inside; `MyWorkStore` satisfies it. */
export interface BoardStoreBackend {
  /**
   * Run one write transaction.
   * @param body - synchronous body; its return value is returned after the commit.
   */
  transaction<T>(body: (tx: SqlExecutor) => T): T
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

/** A move the board accepted, as recorded under its `operationId`. */
export interface BoardOperationRecord {
  /** Digest of the request the outcome answers; a different one is a reused key. */
  readonly fingerprint: string
  /** The outcome as first answered. */
  readonly outcome: BoardMoveResult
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
   * Save the projector's memo for the view.
   * @param viewId - the view.
   * @param epoch - the epoch the memo belongs to; a row under another epoch is left alone.
   * @param state - the memo.
   */
  saveProjection(viewId: string, epoch: string, state: BoardProjectionState): void
  /**
   * Every readable placement of the view, by task id.
   * @param viewId - the view.
   */
  placements(viewId: string): ReadonlyMap<TaskId, BoardStoredPlacement>
  /**
   * Write placement rows in one transaction, and optionally the outcome of the
   * move that wrote them.
   * @param viewId - the view.
   * @param rows - rows to upsert.
   */
  writePlacements(viewId: string, rows: readonly BoardPlacementRow[]): void
  /**
   * The recorded outcome of a move, if one was recorded.
   * @param operationId - the move's idempotency key.
   */
  operation(operationId: string): BoardOperationRecord | undefined
  /**
   * Record an accepted move. A second record under the same key is ignored, so
   * the first outcome stays the answer.
   * @param viewId - the view.
   * @param record - the digest and outcome.
   * @param at - clock reading of the record.
   */
  recordOperation(viewId: string, record: BoardOperationRecord, at: number): void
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

/** A recorded outcome read back, or `undefined` when it is unreadable. */
function outcomeOf(json: string | undefined): BoardMoveResult | undefined {
  if (json === undefined) return undefined
  try {
    const parsed = JSON.parse(json) as Partial<BoardMoveResult>
    if (typeof parsed.taskId !== 'string' || typeof parsed.operationId !== 'string') return undefined
    if (parsed.command !== 'board.reorder' && parsed.command !== 'board.rezone') return undefined
    return Object.freeze(parsed as BoardMoveResult)
  } catch {
    return undefined
  }
}

/**
 * Create the board's persistence over one store.
 * @param backend - the store (or anything with its transaction port).
 */
export function createBoardPersistence(backend: BoardStoreBackend): BoardPersistence {
  return Object.freeze({
    openView(viewId: string, mintEpoch: () => string): BoardViewRecord {
      return backend.transaction(tx => {
        const row = tx.get('SELECT epoch, state_json FROM board_revision WHERE view_id = ?', viewId)
        const epoch = row === undefined ? undefined : text(row, 'epoch')
        const json = row === undefined ? undefined : text(row, 'state_json')
        const state = memoOf(json)
        if (epoch !== undefined && epoch !== '' && (json === undefined || state !== undefined)) {
          return Object.freeze({ epoch, ...(state === undefined ? {} : { state }) })
        }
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

    saveProjection(viewId: string, epoch: string, state: BoardProjectionState): void {
      backend.transaction(tx => {
        tx.run(
          'UPDATE board_revision SET board_revision = ?, state_json = ? WHERE view_id = ? AND epoch = ?',
          state.boardRevision,
          JSON.stringify(state),
          viewId,
          epoch,
        )
        tx.run('UPDATE board_view SET board_revision = ? WHERE view_id = ?', state.boardRevision, viewId)
      })
    },

    placements(viewId: string): ReadonlyMap<TaskId, BoardStoredPlacement> {
      return backend.transaction(tx => {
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

    writePlacements(viewId: string, rows: readonly BoardPlacementRow[]): void {
      backend.transaction(tx => {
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

    operation(operationId: string): BoardOperationRecord | undefined {
      return backend.transaction(tx => {
        const row = tx.get('SELECT fingerprint, outcome_json FROM board_operation WHERE operation_id = ?', operationId)
        if (row === undefined) return undefined
        const fingerprint = text(row, 'fingerprint')
        const outcome = outcomeOf(text(row, 'outcome_json'))
        return fingerprint === undefined || outcome === undefined ? undefined : Object.freeze({ fingerprint, outcome })
      })
    },

    recordOperation(viewId: string, record: BoardOperationRecord, at: number): void {
      backend.transaction(tx => {
        tx.run(
          `INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(operation_id) DO NOTHING`,
          record.outcome.operationId,
          viewId,
          record.outcome.taskId,
          record.fingerprint,
          JSON.stringify(record.outcome),
          at,
        )
      })
    },
  })
}
