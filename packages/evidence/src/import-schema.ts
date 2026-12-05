/**
 * Provenance of an evidence bundle imported as a **derived copy** (D-31-1 = B).
 *
 * An export bundle carries no original `correlationId`, no original write time,
 * and no audit positions; importing it under the exported artifact ids would
 * create rows that look authoritative but were never written by the workflow
 * that produced them. The importer therefore stores every artifact under a
 * deterministic `imp-…` identity and records the source identity here. The
 * bundle's audit log is deliberately **never** imported: it is authoritative
 * history, not a copy.
 *
 * The version comes from the single allocator (F-63) at the composition root;
 * this module exports a factory, never a literal number.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the derived-copy import migration. Never reused. */
export const ARTIFACT_IMPORT_SCHEMA_NAME = 'artifact-import'

/** Key the composition root requests the version under. */
export const ARTIFACT_IMPORT_ALLOCATION_KEY = 'artifact-import'

/** Table holding one provenance row per imported artifact. */
export const ARTIFACT_IMPORT_TABLE = 'artifact_import'

const ARTIFACT_IMPORT_DDL = `
CREATE TABLE ${ARTIFACT_IMPORT_TABLE} (
  artifact_id          TEXT    NOT NULL PRIMARY KEY,
  bundle_digest        TEXT    NOT NULL CHECK (length(bundle_digest) = 64),
  original_artifact_id TEXT    NOT NULL,
  original_hash        TEXT    NOT NULL CHECK (length(original_hash) = 64),
  exported_hash        TEXT    NOT NULL CHECK (length(exported_hash) = 64),
  redacted             INTEGER NOT NULL CHECK (redacted IN (0, 1)),
  manifest_schema      TEXT    NOT NULL,
  imported_at          INTEGER NOT NULL CHECK (imported_at >= 0),
  UNIQUE (bundle_digest, original_artifact_id)
) STRICT;

CREATE INDEX artifact_import_source ON ${ARTIFACT_IMPORT_TABLE} (original_artifact_id, bundle_digest);
`

/**
 * Build the derived-copy import migration for the allocated version.
 * @param version - the positive version the allocator handed out.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createArtifactImportMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${ARTIFACT_IMPORT_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: ARTIFACT_IMPORT_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(ARTIFACT_IMPORT_DDL)
    },
  })
}
