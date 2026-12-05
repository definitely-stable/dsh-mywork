/**
 * Derived-copy evidence import (D-31-1 = B).
 *
 * An evidence bundle is **not** an authoritative backup: its manifest carries
 * neither the original `correlationId` nor the original write time, and its
 * audit log is history written by the source deployment. This module therefore
 * never restores original ids and never appends audit rows. Every imported
 * artifact is stored under a deterministic `imp-…` identity and its provenance
 * is recorded in `artifact_import`; the bundle's audit is counted and left
 * unread by the target store. Authoritative recovery stays the coherent
 * database backup path (`mywork-ops backup`), as D-31-1 states.
 *
 * Idempotency is exact: the same bundle, source artifact and bytes always
 * derive the same target id, and a second import answers `skipped` instead of
 * writing a second copy. Any conflicting row — a different hash under the same
 * derived id, or an artifact with no import provenance — refuses the whole
 * import before the first insert.
 * @module
 */

import type { ArtifactKind, ArtifactPutRequest } from '@dsh-mywork/contracts'
import type { SqlReader, SqlRow } from '@dsh-mywork/storage'

import { putArtifact, sha256Hex } from './artifacts.ts'
import { EvidenceError } from './errors.ts'
import {
  ARTIFACT_IMPORT_SCHEMA_NAME,
  ARTIFACT_IMPORT_TABLE,
} from './import-schema.ts'
import {
  EVIDENCE_EXPORT_SCHEMA,
  readEvidenceExportBundle,
  type EvidenceExportBundle,
  type ExportedArtifactEntry,
} from './export.ts'
import type { EvidenceClock, EvidenceStore } from './store.ts'

/** Longest id chunk bound into one `IN (…)` statement. */
const ID_CHUNK = 400

const IMPORTED_ARTIFACT_PREFIX = 'imp-'

  /** What one source artifact of a bundle would land. */
export interface ImportArtifactPlan {
  /** Artifact id inside the bundle manifest. */
  readonly sourceArtifactId: string
  /** Deterministic derived id the import writes, or would write. */
  readonly derivedArtifactId: string
  /** True when an earlier run of this bundle already stored this derived copy. */
  readonly alreadyImported: boolean
  /** Hash of the source bytes before export redaction. */
  readonly sourceHash: string
  /** Hash of the bytes actually carried by the bundle. */
  readonly exportedHash: string
  /** True when the bundle redacted this artifact's text body. */
  readonly redacted: boolean
  readonly kind: ArtifactKind
  readonly workspaceId: string
  readonly contentType: string
  readonly size: number
  readonly originalSize: number
  readonly sourceCreatedAt: number
  readonly taskId?: string
  readonly attemptId?: string
  readonly reviewId?: string
}

/** What one plan found, without writing anything. */
export interface EvidenceImportPlan {
  /** Bundle schema the plan was made against. */
  readonly schema: string
  /** Canonical digest of the verified bundle. */
  readonly bundleDigest: string
  readonly artifacts: readonly ImportArtifactPlan[]
  /** Artifacts that were already imported by an earlier run of this bundle. */
  readonly skipped: number
  /** Artifacts whose text body was redacted during export. */
  readonly redacted: number
  /** Binary bodies the bundle did not text-scan. */
  readonly unscannedBinary: number
  /** Conflicting identities; a non-empty plan cannot be imported. */
  readonly conflicts: readonly string[]
  /** Audit entries the bundle carries. */
  readonly auditExported: number
  /** Audit entries this importer wrote; always zero by design. */
  readonly auditImported: 0
  /** Why audit is not imported, stated in the plan rather than implied. */
  readonly auditReason: 'authoritative-audit-not-imported'
  /** True when the bundle contains redacted bodies and the caller did not allow them. */
  readonly requiresRedactedFlag: boolean
}

/** Result of a real import. */
export interface EvidenceImportResult {
  readonly plan: EvidenceImportPlan
  readonly applied: boolean
  readonly imported: number
  readonly skipped: number
}

/** Inputs shared by {@link planEvidenceImport} and {@link importEvidenceBundle}. */
export interface EvidenceImportOptions {
  /** Directory written by {@link import('./export.ts').exportEvidenceBundle}. */
  readonly bundleDir: string
  /** Open target store carrying the evidence schema and `artifact_import`. */
  readonly store: EvidenceStore
  /** Default `true`: plan only. A real import is an explicit commit. */
  readonly dryRun?: boolean
  /** Default `false`: redacted bodies require an explicit operator decision. */
  readonly allowRedacted?: boolean
  /** Stamps `artifact_import.imported_at` and each derived `createdAt`. */
  readonly clock?: EvidenceClock
}

const systemClock: EvidenceClock = Object.freeze({ now: (): number => Date.now() })

/**
 * Deterministic derived id: `imp-` plus 32 hex characters (36 characters, inside
 * the 64-character evidence id bound). The source id is never reused.
 * @param bundleDigest - canonical bundle digest.
 * @param sourceArtifactId - manifest artifact id.
 * @param exportedHash - hash of the bytes the bundle carries.
 */
export function importedArtifactId(bundleDigest: string, sourceArtifactId: string, exportedHash: string): string {
  const digest = sha256Hex(new TextEncoder().encode(`${bundleDigest}\0${sourceArtifactId}\0${exportedHash}`))
  return `${IMPORTED_ARTIFACT_PREFIX}${digest.slice(0, 32)}`
}

/** The correlation id imported artifacts share: the bundle, not a workflow. */
export function importedCorrelationId(bundleDigest: string): string {
  return `${IMPORTED_ARTIFACT_PREFIX}${bundleDigest.slice(0, 32)}`
}

function chunks<T>(values: readonly T[], size: number): readonly (readonly T[])[] {
  const result: T[][] = []
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size))
  return result
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ')
}

interface StoredImportRow {
  readonly artifactId: string
  readonly bundleDigest: string
  readonly originalArtifactId: string
  readonly originalHash: string
  readonly exportedHash: string
  readonly redacted: boolean
}

function storedImportRows(reader: SqlReader, ids: readonly string[]): ReadonlyMap<string, StoredImportRow> {
  const rows = new Map<string, StoredImportRow>()
  for (const chunk of chunks(ids, ID_CHUNK)) {
    if (chunk.length === 0) continue
    for (const row of reader.all(
      `SELECT artifact_id, bundle_digest, original_artifact_id, original_hash, exported_hash, redacted
       FROM ${ARTIFACT_IMPORT_TABLE} WHERE artifact_id IN (${placeholders(chunk.length)})`,
      ...chunk,
    )) {
      const artifactId = String(row['artifact_id'])
      rows.set(artifactId, Object.freeze({
        artifactId,
        bundleDigest: String(row['bundle_digest']),
        originalArtifactId: String(row['original_artifact_id']),
        originalHash: String(row['original_hash']),
        exportedHash: String(row['exported_hash']),
        redacted: Number(row['redacted']) === 1,
      }))
    }
  }
  return rows
}

interface StoredArtifactRow {
  readonly artifactId: string
  readonly hash: string
  readonly kind: string
  readonly workspaceId: string
  readonly correlationId: string
  readonly contentType: string
  readonly size: number
  readonly taskId?: string
  readonly attemptId?: string
  readonly reviewId?: string
  readonly causationId?: string
}

function optionalText(row: SqlRow, field: string): string | undefined {
  const value = row[field]
  return value === null || value === undefined ? undefined : String(value)
}

function storedArtifactRows(reader: SqlReader, ids: readonly string[]): ReadonlyMap<string, StoredArtifactRow> {
  const rows = new Map<string, StoredArtifactRow>()
  for (const chunk of chunks(ids, ID_CHUNK)) {
    if (chunk.length === 0) continue
    for (const row of reader.all(
      `SELECT artifact_id, hash, kind, workspace_id, correlation_id, content_type, size, task_id, attempt_id, review_id, causation_id
       FROM artifacts WHERE artifact_id IN (${placeholders(chunk.length)})`,
      ...chunk,
    )) {
      const artifactId = String(row['artifact_id'])
      const taskId = optionalText(row, 'task_id')
      const attemptId = optionalText(row, 'attempt_id')
      const reviewId = optionalText(row, 'review_id')
      const causationId = optionalText(row, 'causation_id')
      rows.set(artifactId, Object.freeze({
        artifactId,
        hash: String(row['hash']),
        kind: String(row['kind']),
        workspaceId: String(row['workspace_id']),
        correlationId: String(row['correlation_id']),
        contentType: String(row['content_type']),
        size: Number(row['size']),
        ...(taskId === undefined ? {} : { taskId }),
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(reviewId === undefined ? {} : { reviewId }),
        ...(causationId === undefined ? {} : { causationId }),
      }))
    }
  }
  return rows
}

function assertImportSchema(reader: SqlReader): void {
  if (reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", ARTIFACT_IMPORT_TABLE) === undefined) {
    throw new EvidenceError(
      'schema-missing',
      `dsh-mywork: the database has no ${ARTIFACT_IMPORT_SCHEMA_NAME} schema; open it with the controller's allocated migrations`,
      { details: { expectedTable: ARTIFACT_IMPORT_TABLE } },
    )
  }
}

function planOf(
  reader: SqlReader,
  bundle: EvidenceExportBundle,
  allowRedacted: boolean,
): EvidenceImportPlan {
  assertImportSchema(reader)
  const planned = bundle.manifest.artifacts.map((entry: ExportedArtifactEntry) => ({
    sourceArtifactId: entry.artifactId,
    derivedArtifactId: importedArtifactId(bundle.bundleDigest, entry.artifactId, entry.exportedHash),
    sourceHash: entry.originalHash,
    exportedHash: entry.exportedHash,
    redacted: entry.redacted,
    kind: entry.kind,
    workspaceId: entry.workspaceId,
    contentType: entry.contentType,
    size: entry.size,
    originalSize: entry.originalSize,
    sourceCreatedAt: entry.createdAt,
    ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
    ...(entry.attemptId === undefined ? {} : { attemptId: entry.attemptId }),
    ...(entry.reviewId === undefined ? {} : { reviewId: entry.reviewId }),
  }))
  const ids = planned.map(entry => entry.derivedArtifactId)
  const imports = storedImportRows(reader, ids)
  const stored = storedArtifactRows(reader, ids)
  const conflicts: string[] = []
  let skipped = 0
  let redacted = 0
  const seen = new Set<string>()
  const artifacts: ImportArtifactPlan[] = []
  for (const artifact of planned) {
    if (seen.has(artifact.derivedArtifactId)) {
      conflicts.push(`derived id collision: ${artifact.derivedArtifactId}`)
      continue
    }
    seen.add(artifact.derivedArtifactId)
    if (artifact.redacted) redacted += 1
    const imported = imports.get(artifact.derivedArtifactId)
    const row = stored.get(artifact.derivedArtifactId)
    if (imported !== undefined) {
      const same = imported.bundleDigest === bundle.bundleDigest
        && imported.originalArtifactId === artifact.sourceArtifactId
        && imported.originalHash === artifact.sourceHash
        && imported.exportedHash === artifact.exportedHash
        && imported.redacted === artifact.redacted
      if (!same) {
        conflicts.push(`import provenance mismatch: ${artifact.derivedArtifactId}`)
        continue
      }
      if (row === undefined) {
        conflicts.push(`import provenance without artifact: ${artifact.derivedArtifactId}`)
        continue
      }
      skipped += 1
      artifacts.push(Object.freeze({ ...artifact, alreadyImported: true }))
      continue
    }
    if (row !== undefined) {
      conflicts.push(`artifact exists without import provenance: ${artifact.derivedArtifactId}`)
      continue
    }
    artifacts.push(Object.freeze({ ...artifact, alreadyImported: false }))
  }
  return Object.freeze({
    schema: EVIDENCE_EXPORT_SCHEMA,
    bundleDigest: bundle.bundleDigest,
    artifacts: Object.freeze(artifacts),
    skipped,
    redacted,
    unscannedBinary: bundle.verification.unscannedBinary,
    conflicts: Object.freeze(conflicts),
    auditExported: bundle.manifest.audit.length,
    auditImported: 0,
    auditReason: 'authoritative-audit-not-imported',
    requiresRedactedFlag: redacted > 0 && !allowRedacted,
  })
}

function requestOf(plan: ImportArtifactPlan, bundle: EvidenceExportBundle): ArtifactPutRequest {
  const bytes = bundle.artifacts.get(plan.sourceArtifactId)
  if (bytes === undefined) {
    throw new EvidenceError('invalid-input', `dsh-mywork: imported artifact "${plan.sourceArtifactId}" is missing its body`)
  }
  return Object.freeze({
    artifactId: plan.derivedArtifactId,
    kind: plan.kind,
    workspaceId: plan.workspaceId,
    correlationId: importedCorrelationId(bundle.bundleDigest),
    contentType: plan.contentType,
    bytes,
    // A derived copy is inspection evidence, not live workflow evidence. It
    // deliberately carries no source task/attempt/review ids: those ids could
    // name a local task and let an imported bundle satisfy that task's finish
    // criteria. The source ids remain in the import plan only; `artifact_import`
    // records the source artifact identity, not task/attempt/review links. An
    // authoritative restore is the coherent DB backup path. The source
    // `createdAt` is likewise not retained: `putArtifact` stamps the import time,
    // and the source time is not a substitute for an authoritative row.
  })
}

/**
 * Read a bundle and plan a derived-copy import without writing anything.
 * @param options - bundle, target store and redaction policy.
 * @throws {EvidenceError} for a missing/malformed bundle, a secret body, or a
 * missing import schema.
 */
export function planEvidenceImport(options: EvidenceImportOptions): EvidenceImportPlan {
  const bundle = readEvidenceExportBundle(options.bundleDir)
  return options.store.read(reader => planOf(reader, bundle, options.allowRedacted === true))
}

/**
 * Import a bundle as derived copies. Default is a dry run; a real import writes
 * every artifact and its provenance row in one transaction. Audit rows are never
 * written.
 * @param options - bundle, target store, redaction policy and clock.
 * @returns the plan, whether it applied, and the imported/skipped counts.
 * @throws {EvidenceError} when the plan has conflicts, a redacted body was not
 * allowed, or the bundle/schema is unusable.
 */
export function importEvidenceBundle(options: EvidenceImportOptions): EvidenceImportResult {
  const bundle = readEvidenceExportBundle(options.bundleDir)
  const clock = options.clock ?? systemClock
  const now = clock.now()
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: an import needs a non-negative safe clock reading')
  }
  if (options.dryRun !== false) {
    const plan = options.store.read(reader => planOf(reader, bundle, options.allowRedacted === true))
    return Object.freeze({ plan, applied: false, imported: 0, skipped: plan.skipped })
  }
  return options.store.transaction(tx => {
    const plan = planOf(tx, bundle, options.allowRedacted === true)
    if (plan.requiresRedactedFlag) {
      throw new EvidenceError(
        'invalid-input',
        'dsh-mywork: the bundle contains redacted copies; import requires an explicit allow-redacted decision',
        { details: { reason: 'redacted-copy-requires-explicit-flag', redacted: plan.redacted } },
      )
    }
    if (plan.conflicts.length > 0) {
      throw new EvidenceError(
        'artifact-conflict',
        'dsh-mywork: the bundle conflicts with artifacts already stored; nothing was imported',
        { details: { reason: 'import-conflict', conflicts: plan.conflicts } },
      )
    }
    let imported = 0
    for (const artifact of plan.artifacts) {
      if (artifact.alreadyImported) continue
      const request = requestOf(artifact, bundle)
      const result = putArtifact(tx, request, now)
      if (!result.created) {
        // A pre-existing row under this derived id would have been a conflict in
        // the plan; reaching here means the transaction no longer matches it.
        throw new EvidenceError(
          'artifact-conflict',
          `dsh-mywork: derived artifact "${artifact.derivedArtifactId}" already exists`,
          { details: { reason: 'import-conflict', artifactId: artifact.derivedArtifactId } },
        )
      }
      tx.run(
        `INSERT INTO ${ARTIFACT_IMPORT_TABLE}
          (artifact_id, bundle_digest, original_artifact_id, original_hash, exported_hash, redacted, manifest_schema, imported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        artifact.derivedArtifactId,
        plan.bundleDigest,
        artifact.sourceArtifactId,
        artifact.sourceHash,
        artifact.exportedHash,
        artifact.redacted ? 1 : 0,
        plan.schema,
        now,
      )
      imported += 1
    }
    return Object.freeze({ plan, applied: true, imported, skipped: plan.skipped })
  })
}
