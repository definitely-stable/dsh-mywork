/**
 * The board's own tables (B-12): where MyWork keeps what the Task Graph does not
 * — the order a person gave the cards, the reason of a move, the revisions the
 * board last issued, and the outcome of every move it accepted.
 *
 * None of it is an authority over a task. A placement says where a card sits
 * inside the zone its state renders in; the state itself stays the graph's, and
 * a row whose zone no longer matches the task is ignored by the projection
 * rather than believed. Losing these tables loses the hand-made order and
 * restarts the counters under a new epoch — no work.
 *
 * Four tables, one job each:
 *
 * - `board_view` — the saved view definition (one `default` row today).
 * - `board_placement` — one row per `(view_id, task_id)`: zone, the state the
 *   row was written for, order key, pin, the move's reason. Keys are the
 *   contract's **zone**, not a UI lane: under D02 = C the lane is derived by the
 *   presentation and never stored, so no `zone → lane` migration exists or is
 *   needed (had D02 been B, this table would hold `lane` and its migration would
 *   re-key with `renumberKeys` and reset every `column_revision`).
 * - `board_revision` — one row per view: the epoch of its counters, the board
 *   revision, and the projector's memo, so a restart that projects the same
 *   content keeps the same revisions and cursor (the in-memory counters of the
 *   first slice reset on every restart).
 * - `board_operation` — one row per accepted move, keyed by its `operationId`,
 *   so a retried request is answered with the first outcome (B-14). It is not
 *   `inbox_dedup`: that ledger is keyed by consumer and event and stores no
 *   outcome, and "the same answer twice" needs the answer.
 *
 * The version is **handed out by the allocator** (F-63, §15.3): this module
 * exports a factory, and the composition root asks for the number under
 * {@link BOARD_PROJECTION_ALLOCATION_KEY}.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the board tables. */
export const BOARD_PROJECTION_SCHEMA_NAME = 'board-projection'

/** Key the composition root requests the version under (F-63). */
export const BOARD_PROJECTION_ALLOCATION_KEY = 'board-projection'

/** The four tables, for tests and diagnostics. */
export const BOARD_TABLES: readonly string[] = Object.freeze([
  'board_view',
  'board_placement',
  'board_revision',
  'board_operation',
])

/**
 * The board DDL.
 *
 * `exact_state <> ''` is the one invariant SQL can hold; a unique order inside a
 * zone cannot be expressed here and is held by `assertSinglePlacement` and the
 * total `(order, taskId)` sort when the rows are read.
 */
const BOARD_DDL = `
CREATE TABLE board_view (
  view_id        TEXT    NOT NULL PRIMARY KEY,
  workspace_id   TEXT,
  name           TEXT    NOT NULL,
  mode           TEXT    NOT NULL,
  zones_json     TEXT    NOT NULL,
  include_closed INTEGER NOT NULL DEFAULT 1 CHECK (include_closed IN (0, 1)),
  board_revision INTEGER NOT NULL
) STRICT;

CREATE TABLE board_placement (
  view_id         TEXT    NOT NULL,
  task_id         TEXT    NOT NULL,
  zone            TEXT    NOT NULL,
  exact_state     TEXT    NOT NULL CHECK (exact_state <> ''),
  order_key       TEXT    NOT NULL CHECK (order_key <> ''),
  pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  reason          TEXT,
  attention_json  TEXT,
  column_revision INTEGER NOT NULL,
  board_revision  INTEGER NOT NULL,
  PRIMARY KEY (view_id, task_id)
) STRICT;

CREATE TABLE board_revision (
  view_id        TEXT    NOT NULL PRIMARY KEY,
  epoch          TEXT    NOT NULL CHECK (epoch <> ''),
  board_revision INTEGER NOT NULL,
  state_json     TEXT
) STRICT;

CREATE TABLE board_operation (
  operation_id TEXT    NOT NULL PRIMARY KEY,
  view_id      TEXT    NOT NULL,
  task_id      TEXT    NOT NULL,
  fingerprint  TEXT    NOT NULL,
  outcome_json TEXT    NOT NULL,
  recorded_at  INTEGER NOT NULL
) STRICT;
`

/**
 * Build the board migration for the version the allocator handed out.
 * @param version - the allocated version this migration brings the database to.
 * @returns a frozen migration the composition root registers with the store.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createBoardProjectionMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the board-projection migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: BOARD_PROJECTION_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(BOARD_DDL)
    },
  })
}
