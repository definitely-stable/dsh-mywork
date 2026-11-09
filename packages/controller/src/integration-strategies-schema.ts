/**
 * The migration that lets one integration ledger carry the non-Git strategies
 * (full T09, plan 28 §D1).
 *
 * The create migration's `integration_operation` is Git-shaped in two ways: its
 * `strategy` CHECK admits only the two landing strategies, and `base_sha`,
 * `approved_head_sha`, and `approved_diff_hash` are `NOT NULL`. A non-Git
 * operation lands no commit, publishes an immutable artifact instead, and has no
 * base/head/diff to record — so the accepted definition cannot express it.
 *
 * SQLite cannot alter a CHECK or a nullability in place, so the table is rebuilt
 * with `rebuildTable`: the rows, the task index, and every other constraint
 * survive, and the only change is the two frozen text rewrites the table owner
 * exports beside its DDL (`@dsh-mywork/execution`:
 * `INTEGRATION_GIT_BINDING_REWRITES`). `replaceOnce` is what makes a stored
 * definition that is not the one this migration was written for fail loudly
 * instead of being rewritten — the `integration-cancelled` rebuild is the
 * accepted precedent.
 *
 * **The widened strategy vocabulary is the union of two closed sets**, and that
 * is stated rather than hidden (deviation D-D1, Lead-accepted): a `git-merge`
 * operation keeps recording the *landing* strategy it was admitted with
 * (`merge-no-ff`/`rebase`) because that value is what a crash retry hands back
 * to `GitPort.land`; re-recording it as `git-merge` would change the retry
 * behaviour the accepted code path pins. `git-merge` is therefore represented by
 * its two landing strategies, and the three genuinely new values are
 * `artifact-publish`, `manual-receipt`, and `none`. The two vocabularies are
 * disjoint; `isNonGitIntegrationStrategy` in `@dsh-mywork/execution` is the
 * single dispatch predicate.
 *
 * The version is handed out by the allocator (F-63, §15.3): this module exports
 * a factory, never a literal number. The composition root appends the migration
 * at the allocator tail, so a deployed database gains the rebuilt table on its
 * next open and keeps every version it already recorded.
 * @module
 */

import { INTEGRATION_GIT_BINDING_REWRITES } from '@dsh-mywork/execution'
import { rebuildTable, replaceOnce, type Migration, type MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the ledger-strategy widening. Never reused (the allocator reads it back). */
export const INTEGRATION_WORK_TYPES_SCHEMA_NAME = 'integration-work-types'

/** Key the composition root requests the version under. */
export const INTEGRATION_WORK_TYPES_ALLOCATION_KEY = 'integration-work-types'

/**
 * Widen the integration ledger to the non-Git strategies and nullable Git
 * binding.
 *
 * One rebuild of `integration_operation`, inside the migration's transaction: a
 * failure leaves the database at its previous version with the old definition,
 * and every replaced fragment is asserted to occur exactly once, so a
 * hand-edited schema fails loudly instead of being rewritten.
 * @param version - the version the allocator handed out.
 * @throws {TypeError} for a version that is not an allocator's positive integer.
 */
export function createIntegrationWorkTypesMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${INTEGRATION_WORK_TYPES_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: INTEGRATION_WORK_TYPES_SCHEMA_NAME,
    up(context: MigrationContext): void {
      rebuildTable(context, {
        table: 'integration_operation',
        rewrite: sql => INTEGRATION_GIT_BINDING_REWRITES.reduce(
          (next, rewrite) => replaceOnce(next, rewrite.from, rewrite.to),
          sql,
        ),
      })
    },
  })
}
