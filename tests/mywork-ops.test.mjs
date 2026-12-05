/**
 * T17 operator CLI: snapshot reads, dry-run defaults, backup-first commits and
 * the live-writer refusal. The CLI is a repo script, spawned as a real process.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, evidence, repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)
const script = join(repoRoot, 'scripts', 'mywork-ops.mjs')

const tempDirs = []
function tempDir(prefix = 'dsh-ops-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env, TEMP: process.env.TEMP, TMP: process.env.TMP },
    encoding: 'utf8',
    timeout: 120_000,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: result.stdout.trim() === '' ? undefined : JSON.parse(result.stdout) }
}

async function fixture() {
  const home = tempDir()
  const stateDir = join(home, 'dsh-mywork', 'state')
  mkdirSync(stateDir, { recursive: true })
  const book = await storage.openStore({
    path: join(stateDir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const store = await storage.openStore({
    path: join(stateDir, 'controller.sqlite'),
    migrations: controller.myworkDatabaseMigrations(controller.createMigrationAllocator(book)),
  })
  const artifacts = evidence.createArtifactStore(store, { now: () => 1_000 })
  const audit = evidence.createAuditLog(store)
  artifacts.put({
    artifactId: 'art-cli',
    kind: 'build-log',
    workspaceId: 'ws-1',
    correlationId: 'corr-1',
    contentType: 'text/plain',
    bytes: new TextEncoder().encode('cli evidence'),
    taskId: 'T-1',
  })
  audit.append({
    schema: contracts.AUDIT_SCHEMA,
    auditId: 'audit-cli',
    type: 'artifact.published',
    workspaceId: 'ws-1',
    correlationId: 'corr-1',
    occurredAt: 1_000,
    artifactId: 'art-cli',
  })
  controller.createBoardPersistence(store).openView('default', () => 'e-1')
  store.transaction(tx => {
    tx.run(
      'INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
      'op-old', 'default', 'T-1', 'fp', JSON.stringify({ command: 'board.rezone', operationId: 'op-old', taskId: 'T-1', accepted: true }), 100,
    )
    tx.run(
      "INSERT INTO outbox (event_id, workspace_id, sequence, type, correlation_id, occurred_at, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'delivered', ?)",
      'evt-old', 'ws-1', 1, 'board.placement', 'corr-1', 100, '{}', 100,
    )
  })
  return { home, stateDir, book, store }
}

test('CLI export -> verify-export is a coherent snapshot and verify opens no store', async () => {
  const { home, book, store } = await fixture()
  try {
    const out = join(tempDir(), 'bundle')
    const exported = run(['export', '--home', home, '--out', out])
    assert.equal(exported.status, 0, exported.stderr)
    assert.equal(exported.json.ok, true)
    assert.equal(exported.json.artifactCount, 1)
    assert.equal(exported.json.coherent, true)
    const verified = run(['verify-export', '--bundle', out])
    assert.equal(verified.status, 0, verified.stderr)
    assert.equal(verified.json.artifactCount, 1)
    assert.match(verified.json.bundleDigest, /^[0-9a-f]{64}$/)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI repair and retention default to dry runs and leave the live rows alone', async () => {
  const { home, book, store } = await fixture()
  try {
    const repaired = run(['repair', '--home', home, '--board-older-than', '1d'])
    assert.equal(repaired.status, 0, repaired.stderr)
    assert.equal(repaired.json.dryRun, true)
    assert.equal(repaired.json.finishedOpsPrunable, 1)
    const retained = run(['retention', '--home', home, '--board-older-than', '1d', '--outbox-older-than', '1d', '--inbox-older-than', '1d'])
    assert.equal(retained.status, 0, retained.stderr)
    assert.equal(retained.json.dryRun, true)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n)), 1)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM outbox').n)), 1)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI backup writes both databases and a manifest; commit requires an explicit backup', async () => {
  const { home, book, store } = await fixture()
  try {
    const backupDir = join(tempDir(), 'backup')
    const backup = run(['backup', '--home', home, '--out', backupDir])
    assert.equal(backup.status, 0, backup.stderr)
    assert.equal(existsSync(join(backupDir, 'registry.sqlite')), true)
    assert.equal(existsSync(join(backupDir, 'controller.sqlite')), true)
    assert.equal(existsSync(join(backupDir, 'backup.json')), true)
    const manifest = JSON.parse(readFileSync(join(backupDir, 'backup.json'), 'utf8'))
    assert.equal(manifest.schema, 'mywork.operator-backup.v1')
    assert.equal(manifest.databases.length, 2)
    assert.match(manifest.databases[0].sha256, /^[0-9a-f]{64}$/)

    const missingBackup = run(['retention', '--home', home, '--commit', '--board-older-than', '1d'])
    assert.equal(missingBackup.status, 2)
    assert.equal(missingBackup.json.error.code, 'usage')
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n)), 1)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI retention commit uses the operator backup and prunes only the safe families', async () => {
  const { home, book, store } = await fixture()
  try {
    const backupDir = join(tempDir(), 'commit-backup')
    const committed = run(['retention', '--home', home, '--commit', '--backup', backupDir, '--board-older-than', '1d', '--outbox-older-than', '1d', '--inbox-older-than', '1d'])
    assert.equal(committed.status, 0, JSON.stringify(committed.json ?? committed.stderr))
    assert.equal(committed.json.dryRun, false)
    assert.equal(committed.json.boardOperationsPruned, 1)
    assert.equal(committed.json.outboxPruned, 1)
    assert.equal(existsSync(join(backupDir, 'controller.sqlite')), true)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n)), 0)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM outbox').n)), 0)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI refuses a write while an unexpired controller lease is present', async () => {
  const { home, book, store } = await fixture()
  try {
    // The controller writes its lease into registry.sqlite; the guard must read
    // that book, not the controller database.
    book.transaction(tx => {
      tx.run(
        `INSERT INTO controller_lease (scope_id, instance_id, process_id, epoch, acquired_at, heartbeat_at, lease_until)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        'local', 'instance-1', process.pid, 1, Date.now(), Date.now(), Date.now() + 60_000,
      )
    })
    const backupDir = join(tempDir(), 'live-backup')
    const refused = run(['retention', '--home', home, '--commit', '--backup', backupDir, '--board-older-than', '1d'])
    assert.equal(refused.status, 1, refused.stderr)
    assert.equal(refused.json.error.code, 'live-controller')
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n)), 1)
    assert.equal(existsSync(join(backupDir, 'controller.sqlite')), false)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI rejects unknown flags and reports a missing import bundle with a stable exit code', async () => {
  const unknown = run(['repair', '--nope'])
  assert.equal(unknown.status, 2)
  assert.equal(unknown.json.error.code, 'usage')
  const { home, book, store } = await fixture()
  try {
    const imported = run(['import', '--home', home, '--bundle', 'C:\\missing'])
    assert.equal(imported.status, 1)
    assert.equal(imported.json.error.code, 'import-failed')
    assert.doesNotMatch(`${imported.stdout}${imported.stderr}`, /C:\\missing/)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI import is a derived-copy dry run by default and commits after a backup', async () => {
  const source = await fixture()
  const target = await fixture()
  try {
    const bundle = join(tempDir(), 'bundle')
    const exported = run(['export', '--home', source.home, '--out', bundle])
    assert.equal(exported.status, 0, exported.stderr)
    const planned = run(['import', '--home', target.home, '--bundle', bundle])
    assert.equal(planned.status, 0, planned.stderr)
    assert.equal(planned.json.dryRun, true)
    assert.equal(planned.json.artifacts.length, 1)
    assert.equal(planned.json.auditImported, 0)
    assert.deepEqual(target.store.read(reader => reader.all('SELECT artifact_id FROM artifacts ORDER BY artifact_id').map(row => String(row.artifact_id))), ['art-cli'])
    const imported = run(['import', '--home', target.home, '--bundle', bundle, '--commit', '--backup', join(tempDir(), 'backup')])
    assert.equal(imported.status, 0, imported.stderr)
    assert.equal(imported.json.imported, 1)
    const derived = target.store.read(reader => reader.all('SELECT artifact_id FROM artifacts WHERE artifact_id LIKE ? ORDER BY artifact_id', 'imp-%').map(row => String(row.artifact_id)))
    assert.equal(derived.length, 1)
    assert.equal(target.store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM audit_events').n)), 1, 'the bundle audit is not imported')
    const replay = run(['import', '--home', target.home, '--bundle', bundle, '--commit', '--backup', join(tempDir(), 'backup-2')])
    assert.equal(replay.status, 0, replay.stderr)
    assert.equal(replay.json.imported, 0)
    assert.equal(replay.json.skipped, 1)
  } finally {
    source.store.close(); source.book.close()
    target.store.close(); target.book.close()
  }
})

test('CLI legal hold protects a destructive retention commit; released records become eligible', async () => {
  const { home, book, store } = await fixture()
  try {
    store.transaction(tx => {
      evidence.putArtifact(tx, {
        artifactId: 'art-old',
        kind: 'build-log',
        workspaceId: 'ws-1',
        correlationId: 'corr-1',
        contentType: 'text/plain',
        bytes: new TextEncoder().encode('old evidence'),
        taskId: 'T-1',
      }, 1_000)
      evidence.markArtifactForDeletion(tx, { artifactId: 'art-old', markedAt: 1_000, reason: 'test' })
    })
    const held = run(['legal-hold', '--home', home, '--add', 'artifact:art-old', '--reason', 'owner review', '--commit'])
    assert.equal(held.status, 0, held.stderr)
    assert.equal(held.json.added.length, 1)
    const listed = run(['legal-hold', '--home', home])
    assert.equal(listed.status, 0, listed.stderr)
    assert.equal(listed.json.holds.length, 1)
    const backup = join(tempDir(), 'backup')
    const retained = run(['retention', '--home', home, '--commit', '--backup', backup,
      '--delete-artifacts', '--delete-audit', '--artifact-older-than', '30d', '--audit-older-than', '30d'])
    assert.equal(retained.status, 0, retained.stderr)
    assert.equal(retained.json.artifactsDeleted, 0, 'the legal hold protects the only tombstoned artifact')
    assert.equal(store.read(reader => reader.get('SELECT artifact_id FROM artifacts WHERE artifact_id = ?', 'art-old')).artifact_id, 'art-old')

    const released = run(['legal-hold', '--home', home, '--release', held.json.added[0].holdId, '--commit'])
    assert.equal(released.status, 0, released.stderr)
    assert.equal(released.json.released, true)
    const second = run(['retention', '--home', home, '--commit', '--backup', join(tempDir(), 'backup-2'),
      '--delete-artifacts', '--delete-audit', '--artifact-older-than', '30d', '--audit-older-than', '30d'])
    assert.equal(second.status, 0, second.stderr)
    assert.equal(second.json.artifactsDeleted, 1)
    assert.equal(store.read(reader => reader.get('SELECT artifact_id FROM artifacts WHERE artifact_id = ?', 'art-old')), undefined)
  } finally {
    store.close()
    book.close()
  }
})

test('CLI sanitizes filesystem paths and refuses an empty home instead of inventing empty state', () => {
  const missing = run(['verify-export', '--bundle', 'C:\\definitely-missing-bundle-xyz'])
  assert.equal(missing.status, 1)
  assert.equal(missing.json.error.code, 'verify-failed')
  assert.doesNotMatch(`${missing.stdout}${missing.stderr}`, /definitely-missing/)
  const emptyHome = tempDir()
  const exported = run(['export', '--home', emptyHome, '--out', join(tempDir(), 'empty-bundle')])
  assert.equal(exported.status, 1)
  assert.equal(exported.json.error.code, 'store-unavailable')
})
