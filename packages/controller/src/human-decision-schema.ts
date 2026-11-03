/**
 * The human-decision schema (ADR-034, MW-030): one row per decision.
 *
 * The row keeps the record whole as a document and repeats, as columns, only
 * what is searched or guarded: the workspace queue, the task, the deadline, the
 * state, the revision, and the two operations that opened and closed the
 * decision. Those operation ids are `UNIQUE`, so one operation can open or close
 * at most one decision, and their digests are what tells a retry from a reused
 * key.
 *
 * The version is handed out by the allocator (F-63, §15.3): this module exports
 * a factory, never a literal number.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the decision table. */
export const HUMAN_DECISION_SCHEMA_NAME = 'human-decision'

/** Key the composition root requests the version under. */
export const HUMAN_DECISION_ALLOCATION_KEY = 'human-decision'

/** Table holding one decision per row. */
export const HUMAN_DECISION_TABLE = 'human_decision'

/**
 * The gates and the states this migration's CHECKs admit, frozen as the
 * literals it first shipped with. They equal `HUMAN_GATES` and
 * `HUMAN_DECISION_STATES` today, but are not derived from them: a list that
 * grows must not change the table an already numbered migration creates. A new
 * gate or state needs its own migration (`tests/human-decision.test.mjs` fails
 * until it has one).
 */
export const HUMAN_GATE_CHECK = "('dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access')"

/** See {@link HUMAN_GATE_CHECK}. */
export const HUMAN_DECISION_STATE_CHECK = "('pending', 'answered', 'expired', 'cancelled')"

const HUMAN_DECISION_DDL = `
CREATE TABLE ${HUMAN_DECISION_TABLE} (
  decision_id          TEXT    NOT NULL PRIMARY KEY,
  workspace_id         TEXT    NOT NULL,
  task_id              TEXT    NOT NULL,
  attempt_id           TEXT,
  gate                 TEXT    NOT NULL CHECK (gate IN ${HUMAN_GATE_CHECK}),
  state                TEXT    NOT NULL CHECK (state IN ${HUMAN_DECISION_STATE_CHECK}),
  revision             INTEGER NOT NULL CHECK (revision >= 1),
  deadline_at          INTEGER NOT NULL,
  created_at           INTEGER NOT NULL,
  closed_at            INTEGER,
  request_operation_id TEXT    NOT NULL UNIQUE,
  request_digest       TEXT    NOT NULL,
  close_operation_id   TEXT    UNIQUE,
  close_digest         TEXT,
  document             TEXT    NOT NULL CHECK (json_valid(document)),
  CHECK ((state = 'pending') = (closed_at IS NULL)),
  CHECK ((close_operation_id IS NULL) = (close_digest IS NULL)),
  CHECK (state = 'pending' OR close_operation_id IS NOT NULL)
) STRICT;

CREATE INDEX human_decision_queue ON ${HUMAN_DECISION_TABLE} (workspace_id, state, deadline_at);

CREATE INDEX human_decision_task ON ${HUMAN_DECISION_TABLE} (task_id, state);
`

/**
 * Build the human-decision migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createHumanDecisionMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the human-decision migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: HUMAN_DECISION_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(HUMAN_DECISION_DDL)
    },
  })
}
