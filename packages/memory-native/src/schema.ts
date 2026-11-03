/**
 * The durable memory schema (§23.8, T06): the records the SQLite provider
 * keeps, the identity sequence it mints record ids from, and the §35 memory
 * revisions it hands out — each of which has to outlive the process, or a
 * restarted fabric mints an id or a revision the store already holds.
 *
 * This package owns the DDL; the controller's allocator hands out the version
 * (F-63, §15.3), so the module exports a factory and never a literal number.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the memory tables. */
export const MEMORY_SCHEMA_NAME = 'memory-records'

/** Key the composition root requests the version under. */
export const MEMORY_ALLOCATION_KEY = 'memory-records'

/** One retained record per row, per provider. */
export const MEMORY_RECORD_TABLE = 'memory_record'

/** The next record ordinal of each provider. */
export const MEMORY_SEQUENCE_TABLE = 'memory_sequence'

/** The §35 revision each record fingerprint was given. */
export const MEMORY_REVISION_TABLE = 'memory_revision'

/**
 * Format of a stored record document. A row of another format is refused with
 * `CONTRACT_MISMATCH` — never decoded by guesswork.
 */
export const MEMORY_RECORD_FORMAT = 'mywork.memory-record/v1'

/**
 * The memory DDL.
 *
 * The record is kept whole as a document; the columns repeat what is filtered
 * on or guarded. Content immutability is the provider's rule (a replace may move
 * only the lifecycle fields), so the table allows the update that publishes a
 * lifecycle change and nothing in it rewrites a record silently.
 */
const MEMORY_DDL = `
CREATE TABLE ${MEMORY_RECORD_TABLE} (
  provider     TEXT    NOT NULL,
  memory_id    TEXT    NOT NULL,
  scope_key    TEXT    NOT NULL,
  kind         TEXT    NOT NULL,
  status       TEXT    NOT NULL,
  fingerprint  TEXT    NOT NULL,
  content_hash TEXT    NOT NULL,
  retained_at  INTEGER NOT NULL,
  format       TEXT    NOT NULL,
  document     TEXT    NOT NULL CHECK (json_valid(document)),
  PRIMARY KEY (provider, memory_id)
) STRICT;

CREATE INDEX memory_record_scope ON ${MEMORY_RECORD_TABLE} (provider, scope_key, kind);

CREATE TABLE ${MEMORY_SEQUENCE_TABLE} (
  provider TEXT    NOT NULL PRIMARY KEY,
  next     INTEGER NOT NULL CHECK (next >= 1)
) STRICT;

CREATE TABLE ${MEMORY_REVISION_TABLE} (
  fingerprint TEXT    NOT NULL PRIMARY KEY,
  revision    INTEGER NOT NULL UNIQUE CHECK (revision >= 1)
) STRICT;
`

/**
 * Build the memory migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createMemoryRecordMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the memory migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: MEMORY_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(MEMORY_DDL)
    },
  })
}
