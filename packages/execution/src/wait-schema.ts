/**
 * The durable human wait: one `attempt_wait` row per attempt that yielded to a
 * person (ADR-034, plan 24 §7.4; T08-C).
 *
 * The attempt row already carries the fact that it is *currently* suspended
 * (its state is `waiting-human`), but not the facts a restart or a second
 * process needs to finish the wait: which decision was asked, in which session
 * and under which run, the exact turn boundary it stopped at, and the
 * fence/epoch/deadline the wait is bound to. Those are persisted here, as the
 * record contract `AttemptWaitCheckpoint` names, so the wait survives a
 * restart, a leader change and a crash between the two writes.
 *
 * The row keeps the whole record as a document and repeats, as columns, only
 * what is searched or guarded: the attempt (the key), the decision, the task and
 * workspace, the lifecycle state, the fence/epoch, and the two clock readings a
 * renew/expiry pass compares. The document is the contract shape; the columns
 * are its queryable projection, and a reader checks that the two agree before
 * trusting the row.
 *
 * The version is **allocated**, never written here, exactly as every other
 * execution schema does (§15.3, F-63, D08): a hand-typed number is the R-04
 * defect. The journal label is the literal `attempt-wait-record` — deliberately
 * not `attempt-wait`, which T07 already owns for its `attempt` table rebuild
 * (MASTER D-49); two near-identical journal names would renumber silently.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'

/**
 * Journal label of the migration that creates the wait table.
 *
 * Spelled literally, and never reused: the allocator recovery reads the label
 * back from `schema_migrations`, so a rename would orphan every numbered
 * database (F-63b).
 */
export const ATTEMPT_WAIT_RECORD_SCHEMA_NAME = 'attempt-wait-record'

/** Table holding one wait record per attempt. */
export const ATTEMPT_WAIT_RECORD_TABLE = 'attempt_wait'

/**
 * The wait lifecycle states the table accepts, as SQL.
 *
 * A frozen literal rather than a list derived from `AttemptWaitState`: a
 * database this migration numbered must keep meaning exactly this list, and a
 * fifth state must arrive with its own migration — the `attempt` state CHECK
 * precedent (`schema.ts`).
 */
export const ATTEMPT_WAIT_RECORD_STATE_CHECK = "('open','resumed','timed-out','cancelled')"

/**
 * The wait table.
 *
 * `attempt_id` is the primary key because one attempt has at most one wait: a
 * second row would mean one attempt suspended for two decisions, which is
 * exactly the double-continuation §7.4 forbids. A second yield after a resume
 * therefore *replaces* the closed row under the same key rather than adding one.
 *
 * `state = 'open'` is the only renewable and resumable value; `closed_at` and
 * `close_reason` are its mirror — a row is open exactly while it has no close
 * evidence. The record itself is the `document`, so a reader never reconstructs
 * a contract from columns it would have to keep in sync.
 */
export const ATTEMPT_WAIT_RECORD_DDL = `
CREATE TABLE ${ATTEMPT_WAIT_RECORD_TABLE} (
  attempt_id           TEXT    PRIMARY KEY REFERENCES attempt(attempt_id),
  decision_id          TEXT    NOT NULL,
  task_id              TEXT    NOT NULL,
  workspace_id         TEXT    NOT NULL,
  state                TEXT    NOT NULL CHECK (state IN ${ATTEMPT_WAIT_RECORD_STATE_CHECK}),
  run_id               TEXT    NOT NULL,
  session_id           TEXT    NOT NULL,
  turn_floor           INTEGER NOT NULL,
  end_turn             INTEGER NOT NULL,
  end_kind             TEXT    NOT NULL,
  fence                INTEGER NOT NULL,
  controller_epoch     INTEGER NOT NULL,
  decision_deadline_at INTEGER NOT NULL,
  lease_expires_at     INTEGER NOT NULL,
  yielded_at           INTEGER NOT NULL,
  closed_at            INTEGER,
  close_reason         TEXT,
  document             TEXT    NOT NULL CHECK (json_valid(document)),
  CHECK ((state = 'open') = (closed_at IS NULL))
) STRICT;

CREATE INDEX attempt_wait_state_lease ON ${ATTEMPT_WAIT_RECORD_TABLE} (state, lease_expires_at);

CREATE INDEX attempt_wait_workspace ON ${ATTEMPT_WAIT_RECORD_TABLE} (workspace_id, state);
`

/**
 * Build the human-wait migration for the version the allocator handed out.
 * @param version - the allocated version this migration brings the database to.
 * @throws {ExecutionError} `invalid-input` for a version that is not a positive integer.
 */
export function createAttemptWaitRecordMigration(version: number): Migration {
  if (!Number.isInteger(version) || version < 1) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: the attempt-wait-record migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return {
    version,
    name: ATTEMPT_WAIT_RECORD_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(ATTEMPT_WAIT_RECORD_DDL)
    },
  }
}
