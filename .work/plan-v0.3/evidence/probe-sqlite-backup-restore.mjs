// T04 drill: canonical schema → writes → online backup under WAL → restore →
// reopen through openStore (journal verified) on an isolated scratch copy.
// Touches no DSH_HOME and no profile; everything lives in a fresh temp dir.
// Run from the repository root after a build: node .work/plan-v0.3/evidence/probe-sqlite-backup-restore.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { backup, DatabaseSync } from 'node:sqlite'

const root = process.cwd()
const load = relative => import(pathToFileURL(join(root, relative)).href)
const storage = await load('packages/storage/lib/index.js')
const controller = await load('packages/controller/lib/index.js')

const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-drill-'))
try {
  // Same numbering as the composition root: the allocator book decides versions.
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const migrations = controller.myworkDatabaseMigrations(controller.createMigrationAllocator(book))
  const live = join(dir, 'controller.sqlite')
  const store = await storage.openStore({ path: live, migrations })
  const persistence = controller.createBoardPersistence(store)
  persistence.openView('default', () => 'drill-epoch')
  persistence.beginOperation('default', {
    fingerprint: 'f-drill',
    pending: { operationId: 'op-drill', taskId: 'T-1', fromState: 'ready', toState: 'blocked', zone: 'blocked', reason: 'drill' },
    at: 1,
  })
  const journalMode = store.read(reader => reader.get('PRAGMA journal_mode')).journal_mode
  const before = { schemaVersion: store.schemaVersion, applied: store.migrations.map(entry => `${entry.version}:${entry.name}`) }

  // Online backup while the writer is still open (WAL), via SQLite's backup API.
  const source = new DatabaseSync(live)
  const copy = join(dir, 'backup.sqlite')
  const pages = await backup(source, copy)
  source.close()
  store.close()

  // Restore: the backup becomes the database of a fresh state directory.
  const restoredDir = mkdtempSync(join(dir, 'restored-'))
  const restored = join(restoredDir, 'controller.sqlite')
  copyFileSync(copy, restored)
  const check = new DatabaseSync(restored)
  const integrity = check.prepare('PRAGMA integrity_check').get().integrity_check
  check.close()
  const reopened = await storage.openStore({ path: restored, migrations })
  const after = { schemaVersion: reopened.schemaVersion, applied: reopened.migrations.map(entry => `${entry.version}:${entry.name}`) }
  const record = controller.createBoardPersistence(reopened).operation('op-drill')
  reopened.close()
  book.close()

  assert.equal(journalMode, 'wal')
  assert.equal(integrity, 'ok')
  assert.deepEqual(after, before, 'the restored copy carries the same schema version and migration journal')
  assert.equal(record?.pending?.reason, 'drill', 'the pending record survived backup and restore')

  const fingerprint = JSON.parse(execFileSync(process.execPath, [join(root, 'scripts/check-runtime.mjs')], { encoding: 'utf8' }))
  const version = relative => JSON.parse(readFileSync(join(root, relative), 'utf8')).version
  console.log(JSON.stringify({
    drill: 'sqlite-backup-restore',
    result: 'PASS',
    journalMode,
    backupPages: pages,
    integrity,
    schemaVersion: after.schemaVersion,
    migrations: after.applied.length,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    packages: { controller: version('packages/controller/package.json'), web: version('packages/web/package.json'), storage: version('packages/storage/package.json') },
    runtime: fingerprint,
  }, null, 2))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
