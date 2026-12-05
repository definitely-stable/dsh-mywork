/**
 * Conditional audit retention (D-31-2).
 *
 * The audit is append-only by default. This module opens one explicit deletion
 * path: an audit row goes only when it carries a tombstone **and** the caller's
 * legal-hold predicate allows it. The update and REPLACE guards stay untouched,
 * so audit rows still cannot be rewritten, and a second tombstone cannot revive
 * a released one.
 *
 * The version comes from the allocator (F-63); this module never writes one.
 * @module
 */

import type { Migration, SqlExecutor, SqlReader } from '@dsh-mywork/storage'

import { EvidenceError } from './errors.ts'
import { AUDIT_APPEND_ONLY_MARKER } from './schema.ts'

/** Journal name of the audit-retention migration. Never reused. */
export const AUDIT_RETENTION_MIGRATION_NAME = 'audit-retention'

/** Tombstones: the audit rows retention is allowed to delete. */
export const AUDIT_TOMBSTONE_DDL = `
CREATE TABLE IF NOT EXISTS audit_tombstone (
  audit_id  TEXT    NOT NULL PRIMARY KEY,
  marked_at INTEGER NOT NULL,
  reason    TEXT
) STRICT;
`

/**
 * The conditional delete guard. The audit row is immutable until a tombstone
 * exists, and legal holds are judged by the caller before it calls
 * {@link pruneAuditEntries}.
 */
const AUDIT_DELETE_GUARD_DDL = `
DROP TRIGGER IF EXISTS audit_events_no_delete;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
WHEN NOT EXISTS (SELECT 1 FROM audit_tombstone WHERE audit_id = OLD.audit_id)
BEGIN
  SELECT RAISE(ABORT, '${AUDIT_APPEND_ONLY_MARKER}');
END;
`

/** One retention window over the audit. */
export interface AuditRetentionWindow {
  /** Boundary on `occurred_at`: entries older than it are candidates. */
  readonly olderThan: number
}

/** What an audit retention dry run found. */
export interface AuditRetentionDryRun {
  readonly cutoff: number
  readonly candidates: readonly string[]
}

/** What an audit retention run did. */
export interface AuditRetentionResult {
  readonly cutoff: number
  readonly candidates: number
  readonly deleted: number
}

/** Inputs of {@link markAuditEntryForDeletion}. */
export interface MarkAuditEntryForDeletionInput {
  readonly auditId: string
  readonly markedAt: number
  readonly reason?: string
}

/**
 * Build the migration that opens conditional audit deletion.
 * @param version - the allocated version.
 * @throws {EvidenceError} for a malformed version.
 */
export function createAuditRetentionMigration(version: number): Migration {
  if (!Number.isInteger(version) || version < 1) {
    throw new EvidenceError(
      'invalid-input',
      `dsh-mywork: a migration version must be a positive integer allocated by the version allocator, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: AUDIT_RETENTION_MIGRATION_NAME,
    up(context: SqlExecutor): void {
      context.exec(AUDIT_TOMBSTONE_DDL)
      context.exec(AUDIT_DELETE_GUARD_DDL)
    },
  })
}

function cutoffOf(window: AuditRetentionWindow): number {
  const cutoff = window?.olderThan
  if (typeof cutoff !== 'number' || !Number.isInteger(cutoff) || cutoff < 0) {
    throw new EvidenceError(
      'invalid-input',
      `dsh-mywork: an audit retention window must be a non-negative integer stamp, received ${String(cutoff)}`,
    )
  }
  return cutoff
}

/**
 * Mark one audit entry as deletable by retention. Marking is idempotent.
 * @param executor - connection or open transaction.
 * @param input - audit id, clock reading and optional reason.
 */
export function markAuditEntryForDeletion(executor: SqlExecutor, input: MarkAuditEntryForDeletionInput): void {
  if (typeof input.auditId !== 'string' || input.auditId.trim().length === 0) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: an audit entry to mark needs a non-empty identity')
  }
  if (!Number.isInteger(input.markedAt) || input.markedAt < 0) {
    throw new EvidenceError('invalid-input', `dsh-mywork: a mark needs a clock reading, received ${String(input.markedAt)}`)
  }
  executor.run(
    'INSERT INTO audit_tombstone (audit_id, marked_at, reason) VALUES (?, ?, ?) ON CONFLICT(audit_id) DO NOTHING',
    input.auditId,
    input.markedAt,
    input.reason ?? null,
  )
}

const AUDIT_CANDIDATE_SQL = `
SELECT a.audit_id AS audit_id
FROM audit_events a
JOIN audit_tombstone t ON t.audit_id = a.audit_id
WHERE a.occurred_at < ?
ORDER BY a.position
`

/**
 * List what audit retention would delete, without deleting it. A legal-hold
 * predicate can exclude rows from the preview.
 * @param executor - read surface.
 * @param window - explicit boundary on `occurred_at`.
 * @param allow - optional predicate; returning false holds the row back.
 */
export function listAuditDeletionCandidates(
  executor: Pick<SqlReader, 'all'>,
  window: AuditRetentionWindow,
  allow: (auditId: string) => boolean = () => true,
): AuditRetentionDryRun {
  const cutoff = cutoffOf(window)
  const candidates = executor.all(AUDIT_CANDIDATE_SQL, cutoff)
    .map(row => String(row.audit_id))
    .filter(allow)
  return Object.freeze({ cutoff, candidates: Object.freeze(candidates) })
}

/**
 * Delete the tombstoned audit entries the window and the legal-hold predicate
 * allow. The tombstone is spent with the row in the same loop.
 * @param executor - connection or open transaction.
 * @param window - explicit boundary on `occurred_at`.
 * @param allow - predicate that must return true for deletion.
 */
export function pruneAuditEntries(
  executor: SqlExecutor,
  window: AuditRetentionWindow,
  allow: (auditId: string) => boolean = () => true,
): AuditRetentionResult {
  const { cutoff, candidates } = listAuditDeletionCandidates(executor, window, allow)
  let deleted = 0
  for (const auditId of candidates) {
    const removed = executor.run('DELETE FROM audit_events WHERE audit_id = ?', auditId)
    deleted += removed
    if (removed === 1) executor.run('DELETE FROM audit_tombstone WHERE audit_id = ?', auditId)
  }
  return Object.freeze({ cutoff, candidates: candidates.length, deleted })
}
