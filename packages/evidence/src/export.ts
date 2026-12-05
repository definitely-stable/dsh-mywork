/**
 * T17 redacted evidence bundle export and manifest verification (`Q-39`).
 *
 * Exports immutable artifacts + append-only audit log from one consistent read
 * snapshot (never holding a SQLite write lock across disk I/O), redacts secret
 * patterns in UTF-8 bodies while distinguishing `originalHash` from
 * `exportedHash`, enforces strict relative-path containment (no `..`, no
 * absolute paths, no symlinks), and scans text bodies and audit metadata against
 * {@link SECRET_PATTERNS}. Binary bodies are copied byte-for-byte and reported
 * as `unscannedBinary`: this module never claims a binary payload is secret-free.
 * @module
 */

import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'

import {
  ARTIFACT_KINDS,
  AUDIT_ENTRY_FIELDS,
  type ArtifactKind,
  type AuditEntry,
  type AuditEventType,
} from '@dsh-mywork/contracts'
import type { SqlReader, SqlRow } from '@dsh-mywork/storage'

import { sha256Hex } from './artifacts.ts'
import { readAuditLog } from './audit.ts'
import { EvidenceError } from './errors.ts'
import {
  EVIDENCE_ID_SHAPE,
  MAX_ID_LENGTH,
  assertNoSecretMaterial,
  readContentType,
  readClosedRecord,
  readId,
  redactSecretText,
  validateAuditEntry,
} from './metadata.ts'
import type { EvidenceClock, EvidenceStore } from './store.ts'

/** Versioned schema identifier of exported evidence bundles (T17). */
export const EVIDENCE_EXPORT_SCHEMA = 'mywork.evidence-export.v1' as const

/** Relative directory name inside a bundle holding exported artifact payloads. */
const ARTIFACTS_SUBDIR = 'artifacts'

/** Filename of the bundle's root manifest. */
const MANIFEST_FILENAME = 'manifest.json'

/** Most artifacts one bundle may carry; keeps a malicious manifest bounded. */
const MAX_EXPORT_ARTIFACTS = 100_000

/** Most audit entries one bundle may carry. */
const MAX_EXPORT_AUDIT = 100_000

/** Largest single artifact body a bundle may carry (256 MiB). */
const MAX_EXPORT_ARTIFACT_BYTES = 256 * 1024 * 1024

/** Largest total artifact payload a bundle accepts (1 GiB). */
const MAX_EXPORT_TOTAL_BYTES = MAX_EXPORT_ARTIFACT_BYTES * 4

/** Largest manifest document accepted from disk (128 MiB). */
const MAX_MANIFEST_BYTES = 128 * 1024 * 1024

/** Lowercase SHA-256 shape. */
const HASH_SHAPE = /^[0-9a-f]{64}$/

/** One exported artifact entry inside the bundle manifest. */
export interface ExportedArtifactEntry {
  readonly artifactId: string
  readonly kind: ArtifactKind
  readonly workspaceId: string
  readonly contentType: string
  readonly originalHash: string
  readonly exportedHash: string
  readonly redacted: boolean
  readonly matchedShapes: readonly string[]
  readonly size: number
  readonly originalSize: number
  readonly createdAt: number
  readonly taskId?: string
  readonly attemptId?: string
  readonly reviewId?: string
  readonly path: string
}

/** Root manifest document written at `<outDir>/manifest.json`. */
export interface EvidenceExportManifest {
  readonly schema: typeof EVIDENCE_EXPORT_SCHEMA
  readonly exportedAt: number
  readonly artifacts: readonly ExportedArtifactEntry[]
  readonly audit: readonly Record<string, unknown>[]
}

/** Summary returned by {@link exportEvidenceBundle}. */
export interface EvidenceExportResult {
  readonly schema: typeof EVIDENCE_EXPORT_SCHEMA
  readonly outDir: string
  readonly manifestPath: string
  readonly exportedAt: number
  readonly artifactCount: number
  readonly redactedCount: number
  readonly auditCount: number
  /** True only when every row was read from one real SQLite snapshot. */
  readonly coherent: boolean
  /** Binary bodies copied without a text secret scan. */
  readonly unscannedBinary: number
}

/** Verification answer from {@link verifyEvidenceExport}. */
export interface EvidenceExportVerification {
  readonly ok: true
  readonly schema: typeof EVIDENCE_EXPORT_SCHEMA
  readonly artifactCount: number
  readonly redactedCount: number
  readonly auditCount: number
  /** Canonical digest of the verified manifest and its payload hashes. */
  readonly bundleDigest: string
  /** Binary bodies that were not text-scanned. */
  readonly unscannedBinary: number
}

/** Verified bundle contents returned by {@link readEvidenceExportBundle}. */
export interface EvidenceExportBundle {
  readonly manifest: EvidenceExportManifest
  readonly artifacts: ReadonlyMap<string, Uint8Array>
  readonly bundleDigest: string
  readonly verification: EvidenceExportVerification
}

function writeAtomicUtf8(targetPath: string, content: string | Uint8Array): void {
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tempPath, content)
  renameSync(tempPath, targetPath)
}

/**
 * Read a file only up to `limit` bytes. The size is checked before allocation,
 * and the read loop stops at the limit, so a manifest or artifact cannot OOM
 * the verifier before its declared bound is applied.
 */
function readBoundedFile(path: string, limit: number, label: string): Buffer {
  const size = statSync(path).size
  if (size > limit) {
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label} exceeds the accepted size`)
  }
  const buffer = Buffer.alloc(size)
  const descriptor = openSync(path, 'r')
  try {
    let offset = 0
    while (offset < size) {
      const read = readSync(descriptor, buffer, offset, size - offset, offset)
      if (read === 0) break
      offset += read
    }
    if (offset !== size) {
      throw new EvidenceError('invalid-input', `dsh-mywork: ${label} changed while it was being read`)
    }
    return buffer
  } finally {
    closeSync(descriptor)
  }
}

function safeInteger(value: unknown, field: string, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label}.${field} must be a non-negative safe integer`, {
      details: { field },
    })
  }
  return value
}

function readHash(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || !HASH_SHAPE.test(value)) {
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label}.${field} must be a lowercase SHA-256`, {
      details: { field },
    })
  }
  return value
}

function readKind(value: unknown, field: string, label: string): ArtifactKind {
  if (typeof value !== 'string' || !(ARTIFACT_KINDS as readonly string[]).includes(value)) {
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label}.${field} is not a declared artifact kind`, {
      details: { field },
    })
  }
  return value as ArtifactKind
}

function readString(value: unknown, field: string, label: string, maxLength = 128): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label}.${field} must be a non-empty string of at most ${maxLength} characters`, {
      details: { field },
    })
  }
  return value
}

/**
 * Resolve `relPath` strictly inside `baseDir`. Refuses empty strings, NUL bytes,
 * leading slashes, Windows drive prefixes, `..` traversal segments, and symlinks
 * in any existing segment of the path.
 */
function safeExportRelativePath(baseDir: string, relPath: string, checkSymlink: boolean): string {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\0')) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: export manifest path must be a non-empty relative path')
  }
  if (isAbsolute(relPath) || win32.isAbsolute(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw new EvidenceError('invalid-input', `dsh-mywork: export manifest must not carry absolute path "${relPath}"`)
  }
  const segments = relPath.split(/[\\/]+/)
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new EvidenceError('invalid-input', `dsh-mywork: export manifest path escapes bundle root: "${relPath}"`)
  }
  const root = resolve(baseDir)
  const target = resolve(root, ...segments)
  const rel = relative(root, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new EvidenceError('invalid-input', `dsh-mywork: export manifest path escapes bundle root: "${relPath}"`)
  }
  if (checkSymlink) {
    let current = root
    for (const segment of segments) {
      current = join(current, segment)
      if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
        throw new EvidenceError('invalid-input', `dsh-mywork: export path must not cross a symlink: "${relPath}"`)
      }
    }
  }
  return target
}

function tryDecodeUtf8(bytes: Uint8Array, contentType: string): string | undefined {
  const normalized = contentType.toLowerCase().split(';')[0]?.trim() ?? ''
  const isText = normalized.startsWith('text/')
    || normalized === 'application/json'
    || normalized.endsWith('+json')
    || normalized === 'application/xml'
    || normalized.endsWith('+xml')
    || normalized === 'application/javascript'
  if (!isText) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

function scanObjectForSecrets(record: Record<string, unknown>, contextLabel: string): void {
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') assertNoSecretMaterial(value, `${contextLabel}.${key}`)
  }
}

/**
 * Read artifacts and audit events from one consistent snapshot.
 *
 * `snapshot` is preferred because `read()` runs each statement in its own
 * implicit transaction; a writer that commits between the artifacts query and
 * the audit query would otherwise produce a bundle whose parts never coexisted.
 * A structural store without `snapshot` keeps the old behavior and the caller
 * reports `coherent: false` instead of pretending.
 */
function readSnapshot(
  store: EvidenceStore,
): { readonly rawArtifacts: readonly SqlRow[]; readonly auditRows: readonly AuditEntry[]; readonly coherent: boolean } {
  const read = typeof store.snapshot === 'function'
    ? (body: (reader: SqlReader) => unknown) => store.snapshot!(body)
    : (body: (reader: SqlReader) => unknown) => store.read(body)
  const coherent = typeof store.snapshot === 'function'
  return read(reader => {
    const summary = reader.get(
      'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total, COALESCE(MAX(size), 0) AS largest FROM artifacts',
    )
    const artifactCount = Number(summary?.['count'] ?? 0)
    const totalSize = Number(summary?.['total'] ?? 0)
    const largestSize = Number(summary?.['largest'] ?? 0)
    if (artifactCount > MAX_EXPORT_ARTIFACTS) {
      throw new EvidenceError('invalid-input', 'dsh-mywork: the artifact store exceeds the export entry limit')
    }
    if (largestSize > MAX_EXPORT_ARTIFACT_BYTES || totalSize > MAX_EXPORT_TOTAL_BYTES) {
      throw new EvidenceError('invalid-input', 'dsh-mywork: the artifact store exceeds the export size limit')
    }
    const auditCount = Number(reader.get('SELECT COUNT(*) AS count FROM audit_events')?.['count'] ?? 0)
    if (auditCount > MAX_EXPORT_AUDIT) {
      throw new EvidenceError('invalid-input', 'dsh-mywork: the audit log exceeds the export entry limit')
    }
    const rawArtifacts = reader.all(
      'SELECT artifact_id, hash, kind, workspace_id, content_type, size, created_at, task_id, attempt_id, review_id, bytes '
      + 'FROM artifacts ORDER BY created_at, artifact_id',
    ) as SqlRow[]
    // `readAuditLog` accepts `SqlExecutor`, while only invoking `all` over `audit_events`.
    const auditRows = readAuditLog(reader as unknown as Parameters<typeof readAuditLog>[0], {}) as readonly AuditEntry[]
    return { rawArtifacts, auditRows, coherent }
  }) as { readonly rawArtifacts: readonly SqlRow[]; readonly auditRows: readonly AuditEntry[]; readonly coherent: boolean }
}

/**
 * Read the artifact and audit rows coherently and write a redacted,
 * manifest-complete export bundle to `outDir`.
 */
export function exportEvidenceBundle(
  store: EvidenceStore,
  outDir: string,
  clock: EvidenceClock = { now: (): number => Date.now() },
): EvidenceExportResult {
  if (typeof outDir !== 'string' || outDir.trim().length === 0) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: exportEvidenceBundle() requires an output directory')
  }
  const resolvedOut = resolve(outDir)
  const snapshot = readSnapshot(store)
  const rawArtifacts = snapshot.rawArtifacts
  const auditRows = snapshot.auditRows

  mkdirSync(join(resolvedOut, ARTIFACTS_SUBDIR), { recursive: true })
  const exportedAt = clock.now()
  const entries: ExportedArtifactEntry[] = []
  let redactedCount = 0
  let unscannedBinary = 0
  let exportedBytes = 0

  for (const row of rawArtifacts) {
    const artifactId = String(row['artifact_id'])
    const storedHash = String(row['hash'])
    const contentType = String(row['content_type'])
    const rawBytes = row['bytes'] as Uint8Array
    if (sha256Hex(rawBytes) !== storedHash) {
      throw new EvidenceError('hash-mismatch', `dsh-mywork: stored artifact "${artifactId}" failed integrity verification`)
    }

    let finalBytes = rawBytes
    let redacted = false
    let matchedShapes: readonly string[] = Object.freeze([])
    const decoded = tryDecodeUtf8(rawBytes, contentType)
    if (decoded === undefined) {
      unscannedBinary += 1
    } else {
      const result = redactSecretText(decoded)
      assertNoSecretMaterial(result.text, `export.artifact.${artifactId}`)
      if (result.redacted) {
        finalBytes = new TextEncoder().encode(result.text)
        redacted = true
        matchedShapes = result.matchedShapes
        redactedCount += 1
      }
    }

    const exportedHash = sha256Hex(finalBytes)
    if (finalBytes.byteLength > MAX_EXPORT_ARTIFACT_BYTES) {
      throw new EvidenceError('invalid-input', `dsh-mywork: artifact "${artifactId}" exceeds the export size limit after redaction`)
    }
    exportedBytes += finalBytes.byteLength
    if (exportedBytes > MAX_EXPORT_TOTAL_BYTES) {
      throw new EvidenceError('invalid-input', 'dsh-mywork: the exported payload exceeds the accepted total size after redaction')
    }
    // The evidence id shape allows `:` (review ids use it), and a colon is an
    // NTFS alternate-data-stream separator on Windows. The manifest keeps the
    // real artifactId; the payload filename is a filesystem-safe digest.
    const fileKey = sha256Hex(new TextEncoder().encode(artifactId))
    const relPath = `${ARTIFACTS_SUBDIR}/${fileKey}.bin`
    const filePath = safeExportRelativePath(resolvedOut, relPath, true)
    writeAtomicUtf8(filePath, finalBytes)

    entries.push(Object.freeze({
      artifactId,
      kind: String(row['kind']) as ArtifactKind,
      workspaceId: String(row['workspace_id']),
      contentType,
      originalHash: storedHash,
      exportedHash,
      redacted,
      matchedShapes,
      size: finalBytes.byteLength,
      originalSize: rawBytes.byteLength,
      createdAt: Number(row['created_at']),
      ...(row['task_id'] === null || row['task_id'] === undefined ? {} : { taskId: String(row['task_id']) }),
      ...(row['attempt_id'] === null || row['attempt_id'] === undefined ? {} : { attemptId: String(row['attempt_id']) }),
      ...(row['review_id'] === null || row['review_id'] === undefined ? {} : { reviewId: String(row['review_id']) }),
      path: relPath,
    }))
  }

  const sanitizedAudit = auditRows.map(entry => {
    const record: Record<string, unknown> = {
      schema: entry.schema,
      auditId: entry.auditId,
      type: entry.type as AuditEventType,
      workspaceId: entry.workspaceId,
      correlationId: entry.correlationId,
      occurredAt: entry.occurredAt,
      ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
      ...(entry.attemptId === undefined ? {} : { attemptId: entry.attemptId }),
      ...(entry.reviewId === undefined ? {} : { reviewId: entry.reviewId }),
      ...(entry.agentId === undefined ? {} : { agentId: entry.agentId }),
      ...(entry.artifactId === undefined ? {} : { artifactId: entry.artifactId }),
      ...(entry.causationId === undefined ? {} : { causationId: entry.causationId }),
    }
    scanObjectForSecrets(record, `export.audit.${entry.auditId}`)
    return Object.freeze(record)
  })

  const manifest: EvidenceExportManifest = Object.freeze({
    schema: EVIDENCE_EXPORT_SCHEMA,
    exportedAt,
    artifacts: Object.freeze(entries),
    audit: Object.freeze(sanitizedAudit),
  })
  const manifestPath = join(resolvedOut, MANIFEST_FILENAME)
  writeAtomicUtf8(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  return Object.freeze({
    schema: EVIDENCE_EXPORT_SCHEMA,
    outDir: resolvedOut,
    manifestPath,
    exportedAt,
    artifactCount: entries.length,
    redactedCount,
    auditCount: sanitizedAudit.length,
    coherent: snapshot.coherent,
    unscannedBinary,
  })
}

/** Canonical JSON with sorted object keys; arrays keep their caller-defined order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(entry => canonicalJson(entry)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

function auditEntryOf(raw: unknown, label: string): AuditEntry {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label} must be an object`)
  }
  const entry = readClosedRecord(raw, AUDIT_ENTRY_FIELDS, label)
  scanObjectForSecrets(entry, label)
  try {
    return validateAuditEntry({
      schema: entry['schema'],
      auditId: entry['auditId'],
      type: entry['type'],
      workspaceId: entry['workspaceId'],
      correlationId: entry['correlationId'],
      occurredAt: entry['occurredAt'],
      ...(entry['taskId'] === undefined ? {} : { taskId: entry['taskId'] }),
      ...(entry['attemptId'] === undefined ? {} : { attemptId: entry['attemptId'] }),
      ...(entry['reviewId'] === undefined ? {} : { reviewId: entry['reviewId'] }),
      ...(entry['agentId'] === undefined ? {} : { agentId: entry['agentId'] }),
      ...(entry['artifactId'] === undefined ? {} : { artifactId: entry['artifactId'] }),
      ...(entry['causationId'] === undefined ? {} : { causationId: entry['causationId'] }),
    })
  } catch (error) {
    if (error instanceof EvidenceError) throw error
    throw new EvidenceError('invalid-input', `dsh-mywork: ${label} is not a valid audit entry`)
  }
}

/**
 * Read and strictly verify one evidence bundle: schema, sizes, identifiers,
 * path containment, hashes, duplicate identities, text secret scan, and audit
 * shape. This is the single manifest gate; `verifyEvidenceExport` and any
 * future importer use it rather than re-parsing with different rules.
 * @param bundleDir - directory written by {@link exportEvidenceBundle}.
 * @returns the verified manifest, artifact bytes and canonical digest.
 * @throws {EvidenceError} `invalid-input` or `hash-mismatch` on any violation.
 */
export function readEvidenceExportBundle(bundleDir: string): EvidenceExportBundle {
  if (typeof bundleDir !== 'string' || bundleDir.trim().length === 0) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: readEvidenceExportBundle() requires a bundle directory')
  }
  const resolvedDir = resolve(bundleDir)
  const manifestPath = safeExportRelativePath(resolvedDir, MANIFEST_FILENAME, true)
  if (!existsSync(manifestPath)) {
    throw new EvidenceError('invalid-input', `dsh-mywork: manifest missing in "${resolvedDir}"`)
  }
  const manifestBytes = readBoundedFile(manifestPath, MAX_MANIFEST_BYTES, 'export manifest')
  let raw: unknown
  try {
    raw = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new EvidenceError('invalid-input', 'dsh-mywork: export manifest is not valid JSON')
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: export manifest must be an object')
  }
  const manifest = raw as Record<string, unknown>
  if (manifest['schema'] !== EVIDENCE_EXPORT_SCHEMA) {
    throw new EvidenceError('invalid-input', `dsh-mywork: unknown export schema "${String(manifest['schema'])}"`)
  }
  const exportedAt = safeInteger(manifest['exportedAt'], 'exportedAt', 'export manifest')
  if (!Array.isArray(manifest['artifacts']) || !Array.isArray(manifest['audit'])) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: export manifest missing artifacts or audit arrays')
  }
  if (manifest['artifacts'].length > MAX_EXPORT_ARTIFACTS || manifest['audit'].length > MAX_EXPORT_AUDIT) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: export manifest exceeds the accepted entry count')
  }

  const seenArtifacts = new Set<string>()
  const seenPaths = new Set<string>()
  const artifacts = new Map<string, Uint8Array>()
  const artifactEntries: ExportedArtifactEntry[] = []
  let redactedCount = 0
  let unscannedBinary = 0
  let totalBytes = 0

  for (const item of manifest['artifacts']) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new EvidenceError('invalid-input', 'dsh-mywork: export artifact entry must be an object')
    }
    const entry = item as Record<string, unknown>
    const artifactId = readId(entry, 'artifactId', 'export artifact')
    if (seenArtifacts.has(artifactId)) {
      throw new EvidenceError('invalid-input', `dsh-mywork: duplicate artifact "${artifactId}" in export manifest`)
    }
    seenArtifacts.add(artifactId)
    const kind = readKind(entry['kind'], 'kind', 'export artifact')
    const workspaceId = readId(entry, 'workspaceId', 'export artifact')
    const contentType = readContentType(entry, 'contentType', 'export artifact')
    const originalHash = readHash(entry['originalHash'], 'originalHash', 'export artifact')
    const exportedHash = readHash(entry['exportedHash'], 'exportedHash', 'export artifact')
    const redacted = entry['redacted']
    if (typeof redacted !== 'boolean') {
      throw new EvidenceError('invalid-input', `dsh-mywork: artifact "${artifactId}" has invalid redacted flag`)
    }
    const size = safeInteger(entry['size'], 'size', 'export artifact', MAX_EXPORT_ARTIFACT_BYTES)
    const originalSize = safeInteger(entry['originalSize'], 'originalSize', 'export artifact', MAX_EXPORT_ARTIFACT_BYTES)
    const createdAt = safeInteger(entry['createdAt'], 'createdAt', 'export artifact')
    const relPath = readString(entry['path'], 'path', 'export artifact', 512)
    if (seenPaths.has(relPath)) {
      throw new EvidenceError('invalid-input', `dsh-mywork: duplicate path "${relPath}" in export manifest`)
    }
    seenPaths.add(relPath)
    const fullPath = safeExportRelativePath(resolvedDir, relPath, true)
    if (!existsSync(fullPath)) {
      throw new EvidenceError('invalid-input', `dsh-mywork: exported artifact file missing: "${relPath}"`)
    }
    const bytes = readBoundedFile(fullPath, MAX_EXPORT_ARTIFACT_BYTES, `exported artifact "${artifactId}"`)
    const actualHash = sha256Hex(bytes)
    if (actualHash !== exportedHash) {
      throw new EvidenceError('hash-mismatch', `dsh-mywork: exported artifact "${artifactId}" hash mismatch`)
    }
    if (bytes.byteLength !== size) {
      throw new EvidenceError('invalid-input', `dsh-mywork: exported artifact "${artifactId}" size mismatch`)
    }
    totalBytes += bytes.byteLength
    if (totalBytes > MAX_EXPORT_TOTAL_BYTES) {
      throw new EvidenceError('invalid-input', 'dsh-mywork: export bundle exceeds the accepted total size')
    }
    if (redacted) {
      redactedCount += 1
      if (originalHash === exportedHash) {
        throw new EvidenceError(
          'invalid-input',
          `dsh-mywork: redacted artifact "${artifactId}" cannot declare exportedHash equal to originalHash`,
        )
      }
    } else if (originalHash !== exportedHash) {
      throw new EvidenceError('invalid-input', `dsh-mywork: unredacted artifact "${artifactId}" hash mismatch`)
    }
    const text = tryDecodeUtf8(bytes, contentType)
    if (text === undefined) unscannedBinary += 1
    else assertNoSecretMaterial(text, `import.artifact.${artifactId}`)
    if (artifacts.has(artifactId)) {
      throw new EvidenceError('invalid-input', `dsh-mywork: duplicate artifact "${artifactId}" in export manifest`)
    }
    artifacts.set(artifactId, bytes)
    artifactEntries.push(Object.freeze({
      artifactId,
      kind,
      workspaceId,
      contentType,
      originalHash,
      exportedHash,
      redacted,
      matchedShapes: Object.freeze(Array.isArray(entry['matchedShapes'])
        ? entry['matchedShapes'].filter((shape): shape is string => typeof shape === 'string')
        : []),
      size,
      originalSize,
      createdAt,
      ...(entry['taskId'] === undefined ? {} : { taskId: readId(entry, 'taskId', 'export artifact') }),
      ...(entry['attemptId'] === undefined ? {} : { attemptId: readId(entry, 'attemptId', 'export artifact') }),
      ...(entry['reviewId'] === undefined ? {} : { reviewId: readId(entry, 'reviewId', 'export artifact') }),
      path: relPath,
    }))
  }

  const seenAudit = new Set<string>()
  const auditEntries: Record<string, unknown>[] = []
  for (const item of manifest['audit']) {
    const entry = auditEntryOf(item, 'export audit')
    if (seenAudit.has(entry.auditId)) {
      throw new EvidenceError('invalid-input', `dsh-mywork: duplicate audit id "${entry.auditId}" in export manifest`)
    }
    seenAudit.add(entry.auditId)
    // Keep the validated closed record, never the raw object: unknown keys or
    // nested values the validator did not read must not survive verification.
    auditEntries.push(Object.freeze({ ...entry }))
  }

  const verifiedManifest: EvidenceExportManifest = Object.freeze({
    schema: EVIDENCE_EXPORT_SCHEMA,
    exportedAt,
    artifacts: Object.freeze(artifactEntries),
    audit: Object.freeze(auditEntries),
  })
  const bundleDigest = sha256Hex(new TextEncoder().encode(canonicalJson(verifiedManifest)))
  const verification: EvidenceExportVerification = Object.freeze({
    ok: true,
    schema: EVIDENCE_EXPORT_SCHEMA,
    artifactCount: artifactEntries.length,
    redactedCount,
    auditCount: auditEntries.length,
    bundleDigest,
    unscannedBinary,
  })
  return Object.freeze({ manifest: verifiedManifest, artifacts, bundleDigest, verification })
}

/**
 * Verify an exported evidence bundle prior to import/inspection. Delegates to
 * {@link readEvidenceExportBundle}; the returned counts are the verified ones.
 */
export function verifyEvidenceExport(bundleDir: string): EvidenceExportVerification {
  return readEvidenceExportBundle(bundleDir).verification
}

/** Largest identifier length used by a bundle entry other than artifact/audit ids. */
const DOMAIN_ID_MAX_LENGTH = 128

/** Hash shape helper kept exported for tests that assert identity math. */
export function evidenceBundleDigest(bundle: Pick<EvidenceExportBundle, 'manifest'>): string {
  return sha256Hex(new TextEncoder().encode(canonicalJson(bundle.manifest)))
}

/** Re-export the domain id length so callers do not duplicate the literal. */
export const EVIDENCE_EXPORT_DOMAIN_ID_MAX_LENGTH = DOMAIN_ID_MAX_LENGTH

/** Re-export the evidence id shape for manifest readers. */
export { EVIDENCE_ID_SHAPE, MAX_ID_LENGTH }
