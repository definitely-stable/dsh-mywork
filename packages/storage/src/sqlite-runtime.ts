/**
 * The SQLite library the store actually runs on, and whether it carries the
 * WAL-reset fix (S5-03).
 *
 * `node:sqlite` links the SQLite that ships inside the Node binary, so the
 * runtime — not this package — decides the library version. Upstream fixed a
 * rare race between concurrent WAL writers and checkpointers that could reset
 * the WAL under a reader (<https://sqlite.org/wal.html#walreset>) in 3.51.3
 * and backported the fix to the 3.50.x (3.50.7) and 3.44.x (3.44.6) branches.
 * A bare "at least 3.51.3" test would refuse those patched branches, and a
 * string comparison would order `3.9` after `3.10`; the predicate below does
 * neither. Upstream describes the race as rare, so an unsafe verdict is a
 * compatibility-policy fact, not evidence of corruption.
 * @module
 */

import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { StorageError } from './errors.ts'
import { openSqlite, type SqlExecutor } from './sql.ts'

/** A parsed `major.minor.patch` SQLite version. */
export type SqliteVersionTriple = readonly [major: number, minor: number, patch: number]

/** First release on the main line that carries the WAL-reset fix. */
export const SQLITE_WAL_RESET_FIXED_IN: SqliteVersionTriple = [3, 51, 3]

/**
 * Documented backports of the WAL-reset fix: on each listed `major.minor`
 * branch, `patch` and later are fixed.
 */
export const SQLITE_WAL_RESET_BACKPORTS: readonly SqliteVersionTriple[] = [
  [3, 50, 7],
  [3, 44, 6],
]

/** Why a version was judged safe or unsafe. */
export type SqliteWalResetCode =
  /** At or above {@link SQLITE_WAL_RESET_FIXED_IN}. */
  | 'fixed'
  /** On a backport branch at or above its patched release. */
  | 'backport'
  /** A release that predates the fix on its branch. */
  | 'vulnerable'
  /** The version string is not a SQLite version; nothing can be claimed. */
  | 'unparseable'

/** Verdict of {@link sqliteWalResetVerdict}. */
export interface SqliteWalResetVerdict {
  /** The version as given. */
  readonly version: string
  /** True only when the version provably carries the fix. */
  readonly safe: boolean
  /** Machine-readable reason. */
  readonly code: SqliteWalResetCode
  /** Human-readable reason, naming the release that would be safe. */
  readonly reason: string
}

/** What {@link readSqliteRuntime} observed about the linked SQLite. */
export interface SqliteRuntimeFingerprint {
  /** `process.versions.node`. */
  readonly node: string
  /** `process.versions.sqlite`, absent on a runtime that does not report it. */
  readonly processSqlite: string | undefined
  /** `SELECT sqlite_version()` on a live connection: the library actually linked. */
  readonly sqliteVersion: string
  /** `SELECT sqlite_source_id()`, absent when the library does not answer it. */
  readonly sqliteSourceId: string | undefined
  /** WAL-reset verdict for {@link sqliteVersion}. */
  readonly walReset: SqliteWalResetVerdict
}

/** Strict `major.minor.patch`, with SQLite's occasional fourth component tolerated. */
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/

/**
 * Parse a SQLite version string into numeric components.
 * @param version - e.g. `3.50.4`.
 * @returns the triple, or `undefined` when the string is not a version.
 */
export function parseSqliteVersion(version: string): SqliteVersionTriple | undefined {
  const match = VERSION_PATTERN.exec(version.trim())
  if (match === null) return undefined
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const
  return parts.every(Number.isSafeInteger) ? parts : undefined
}

/**
 * Order two versions component by component, numerically.
 * @returns a negative number, zero, or a positive number, like `Array#sort`.
 */
export function compareSqliteVersions(left: SqliteVersionTriple, right: SqliteVersionTriple): number {
  for (let index = 0; index < 3; index += 1) {
    const delta = left[index]! - right[index]!
    if (delta !== 0) return delta
  }
  return 0
}

/** `3.51.3`, for messages. */
function formatVersion(version: SqliteVersionTriple): string {
  return version.join('.')
}

/**
 * Decide whether a SQLite version carries the WAL-reset fix.
 *
 * Safe: the main-line fix or later, or a documented backport branch at or
 * above its patched release. Everything else — including an unparseable
 * string — is unsafe, because safety has to be proven, not assumed.
 * @param version - a SQLite version string, e.g. from `sqlite_version()`.
 * @returns the typed verdict.
 */
export function sqliteWalResetVerdict(version: string): SqliteWalResetVerdict {
  const parsed = parseSqliteVersion(version)
  const fixedIn = formatVersion(SQLITE_WAL_RESET_FIXED_IN)
  if (parsed === undefined) {
    return {
      version,
      safe: false,
      code: 'unparseable',
      reason: `"${version}" is not a SQLite version; the WAL-reset fix (${fixedIn}) cannot be confirmed`,
    }
  }
  if (compareSqliteVersions(parsed, SQLITE_WAL_RESET_FIXED_IN) >= 0) {
    return { version, safe: true, code: 'fixed', reason: `SQLite ${version} is at or above the WAL-reset fix ${fixedIn}` }
  }
  const branch = SQLITE_WAL_RESET_BACKPORTS.find(fix => fix[0] === parsed[0] && fix[1] === parsed[1])
  if (branch !== undefined && parsed[2] >= branch[2]) {
    return {
      version,
      safe: true,
      code: 'backport',
      reason: `SQLite ${version} carries the WAL-reset backport ${formatVersion(branch)}`,
    }
  }
  const remedy = branch === undefined
    ? `upgrade to ${fixedIn} or later`
    : `upgrade to ${formatVersion(branch)} on this branch, or ${fixedIn} or later`
  return {
    version,
    safe: false,
    code: 'vulnerable',
    reason: `SQLite ${version} predates the WAL-reset fix; ${remedy}`,
  }
}

/**
 * Read the SQLite the current runtime links and judge it.
 * @param database - an open connection to ask; without one a private
 *   in-memory connection is opened and closed.
 * @returns the runtime fingerprint, including the verdict for the linked
 *   library (`sqlite_version()`), which is authoritative over
 *   `process.versions.sqlite`.
 */
export function readSqliteRuntime(database?: DatabaseSync): SqliteRuntimeFingerprint {
  const connection = database ?? new DatabaseSync(':memory:')
  try {
    const row = connection.prepare('SELECT sqlite_version() AS version').get() as { version: string }
    let sourceId: string | undefined
    try {
      const source = connection.prepare('SELECT sqlite_source_id() AS id').get() as { id?: unknown } | undefined
      sourceId = typeof source?.id === 'string' ? source.id : undefined
    } catch {
      // A library built without `sqlite_source_id()` still has a version.
      sourceId = undefined
    }
    return {
      node: process.versions.node,
      processSqlite: process.versions.sqlite,
      sqliteVersion: row.version,
      sqliteSourceId: sourceId,
      walReset: sqliteWalResetVerdict(row.version),
    }
  } finally {
    if (database === undefined) connection.close()
  }
}

/** Observed result of a non-blocking `PRAGMA wal_checkpoint(PASSIVE)` (T17). */
export interface WalCheckpointResult {
  /** True when an open reader prevented checkpointing all WAL frames. */
  readonly busy: boolean
  /** Total frames currently present in the write-ahead log. */
  readonly logFrames: number
  /** Frames successfully copied back into the main database file. */
  readonly checkpointedFrames: number
  /** True only when the log is clear (`!busy` and all frames checkpointed). */
  readonly complete: boolean
}

/**
 * Run a non-blocking passive WAL checkpoint and report SQLite's actual busy
 * and frame counts instead of treating a non-throwing pragma as success.
 * @param executor - open SQLite store or connection.
 */
export function walCheckpointPassive(executor: Pick<SqlExecutor, 'get'>): WalCheckpointResult {
  const row = executor.get('PRAGMA wal_checkpoint(PASSIVE)') as
    | { readonly busy?: unknown; readonly log?: unknown; readonly checkpointed?: unknown }
    | undefined
  const busy = Number(row?.busy ?? 1) !== 0
  const logFrames = Math.max(0, Number(row?.log ?? 0))
  const checkpointedFrames = Math.max(0, Number(row?.checkpointed ?? 0))
  return Object.freeze({
    busy,
    logFrames,
    checkpointedFrames,
    complete: !busy && checkpointedFrames === logFrames,
  })
}

/** Result of a transactionally coherent SQLite snapshot backup (`VACUUM INTO`, T17). */
export interface CoherentBackupResult {
  /** Absolute path of the created single-file SQLite backup. */
  readonly path: string
  /** Linked SQLite version that produced the backup. */
  readonly sqliteVersion: string
  /** Resulting backup size in bytes. */
  readonly byteSize: number
}

/** Options accepted by {@link coherentSqliteBackup}. */
export interface CoherentBackupOptions {
  /** Lock wait budget in milliseconds; defaults to 5 000 ms. */
  readonly busyTimeoutMs?: number
}

/**
 * Create a self-contained, transactionally coherent single-file backup of an open
 * WAL store using SQLite `VACUUM INTO` rather than copying raw `.db` files
 * mid-journal. Refuses to overwrite an existing destination path.
 * @param store - open store carrying the source `path`.
 * @param destPath - non-existing target file path for the coherent backup.
 * @param options - optional busy timeout override.
 * @throws {StorageError} `invalid-input` on missing source, existing target, or invalid path.
 */
export async function coherentSqliteBackup(
  store: { readonly path: string },
  destPath: string,
  options: CoherentBackupOptions = {},
): Promise<CoherentBackupResult> {
  if (typeof destPath !== 'string' || destPath.trim().length === 0) {
    throw new StorageError('invalid-input', 'dsh-mywork: coherentSqliteBackup() requires a non-empty destination path')
  }
  const resolvedDest = resolve(destPath)
  if (existsSync(resolvedDest)) {
    throw new StorageError('invalid-input', `dsh-mywork: backup destination "${resolvedDest}" already exists`)
  }
  if (!existsSync(store.path)) {
    throw new StorageError('invalid-input', `dsh-mywork: source store "${store.path}" does not exist`)
  }
  mkdirSync(dirname(resolvedDest), { recursive: true })
  const connection = await openSqlite({
    path: store.path,
    busyTimeoutMs: options.busyTimeoutMs ?? 5_000,
  })
  try {
    connection.run('VACUUM INTO ?', resolvedDest)
  } finally {
    connection.close()
  }
  return Object.freeze({
    path: resolvedDest,
    sqliteVersion: readSqliteRuntime().sqliteVersion,
    byteSize: statSync(resolvedDest).size,
  })
}
