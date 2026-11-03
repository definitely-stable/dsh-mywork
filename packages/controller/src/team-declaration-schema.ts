/**
 * The revision history of team declarations (plan 24 T05-A, R-55).
 *
 * One row per write of the declaration writer: which subject, which revision,
 * which operation, who, when. The current revision of a subject is its highest
 * row; the declared document itself stays in `team_workspace` / `team_agent`,
 * which the scheduler reads. The operation id is `UNIQUE`, so a retry finds the
 * revision its operation produced and a reused id is told apart by its digest.
 *
 * The DDL is a frozen literal: a migration that was numbered must create the
 * same table on every database. The version is handed out by the allocator.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the declaration history. */
export const TEAM_DECLARATION_SCHEMA_NAME = 'team-declaration'

/** Key the composition root requests the version under. */
export const TEAM_DECLARATION_ALLOCATION_KEY = 'team-declaration'

/** Table holding one row per declaration write. */
export const TEAM_DECLARATION_TABLE = 'team_declaration'

const TEAM_DECLARATION_DDL = `
CREATE TABLE team_declaration (
  kind         TEXT    NOT NULL CHECK (kind IN ('workspace', 'agent')),
  subject_id   TEXT    NOT NULL,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  operation_id TEXT    NOT NULL UNIQUE,
  digest       TEXT    NOT NULL,
  declared_by  TEXT    NOT NULL,
  declared_at  INTEGER NOT NULL,
  PRIMARY KEY (kind, subject_id, revision)
) STRICT;
`

/**
 * Build the declaration-history migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createTeamDeclarationMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${TEAM_DECLARATION_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: TEAM_DECLARATION_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(TEAM_DECLARATION_DDL)
    },
  })
}
