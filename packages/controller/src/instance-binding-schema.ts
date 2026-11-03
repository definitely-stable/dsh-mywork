/**
 * The instance-binding schema: where the controller keeps the durable binding of
 * one live session to one agent instance (§15 resource states, §13.5 instance
 * handles, §16.2 safety reconcile).
 *
 * One table, one row per binding, and no second place where the same fact lives:
 *
 * - `runtime_binding` — one session the deployment runs, the instance it runs
 *   as, the durable identity and workspace it was admitted for, and the resource
 *   state it holds right now.
 *
 * `session_id` is the primary key because one live session holds exactly one
 * instance: a second row for the same session would be a second answer to "what
 * is this session doing", and every reader would have to pick one. `instance_id`
 * is `UNIQUE` for the same reason — the store derives it from the session, so a
 * repeated instance id is a row written by hand, which is a database defect
 * rather than a second binding.
 *
 * Two columns are nullable, and `NULL` states a fact instead of standing in for a
 * missing one: `attempt_id` is "the declarer stated no attempt" and `closed_at`
 * is "the binding is still open". Reading either back as an empty string or as
 * the epoch would claim the row states something it does not.
 *
 * `resource_state` carries a CHECK of the §15 resource states, so a state
 * this build does not know cannot reach a row, and a row that holds one cannot be
 * read as a state the deployment never entered (§15 refuses to reduce an instance
 * to "running or idle"). `resource_producer` deliberately has **no** CHECK: the
 * dictionary of producers is declared by code (`./instance-binding.ts`) and
 * checked by the reader, because a producer list frozen into DDL would need a
 * migration to extend.
 *
 * The version this migration carries is **handed out by the allocator** (F-63,
 * §15.3), so this module exports a factory and not a migration: a literal here
 * would be a second place that numbers migrations. The composition root asks
 * {@link INSTANCE_BINDING_ALLOCATION_KEY} for the number and registers what
 * {@link createInstanceBindingMigration} returns.
 *
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the runtime-binding table. */
export const INSTANCE_BINDING_SCHEMA_NAME = 'instance-binding'

/**
 * Key the composition root requests the version under (F-63).
 *
 * Exported so the allocator's book and this module cannot drift: the number is
 * requested for this name and for no other.
 */
export const INSTANCE_BINDING_ALLOCATION_KEY = 'instance-binding'

/** Table holding one session-to-instance binding per row. */
export const INSTANCE_BINDING_TABLE = 'runtime_binding'

/**
 * Columns of {@link INSTANCE_BINDING_TABLE} in stored order.
 *
 * Runtime data, so a reader names the columns it expects and refuses a row it
 * cannot read instead of reading around a missing one. `attempt_id` and
 * `closed_at` are the nullable columns: `NULL` is "not declared" / "still open".
 */
export const INSTANCE_BINDING_FIELDS: readonly string[] = Object.freeze([
  'session_id',
  'instance_id',
  'agent_id',
  'workspace_id',
  'attempt_id',
  'resource_state',
  'resource_producer',
  'opened_at',
  'closed_at',
])

/**
 * Resource states as a SQL list: a state this build does not know cannot reach a
 * row, and a row that holds one cannot be read as a state the deployment never
 * entered (§15).
 *
 * Frozen as text. It was derived from `RESOURCE_STATES` when this migration was
 * written, and it has to stay the list *this* migration created: a migration
 * whose schema followed a growing contract list would build one table on a new
 * database and another under the same version on an old one. A later state
 * arrives by its own migration (`runtime-binding-waiting-human`).
 */
export const RESOURCE_STATE_CHECK = "('model-active', 'tool-active', 'waiting-external', 'waiting-dependency', 'review-waiting', 'idle', 'sleeping')"

/** Resource states the table accepts once an instance can wait for a person (ADR-034). */
export const RESOURCE_WAIT_STATE_CHECK = "('model-active', 'tool-active', 'waiting-external', 'waiting-human', 'waiting-dependency', 'review-waiting', 'idle', 'sleeping')"

/**
 * The instance-binding DDL.
 *
 * `opened_at` and `closed_at` are `INTEGER` because a STRICT table has no date
 * type: they hold epoch milliseconds from the clock the store was opened with.
 * The table is STRICT because a column that quietly accepts a value of another
 * type (`'12'` for a timestamp) is a row the reader would have to guess about.
 */
const INSTANCE_BINDING_DDL = `
CREATE TABLE ${INSTANCE_BINDING_TABLE} (
  session_id        TEXT    NOT NULL PRIMARY KEY,
  instance_id       TEXT    NOT NULL UNIQUE,
  agent_id          TEXT    NOT NULL,
  workspace_id      TEXT    NOT NULL,
  attempt_id        TEXT,
  resource_state    TEXT    NOT NULL CHECK (resource_state IN ${RESOURCE_STATE_CHECK}),
  resource_producer TEXT    NOT NULL,
  opened_at         INTEGER NOT NULL,
  closed_at         INTEGER
) STRICT;
`

/**
 * Build the instance-binding migration for the version the allocator handed out.
 * @param version - the allocated version this migration brings the database to.
 * @returns a frozen migration the composition root registers with the store.
 * @throws {TypeError} when the version is not the positive integer an allocator
 *   hands out — a malformed number is a composition mistake, and it must not
 *   reach `openStore`.
 */
export function createInstanceBindingMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the instance-binding migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: INSTANCE_BINDING_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(INSTANCE_BINDING_DDL)
    },
  })
}
