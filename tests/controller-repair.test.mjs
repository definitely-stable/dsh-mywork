/**
 * T17: safe derived-projection repair (dry-run diff -> explicit commit) without
 * rewriting authoritative history or deleting unresolved board operations.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { repoRoot, storage, evidence } from './lib/fixtures.mjs'
import { pathToFileURL } from 'node:url'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

const tempDirs = []
function tempDir(prefix = 'dsh-t17-repair-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

test('repairDerivedProjections refuses closed stores and unknown schema versions fail-closed', async () => {
  const missing = controller.repairDerivedProjections({ store: undefined, beforeTimestamp: 1_000 })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'ADAPTER_UNAVAILABLE')

  const dir = tempDir()
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  try {
    // Inject an unrecognized future migration entry directly into schema_migrations.
    store.transaction(tx => {
      tx.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', 999, 'unknown-future-schema', 1000)
    })
    const unknown = controller.repairDerivedProjections({ store, beforeTimestamp: 1_000, dryRun: false })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'CONTRACT_MISMATCH')
    assert.equal(unknown.error.details.reason, 'unknown-schema')
  } finally {
    store.close()
  }

  // Passing an already-closed store also fails closed with ADAPTER_UNAVAILABLE.
  const closed = controller.repairDerivedProjections({ store, beforeTimestamp: 1_000 })
  assert.equal(closed.ok, false)
  assert.equal(closed.error.code, 'ADAPTER_UNAVAILABLE')
})

test('repair refuses a journal whose allocated version disagrees with the registry book', async () => {
  const dir = tempDir()
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: controller.myworkDatabaseMigrations(controller.createMigrationAllocator(book)),
  })
  try {
    store.transaction(tx => {
      tx.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', 999, 'review-claim', 1000)
      tx.exec('PRAGMA user_version = 999')
    })
    // Without the allocation book the journal is internally consistent; with the
    // book the renumbered allocated migration is caught.
    const withoutBook = controller.repairDerivedProjections({ store, beforeTimestamp: 1000 })
    assert.equal(withoutBook.ok, true, withoutBook.ok ? '' : withoutBook.error.message)
    const result = controller.repairDerivedProjections({ store, registry: book, beforeTimestamp: 1000 })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'CONTRACT_MISMATCH')
    assert.equal(result.error.details.reason, 'unknown-schema')
  } finally {
    store.close()
    book.close()
  }
})

test('repairDerivedProjections dry-run reports diff without mutation, commit prunes finished ops and corrupt placements only', async () => {
  const dir = tempDir()
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: controller.myworkDatabaseMigrations(controller.createMigrationAllocator(book)),
  })
  try {
    const persistence = controller.createBoardPersistence(store)
    const artifacts = evidence.createArtifactStore(store, { now: () => 500 })
    const art = artifacts.put({
      artifactId: 'auth-art-1',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('authoritative'),
    }).ref

    persistence.openView('default', () => 'e-1')
    // Seed one finished old op, one pending unresolved op, one valid placement, and one corrupt placement.
    store.transaction(tx => {
      tx.run(
        'INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
        'op-done-old', 'default', 'T-1', 'fp-1', JSON.stringify({ command: 'board.rezone', operationId: 'op-done-old', taskId: 'T-1', accepted: true }), 100,
      )
      tx.run(
        'INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
        'op-pending-old', 'default', 'T-2', 'fp-2', JSON.stringify({ pending: { operationId: 'op-pending-old', taskId: 'T-2', fromState: 'ready', toState: 'blocked', zone: 'blocked' } }), 100,
      )
      tx.run(
        'INSERT INTO board_placement (view_id, task_id, zone, exact_state, order_key, pinned, reason, column_revision, board_revision) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)',
        'default', 'T-1', 'ready', 'ready', 'a', 1, 1,
      )
      tx.run(
        'INSERT INTO board_placement (view_id, task_id, zone, exact_state, order_key, pinned, reason, column_revision, board_revision) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)',
        'default', 'T-corrupt', 'no-such-zone', 'ready', 'b', 1, 1,
      )
    })

    const dry = controller.repairDerivedProjections({
      store,
      boardPersistence: persistence,
      beforeTimestamp: 500,
      dryRun: true,
    })
    assert.equal(dry.ok, true)
    assert.equal(dry.value.applied, false)
    assert.equal(dry.value.dryRun, true)
    assert.equal(dry.value.finishedOpsPruned, 0)
    assert.equal(dry.value.finishedOpsPrunable, 1)
    assert.equal(dry.value.corruptPlacementsFound, 1)
    assert.equal(dry.value.corruptPlacementsRemoved, 0)
    assert.equal(dry.value.unresolvedOpsPreserved, 1)
    // Nothing was mutated in dryRun
    assert.equal(store.read(r => r.get('SELECT COUNT(*) AS c FROM board_operation').c), 2)
    assert.equal(store.read(r => r.get('SELECT COUNT(*) AS c FROM board_placement').c), 2)

    const committed = controller.repairDerivedProjections({
      store,
      boardPersistence: persistence,
      beforeTimestamp: 500,
      dryRun: false,
    })
    assert.equal(committed.ok, true)
    assert.equal(committed.value.applied, true)
    assert.equal(committed.value.dryRun, false)
    assert.equal(committed.value.finishedOpsPruned, 1)
    assert.equal(committed.value.corruptPlacementsRemoved, 1)
    assert.equal(committed.value.unresolvedOpsPreserved, 1)
    assert.equal(typeof committed.value.walCheckpoint.busy, 'boolean')
    assert.equal(typeof committed.value.walCheckpoint.complete, 'boolean')

    // Unresolved pending op, valid placement, and authoritative artifacts are preserved.
    assert.equal(store.read(r => r.get('SELECT operation_id FROM board_operation').operation_id), 'op-pending-old')
    assert.equal(store.read(r => r.get('SELECT task_id FROM board_placement').task_id), 'T-1')
    assert.equal(artifacts.find(art.artifactId)?.ref.hash, art.hash)
  } finally {
    store.close()
    book.close()
  }
})
