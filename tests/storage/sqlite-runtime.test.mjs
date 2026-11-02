/**
 * SQLite runtime safety (S5-03).
 *
 * What has to hold: the WAL-reset predicate accepts the main-line fix 3.51.3
 * and later plus the documented branch backports 3.50.7 and 3.44.6, refuses
 * every earlier release on those branches and in between, compares versions
 * numerically (3.9 sorts before 3.10), and treats an unparseable string as
 * unsafe. The live reader reports the SQLite the runtime actually links, and
 * the build-free CI gate in `scripts/check-runtime.mjs` gives the same answers
 * as the package predicate.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot, storage } from '../lib/fixtures.mjs'

const gate = await import(pathToFileURL(join(repoRoot, 'scripts', 'check-runtime.mjs')).href)

/** Version → expected verdict code; `safe` follows from the code. */
const CASES = [
  ['3.50.4', 'vulnerable'], // Node 22.19.0
  ['3.50.6', 'vulnerable'],
  ['3.50.7', 'backport'],
  ['3.50.10', 'backport'],
  ['3.44.5', 'vulnerable'],
  ['3.44.6', 'backport'],
  ['3.44.10', 'backport'],
  ['3.45.0', 'vulnerable'],
  ['3.49.9', 'vulnerable'],
  ['3.51.0', 'vulnerable'],
  ['3.51.2', 'vulnerable'],
  ['3.51.3', 'fixed'],
  ['3.51.10', 'fixed'], // lexicographically below "3.51.3"
  ['3.52.0', 'fixed'],
  ['3.53.4', 'fixed'], // Node 24.22.1
  ['3.100.0', 'fixed'],
  ['3.9.0', 'vulnerable'],
  ['3.8.11.1', 'vulnerable'], // SQLite's own four-component form
  ['4.0.0', 'fixed'],
]

/** Strings that are not SQLite versions. */
const GARBAGE = ['', ' ', 'latest', '3.51', '3', '3.51.x', 'v3.51.3', '3.51.3-beta', '3..3', '-3.51.3', '3.51.3.']

test('the WAL-reset predicate accepts the fix and its documented backports only', () => {
  for (const [version, code] of CASES) {
    const verdict = storage.sqliteWalResetVerdict(version)
    assert.equal(verdict.code, code, `${version}: ${verdict.reason}`)
    assert.equal(verdict.safe, code !== 'vulnerable', `${version}: safe must follow the code`)
    assert.equal(verdict.version, version)
    assert.equal(typeof verdict.reason, 'string')
    assert.ok(verdict.reason.length > 0)
  }
})

test('a refused version names the release that would be safe', () => {
  assert.match(storage.sqliteWalResetVerdict('3.50.4').reason, /3\.50\.7.*3\.51\.3/)
  assert.match(storage.sqliteWalResetVerdict('3.44.5').reason, /3\.44\.6.*3\.51\.3/)
  assert.match(storage.sqliteWalResetVerdict('3.51.2').reason, /3\.51\.3/)
})

test('versions are ordered numerically, never lexicographically', () => {
  const v = text => storage.parseSqliteVersion(text)
  assert.ok(storage.compareSqliteVersions(v('3.9.0'), v('3.10.0')) < 0)
  assert.ok(storage.compareSqliteVersions(v('3.10.0'), v('3.9.9')) > 0)
  assert.ok(storage.compareSqliteVersions(v('3.51.10'), v('3.51.3')) > 0)
  assert.equal(storage.compareSqliteVersions(v('3.51.3'), v('3.51.3')), 0)
  assert.equal(storage.compareSqliteVersions(v('3.8.11.1'), v('3.8.11')), 0)
  assert.deepEqual(v('3.53.4'), [3, 53, 4])
  // String comparison would get this one wrong.
  assert.ok('3.9.0' > '3.10.0')
})

test('an unparseable version is unsafe, with a reason', () => {
  for (const version of GARBAGE) {
    assert.equal(storage.parseSqliteVersion(version), undefined, JSON.stringify(version))
    const verdict = storage.sqliteWalResetVerdict(version)
    assert.equal(verdict.safe, false, JSON.stringify(version))
    assert.equal(verdict.code, 'unparseable', JSON.stringify(version))
    assert.match(verdict.reason, /not a SQLite version/)
  }
})

test('the build-free CI gate agrees with the package predicate', () => {
  for (const [version] of CASES) {
    assert.equal(gate.walResetSafe(version), storage.sqliteWalResetVerdict(version).safe, version)
  }
  for (const version of GARBAGE) {
    assert.equal(gate.walResetSafe(version), false, JSON.stringify(version))
  }
})

test('the live reader reports the SQLite this runtime links', () => {
  const runtime = storage.readSqliteRuntime()
  assert.equal(runtime.node, process.versions.node)
  assert.equal(runtime.processSqlite, process.versions.sqlite)
  assert.equal(runtime.sqliteVersion, process.versions.sqlite)
  assert.equal(typeof runtime.sqliteSourceId, 'string')
  assert.match(runtime.sqliteSourceId, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [0-9a-f]+/)
  assert.deepEqual(runtime.walReset, storage.sqliteWalResetVerdict(runtime.sqliteVersion))
})

test('the live reader can use a caller connection and leaves it open', () => {
  const database = new DatabaseSync(':memory:')
  try {
    const runtime = storage.readSqliteRuntime(database)
    assert.equal(runtime.sqliteVersion, process.versions.sqlite)
    assert.equal(database.prepare('SELECT 1 AS one').get().one, 1)
  } finally {
    database.close()
  }
})

test('the CI gate measures the same runtime', () => {
  const fingerprint = gate.checkRuntime()
  assert.equal(fingerprint.node, process.versions.node)
  assert.equal(fingerprint.sqliteVersion, process.versions.sqlite)
  assert.equal(fingerprint.sqliteWalResetSafe, storage.readSqliteRuntime().walReset.safe)
  assert.equal(fingerprint.accepted, fingerprint.reasons.length === 0)
  if (!fingerprint.sqliteWalResetSafe) assert.equal(fingerprint.accepted, false)
})
