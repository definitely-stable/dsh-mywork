/**
 * T17 retention: the safe subset (terminal board operations, delivered outbox
 * events, inbox dedup) with backup-first commit. Artifacts and audit are
 * reported but never deleted; pending decisions and unresolved operations are
 * preserved.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, evidence, repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

const tempDirs = []
function tempDir(prefix = 'dsh-retention-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000
const NOW = 100 * DAY
const WINDOWS = { boardOperationsOlderThanMs: DAY, outboxOlderThanMs: DAY, inboxOlderThanMs: DAY }

async function fixture() {
  const dir = tempDir()
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: controller.myworkDatabaseMigrations(controller.createMigrationAllocator(book)),
  })
  const persistence = controller.createBoardPersistence(store)
  const artifacts = evidence.createArtifactStore(store, { now: () => 500 })
  const audit = evidence.createAuditLog(store)
  persistence.openView('default', () => 'e-1')
  store.transaction(tx => {
    tx.run(
      'INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
      'op-finished', 'default', 'T-1', 'fp-1',
      JSON.stringify({ command: 'board.rezone', operationId: 'op-finished', taskId: 'T-1', accepted: true }), 100,
    )
    tx.run(
      'INSERT INTO board_operation (operation_id, view_id, task_id, fingerprint, outcome_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
      'op-pending', 'default', 'T-2', 'fp-2',
      JSON.stringify({ pending: { operationId: 'op-pending', taskId: 'T-2', fromState: 'ready', toState: 'blocked', zone: 'blocked' } }), 100,
    )
    tx.run(
      "INSERT INTO outbox (event_id, workspace_id, sequence, type, correlation_id, occurred_at, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'delivered', ?)",
      'evt-delivered', 'ws-1', 1, 'board.placement', 'corr-1', 100, '{}', 100,
    )
    tx.run(
      "INSERT INTO outbox (event_id, workspace_id, sequence, type, correlation_id, occurred_at, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      'evt-pending', 'ws-1', 2, 'board.placement', 'corr-1', 100, '{}', 100,
    )
    tx.run('INSERT INTO inbox_dedup (consumer, event_id, processed_at) VALUES (?, ?, ?)', 'c1', 'old', 100)
    tx.run('INSERT INTO inbox_dedup (consumer, event_id, processed_at) VALUES (?, ?, ?)', 'c1', 'new', 99 * DAY)
    tx.run(
      `INSERT INTO human_decision (decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at, request_operation_id, request_digest, document)
       VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, '{}')`,
      'dec-pending', 'ws-1', 'T-3', 'A-3', 'work-acceptance', 99 * DAY + DAY, 100, 'req-op', 'req-digest',
    )
  })
  return { dir, book, store, artifacts, audit }
}

test('retention dry-run reports the safe families and changes no domain row', async () => {
  const { book, store, artifacts, audit } = await fixture()
  try {
    const art = artifacts.put({
      artifactId: 'art-retention',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('keep me'),
      taskId: 'T-1',
    }).ref
    const candidate = artifacts.put({
      artifactId: 'art-candidate',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('candidate only'),
      taskId: 'T-1',
    }).ref
    store.transaction(tx => evidence.markArtifactForDeletion(tx, { artifactId: candidate.artifactId, markedAt: 100, reason: 'test' }))
    audit.append({
      schema: contracts.AUDIT_SCHEMA,
      auditId: 'audit-old',
      type: 'artifact.published',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      occurredAt: 100,
      artifactId: art.artifactId,
    })
    const before = store.read(reader => ({
      board: Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n),
      outbox: Number(reader.get('SELECT COUNT(*) AS n FROM outbox').n),
      inbox: Number(reader.get('SELECT COUNT(*) AS n FROM inbox_dedup').n),
      audit: Number(reader.get('SELECT COUNT(*) AS n FROM audit_events').n),
      artifacts: Number(reader.get('SELECT COUNT(*) AS n FROM artifacts').n),
    }))
    const planned = controller.planRetention({ store, windows: WINDOWS, now: NOW })
    assert.equal(planned.ok, true, planned.ok ? '' : planned.error.message)
    assert.equal(planned.value.dryRun, true)
    assert.equal(planned.value.boardOperationsPrunable, 1)
    assert.equal(planned.value.outboxPrunable, 1)
    assert.equal(planned.value.inboxPrunable, 1)
    assert.equal(planned.value.unresolvedBoardOps, 1)
    assert.equal(planned.value.pendingDecisions, 1)
    assert.equal(planned.value.artifactCandidates, 1)
    assert.equal(planned.value.boardOperationsPruned, 0)
    assert.ok(planned.value.held.includes('artifacts: deletion-disabled-until-legal-hold'))
    assert.ok(planned.value.held.includes('audit: deletion-disabled-until-owner-policy'))
    const afterPlan = store.read(reader => ({
      board: Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n),
      outbox: Number(reader.get('SELECT COUNT(*) AS n FROM outbox').n),
      inbox: Number(reader.get('SELECT COUNT(*) AS n FROM inbox_dedup').n),
      audit: Number(reader.get('SELECT COUNT(*) AS n FROM audit_events').n),
      artifacts: Number(reader.get('SELECT COUNT(*) AS n FROM artifacts').n),
    }))
    assert.deepEqual(afterPlan, before, 'a dry run writes no domain row')
  } finally {
    store.close()
    book.close()
  }
})

test('retention commit backs up first, prunes only safe terminal rows, and never deletes artifacts/audit', async () => {
  const { dir, book, store, artifacts, audit } = await fixture()
  try {
    const art = artifacts.put({
      artifactId: 'art-retention',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('keep me'),
      taskId: 'T-1',
    }).ref
    store.transaction(tx => evidence.markArtifactForDeletion(tx, { artifactId: art.artifactId, markedAt: 100, reason: 'test' }))
    audit.append({
      schema: contracts.AUDIT_SCHEMA,
      auditId: 'audit-old',
      type: 'artifact.published',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      occurredAt: 100,
      artifactId: art.artifactId,
    })
    const backupDir = join(dir, 'backup')
    const result = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir,
    })
    assert.equal(result.ok, true, result.ok ? '' : result.error.message)
    assert.equal(result.value.dryRun, false)
    assert.equal(result.value.boardOperationsPruned, 1)
    assert.equal(result.value.outboxPruned, 1)
    assert.equal(result.value.inboxPruned, 1)
    assert.ok(result.value.backup !== undefined)
    assert.equal(existsSync(join(backupDir, 'controller.sqlite')), true)
    assert.ok(result.value.walCheckpoint !== undefined)
    assert.equal(store.read(reader => reader.get('SELECT operation_id FROM board_operation').operation_id), 'op-pending')
    assert.deepEqual(
      store.read(reader => reader.all('SELECT event_id FROM outbox ORDER BY event_id').map(row => row.event_id)),
      ['evt-pending'],
    )
    assert.deepEqual(
      store.read(reader => reader.all('SELECT event_id FROM inbox_dedup').map(row => row.event_id)),
      ['new'],
    )
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM artifacts').n)), 1)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM audit_events').n)), 1)
    assert.equal(store.read(reader => Number(reader.get("SELECT COUNT(*) AS n FROM human_decision WHERE state = 'pending'").n)), 1)
  } finally {
    store.close()
    book.close()
  }
})

test('retention commit requires backup and refuses an existing destination without deleting anything', async () => {
  const { dir, book, store } = await fixture()
  try {
    const backupDir = join(dir, 'backup')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(join(backupDir, 'controller.sqlite'), 'occupied')
    const refused = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir,
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n)), 2)
    assert.equal(store.read(reader => Number(reader.get("SELECT COUNT(*) AS n FROM outbox WHERE status = 'delivered'").n)), 1)
  } finally {
    store.close()
    book.close()
  }
  const invalid = controller.planRetention({ store, windows: { ...WINDOWS, boardOperationsOlderThanMs: 1 }, now: NOW })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'CONTRACT_MISMATCH')
})


test('retention partial rollback does not report rows that are still present', async () => {
  const { dir, book, store } = await fixture()
  try {
    store.transaction(tx => tx.exec("CREATE TRIGGER inbox_refuse BEFORE DELETE ON inbox_dedup BEGIN SELECT RAISE(ABORT, 'refused'); END"))
    const result = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir: join(dir, 'partial-backup'),
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.details.reason, 'retention-partial')
    assert.equal(result.error.details.outboxPruned, 0, 'the rolled-back outbox delete is not reported')
    assert.equal(store.read(reader => Number(reader.get("SELECT COUNT(*) AS n FROM outbox WHERE status = 'delivered'").n)), 1)
    assert.equal(store.read(reader => Number(reader.get("SELECT COUNT(*) AS n FROM inbox_dedup WHERE event_id = 'old'").n)), 1)
  } finally {
    store.close()
    book.close()
  }
})

test('retention refuses the live controller database as its own backup', async () => {
  const { book, store } = await fixture()
  try {
    const result = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir: dirname(store.path),
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.details.reason, 'backup-is-live-store')
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM board_operation').n)), 2)
  } finally {
    store.close()
    book.close()
  }
})
