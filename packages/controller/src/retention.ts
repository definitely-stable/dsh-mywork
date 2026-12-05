/**
 * T17 retention: the safe operator subset plus the owner-gated destructive path.
 *
 * By default only families the current schema can prove are terminal are pruned:
 * finished board operations, delivered outbox events and inbox dedup rows.
 * Artifacts and audit are **reported, never deleted**; their family stays in
 * `held` until the operator asks for destructive retention explicitly.
 *
 * A destructive commit (D-31-2) is backup-first, dry-run by default, and is
 * filtered by one legal-hold predicate before the first tombstone is written:
 *
 * - explicit `legal_hold` rows on the artifact/audit record or its
 *   task/attempt/workspace;
 * - publications (`artifact_publish`), review packages, human decisions,
 *   context snapshots, checkpoints and gate evidence;
 * - audit rows that name a held artifact, a pending decision, an unsettled
 *   attempt or an open integration.
 *
 * The predicate is deliberately conservative: a false hold costs disk space,
 * a missed hold costs evidence.
 * @module
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { OperationMeta, Result } from '@dsh-mywork/contracts'
import { MyWorkError, defineOperationMeta, fail, ok } from '@dsh-mywork/core'
import {
  listArtifactDeletionCandidates,
  markArtifactForDeletion,
  markAuditEntryForDeletion,
  pruneArtifacts,
  pruneAuditEntries,
  type ArtifactRetentionWindow,
} from '@dsh-mywork/evidence'
import {
  coherentSqliteBackup,
  pruneInboxDedup,
  pruneOutbox,
  walCheckpointPassive,
  type CoherentBackupResult,
  type MyWorkStore,
  type SqlReader,
  type WalCheckpointResult,
} from '@dsh-mywork/storage'

import { BOARD_OPERATION_RETENTION_MS } from './board-commands.ts'
import { createBoardPersistence } from './board-store.ts'
import { LEGAL_HOLD_TABLE } from './legal-hold-schema.ts'

/** Default outbox window: delivered events are kept for 30 days. */
export const DEFAULT_OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** Default inbox dedup window: 30 days, comfortably beyond a redelivery retry. */
export const DEFAULT_INBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** The shortest window any safe family accepts; owner policy may raise it, not lower it. */
export const MIN_RETENTION_MS = 24 * 60 * 60 * 1000

/** Default window for artifact deletion once D-31-2 is explicitly enabled. */
export const DEFAULT_ARTIFACT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** Default window for audit deletion once D-31-2 is explicitly enabled. */
export const DEFAULT_AUDIT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000

/** The shortest destructive window: old evidence is never deleted the day it is written. */
export const MIN_DESTRUCTIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** Windows accepted by {@link planRetention}; each is measured back from `now`. */
export interface RetentionWindows {
  readonly boardOperationsOlderThanMs: number
  readonly outboxOlderThanMs: number
  readonly inboxOlderThanMs: number
}

/** The default windows: 30 days for every safely prunable family. */
export const DEFAULT_RETENTION_WINDOWS: RetentionWindows = Object.freeze({
  boardOperationsOlderThanMs: BOARD_OPERATION_RETENTION_MS,
  outboxOlderThanMs: DEFAULT_OUTBOX_RETENTION_MS,
  inboxOlderThanMs: DEFAULT_INBOX_RETENTION_MS,
})

/**
 * Explicit destructive-retention decision (D-31-2). Absent means artifacts and
 * audit are only reported; a family is deleted only when its flag is `true`.
 */
export interface DestructiveRetentionOptions {
  /** Delete old artifacts that the legal-hold predicate does not protect. */
  readonly artifacts?: boolean
  /** Delete old audit entries that the legal-hold predicate does not protect. */
  readonly audit?: boolean
  /** Artifact window; defaults to {@link DEFAULT_ARTIFACT_RETENTION_MS}. */
  readonly artifactOlderThanMs?: number
  /** Audit window; defaults to {@link DEFAULT_AUDIT_RETENTION_MS}. */
  readonly auditOlderThanMs?: number
}

/** What one retention plan or commit can state truthfully. */
export interface RetentionReport {
  readonly dryRun: boolean
  readonly now: number
  readonly boardOperationsPrunable: number
  readonly boardOperationsPruned: number
  readonly outboxPrunable: number
  readonly outboxPruned: number
  readonly inboxPrunable: number
  readonly inboxPruned: number
  readonly unresolvedBoardOps: number
  readonly pendingDecisions: number
  /** Tombstoned artifact candidates in the default read-only mode. */
  readonly artifactCandidates: number
  readonly publishedArtifacts: number
  readonly publishedArtifactsUnknown: boolean
  /** Active legal holds visible to this store. */
  readonly legalHolds: number
  /** True when this plan/commit was asked to delete artifacts/audit. */
  readonly destructiveArtifacts: boolean
  readonly destructiveAudit: boolean
  /** Old artifacts that the legal-hold predicate protects, when destructive. */
  readonly artifactHeld: number
  /** Old artifacts a destructive commit would delete. */
  readonly artifactDeletable: number
  readonly artifactsDeleted: number
  /** Old audit entries that the legal-hold predicate protects, when destructive. */
  readonly auditCandidates: number
  readonly auditHeld: number
  readonly auditDeletable: number
  readonly auditDeleted: number
  /** Families deliberately held back, with the reason. */
  readonly held: readonly string[]
  readonly backup?: CoherentBackupResult
  readonly walCheckpoint?: WalCheckpointResult
}

/** Inputs shared by the plan and the commit. */
export interface RetentionOptions {
  readonly store: MyWorkStore
  readonly windows?: RetentionWindows
  readonly now?: number
  readonly meta?: OperationMeta
  /** Destructive families the operator explicitly asked to consider. */
  readonly destructive?: DestructiveRetentionOptions
}

/** Commit options: a backup directory is mandatory by type. */
export interface RetentionCommitOptions extends RetentionOptions {
  readonly dryRun: false
  readonly backupDir: string
}

/** Dry-run options. */
export interface RetentionPlanOptions extends RetentionOptions {
  readonly dryRun?: true
}

interface ResolvedDestructive {
  readonly artifacts: boolean
  readonly audit: boolean
  readonly artifactCutoff: number
  readonly auditCutoff: number
  readonly artifactWindow: number
  readonly auditWindow: number
}

interface FamilyInspection {
  readonly total: number
  readonly held: number
  readonly candidates: readonly string[]
}

function metaOf(options: RetentionOptions): OperationMeta {
  return options.meta ?? defineOperationMeta({ operationId: 'retention', correlationId: 'retention' })
}

function duration(value: unknown, field: string, meta: OperationMeta): Result<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_RETENTION_MS) {
    return fail(
      new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: retention window ${field} must be a safe integer of at least ${MIN_RETENTION_MS} ms`, {
        details: { field, reason: 'invalid-retention-window', minimumMs: MIN_RETENTION_MS },
      }),
      meta,
    )
  }
  return ok(value, meta)
}

function windowsOf(options: RetentionOptions, meta: OperationMeta): Result<{ readonly windows: RetentionWindows; readonly now: number }> {
  const windows = options.windows ?? DEFAULT_RETENTION_WINDOWS
  const board = duration(windows.boardOperationsOlderThanMs, 'boardOperationsOlderThanMs', meta)
  if (!board.ok) return board
  const outbox = duration(windows.outboxOlderThanMs, 'outboxOlderThanMs', meta)
  if (!outbox.ok) return outbox
  const inbox = duration(windows.inboxOlderThanMs, 'inboxOlderThanMs', meta)
  if (!inbox.ok) return inbox
  const now = options.now ?? Date.now()
  if (!Number.isSafeInteger(now) || now < 0) {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: retention clock must be a non-negative safe integer', {
      details: { reason: 'invalid-clock' },
    }), meta)
  }
  return ok(Object.freeze({
    windows: Object.freeze({
      boardOperationsOlderThanMs: board.value,
      outboxOlderThanMs: outbox.value,
      inboxOlderThanMs: inbox.value,
    }),
    now,
  }), meta)
}

function destructiveWindow(value: unknown, field: string, fallback: number, meta: OperationMeta): Result<number> {
  const window = value === undefined ? fallback : value
  if (typeof window !== 'number' || !Number.isSafeInteger(window) || window < MIN_DESTRUCTIVE_RETENTION_MS) {
    return fail(
      new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: destructive retention window ${field} must be a safe integer of at least ${MIN_DESTRUCTIVE_RETENTION_MS} ms`, {
        details: { field, reason: 'invalid-destructive-window', minimumMs: MIN_DESTRUCTIVE_RETENTION_MS },
      }),
      meta,
    )
  }
  return ok(window, meta)
}

function destructiveOf(
  options: RetentionOptions,
  now: number,
  meta: OperationMeta,
): Result<ResolvedDestructive | undefined> {
  const destructive = options.destructive
  if (destructive === undefined) return ok(undefined, meta)
  const artifacts = destructive.artifacts === true
  const audit = destructive.audit === true
  if (!artifacts && !audit) return ok(undefined, meta)
  const artifactWindow = destructiveWindow(destructive.artifactOlderThanMs, 'artifactOlderThanMs', DEFAULT_ARTIFACT_RETENTION_MS, meta)
  if (!artifactWindow.ok) return artifactWindow
  const auditWindow = destructiveWindow(destructive.auditOlderThanMs, 'auditOlderThanMs', DEFAULT_AUDIT_RETENTION_MS, meta)
  if (!auditWindow.ok) return auditWindow
  return ok(Object.freeze({
    artifacts,
    audit,
    artifactWindow: artifactWindow.value,
    auditWindow: auditWindow.value,
    artifactCutoff: Math.max(0, now - artifactWindow.value),
    auditCutoff: Math.max(0, now - auditWindow.value),
  }), meta)
}

function tableExists(reader: SqlReader, name: string): boolean {
  return reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined
}

function triggerExists(reader: SqlReader, name: string): boolean {
  return reader.get("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?", name) !== undefined
}

function cutoffOf(now: number, window: number): number {
  return Math.max(0, now - window)
}

function count(reader: SqlReader, sql: string, ...params: readonly (string | number)[]): number {
  const row = reader.get(sql, ...params)
  return Number(row?.['count'] ?? 0)
}

/** Artifact kinds whose loss is recovery or review evidence, not a bulky log. */
const PROTECTED_ARTIFACT_KINDS = Object.freeze([
  'diff',
  'test-report',
  'worker-report',
  'review-verdict',
  'gate-result',
  'gate-decision',
  'context-snapshot',
  'checkpoint',
  'design-doc',
  'manual-receipt',
  'command-receipt',
  'web-citation',
])

/**
 * SQL that marks an artifact as protected. Every optional table is checked
 * before its clause is added, so a database from an earlier build is held
 * conservatively instead of failing the whole retention pass.
 */
function artifactHoldClauses(reader: SqlReader): string[] {
  const clauses: string[] = []
  if (tableExists(reader, LEGAL_HOLD_TABLE)) {
    clauses.push(`EXISTS (
      SELECT 1 FROM ${LEGAL_HOLD_TABLE} h
      WHERE h.released_at IS NULL AND (
        (h.target_kind = 'artifact' AND h.target_id = a.artifact_id)
        OR (h.target_kind = 'task' AND a.task_id IS NOT NULL AND h.target_id = a.task_id)
        OR (h.target_kind = 'attempt' AND a.attempt_id IS NOT NULL AND h.target_id = a.attempt_id)
        OR (h.target_kind = 'workspace' AND h.target_id = a.workspace_id)
      )
    )`)
  }
  clauses.push(`a.kind IN (${PROTECTED_ARTIFACT_KINDS.map(() => '?').join(', ')})`)
  if (tableExists(reader, 'artifact_publish')) {
    clauses.push('EXISTS (SELECT 1 FROM artifact_publish p WHERE p.artifact_id = a.artifact_id)')
  }
  if (tableExists(reader, 'artifact_import')) {
    // A derived copy is provenance-bearing recovery evidence: deleting the
    // artifact but leaving `artifact_import` poisons a replay of the bundle.
    // Keep the pair together; an operator can remove both only through an
    // explicit future policy.
    clauses.push('EXISTS (SELECT 1 FROM artifact_import i WHERE i.artifact_id = a.artifact_id)')
  }
  if (tableExists(reader, 'attempt')) {
    clauses.push(
      "EXISTS (SELECT 1 FROM attempt x WHERE x.attempt_id = a.attempt_id AND x.settled_at IS NULL)",
    )
  }
  if (tableExists(reader, 'human_decision')) {
    clauses.push(
      "EXISTS (SELECT 1 FROM human_decision d WHERE d.task_id = a.task_id AND d.state = 'pending')",
    )
  }
  if (tableExists(reader, 'integration_operation')) {
    clauses.push(
      "EXISTS (SELECT 1 FROM integration_operation i WHERE i.task_id = a.task_id AND i.state NOT IN ('cancelled', 'done'))",
    )
  }
  if (tableExists(reader, 'review_claim')) {
    clauses.push(`EXISTS (
      SELECT 1 FROM review_claim r
      WHERE r.evidence LIKE '%' || a.artifact_id || '%'
         OR r.verdict LIKE '%' || a.artifact_id || '%'
         OR r.approval LIKE '%' || a.artifact_id || '%'
    )`)
  }
  if (tableExists(reader, 'human_decision')) {
    clauses.push("EXISTS (SELECT 1 FROM human_decision d WHERE d.document LIKE '%' || a.artifact_id || '%')")
  }
  if (tableExists(reader, 'integration_operation')) {
    clauses.push(`EXISTS (
      SELECT 1 FROM integration_operation i
      WHERE i.gates LIKE '%' || a.artifact_id || '%'
         OR i.refusal LIKE '%' || a.artifact_id || '%'
    )`)
  }
  clauses.push('EXISTS (SELECT 1 FROM audit_events e WHERE e.artifact_id = a.artifact_id)')
  return clauses
}

function artifactHoldSql(reader: SqlReader): { readonly sql: string; readonly params: readonly string[] } {
  const clauses = artifactHoldClauses(reader)
  return {
    sql: clauses.join(' OR '),
    params: PROTECTED_ARTIFACT_KINDS,
  }
}

function artifactInspection(reader: SqlReader, cutoff: number): FamilyInspection {
  const total = count(reader, 'SELECT COUNT(*) AS count FROM artifacts WHERE created_at < ?', cutoff)
  const holds = artifactHoldSql(reader)
  const rows = reader.all(
    `SELECT a.artifact_id AS artifact_id FROM artifacts a
     WHERE a.created_at < ? AND NOT (${holds.sql})
     ORDER BY a.created_at, a.artifact_id`,
    cutoff,
    ...holds.params,
  )
  const candidates = rows.map(row => String(row.artifact_id))
  return Object.freeze({ total, held: total - candidates.length, candidates: Object.freeze(candidates) })
}

function heldArtifactIds(reader: SqlReader): ReadonlySet<string> {
  const holds = artifactHoldSql(reader)
  const rows = reader.all(
    `SELECT a.artifact_id AS artifact_id FROM artifacts a WHERE (${holds.sql})`,
    ...holds.params,
  )
  return new Set(rows.map(row => String(row.artifact_id)))
}

interface OpenSets {
  readonly pendingTasks: ReadonlySet<string>
  readonly openAttempts: ReadonlySet<string>
  readonly knownAttempts: ReadonlySet<string>
  readonly openIntegrationTasks: ReadonlySet<string>
  readonly holds: readonly { readonly targetKind: string; readonly targetId: string }[]
}

function openSets(reader: SqlReader): OpenSets {
  const hasDecisions = tableExists(reader, 'human_decision')
  const pendingTasks = hasDecisions
    ? new Set(reader.all("SELECT DISTINCT task_id FROM human_decision WHERE state = 'pending'").map(row => String(row.task_id)))
    : new Set<string>()
  const openAttempts = tableExists(reader, 'attempt')
    ? new Set(reader.all('SELECT attempt_id FROM attempt WHERE settled_at IS NULL').map(row => String(row.attempt_id)))
    : new Set<string>()
  const knownAttempts = tableExists(reader, 'attempt')
    ? new Set(reader.all('SELECT attempt_id FROM attempt').map(row => String(row.attempt_id)))
    : new Set<string>()
  const openIntegrationTasks = tableExists(reader, 'integration_operation')
    ? new Set(reader.all("SELECT DISTINCT task_id FROM integration_operation WHERE state NOT IN ('cancelled', 'done')").map(row => String(row.task_id)))
    : new Set<string>()
  const holds = tableExists(reader, LEGAL_HOLD_TABLE)
    ? reader.all(`SELECT target_kind, target_id FROM ${LEGAL_HOLD_TABLE} WHERE released_at IS NULL`).map(row => Object.freeze({
        targetKind: String(row.target_kind),
        targetId: String(row.target_id),
      }))
    : []
  return Object.freeze({ pendingTasks, openAttempts, knownAttempts, openIntegrationTasks, holds })
}

function auditHeld(
  row: { readonly auditId: string; readonly taskId?: string; readonly attemptId?: string; readonly workspaceId: string; readonly artifactId?: string },
  sets: OpenSets,
  heldArtifacts: ReadonlySet<string>,
): boolean {
  if (row.taskId === undefined && row.attemptId === undefined) return true
  if (sets.holds.some(hold =>
    (hold.targetKind === 'audit' && hold.targetId === row.auditId)
    || (hold.targetKind === 'task' && row.taskId !== undefined && hold.targetId === row.taskId)
    || (hold.targetKind === 'attempt' && row.attemptId !== undefined && hold.targetId === row.attemptId)
    || (hold.targetKind === 'workspace' && hold.targetId === row.workspaceId))) return true
  if (row.artifactId !== undefined && heldArtifacts.has(row.artifactId)) return true
  if (row.taskId !== undefined && (sets.pendingTasks.has(row.taskId) || sets.openIntegrationTasks.has(row.taskId))) return true
  if (row.attemptId !== undefined) {
    // An audit row naming an attempt this store cannot find is recovery history
    // for an unknown run, not a terminal record: keep it.
    if (!sets.knownAttempts.has(row.attemptId)) return true
    if (sets.openAttempts.has(row.attemptId)) return true
  }
  return false
}

function auditInspection(reader: SqlReader, cutoff: number): FamilyInspection {
  const rows = reader.all(
    'SELECT audit_id, workspace_id, task_id, attempt_id, artifact_id FROM audit_events WHERE occurred_at < ? ORDER BY position',
    cutoff,
  )
  const sets = openSets(reader)
  const heldArtifacts = heldArtifactIds(reader)
  const candidates: string[] = []
  for (const row of rows) {
    const auditId = String(row.audit_id)
    const taskId = row.task_id === null || row.task_id === undefined ? undefined : String(row.task_id)
    const attemptId = row.attempt_id === null || row.attempt_id === undefined ? undefined : String(row.attempt_id)
    const artifactId = row.artifact_id === null || row.artifact_id === undefined ? undefined : String(row.artifact_id)
    if (auditHeld({
      auditId,
      workspaceId: String(row.workspace_id),
      ...(taskId === undefined ? {} : { taskId }),
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(artifactId === undefined ? {} : { artifactId }),
    }, sets, heldArtifacts)) continue
    candidates.push(auditId)
  }
  return Object.freeze({ total: rows.length, held: rows.length - candidates.length, candidates: Object.freeze(candidates) })
}

function destructiveSchemaProblems(reader: SqlReader, destructive: ResolvedDestructive): string | undefined {
  if (destructive.artifacts) {
    if (!tableExists(reader, 'artifact_tombstone')) return 'artifact-retention-schema-missing'
    if (!tableExists(reader, LEGAL_HOLD_TABLE)) return 'legal-hold-schema-missing'
  }
  if (destructive.audit) {
    if (!tableExists(reader, 'audit_tombstone')) return 'audit-retention-schema-missing'
    if (!triggerExists(reader, 'audit_events_no_delete')) return 'audit-retention-schema-missing'
    if (!tableExists(reader, LEGAL_HOLD_TABLE)) return 'legal-hold-schema-missing'
  }
  return undefined
}

function inspect(
  store: MyWorkStore,
  windows: RetentionWindows,
  now: number,
  destructive: ResolvedDestructive | undefined,
  meta: OperationMeta,
): Result<RetentionReport> {
  try {
    const boardCutoff = cutoffOf(now, windows.boardOperationsOlderThanMs)
    const outboxCutoff = cutoffOf(now, windows.outboxOlderThanMs)
    const inboxCutoff = cutoffOf(now, windows.inboxOlderThanMs)
    const persistence = createBoardPersistence(store)
    const facts = store.read(reader => {
      const hasBoard = tableExists(reader, 'board_operation')
      const hasOutbox = tableExists(reader, 'outbox')
      const hasInbox = tableExists(reader, 'inbox_dedup')
      const hasDecisions = tableExists(reader, 'human_decision')
      const hasPublish = tableExists(reader, 'artifact_publish')
      const hasTombstones = tableExists(reader, 'artifact_tombstone')
      const hasLegalHold = tableExists(reader, LEGAL_HOLD_TABLE)
      const schemaProblem = destructive === undefined ? undefined : destructiveSchemaProblems(reader, destructive)
      return {
        hasBoard,
        hasOutbox,
        hasInbox,
        hasDecisions,
        hasPublish,
        hasTombstones,
        hasLegalHold,
        schemaProblem,
        outboxPrunable: hasOutbox
          ? count(reader, "SELECT COUNT(*) AS count FROM outbox WHERE status = 'delivered' AND occurred_at < ?", outboxCutoff)
          : 0,
        inboxPrunable: hasInbox
          ? count(reader, 'SELECT COUNT(*) AS count FROM inbox_dedup WHERE processed_at < ?', inboxCutoff)
          : 0,
        pendingDecisions: hasDecisions
          ? count(reader, "SELECT COUNT(*) AS count FROM human_decision WHERE state = 'pending'")
          : 0,
        publishedArtifacts: hasPublish
          ? count(reader, 'SELECT COUNT(*) AS count FROM artifact_publish')
          : 0,
        legalHolds: hasLegalHold
          ? count(reader, `SELECT COUNT(*) AS count FROM ${LEGAL_HOLD_TABLE} WHERE released_at IS NULL`)
          : 0,
      }
    })
    if (facts.schemaProblem !== undefined) {
      return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: destructive retention is requested but its schema or legal-hold policy is absent', {
        details: { reason: facts.schemaProblem },
      }), meta)
    }
    const boardOperationsPrunable = facts.hasBoard ? persistence.countPrunableOperations(boardCutoff) : 0
    const unresolvedBoardOps = facts.hasBoard
      ? persistence.unresolvedOperations(boardCutoff, { limit: 101 }).length
      : 0
    let artifactCandidates = 0
    let artifactHeld = 0
    let artifactDeletable = 0
    let artifactReadFailed = false
    let auditCandidates = 0
    let auditHeld = 0
    let auditDeletable = 0
    let auditReadFailed = false
    if (destructive?.artifacts === true) {
      try {
        const inspection = store.read(reader => artifactInspection(reader, destructive.artifactCutoff))
        artifactCandidates = inspection.total
        artifactHeld = inspection.held
        artifactDeletable = inspection.candidates.length
      } catch {
        artifactReadFailed = true
      }
    } else if (facts.hasTombstones) {
      try {
        const window: ArtifactRetentionWindow = Object.freeze({ olderThan: cutoffOf(now, windows.outboxOlderThanMs) })
        artifactCandidates = store.read(reader => listArtifactDeletionCandidates(reader, window).candidates.length)
      } catch {
        artifactReadFailed = true
        artifactCandidates = 0
      }
    }
    if (destructive?.audit === true) {
      try {
        const inspection = store.read(reader => auditInspection(reader, destructive.auditCutoff))
        auditCandidates = inspection.total
        auditHeld = inspection.held
        auditDeletable = inspection.candidates.length
      } catch {
        auditReadFailed = true
        auditCandidates = 0
        auditHeld = 0
        auditDeletable = 0
      }
    }
    const held: string[] = []
    if (destructive?.artifacts !== true) held.push('artifacts: deletion-disabled-until-legal-hold')
    if (destructive?.audit !== true) held.push('audit: deletion-disabled-until-owner-policy')
    held.push(
      `board: unresolved=${unresolvedBoardOps} preserved`,
      `decisions: pending=${facts.pendingDecisions} preserved`,
    )
    if (!facts.hasPublish) held.push('artifacts: publication ledger absent')
    if (!facts.hasLegalHold) held.push('legal-hold: table absent')
    if (artifactReadFailed) held.push('artifacts: candidate read failed')
    if (auditReadFailed) held.push('audit: candidate read failed')
    const report: RetentionReport = Object.freeze({
      dryRun: true,
      now,
      boardOperationsPrunable,
      boardOperationsPruned: 0,
      outboxPrunable: facts.outboxPrunable,
      outboxPruned: 0,
      inboxPrunable: facts.inboxPrunable,
      inboxPruned: 0,
      unresolvedBoardOps,
      pendingDecisions: facts.pendingDecisions,
      artifactCandidates,
      publishedArtifacts: facts.publishedArtifacts,
      publishedArtifactsUnknown: !facts.hasPublish,
      legalHolds: facts.legalHolds,
      destructiveArtifacts: destructive?.artifacts === true,
      destructiveAudit: destructive?.audit === true,
      artifactHeld,
      artifactDeletable,
      artifactsDeleted: 0,
      auditCandidates,
      auditHeld,
      auditDeletable,
      auditDeleted: 0,
      held: Object.freeze(held),
    })
    return ok(report, meta)
  } catch (error) {
    return fail(
      new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: retention could not read the controller store', {
        details: { reason: 'retention-read-failed' },
      }),
      meta,
    )
  }
}

/** The plan of a destructive commit, recomputed inside the write transaction. */
function destructiveApply(store: MyWorkStore, destructive: ResolvedDestructive, now: number): { readonly artifacts: number; readonly audit: number } {
  return store.transaction(tx => {
    // Both inspections are taken against the state before either family is
    // deleted: an audit row that pointed at a now-deleted artifact must not
    // become deletable only because the artifact went first.
    const artifactPlan = destructive.artifacts ? artifactInspection(tx, destructive.artifactCutoff) : undefined
    const auditPlan = destructive.audit ? auditInspection(tx, destructive.auditCutoff) : undefined
    let artifacts = 0
    let audit = 0
    if (artifactPlan !== undefined) {
      const allowed = new Set(artifactPlan.candidates)
      for (const artifactId of allowed) {
        markArtifactForDeletion(tx, { artifactId, markedAt: now, reason: 'retention: legal-hold-clear' })
      }
      artifacts = pruneArtifacts(tx, { olderThan: destructive.artifactCutoff }, artifactId => allowed.has(artifactId)).deleted
    }
    if (auditPlan !== undefined) {
      const allowed = new Set(auditPlan.candidates)
      for (const auditId of allowed) {
        markAuditEntryForDeletion(tx, { auditId, markedAt: now, reason: 'retention: legal-hold-clear' })
      }
      audit = pruneAuditEntries(tx, { olderThan: destructive.auditCutoff }, auditId => allowed.has(auditId)).deleted
    }
    return Object.freeze({ artifacts, audit })
  })
}

/**
 * Inspect the retention families without writing anything: no backup, no
 * checkpoint, no tombstone, no delete. Artifacts and audit are counted for the
 * operator and, unless destructive retention was requested, listed in `held`.
 * @param options - store, windows, clock and optional destructive families.
 */
export function planRetention(options: RetentionPlanOptions): Result<RetentionReport> {
  const meta = metaOf(options)
  const resolved = windowsOf(options, meta)
  if (!resolved.ok) return resolved
  const destructive = destructiveOf(options, resolved.value.now, meta)
  if (!destructive.ok) return destructive
  return inspect(options.store, resolved.value.windows, resolved.value.now, destructive.value, meta)
}

/**
 * Commit retention: coherent controller backup first, then the safe families
 * and — only when explicitly requested — the legal-hold-filtered destructive
 * families. Artifact and audit rows are never touched without `destructive`.
 * @param options - store, windows, clock, destructive decision and backup directory.
 */
export async function applyRetention(options: RetentionCommitOptions): Promise<Result<RetentionReport>> {
  const meta = metaOf(options)
  const resolved = windowsOf(options, meta)
  if (!resolved.ok) return resolved
  if (options.dryRun !== false) {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: applyRetention requires an explicit commit', {
      details: { reason: 'commit-required' },
    }), meta)
  }
  if (typeof options.backupDir !== 'string' || options.backupDir.trim() === '') {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: retention commit requires a backup directory', {
      details: { reason: 'backup-required' },
    }), meta)
  }
  const destructive = destructiveOf(options, resolved.value.now, meta)
  if (!destructive.ok) return destructive
  const planned = inspect(options.store, resolved.value.windows, resolved.value.now, destructive.value, meta)
  if (!planned.ok) return planned
  const backupPath = join(options.backupDir, 'controller.sqlite')
  if (resolve(backupPath) === resolve(options.store.path)) {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: the live controller database cannot be its own backup', {
      details: { reason: 'backup-is-live-store' },
    }), meta)
  }
  if (existsSync(backupPath)) {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: retention backup destination already exists', {
      details: { reason: 'backup-exists' },
    }), meta)
  }
  let backup: CoherentBackupResult
  try {
    backup = await coherentSqliteBackup(options.store, backupPath)
  } catch (error) {
    return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: retention backup could not be written; nothing was deleted', {
      details: { reason: 'backup-failed' },
    }), meta)
  }
  const boardCutoff = cutoffOf(resolved.value.now, resolved.value.windows.boardOperationsOlderThanMs)
  const outboxCutoff = cutoffOf(resolved.value.now, resolved.value.windows.outboxOlderThanMs)
  const inboxCutoff = cutoffOf(resolved.value.now, resolved.value.windows.inboxOlderThanMs)
  let boardOperationsPruned = 0
  let outboxPruned = 0
  let inboxPruned = 0
  try {
    const hasBoard = options.store.read(reader => tableExists(reader, 'board_operation'))
    if (hasBoard) {
      boardOperationsPruned = createBoardPersistence(options.store).pruneOperations(boardCutoff)
    }
    let committedOutbox = 0
    let committedInbox = 0
    options.store.transaction(tx => {
      const hasOutbox = tableExists(tx, 'outbox')
      const hasInbox = tableExists(tx, 'inbox_dedup')
      if (hasOutbox) committedOutbox = pruneOutbox(tx, { olderThan: outboxCutoff }).deleted
      if (hasInbox) committedInbox = pruneInboxDedup(tx, { olderThan: inboxCutoff }).deleted
    })
    // Assign only after the transaction commits; a rollback must not report rows
    // that are still present.
    outboxPruned = committedOutbox
    inboxPruned = committedInbox
  } catch (error) {
    return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: retention deleted only part of the safe families; the backup is complete', {
      details: {
        reason: 'retention-partial',
        boardOperationsPruned,
        outboxPruned,
        inboxPruned,
        backupPath: backup.path,
      },
    }), meta)
  }
  let artifactsDeleted = 0
  let auditDeleted = 0
  if (destructive.value !== undefined) {
    try {
      const applied = destructiveApply(options.store, destructive.value, resolved.value.now)
      artifactsDeleted = applied.artifacts
      auditDeleted = applied.audit
    } catch (error) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: destructive retention did not commit; the backup is complete and the destructive families rolled back', {
        details: {
          reason: 'destructive-retention-failed',
          boardOperationsPruned,
          outboxPruned,
          inboxPruned,
          artifactsDeleted: 0,
          auditDeleted: 0,
          backupPath: backup.path,
        },
      }), meta)
    }
  }
  let walCheckpoint: WalCheckpointResult | undefined
  try {
    walCheckpoint = options.store.read(reader => walCheckpointPassive(reader))
  } catch {
    walCheckpoint = undefined
  }
  const report: RetentionReport = Object.freeze({
    dryRun: false,
    now: resolved.value.now,
    boardOperationsPrunable: planned.value.boardOperationsPrunable,
    boardOperationsPruned,
    outboxPrunable: planned.value.outboxPrunable,
    outboxPruned,
    inboxPrunable: planned.value.inboxPrunable,
    inboxPruned,
    unresolvedBoardOps: planned.value.unresolvedBoardOps,
    pendingDecisions: planned.value.pendingDecisions,
    artifactCandidates: planned.value.artifactCandidates,
    publishedArtifacts: planned.value.publishedArtifacts,
    publishedArtifactsUnknown: planned.value.publishedArtifactsUnknown,
    legalHolds: planned.value.legalHolds,
    destructiveArtifacts: planned.value.destructiveArtifacts,
    destructiveAudit: planned.value.destructiveAudit,
    artifactHeld: planned.value.artifactHeld,
    artifactDeletable: planned.value.artifactDeletable,
    artifactsDeleted,
    auditCandidates: planned.value.auditCandidates,
    auditHeld: planned.value.auditHeld,
    auditDeletable: planned.value.auditDeletable,
    auditDeleted,
    held: planned.value.held,
    backup,
    ...(walCheckpoint === undefined ? {} : { walCheckpoint }),
  })
  return ok(report, meta)
}
