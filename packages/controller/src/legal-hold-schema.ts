/**
 * Legal holds over retained evidence (D-31-2).
 *
 * A hold is a durable statement that a record must survive retention until a
 * person releases it. Holds name a concrete record (`artifact`, `audit`) or a
 * scope (`task`, `attempt`, `workspace`); retention evaluates them together with
 * the built-in reference protection (publications, review packages, human
 * decisions, recovery snapshots, unresolved work). Nothing is ever deleted while
 * an active hold covers it.
 *
 * The hold table is additive and allocated by the single allocator (F-63).
 * @module
 */

import {
  ARTIFACT_IMMUTABLE_MARKER,
  AUDIT_APPEND_ONLY_MARKER,
} from '@dsh-mywork/evidence'
import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the legal-hold migration. Never reused. */
export const LEGAL_HOLD_SCHEMA_NAME = 'legal-hold'

/** Key the composition root requests the version under. */
export const LEGAL_HOLD_ALLOCATION_KEY = 'legal-hold'

/** Table holding legal holds. */
export const LEGAL_HOLD_TABLE = 'legal_hold'

/** Kinds of record a hold may name. */
export type LegalHoldTargetKind = 'artifact' | 'audit' | 'task' | 'attempt' | 'workspace'

/** Every hold target kind, frozen. */
export const LEGAL_HOLD_TARGET_KINDS: readonly LegalHoldTargetKind[] = Object.freeze([
  'artifact',
  'audit',
  'task',
  'attempt',
  'workspace',
])

const LEGAL_HOLD_DDL = `
CREATE TABLE ${LEGAL_HOLD_TABLE} (
  hold_id     TEXT    NOT NULL PRIMARY KEY,
  target_kind TEXT    NOT NULL CHECK (target_kind IN ('artifact', 'audit', 'task', 'attempt', 'workspace')),
  target_id   TEXT    NOT NULL,
  reason      TEXT    NOT NULL,
  created_at  INTEGER NOT NULL CHECK (created_at >= 0),
  released_at INTEGER CHECK (released_at IS NULL OR released_at >= created_at)
) STRICT;

CREATE INDEX legal_hold_target ON ${LEGAL_HOLD_TABLE} (target_kind, target_id, released_at);

-- The explicit holds are also enforced by the database, not only by the
-- controller's retention predicate: a tombstone plus a direct SQL delete cannot
-- bypass a hold on the artifact, audit row, task, attempt or workspace.
DROP TRIGGER IF EXISTS artifacts_no_delete;
CREATE TRIGGER artifacts_no_delete BEFORE DELETE ON artifacts
WHEN NOT EXISTS (SELECT 1 FROM artifact_tombstone WHERE artifact_id = OLD.artifact_id)
  OR EXISTS (SELECT 1 FROM audit_events WHERE artifact_id = OLD.artifact_id)
  OR EXISTS (SELECT 1 FROM artifact_import i WHERE i.artifact_id = OLD.artifact_id)
  OR EXISTS (
    SELECT 1 FROM ${LEGAL_HOLD_TABLE} h
    WHERE h.released_at IS NULL AND (
      (h.target_kind = 'artifact' AND h.target_id = OLD.artifact_id)
      OR (h.target_kind = 'task' AND OLD.task_id IS NOT NULL AND h.target_id = OLD.task_id)
      OR (h.target_kind = 'attempt' AND OLD.attempt_id IS NOT NULL AND h.target_id = OLD.attempt_id)
      OR (h.target_kind = 'workspace' AND h.target_id = OLD.workspace_id)
    )
  )
BEGIN
  SELECT RAISE(ABORT, '${ARTIFACT_IMMUTABLE_MARKER}');
END;

DROP TRIGGER IF EXISTS audit_events_no_delete;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
WHEN NOT EXISTS (SELECT 1 FROM audit_tombstone WHERE audit_id = OLD.audit_id)
  OR EXISTS (
    SELECT 1 FROM ${LEGAL_HOLD_TABLE} h
    WHERE h.released_at IS NULL AND (
      (h.target_kind = 'audit' AND h.target_id = OLD.audit_id)
      OR (h.target_kind = 'task' AND OLD.task_id IS NOT NULL AND h.target_id = OLD.task_id)
      OR (h.target_kind = 'attempt' AND OLD.attempt_id IS NOT NULL AND h.target_id = OLD.attempt_id)
      OR (h.target_kind = 'workspace' AND h.target_id = OLD.workspace_id)
    )
  )
BEGIN
  SELECT RAISE(ABORT, '${AUDIT_APPEND_ONLY_MARKER}');
END;
`

/**
 * Build the legal-hold migration for the allocated version.
 * @param version - the positive version the allocator handed out.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createLegalHoldMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${LEGAL_HOLD_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: LEGAL_HOLD_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(LEGAL_HOLD_DDL)
    },
  })
}
