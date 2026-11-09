/**
 * The durable work-type plan of an attempt: one additive column, one allocated
 * migration, and the column assertion the claim saga uses when it writes one
 * (ADR028; plan 28 §B1).
 *
 * Full T09 fixes the plan **on the attempt**, decided once from the task's work
 * type when §9's claim creates the row, so that launch, resume and the resumed
 * wait compare a recorded plan instead of re-deriving one from mutable Beads
 * metadata (§F1's race is removed, not duplicated a third time). The column is
 * therefore written by the same `INSERT` that mints the attempt, and read back by
 * every consumer through `AttemptRecord.workType`.
 *
 * Two boundaries are deliberate:
 *
 * - **The old DDL is not edited.** The `attempt` table is created by
 *   {@link CLAIM_SAGA_SCHEMA_VERSION}'s frozen migration; this module only adds a
 *   column at the allocator's tail, exactly as `model-request-pricing` does for
 *   its table. A database that already holds attempts keeps every row, and its
 *   legacy rows read as "no work type recorded" — which is the documented
 *   `absent ⇒ code` back-compatibility rule, not a guess.
 * - **The number is allocated, never written here** (§15.3, F-63, D08). The
 *   composition root hands it in; this file contains no literal version.
 *
 * The CHECK is a **frozen literal** of the six ADR028 work types, not a value
 * recomputed from the contract. A migration is a historical statement: the CHECK a
 * database created at this version must not change because the contract's
 * vocabulary grows, or a fresh database would accept a value an upgraded one
 * refuses. A later build that appends a work type adds a **widening migration**
 * (`rebuildTable` + `replaceOnce` on this literal — the recipe
 * `work-acceptance-gate-schema.ts` uses for `HUMAN_GATE_CHECK`); it must not
 * recompute this DDL. It is nullable on purpose: the migration adds the column to a
 * table that already has rows, and `NULL` means "this attempt predates the plan" —
 * a state the revalidation compares as `code`, the same rule an absent
 * `ClaimCommand.workType` states.
 * @module
 */

import type { Migration, SqlExecutor } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'

/** Journal label of the migration that adds the plan column. */
export const ATTEMPT_WORK_TYPE_SCHEMA_NAME = 'attempt-work-type'

/** The column this migration adds to `attempt`. */
export const ATTEMPT_WORK_TYPE_COLUMN = 'work_type'

/** Table the plan column belongs to. */
export const ATTEMPT_WORK_TYPE_TABLE = 'attempt'

/**
 * The accepted values, as a SQL `CHECK` list.
 *
 * **Frozen literal** (slice-B review finding F3). The six names are spelled here
 * exactly as this migration shipped them; the contract's `WORK_TYPES` is compared
 * against this literal by `attempt-work-type.test.mjs` (today: equal), but it is
 * deliberately not read here. A vocabulary append widens the CHECK with a new
 * migration on this literal, never by recomputing this DDL.
 */
export const ATTEMPT_WORK_TYPE_CHECK: string = "('code', 'research', 'analysis', 'document', 'manual', 'non-git-ops')"

/**
 * The additive statement.
 *
 * A nullable `TEXT` column with a closed CHECK, added in place: existing rows keep
 * their content and read as absent, and a value outside the six work types is
 * refused by SQLite rather than stored for a consumer to misinterpret.
 */
export const ATTEMPT_WORK_TYPE_DDL = `ALTER TABLE ${ATTEMPT_WORK_TYPE_TABLE} ADD COLUMN ${ATTEMPT_WORK_TYPE_COLUMN} TEXT CHECK (${ATTEMPT_WORK_TYPE_COLUMN} IN ${ATTEMPT_WORK_TYPE_CHECK})`

/**
 * Build the plan-column migration for the version the allocator handed out.
 *
 * @param version - the allocated version this migration brings the database to.
 * @throws {ExecutionError} `invalid-input` for a version that is not a positive integer.
 */
export function createAttemptWorkTypeMigration(version: number): Migration {
  if (!Number.isInteger(version) || version < 1) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: a migration version must be a positive integer allocated by the version allocator, received ${String(version)}`,
      { details: { version: Number.isFinite(version) ? version : null } },
    )
  }
  return {
    version,
    name: ATTEMPT_WORK_TYPE_SCHEMA_NAME,
    up(context: SqlExecutor): void {
      context.exec(ATTEMPT_WORK_TYPE_DDL)
    },
  }
}

/**
 * Verify that the plan column is on disk.
 *
 * The saga writes the column only when a claim names a work type, and it must
 * fail with a typed `schema-missing` naming the migration factory instead of a raw
 * SQLite "no such column" error that the insert's conflict wrapper would otherwise
 * report as "task already leased". The version cannot be named here (it is
 * allocated at the composition root), so the column's **name** is what this check
 * reads — the same technique `assertAttemptWorktreeSchema` uses for its table.
 * @param executor - transaction to read the catalogue through.
 * @throws {ExecutionError} `schema-missing` when `attempt.work_type` is absent.
 */
export function assertAttemptWorkTypeSchema(executor: SqlExecutor): void {
  const found = executor.get(
    "SELECT name FROM pragma_table_info(?) WHERE name = ?",
    ATTEMPT_WORK_TYPE_TABLE,
    ATTEMPT_WORK_TYPE_COLUMN,
  )
  if (found === undefined) {
    throw new ExecutionError(
      'schema-missing',
      `dsh-mywork: the store is missing the "${ATTEMPT_WORK_TYPE_TABLE}.${ATTEMPT_WORK_TYPE_COLUMN}" column; `
        + 'open it with createAttemptWorkTypeMigration(<version allocated by the migration allocator>)',
      { details: { table: ATTEMPT_WORK_TYPE_TABLE, column: ATTEMPT_WORK_TYPE_COLUMN, schema: ATTEMPT_WORK_TYPE_SCHEMA_NAME } },
    )
  }
}
