/**
 * The migration that admits the `work-acceptance` gate (ADR028; full T09, plan
 * 28 §C1).
 *
 * `human_decision.gate` enforces the §28 gate vocabulary with a CHECK, which
 * SQLite cannot alter in place, so the table is rebuilt with `rebuildTable`: the
 * rows, the two indexes and every other constraint survive, and the only change
 * is the gate list — replaced as text, so a stored definition that is not the one
 * this migration was written for fails the migration instead of being rewritten
 * (`human-wait-schema.ts` and `integration-cancel-schema.ts` are the accepted
 * precedents).
 *
 * Two frozen literals, deliberately not derived from `HUMAN_GATES`:
 * {@link HUMAN_GATE_ACCEPTANCE_CHECK} is the first schema's list with the one new
 * value appended, and `HUMAN_GATE_CHECK` — imported from the module that owns the
 * first migration — is the old list, kept exactly as it shipped. `replaceOnce`
 * therefore finds the old text exactly once, and the frozen literal of the
 * already-numbered migration is never edited. A gate list that grows again needs
 * another migration of this shape.
 *
 * The version is handed out by the allocator (F-63, §15.3): this module exports a
 * factory, never a literal number. On an existing database the composition root
 * appends the migration at the allocator tail, so the deployed database gains the
 * widened CHECK on its next open and every version it already recorded is kept.
 * @module
 */

import { rebuildTable, replaceOnce, type Migration, type MigrationContext } from '@dsh-mywork/storage'

import { HUMAN_DECISION_TABLE, HUMAN_GATE_CHECK } from './human-decision-schema.ts'

/** Journal name of the gate widening. Never reused (the allocator reads it back). */
export const WORK_ACCEPTANCE_GATE_SCHEMA_NAME = 'work-acceptance-gate'

/** Key the composition root requests the version under. */
export const WORK_ACCEPTANCE_GATE_ALLOCATION_KEY = 'work-acceptance-gate'

/**
 * The gate list this migration admits: the first schema's literal with
 * `'work-acceptance'` appended.
 *
 * Frozen, and written out rather than composed from `HUMAN_GATES`: the rebuilt
 * table must be exactly the old definition with this one text replaced, whatever
 * the contract list grows to later. `tests/human-decision.test.mjs` pins both
 * halves — the old literal for the original migration, this literal for the
 * widened table, and the contract list against this one.
 */
export const HUMAN_GATE_ACCEPTANCE_CHECK =
  "('dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access', 'work-acceptance')"

/**
 * Widen the human-decision gate CHECK to admit the work acceptance.
 *
 * One rebuild of `human_decision`, inside the migration's transaction: a failure
 * leaves the database at its previous version with the old CHECK, and the
 * replaced text is asserted to occur exactly once, so a hand-edited schema fails
 * loudly instead of being rewritten.
 * @param version - the version the allocator handed out.
 * @throws {TypeError} for a version that is not one an allocator hands out.
 */
export function createWorkAcceptanceGateMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${WORK_ACCEPTANCE_GATE_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: WORK_ACCEPTANCE_GATE_SCHEMA_NAME,
    up(context: MigrationContext): void {
      rebuildTable(context, {
        table: HUMAN_DECISION_TABLE,
        rewrite: sql => replaceOnce(sql, HUMAN_GATE_CHECK, HUMAN_GATE_ACCEPTANCE_CHECK),
      })
    },
  })
}
