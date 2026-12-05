/**
 * D-31-1 = B: evidence bundles import as derived copies.
 *
 * The target store never receives the bundle's original artifact ids or its
 * audit history; every artifact gets a deterministic `imp-…` id and one
 * `artifact_import` provenance row. Dry runs write nothing, replays skip, and a
 * conflict refuses the whole import.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, evidence, meta, repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)
const DAY = 24 * 60 * 60 * 1000

const tempDirs = []
function tempDir(prefix = 'dsh-import-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

async function openStore(dir, name) {
  const registry = await storage.openStore({
    path: join(dir, `${name}-registry.sqlite`),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const store = await storage.openStore({
    path: join(dir, `${name}.sqlite`),
    migrations: controller.myworkDatabaseMigrations(controller.createMigrationAllocator(registry)),
  })
  return { registry, store }
}

function put(store, artifactId, body, extra = {}) {
  const artifacts = evidence.createArtifactStore(store, { now: () => 10 })
  return artifacts.put({
    artifactId,
    kind: 'build-log',
    workspaceId: 'ws-1',
    correlationId: 'corr-source',
    contentType: 'text/plain',
    bytes: new TextEncoder().encode(body),
    taskId: 'T-1',
    ...extra,
  }).ref
}

function counts(store) {
  return store.read(reader => ({
    artifacts: Number(reader.get('SELECT COUNT(*) AS n FROM artifacts').n),
    audit: Number(reader.get('SELECT COUNT(*) AS n FROM audit_events').n),
    imports: Number(reader.get("SELECT COUNT(*) AS n FROM artifact_import").n),
  }))
}

test('import dry-run writes nothing; commit stores derived copies with provenance and no audit', async () => {
  const dir = tempDir()
  const source = await openStore(dir, 'source')
  const target = await openStore(dir, 'target')
  try {
    const first = put(source.store, 'source-art-1', 'first body')
    const second = put(source.store, 'source-art-2', 'second body', { kind: 'test-report', contentType: 'application/json' })
    evidence.createAuditLog(source.store).append({
      schema: contracts.AUDIT_SCHEMA,
      auditId: 'source-audit-1',
      type: 'artifact.published',
      workspaceId: 'ws-1',
      correlationId: 'corr-source',
      occurredAt: 10,
      artifactId: first.artifactId,
    })
    const bundleDir = join(dir, 'bundle')
    const exported = evidence.exportEvidenceBundle(source.store, bundleDir, { now: () => 20 })
    assert.equal(exported.artifactCount, 2)

    const before = counts(target.store)
    const plan = evidence.planEvidenceImport({ bundleDir, store: target.store })
    assert.equal(plan.artifacts.length, 2)
    assert.equal(plan.skipped, 0)
    assert.equal(plan.auditExported, 1)
    assert.equal(plan.auditImported, 0)
    assert.equal(plan.auditReason, 'authoritative-audit-not-imported')
    assert.equal(plan.requiresRedactedFlag, false)
    assert.deepEqual(counts(target.store), before, 'a dry run writes nothing')
    for (const artifact of plan.artifacts) {
      assert.match(artifact.derivedArtifactId, /^imp-[0-9a-f]{32}$/)
      assert.notEqual(artifact.derivedArtifactId, artifact.sourceArtifactId)
    }

    const result = evidence.importEvidenceBundle({
      bundleDir,
      store: target.store,
      dryRun: false,
      clock: { now: () => 1000 },
    })
    assert.equal(result.applied, true)
    assert.equal(result.imported, 2)
    assert.equal(result.skipped, 0)
    const after = counts(target.store)
    assert.equal(after.artifacts, 2)
    assert.equal(after.audit, 0, 'the bundle audit is never imported')
    assert.equal(after.imports, 2)

    const derived = target.store.read(reader => reader.all(
      'SELECT artifact_id, created_at, correlation_id, task_id, attempt_id, review_id FROM artifacts ORDER BY artifact_id',
    ))
    for (const row of derived) {
      assert.match(String(row.artifact_id), /^imp-[0-9a-f]{32}$/)
      assert.equal(Number(row.created_at), 1000, 'createdAt is the import time')
      assert.match(String(row.correlation_id), /^imp-[0-9a-f]{32}$/)
      assert.equal(row.task_id, null, 'a derived copy carries no live task id')
      assert.equal(row.attempt_id, null, 'a derived copy carries no live attempt id')
      assert.equal(row.review_id, null, 'a derived copy carries no live review id')
    }
    const criteria = controller.createEvidenceFinishCriteria({ store: () => target.store })
    const facts = await criteria.factsFor('T-1', 'A-1', meta('op-import-facts'))
    assert.equal(facts.ok, true)
    assert.deepEqual(facts.value.present, [], 'imported evidence cannot satisfy a local attempt finish criteria')

    // Simulate a row written by the pre-fix importer, which copied source ids:
    // the provenance filter must still keep it out of live workflow evidence.
    const legacyBytes = new TextEncoder().encode('legacy imported bytes')
    const legacyHash = evidence.sha256Hex(legacyBytes)
    target.store.transaction(tx => {
      evidence.putArtifact(tx, {
        artifactId: 'imp-legacy',
        kind: 'diff',
        workspaceId: 'ws-1',
        correlationId: 'imp-legacy',
        contentType: 'text/plain',
        bytes: legacyBytes,
        taskId: 'T-1',
        attemptId: 'A-1',
      }, 1000)
      tx.run(
        `INSERT INTO artifact_import (artifact_id, bundle_digest, original_artifact_id, original_hash, exported_hash, redacted, manifest_schema, imported_at)
         VALUES ('imp-legacy', ?, 'legacy-source', ?, ?, 0, ?, 1000)`,
        'a'.repeat(64), legacyHash, legacyHash, evidence.EVIDENCE_EXPORT_SCHEMA,
      )
    })
    const legacyFacts = await criteria.factsFor('T-1', 'A-1', meta('op-import-legacy-facts'))
    assert.equal(legacyFacts.ok, true)
    assert.deepEqual(legacyFacts.value.present, [], 'provenance-marked legacy rows are not live evidence')

    const retained = controller.planRetention({
      store: target.store,
      now: 100 * DAY,
      destructive: { artifacts: true, audit: false, artifactOlderThanMs: 30 * DAY },
    })
    assert.equal(retained.ok, true, retained.ok ? '' : retained.error.message)
    assert.equal(retained.value.artifactDeletable, 0, 'import provenance keeps the pair together')
    assert.equal(retained.value.artifactHeld, 3)
    target.store.transaction(tx => evidence.markArtifactForDeletion(tx, {
      artifactId: plan.artifacts[0].derivedArtifactId,
      markedAt: 100,
    }))
    assert.throws(
      () => target.store.transaction(tx => tx.run('DELETE FROM artifacts WHERE artifact_id = ?', plan.artifacts[0].derivedArtifactId)),
      error => /immutable/.test(String(error.message)),
      'the database guard refuses to separate an imported copy from its provenance',
    )
    assert.equal(target.store.read(reader => reader.get('SELECT artifact_id FROM artifacts WHERE artifact_id = ?', first.artifactId)), undefined)
    assert.equal(target.store.read(reader => reader.get('SELECT artifact_id FROM artifacts WHERE artifact_id = ?', second.artifactId)), undefined)

    const provenance = target.store.read(reader => reader.all(
      'SELECT artifact_id, original_artifact_id, original_hash, exported_hash, redacted, manifest_schema FROM artifact_import ORDER BY artifact_id',
    ))
    assert.equal(provenance.length, 3)
    assert.deepEqual(provenance.map(row => String(row.original_artifact_id)).sort(), ['legacy-source', 'source-art-1', 'source-art-2'])
    assert.ok(provenance.every(row => String(row.manifest_schema) === evidence.EVIDENCE_EXPORT_SCHEMA))
    assert.ok(provenance.every(row => Number(row.redacted) === 0))
  } finally {
    source.store.close(); source.registry.close()
    target.store.close(); target.registry.close()
  }
})

test('replaying the same bundle is idempotent and a conflicting derived id refuses the whole import', async () => {
  const dir = tempDir()
  const source = await openStore(dir, 'source')
  const target = await openStore(dir, 'target')
  try {
    put(source.store, 'replay-art', 'body')
    const bundleDir = join(dir, 'bundle')
    evidence.exportEvidenceBundle(source.store, bundleDir, { now: () => 20 })
    const first = evidence.importEvidenceBundle({ bundleDir, store: target.store, dryRun: false, clock: { now: () => 10 } })
    assert.equal(first.imported, 1)
    const before = counts(target.store)
    const replay = evidence.importEvidenceBundle({ bundleDir, store: target.store, dryRun: false, clock: { now: () => 20 } })
    assert.equal(replay.applied, true)
    assert.equal(replay.imported, 0)
    assert.equal(replay.skipped, 1)
    assert.deepEqual(counts(target.store), before)

    // A second source artifact gives a second derived id; planting an artifact
    // under that id without provenance makes the whole import conflict.
    put(source.store, 'conflict-art', 'other body')
    const secondBundle = join(dir, 'bundle-2')
    evidence.exportEvidenceBundle(source.store, secondBundle, { now: () => 30 })
    const verified = evidence.readEvidenceExportBundle(secondBundle)
    const conflictId = evidence.importedArtifactId(verified.bundleDigest, 'conflict-art', verified.manifest.artifacts.find(entry => entry.artifactId === 'conflict-art').exportedHash)
    put(target.store, conflictId, 'foreign body')
    const planted = counts(target.store)
    assert.throws(
      () => evidence.importEvidenceBundle({ bundleDir: secondBundle, store: target.store, dryRun: false, clock: { now: () => 40 } }),
      error => error.code === 'artifact-conflict' && error.details.reason === 'import-conflict',
    )
    assert.deepEqual(counts(target.store), planted, 'a conflict commits nothing')
  } finally {
    source.store.close(); source.registry.close()
    target.store.close(); target.registry.close()
  }
})

test('redacted bodies require an explicit flag and import as derived copies when allowed', async () => {
  const dir = tempDir()
  const source = await openStore(dir, 'source')
  const target = await openStore(dir, 'target')
  try {
    // The evidence writer refuses secret material, so seed the row directly as
    // an already-stored artifact would look after an external export.
    const secret = new TextEncoder().encode('password=supersecretvalue')
    const hash = evidence.sha256Hex(secret)
    source.store.transaction(tx => tx.run(
      `INSERT INTO artifacts (artifact_id, hash, kind, workspace_id, correlation_id, content_type, size, created_at, task_id, bytes)
       VALUES (?, ?, 'build-log', 'ws-1', 'corr-source', 'text/plain', ?, 10, 'T-1', ?)`,
      'secret-art', hash, secret.byteLength, secret,
    ))
    const bundleDir = join(dir, 'bundle')
    evidence.exportEvidenceBundle(source.store, bundleDir, { now: () => 20 })
    const plan = evidence.planEvidenceImport({ bundleDir, store: target.store })
    assert.equal(plan.redacted, 1)
    assert.equal(plan.requiresRedactedFlag, true)
    assert.throws(
      () => evidence.importEvidenceBundle({ bundleDir, store: target.store, dryRun: false, clock: { now: () => 10 } }),
      error => error.code === 'invalid-input' && error.details.reason === 'redacted-copy-requires-explicit-flag',
    )
    assert.equal(counts(target.store).artifacts, 0)
    const imported = evidence.importEvidenceBundle({
      bundleDir,
      store: target.store,
      dryRun: false,
      allowRedacted: true,
      clock: { now: () => 10 },
    })
    assert.equal(imported.imported, 1)
    const row = target.store.read(reader => reader.get('SELECT artifact_id, bytes FROM artifacts'))
    assert.match(String(row.artifact_id), /^imp-/)
    assert.doesNotMatch(new TextDecoder().decode(row.bytes), /supersecretvalue/)
    assert.equal(target.store.read(reader => Number(reader.get('SELECT redacted FROM artifact_import').redacted)), 1)
  } finally {
    source.store.close(); source.registry.close()
    target.store.close(); target.registry.close()
  }
})

test('a failing provenance insert rolls the artifact insert back', async () => {
  const dir = tempDir()
  const source = await openStore(dir, 'source')
  const target = await openStore(dir, 'target')
  try {
    put(source.store, 'rollback-art', 'body')
    const bundleDir = join(dir, 'bundle')
    evidence.exportEvidenceBundle(source.store, bundleDir, { now: () => 20 })
    target.store.transaction(tx => tx.exec(
      "CREATE TRIGGER import_refuse BEFORE INSERT ON artifact_import BEGIN SELECT RAISE(ABORT, 'refused'); END",
    ))
    assert.throws(
      () => evidence.importEvidenceBundle({ bundleDir, store: target.store, dryRun: false, clock: { now: () => 10 } }),
      error => error.code === 'import-refused' || /refused/.test(error.message),
    )
    assert.equal(counts(target.store).artifacts, 0, 'the artifact insert shares the transaction and rolls back')
    assert.equal(counts(target.store).imports, 0)
  } finally {
    source.store.close(); source.registry.close()
    target.store.close(); target.registry.close()
  }
})
