/**
 * D-31-2: legal holds gate destructive artifact/audit retention.
 *
 * A default retention run still holds both families. A destructive commit
 * deletes only old records the legal-hold predicate clears, and every protected
 * family — explicit holds, publications, review packages, context snapshots,
 * pending decisions, live attempts and audit rows without a resolvable owner —
 * survives.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, evidence, repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

const tempDirs = []
function tempDir(prefix = 'dsh-legal-hold-') {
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
const DESTRUCTIVE = { artifacts: true, audit: true, artifactOlderThanMs: 90 * DAY, auditOlderThanMs: 90 * DAY }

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
  return { dir, book, store }
}

function put(store, artifactId, kind, at, extra = {}) {
  return evidence.createArtifactStore(store, { now: () => at }).put({
    artifactId,
    kind,
    workspaceId: 'ws-1',
    correlationId: 'corr-1',
    contentType: 'text/plain',
    bytes: new TextEncoder().encode(artifactId),
    taskId: 'T-1',
    ...extra,
  }).ref
}

function audit(store, auditId, fields = {}) {
  evidence.createAuditLog(store).append({
    schema: contracts.AUDIT_SCHEMA,
    auditId,
    type: 'artifact.published',
    workspaceId: 'ws-1',
    correlationId: 'corr-1',
    occurredAt: 100,
    ...fields,
  })
}

function artifactIds(store) {
  return store.read(reader => reader.all('SELECT artifact_id FROM artifacts ORDER BY artifact_id').map(row => String(row.artifact_id)))
}

function auditIds(store) {
  return store.read(reader => reader.all('SELECT audit_id FROM audit_events ORDER BY audit_id').map(row => String(row.audit_id)))
}

test('destructive plan and commit preserve every legal-hold family', async () => {
  const { dir, book, store } = await fixture()
  try {
    put(store, 'old-build-log', 'build-log', DAY)
    put(store, 'young-build-log', 'build-log', 20 * DAY)
    put(store, 'published-art', 'build-log', DAY)
    put(store, 'reviewed-art', 'build-log', DAY)
    put(store, 'held-art', 'build-log', DAY)
    put(store, 'context-art', 'context-snapshot', DAY)
    const publishedHash = evidence.sha256Hex(new TextEncoder().encode('published-art'))
    store.transaction(tx => {
      tx.run(
        `INSERT INTO artifact_publish
          (publish_id, operation_id, workspace_id, task_id, attempt_id, kind, artifact_id, content_hash, version, task_revision,
           actor_kind, actor_id, content_type, size, published_at)
         VALUES ('pub-1', 'op-pub-1', 'ws-1', 'T-1', NULL, 'worker-report', 'published-art', ?, 1, 1, 'owner', 'owner-1', 'text/plain', 13, 100)`,
        publishedHash,
      )
      tx.run(
        `INSERT INTO review_claim
          (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash, state, revision, evidence, requested_at, updated_at)
         VALUES ('R-1', 'A-1', 'T-1', 'ws-1', 'worker-1', 'head-1', 'diff-1', 'queued', 1, ?, 100, 100)`,
        JSON.stringify({ workerReport: { artifactId: 'reviewed-art', hash: evidence.sha256Hex(new TextEncoder().encode('reviewed-art')) } }),
      )
      tx.run(
        `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
         VALUES ('A-live', 'T-live', 'ws-1', 'worker-1', 'running', 1, 1, 1, ?, 'op-live', 100, NULL)`,
        NOW + DAY,
      )
      tx.run(
        `INSERT INTO human_decision (decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at, request_operation_id, request_digest, document)
         VALUES ('D-pending', 'ws-1', 'T-pending', NULL, 'work-acceptance', 'pending', 1, ?, 100, 'req-1', 'digest-1', '{}')`,
        NOW + DAY,
      )
    })
    controller.addLegalHold(store, {
      holdId: 'hold-art',
      targetKind: 'artifact',
      targetId: 'held-art',
      reason: 'owner review',
      now: 100,
    })
    assert.deepEqual(controller.listLegalHolds(store).map(hold => hold.holdId), ['hold-art'])

    audit(store, 'audit-candidate', { taskId: 'T-done' })
    audit(store, 'audit-pending', { taskId: 'T-pending' })
    audit(store, 'audit-live', { taskId: 'T-live', attemptId: 'A-live' })
    audit(store, 'audit-no-task')
    audit(store, 'audit-held-artifact', { taskId: 'T-done', artifactId: 'published-art' })

    const plan = controller.planRetention({ store, windows: WINDOWS, now: NOW, destructive: DESTRUCTIVE })
    assert.equal(plan.ok, true, plan.ok ? '' : plan.error.message)
    assert.equal(plan.value.destructiveArtifacts, true)
    assert.equal(plan.value.destructiveAudit, true)
    assert.equal(plan.value.artifactDeletable, 1, 'only the unreferenced old build log is deletable')
    assert.equal(plan.value.artifactHeld, 4)
    assert.equal(plan.value.auditDeletable, 1, 'only the terminal, owner-less audit row is deletable')
    assert.equal(plan.value.auditHeld, 4)
    assert.equal(plan.value.legalHolds, 1)
    assert.equal(artifactIds(store).length, 6, 'the plan writes nothing')
    assert.equal(auditIds(store).length, 5)

    const committed = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir: join(dir, 'backup'),
      destructive: DESTRUCTIVE,
    })
    assert.equal(committed.ok, true, committed.ok ? '' : committed.error.message)
    assert.equal(committed.value.artifactsDeleted, 1)
    assert.equal(committed.value.auditDeleted, 1)
    assert.equal(existsSync(join(dir, 'backup', 'controller.sqlite')), true)
    assert.deepEqual(artifactIds(store), ['context-art', 'held-art', 'published-art', 'reviewed-art', 'young-build-log'])
    assert.deepEqual(auditIds(store), ['audit-held-artifact', 'audit-live', 'audit-no-task', 'audit-pending'])

    // Releasing the hold makes the artifact eligible on the next explicit run.
    assert.equal(controller.releaseLegalHold(store, 'hold-art', NOW), true)
    assert.equal(controller.releaseLegalHold(store, 'hold-art', NOW + 1), false)
    const second = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir: join(dir, 'backup-2'),
      destructive: DESTRUCTIVE,
    })
    assert.equal(second.ok, true, second.ok ? '' : second.error.message)
    assert.equal(second.value.artifactsDeleted, 1)
    assert.equal(artifactIds(store).includes('held-art'), false)
  } finally {
    store.close()
    book.close()
  }
})

test('a missing legal-hold table refuses destructive retention instead of guessing', async () => {
  const { book, store } = await fixture()
  try {
    store.transaction(tx => tx.exec('DROP TABLE legal_hold'))
    const result = controller.planRetention({ store, windows: WINDOWS, now: NOW, destructive: DESTRUCTIVE })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'CONTRACT_MISMATCH')
    assert.equal(result.error.details.reason, 'legal-hold-schema-missing')
  } finally {
    store.close()
    book.close()
  }
})

test('destructive retention holds artifacts of unresolved work', async () => {
  const { book, store } = await fixture()
  try {
    store.transaction(tx => {
      tx.run(
        `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
         VALUES ('A-live', 'T-live', 'ws-1', 'worker-1', 'running', 1, 1, 1, ?, 'op-live', 100, NULL)`,
        NOW + DAY,
      )
      tx.run(
        `INSERT INTO human_decision (decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at, request_operation_id, request_digest, document)
         VALUES ('D-pending', 'ws-1', 'T-pending', NULL, 'work-acceptance', 'pending', 1, ?, 100, 'req-pending', 'digest-pending', '{}')`,
        NOW + DAY,
      )
      tx.run(
        `INSERT INTO integration_operation
          (operation_id, task_id, attempt_id, workspace_id, state, strategy, base_sha, approved_head_sha, approved_diff_hash, created_at, updated_at)
         VALUES ('I-open', 'T-integrating', 'A-integrating', 'ws-1', 'landing', 'artifact-publish', 'base', 'head', 'diff', 100, 100)`,
      )
    })
    put(store, 'live-art', 'build-log', DAY, { taskId: 'T-live', attemptId: 'A-live' })
    put(store, 'pending-art', 'build-log', DAY, { taskId: 'T-pending' })
    put(store, 'integrating-art', 'build-log', DAY, { taskId: 'T-integrating' })
    const plan = controller.planRetention({ store, windows: WINDOWS, now: NOW, destructive: DESTRUCTIVE })
    assert.equal(plan.ok, true, plan.ok ? '' : plan.error.message)
    assert.equal(plan.value.artifactCandidates, 3)
    assert.equal(plan.value.artifactHeld, 3)
    assert.equal(plan.value.artifactDeletable, 0)
    const committed = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir: join(tempDir(), 'backup'),
      destructive: DESTRUCTIVE,
    })
    assert.equal(committed.ok, true, committed.ok ? '' : committed.error.message)
    assert.equal(committed.value.artifactsDeleted, 0)
    assert.deepEqual(artifactIds(store), ['integrating-art', 'live-art', 'pending-art'])
  } finally {
    store.close()
    book.close()
  }
})

test('the database guard refuses a tombstoned record while a hold is active', async () => {
  const { book, store } = await fixture()
  try {
    put(store, 'guarded-art', 'build-log', DAY)
    audit(store, 'guarded-audit', { taskId: 'T-done' })
    controller.addLegalHold(store, { holdId: 'hold-art', targetKind: 'artifact', targetId: 'guarded-art', reason: 'test', now: 100 })
    controller.addLegalHold(store, { holdId: 'hold-audit', targetKind: 'audit', targetId: 'guarded-audit', reason: 'test', now: 100 })
    store.transaction(tx => {
      evidence.markArtifactForDeletion(tx, { artifactId: 'guarded-art', markedAt: 100 })
      evidence.markAuditEntryForDeletion(tx, { auditId: 'guarded-audit', markedAt: 100 })
    })
    assert.throws(
      () => store.transaction(tx => tx.run('DELETE FROM artifacts WHERE artifact_id = ?', 'guarded-art')),
      error => /immutable/.test(String(error.message)),
    )
    assert.throws(
      () => store.transaction(tx => tx.run('DELETE FROM audit_events WHERE audit_id = ?', 'guarded-audit')),
      error => /append-only/.test(String(error.message)),
    )
  } finally {
    store.close()
    book.close()
  }
})

test('default retention still holds artifacts and audit and never writes a tombstone', async () => {
  const { book, store } = await fixture()
  try {
    put(store, 'old-build-log', 'build-log', DAY)
    audit(store, 'audit-candidate', { taskId: 'T-done' })
    const result = await controller.applyRetention({
      store,
      windows: WINDOWS,
      now: NOW,
      dryRun: false,
      backupDir: join(book.path, '..', 'default-backup'),
    })
    assert.equal(result.ok, true, result.ok ? '' : result.error.message)
    assert.equal(result.value.artifactsDeleted, 0)
    assert.equal(result.value.auditDeleted, 0)
    assert.ok(result.value.held.includes('artifacts: deletion-disabled-until-legal-hold'))
    assert.ok(result.value.held.includes('audit: deletion-disabled-until-owner-policy'))
    assert.equal(artifactIds(store).length, 1)
    assert.equal(auditIds(store).length, 1)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM artifact_tombstone').n)), 0)
    assert.equal(store.read(reader => Number(reader.get('SELECT COUNT(*) AS n FROM audit_tombstone').n)), 0)
  } finally {
    store.close()
    book.close()
  }
})

test('a plain audit delete stays refused until retention tombstones the row', async () => {
  const { book, store } = await fixture()
  try {
    audit(store, 'audit-guarded', { taskId: 'T-done' })
    assert.throws(
      () => store.transaction(tx => tx.run('DELETE FROM audit_events WHERE audit_id = ?', 'audit-guarded')),
      error => /append-only/.test(String(error.message)),
    )
    const window = { olderThan: NOW }
    const result = store.transaction(tx => {
      evidence.markAuditEntryForDeletion(tx, { auditId: 'audit-guarded', markedAt: 100, reason: 'test' })
      return evidence.pruneAuditEntries(tx, window)
    })
    assert.equal(result.deleted, 1)
    assert.equal(auditIds(store).length, 0)
  } finally {
    store.close()
    book.close()
  }
})
