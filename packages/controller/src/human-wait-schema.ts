/**
 * The two migrations that let work wait for a person (ADR-034, plan 24 §7.4,
 * T07-B): an attempt may be `waiting-human`, and so may the instance that ran it.
 *
 * Both tables enforce their states with a CHECK, which SQLite cannot alter in
 * place, so each is rebuilt with `rebuildTable`: rows, indexes, triggers and the
 * child tables that reference them survive, and the only change is the accepted
 * list — replaced as text, so a stored definition that is not the one these
 * migrations were written for fails the migration instead of being rewritten.
 * The lists themselves are frozen literals owned by the packages that own the
 * tables.
 *
 * The composition root owns these migrations because it is the layer that may
 * run storage code: the execution layer imports the kernel as types only.
 * @module
 */

import { ATTEMPT_STATE_CHECK, ATTEMPT_WAIT_STATE_CHECK } from '@dsh-mywork/execution'
import { rebuildTable, replaceOnce, type Migration, type MigrationContext } from '@dsh-mywork/storage'

import { INSTANCE_BINDING_TABLE, RESOURCE_STATE_CHECK, RESOURCE_WAIT_STATE_CHECK } from './instance-binding-schema.ts'

/** Journal name of the attempt rebuild. */
export const ATTEMPT_WAIT_SCHEMA_NAME = 'attempt-waiting-human'

/** Journal name of the runtime-binding rebuild. */
export const RUNTIME_BINDING_WAIT_SCHEMA_NAME = 'runtime-binding-waiting-human'

/** Reject a version that is not one an allocator hands out. */
function requireVersion(version: number, name: string): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(`dsh-mywork: the ${name} migration needs the positive version the allocator handed out, received ${String(version)}`)
  }
}

/**
 * Widen the attempt table to the lifecycle with `waiting-human`.
 * @param version - the version the allocator handed out.
 */
export function createAttemptWaitMigration(version: number): Migration {
  requireVersion(version, ATTEMPT_WAIT_SCHEMA_NAME)
  return Object.freeze({
    version,
    name: ATTEMPT_WAIT_SCHEMA_NAME,
    up(context: MigrationContext): void {
      rebuildTable(context, { table: 'attempt', rewrite: sql => replaceOnce(sql, ATTEMPT_STATE_CHECK, ATTEMPT_WAIT_STATE_CHECK) })
    },
  })
}

/**
 * Widen the runtime-binding table to the resource states with `waiting-human`.
 * @param version - the version the allocator handed out.
 */
export function createRuntimeBindingWaitMigration(version: number): Migration {
  requireVersion(version, RUNTIME_BINDING_WAIT_SCHEMA_NAME)
  return Object.freeze({
    version,
    name: RUNTIME_BINDING_WAIT_SCHEMA_NAME,
    up(context: MigrationContext): void {
      rebuildTable(context, {
        table: INSTANCE_BINDING_TABLE,
        rewrite: sql => replaceOnce(sql, RESOURCE_STATE_CHECK, RESOURCE_WAIT_STATE_CHECK),
      })
    },
  })
}
