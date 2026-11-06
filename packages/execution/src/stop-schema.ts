/**
 * The durable stop-intent table (plan 24 §T08, B-37; `task.stop-and-cancel`).
 *
 * One row per operator stop, keyed by the operation that asked for it. It is the
 * **per-task admission close** the plan names (plan 24 `:407`): the only hold
 * MyWork has today is per workspace, and a controller-only table could not be
 * read inside the claim transaction. The saga reads this row — through
 * {@link TaskStopIntentStore.openFor} — before it mints an attempt, so a task
 * that is being stopped admits no new work.
 *
 * The partial unique index is the idempotency rule as SQL: at most one *open*
 * stop per task (`requested`, `stopping`, `stopped`), while the closed phases
 * (`cancelled`, `escalated`) stay in the table as history — cancellation is
 * terminal and the plan's `already-terminal` rule never rewrites history.
 *
 * The version of the migration is **allocated**, never written here, exactly as
 * the integration ledger allocates and for the same reason (§15.3, D08, F-63).
 * @module
 */

import type { Migration, MigrationContext, SqlExecutor } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'

/** Journal label of the migration that creates the stop-intent table. */
export const TASK_STOP_INTENT_SCHEMA_NAME = 'task-stop-intent'

/** The table the stop intent lives in. */
export const TASK_STOP_INTENT_TABLE = 'task_stop_intent'

/**
 * Phases the table accepts, as SQL.
 *
 * Frozen literal rather than a list derived from the contract: a database that
 * already recorded the column must mean exactly this when the CHECK is rebuilt,
 * and a future phase must arrive with its own migration (the `attempt` state
 * CHECK precedent, `schema.ts:60-62`).
 */
export const TASK_STOP_PHASE_CHECK = "('requested','stopping','stopped','cancelled','escalated')"

/**
 * Phases in which the intent still closes the task's admission.
 *
 * Spelled once and used both by the partial unique index and by readers that ask
 * "is this task stopping?", so the two can never disagree about what "open"
 * means.
 */
export const TASK_STOP_OPEN_PHASES_CHECK = "('requested','stopping','stopped')"

/**
 * The stop-intent table.
 *
 * `request_digest` is what makes a retried request a replay instead of a reused
 * operation id (`OPERATION_ID_REUSED` when the body differs). `attempt_id` is
 * the attempt the caller believed live, kept for recovery: a resumed pass must
 * address the same attempt. `result` is the serialised `TaskStopAndCancelResult`
 * of the first accepted call, so a lost reply can be answered with the identical
 * value rather than recomputed from a world that may have moved.
 */
const TASK_STOP_INTENT_DDL = `
CREATE TABLE ${TASK_STOP_INTENT_TABLE} (
  operation_id      TEXT    PRIMARY KEY,
  correlation_id    TEXT    NOT NULL,
  workspace_id      TEXT    NOT NULL,
  task_id           TEXT    NOT NULL,
  phase             TEXT    NOT NULL CHECK (phase IN ${TASK_STOP_PHASE_CHECK}),
  expected_revision INTEGER NOT NULL,
  controller_epoch  INTEGER NOT NULL,
  attempt_id        TEXT,
  reason            TEXT    NOT NULL,
  request_digest    TEXT    NOT NULL,
  requested_at      INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  detail            TEXT,
  result            TEXT
) STRICT;
`

/** At most one open stop per task: the per-task admission close. */
const TASK_STOP_INTENT_OPEN_INDEX_DDL = `
CREATE UNIQUE INDEX task_stop_open ON ${TASK_STOP_INTENT_TABLE} (task_id)
  WHERE phase IN ${TASK_STOP_OPEN_PHASES_CHECK}
`

/** The index a recovery pass reads: every intent still owing work, per workspace. */
const TASK_STOP_INTENT_PHASE_INDEX_DDL =
  `CREATE INDEX task_stop_phase ON ${TASK_STOP_INTENT_TABLE} (phase, workspace_id)`

/**
 * The migration that creates the stop-intent table.
 *
 * The number comes from the version allocator at the composition root; passing
 * it in is what keeps a literal out of this file (D08, R-04).
 * @param version - the allocated version this migration brings the database to.
 * @throws {ExecutionError} `invalid-input` for a version that is not a positive integer.
 */
export function createTaskStopIntentMigration(version: number): Migration {
  if (!Number.isInteger(version) || version < 1) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: a migration version must be a positive integer allocated by the version allocator, received ${String(version)}`,
      { details: { version: Number.isFinite(version) ? version : null } },
    )
  }
  return {
    version,
    name: TASK_STOP_INTENT_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(TASK_STOP_INTENT_DDL)
      context.exec(TASK_STOP_INTENT_OPEN_INDEX_DDL)
      context.exec(TASK_STOP_INTENT_PHASE_INDEX_DDL)
    },
  }
}

/**
 * Assert the table is present.
 *
 * Called by the store's consumer at composition time — the same fail-where-it-was
 * -wired rule the claim saga uses (`assertClaimSchema`): a database migrated
 * without this schema must not answer a stop with a half-written row.
 * @param executor - transaction to read through.
 * @throws {ExecutionError} `schema-missing` when the table is absent.
 */
export function assertTaskStopIntentSchema(executor: SqlExecutor): void {
  const row = executor.get(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    TASK_STOP_INTENT_TABLE,
  )
  if (row === undefined) {
    throw new ExecutionError(
      'schema-missing',
      `dsh-mywork: the store has no "${TASK_STOP_INTENT_TABLE}" table, so no operator stop can be recorded`,
      { details: { table: TASK_STOP_INTENT_TABLE } },
    )
  }
}
