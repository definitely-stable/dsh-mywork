/**
 * The migration that lets an integration be cancelled (`task.stop-and-cancel`,
 * plan 24 §T08, B-37).
 *
 * `integration_operation.state` enforces its vocabulary with a CHECK, which
 * SQLite cannot alter in place, so the table is rebuilt with `rebuildTable`: the
 * rows, the index and every child that references the table survive, and the only
 * change is the accepted list — replaced as text, so a stored definition that is
 * not the one this migration was written for fails the migration instead of being
 * rewritten (`human-wait-schema.ts:1-16,40-49` is the precedent).
 *
 * The two frozen literals live with the package that owns the table
 * (`execution/src/integration-schema.ts`): this composition layer may run
 * storage code, while the execution layer imports the kernel as types only.
 * @module
 */

import { INTEGRATION_CANCELLED_STATE_CHECK, INTEGRATION_STATE_CHECK } from '@dsh-mywork/execution'
import { rebuildTable, replaceOnce, type Migration, type MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the integration-state rebuild. */
export const INTEGRATION_CANCEL_SCHEMA_NAME = 'integration-cancelled'

/**
 * Widen the integration ledger to the terminal `cancelled` state.
 * @param version - the version the allocator handed out.
 * @throws {TypeError} for a version that is not one an allocator hands out.
 */
export function createIntegrationCancelledMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${INTEGRATION_CANCEL_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: INTEGRATION_CANCEL_SCHEMA_NAME,
    up(context: MigrationContext): void {
      rebuildTable(context, {
        table: 'integration_operation',
        rewrite: sql => replaceOnce(sql, INTEGRATION_STATE_CHECK, INTEGRATION_CANCELLED_STATE_CHECK),
      })
    },
  })
}
