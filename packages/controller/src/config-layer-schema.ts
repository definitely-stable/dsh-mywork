/**
 * The configuration layer documents (§6.3; plan 24 T05-A).
 *
 * One row per write of the layer writer: every revision of a (layer, scope)
 * document is kept, and the highest is the one that applies. The values are the
 * document itself, stored as JSON; the operation id is `UNIQUE`, so a retry
 * finds the revision its operation produced and a reused id is told apart by
 * its digest.
 *
 * The DDL is a frozen literal: a migration that was numbered must create the
 * same table on every database. The version is handed out by the allocator.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the layer documents. */
export const CONFIG_LAYER_SCHEMA_NAME = 'config-layer'

/** Key the composition root requests the version under. */
export const CONFIG_LAYER_ALLOCATION_KEY = 'config-layer'

/** Table holding every revision of every layer document. */
export const CONFIG_LAYER_TABLE = 'config_layer'

const CONFIG_LAYER_DDL = `
CREATE TABLE config_layer (
  layer        TEXT    NOT NULL CHECK (layer IN ('platform-default', 'global', 'team', 'workflow', 'workspace')),
  scope_id     TEXT    NOT NULL,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  layer_values TEXT    NOT NULL,
  operation_id TEXT    NOT NULL UNIQUE,
  digest       TEXT    NOT NULL,
  declared_by  TEXT    NOT NULL,
  declared_at  INTEGER NOT NULL,
  PRIMARY KEY (layer, scope_id, revision)
) STRICT;
`

/**
 * Build the layer-document migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createConfigLayerMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${CONFIG_LAYER_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: CONFIG_LAYER_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(CONFIG_LAYER_DDL)
    },
  })
}
