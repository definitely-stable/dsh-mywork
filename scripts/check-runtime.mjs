#!/usr/bin/env node
/**
 * Production runtime gate (S5-03): refuse a Node runtime whose linked SQLite
 * lacks the WAL-reset fix, or that is not on the supported Node line.
 *
 * Policy: Node 24.22.1 is the pinned production/release runtime. Node 22.19.0
 * bundles SQLite 3.50.4, which predates the fix (3.51.3; backports 3.50.7 and
 * 3.44.6), so the Node 22 line is historical compatibility only and is refused
 * here until a patched Node 22 release is measured and pinned. A Node 24 patch
 * above the pin is accepted when its SQLite is safe, but reported as
 * `pinned: false` — it is not claimed as tested.
 *
 * The script prints the runtime fingerprint as one JSON object on stdout and
 * exits 0 when accepted, 1 when refused (the reasons go to stderr as well).
 * It depends on nothing but Node itself, so it runs before `pnpm install` —
 * the negative CI job `node22-refusal` uses that to prove the refusal on the
 * real unsafe runtime. That job is a NEGATIVE CONTROL, not Node 22 support:
 * it never installs, builds or claims Node 22 compatibility (D-06/P-08).
 *
 * Usage: node scripts/check-runtime.mjs
 */

import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

/** The pinned, tested production runtime; CI, `engines` and README follow it. */
export const PINNED_NODE = '24.22.1'
/** The only accepted Node major line. */
export const SUPPORTED_NODE_MAJOR = 24

/** Main-line WAL-reset fix and its documented branch backports. */
const WAL_RESET_FIXED_IN = [3, 51, 3]
const WAL_RESET_BACKPORTS = [
  [3, 50, 7],
  [3, 44, 6],
]

/**
 * `major.minor.patch` (a fourth component tolerated) as numbers, or undefined.
 * Like `parseSqliteVersion`, a component too large to be an exact integer is
 * not a version.
 */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/.exec(String(version).trim())
  if (match === null) return undefined
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
  return parts.every(Number.isSafeInteger) ? parts : undefined
}

/** Numeric component-wise comparison; never lexicographic. */
function compare(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

/**
 * Same rule as `sqliteWalResetVerdict` in `@dsh-mywork/storage`, duplicated so
 * the gate needs no build; `tests/storage/sqlite-runtime.test.mjs` pins both to
 * the same answers.
 */
export function walResetSafe(version) {
  const parsed = parseVersion(version)
  if (parsed === undefined) return false
  if (compare(parsed, WAL_RESET_FIXED_IN) >= 0) return true
  const branch = WAL_RESET_BACKPORTS.find(fix => fix[0] === parsed[0] && fix[1] === parsed[1])
  return branch !== undefined && parsed[2] >= branch[2]
}

/**
 * Apply the policy to given runtime facts. Pure, so the Node-line rules are
 * testable on any runtime, not only on the one CI happens to start.
 * @param facts - `node` (a Node version), `sqliteVersion` (as `sqlite_version()`
 *   reports it), and optionally `sqliteSourceId` and `processSqlite`.
 * @returns the fingerprint printed by the CLI.
 */
export function runtimeVerdict({ node, sqliteVersion, sqliteSourceId = null, processSqlite = null }) {
  const nodeParsed = parseVersion(node)
  const pinnedParsed = parseVersion(PINNED_NODE)
  const sqliteSafe = walResetSafe(sqliteVersion)

  const reasons = []
  if (nodeParsed === undefined || nodeParsed[0] !== SUPPORTED_NODE_MAJOR) {
    reasons.push(`Node ${node} is not on the supported production line (Node ${SUPPORTED_NODE_MAJOR}, pinned ${PINNED_NODE})`)
  } else if (compare(nodeParsed, pinnedParsed) < 0) {
    reasons.push(`Node ${node} is older than the pinned production runtime ${PINNED_NODE}`)
  }
  if (!sqliteSafe) {
    reasons.push(
      `SQLite ${sqliteVersion} predates the WAL-reset fix (3.51.3, or backports 3.50.7 / 3.44.6; https://sqlite.org/wal.html#walreset)`,
    )
  }

  return {
    node,
    pinnedNode: PINNED_NODE,
    pinned: node === PINNED_NODE,
    processSqlite,
    sqliteVersion,
    sqliteSourceId,
    sqliteWalResetSafe: sqliteSafe,
    accepted: reasons.length === 0,
    reasons,
  }
}

/**
 * Measure the runtime and apply the policy.
 * @returns the fingerprint printed by the CLI.
 */
export function checkRuntime() {
  const database = new DatabaseSync(':memory:')
  let sqliteVersion
  let sqliteSourceId = null
  try {
    sqliteVersion = database.prepare('SELECT sqlite_version() AS v').get().v
    try {
      sqliteSourceId = database.prepare('SELECT sqlite_source_id() AS s').get().s
    } catch {
      sqliteSourceId = null
    }
  } finally {
    database.close()
  }

  return runtimeVerdict({
    node: process.versions.node,
    sqliteVersion,
    sqliteSourceId,
    processSqlite: process.versions.sqlite ?? null,
  })
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const fingerprint = checkRuntime()
  process.stdout.write(`${JSON.stringify(fingerprint, null, 2)}\n`)
  if (!fingerprint.accepted) {
    for (const reason of fingerprint.reasons) process.stderr.write(`check-runtime: REFUSED: ${reason}\n`)
    process.exitCode = 1
  } else {
    if (!fingerprint.pinned) {
      process.stderr.write(
        `check-runtime: note: Node ${fingerprint.node} is above the tested pin ${PINNED_NODE}; accepted, not claimed as tested\n`,
      )
    }
    process.stderr.write('check-runtime: PASS\n')
  }
}
