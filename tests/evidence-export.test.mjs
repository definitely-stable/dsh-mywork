/**
 * T17: redacted evidence bundle export, manifest verification, path containment,
 * secret scanning, and coherent WAL-aware SQLite backup.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { after } from 'node:test'

import { contracts, evidence, storage } from './lib/fixtures.mjs'

const tempDirs = []
function tempDir(prefix = 'dsh-t17-export-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function openEvidenceDb(dir) {
  const migrations = storage.canonicalMigrations([storage.MYWORK_MIGRATIONS, evidence.EVIDENCE_MIGRATIONS])
  return storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
}

test('T17 export: redacts secret shapes in UTF-8 bodies, distinguishes originalHash vs exportedHash, and passes verify', async () => {
  const dbDir = tempDir('dsh-t17-db-')
  const exportDir = join(tempDir('dsh-t17-out-'), 'bundle')
  const store = await openEvidenceDb(dbDir)
  try {
    const artifacts = evidence.createArtifactStore(store, { now: () => 1_700_000_000_000 })
    const audit = evidence.createAuditLog(store)
    const secretText = [
      'worker output:',
      'provider=sk-1234567890abcdefghijklmnop',
      'gh=ghp_abcdefghijklmnopqrstuvwxyz123456',
      'password=supersecretvalue123',
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'done.',
    ].join('\n')
    const secretRef = artifacts.put({
      artifactId: 'art-secret',
      kind: 'worker-report',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode(secretText),
      taskId: 'T-1',
    }).ref
    const cleanText = JSON.stringify({ summary: 'clean verdict', costUsd: undefined })
    const cleanRef = artifacts.put({
      artifactId: 'art-clean',
      kind: 'test-report',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'application/json',
      bytes: new TextEncoder().encode(cleanText),
      taskId: 'T-1',
    }).ref
    audit.append({
      schema: contracts.AUDIT_SCHEMA,
      auditId: 'evt-1',
      type: 'artifact.published',
      agentId: 'worker-1',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      occurredAt: 1_700_000_000_100,
      artifactId: secretRef.artifactId,
      taskId: 'T-1',
    })

    const summary = evidence.exportEvidenceBundle(store, exportDir, { now: () => 1_700_000_001_000 })
    assert.equal(summary.schema, evidence.EVIDENCE_EXPORT_SCHEMA)
    assert.equal(summary.artifactCount, 2)
    assert.equal(summary.redactedCount, 1)
    assert.equal(summary.auditCount, 1)

    const manifest = JSON.parse(readFileSync(join(exportDir, 'manifest.json'), 'utf8'))
    const secretEntry = manifest.artifacts.find(entry => entry.artifactId === 'art-secret')
    const cleanEntry = manifest.artifacts.find(entry => entry.artifactId === 'art-clean')
    assert.equal(secretEntry.redacted, true)
    assert.equal(secretEntry.originalHash, secretRef.hash)
    assert.notEqual(secretEntry.exportedHash, secretEntry.originalHash)
    const exportedSecretBytes = readFileSync(join(exportDir, secretEntry.path))
    assert.equal(sha256(exportedSecretBytes), secretEntry.exportedHash)
    const exportedSecretText = new TextDecoder().decode(exportedSecretBytes)
    assert.doesNotMatch(exportedSecretText, /sk-1234567890|ghp_abcdef|supersecretvalue123|eyJhbGci/)
    assert.match(exportedSecretText, /\[REDACTED:/)

    assert.equal(cleanEntry.redacted, false)
    assert.equal(cleanEntry.originalHash, cleanRef.hash)
    assert.equal(cleanEntry.exportedHash, cleanEntry.originalHash)

    const verified = evidence.verifyEvidenceExport(exportDir)
    assert.equal(verified.ok, true)
    assert.equal(verified.artifactCount, 2)
    assert.equal(verified.redactedCount, 1)
  } finally {
    store.close()
  }
})

test('T17 verify rejects unknown schema, path traversal, hash tamper, fake redacted hash, and leaked secrets', async () => {
  const dbDir = tempDir('dsh-t17-sec-db-')
  const baseOut = tempDir('dsh-t17-sec-out-')
  const store = await openEvidenceDb(dbDir)
  try {
    const artifacts = evidence.createArtifactStore(store, { now: () => 1000 })
    artifacts.put({
      artifactId: 'art-1',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('ok build log'),
      taskId: 'T-1',
    })
    const cleanDir = join(baseOut, 'valid')
    evidence.exportEvidenceBundle(store, cleanDir, { now: () => 2000 })
    const rawManifest = readFileSync(join(cleanDir, 'manifest.json'), 'utf8')

    // 1. Unknown schema
    const badSchemaDir = join(baseOut, 'bad-schema')
    evidence.exportEvidenceBundle(store, badSchemaDir, { now: () => 2000 })
    const mSchema = JSON.parse(rawManifest)
    mSchema.schema = 'mywork.evidence-export.v99'
    writeFileSync(join(badSchemaDir, 'manifest.json'), JSON.stringify(mSchema))
    assert.throws(() => evidence.verifyEvidenceExport(badSchemaDir), err => err.code === 'invalid-input')

    // 2. Path traversal and arbitrary absolute path
    for (const badPath of ['../outside.txt', 'artifacts/../../etc/passwd', 'C:\\Windows\\win.ini']) {
      const pDir = join(baseOut, `bad-path-${Math.random().toString(36).slice(2)}`)
      evidence.exportEvidenceBundle(store, pDir, { now: () => 2000 })
      const m = JSON.parse(rawManifest)
      m.artifacts[0].path = badPath
      writeFileSync(join(pDir, 'manifest.json'), JSON.stringify(m))
      assert.throws(() => evidence.verifyEvidenceExport(pDir), err => err.code === 'invalid-input')
    }

    // 3. Exported hash tampering
    const tamperDir = join(baseOut, 'tamper')
    evidence.exportEvidenceBundle(store, tamperDir, { now: () => 2000 })
    const mTamper = JSON.parse(rawManifest)
    writeFileSync(join(tamperDir, mTamper.artifacts[0].path), 'corrupted bytes')
    assert.throws(() => evidence.verifyEvidenceExport(tamperDir), err => err.code === 'hash-mismatch')

    // 4. Redacted entry claiming originalHash == exportedHash
    const fakeRedactedDir = join(baseOut, 'fake-redacted')
    evidence.exportEvidenceBundle(store, fakeRedactedDir, { now: () => 2000 })
    const mFake = JSON.parse(rawManifest)
    mFake.artifacts[0].redacted = true
    writeFileSync(join(fakeRedactedDir, 'manifest.json'), JSON.stringify(mFake))
    assert.throws(() => evidence.verifyEvidenceExport(fakeRedactedDir), err => err.code === 'invalid-input')

    // 5. Unredacted secret present in exported body matching hash
    const leakDir = join(baseOut, 'secret-leak')
    evidence.exportEvidenceBundle(store, leakDir, { now: () => 2000 })
    const mLeak = JSON.parse(rawManifest)
    const leakBytes = Buffer.from('leaked token: sk-abcdefghijklmnopqrstuvwxyz1234', 'utf8')
    const leakHash = sha256(leakBytes)
    writeFileSync(join(leakDir, mLeak.artifacts[0].path), leakBytes)
    mLeak.artifacts[0].originalHash = leakHash
    mLeak.artifacts[0].exportedHash = leakHash
    mLeak.artifacts[0].size = leakBytes.byteLength
    writeFileSync(join(leakDir, 'manifest.json'), JSON.stringify(mLeak))
    assert.throws(() => evidence.verifyEvidenceExport(leakDir), err => err.code === 'secret-material')
  } finally {
    store.close()
  }
})

test('T17 storage coherentBackup creates an independent consistent SQLite copy over live WAL', async () => {  const dir = tempDir('dsh-t17-bak-')
  const srcPath = join(dir, 'live.sqlite')
  const dstPath = join(dir, 'backup.sqlite')
  const store = await storage.openStore({
    path: srcPath,
    migrations: storage.canonicalMigrations([storage.MYWORK_MIGRATIONS, evidence.EVIDENCE_MIGRATIONS]),
  })
  try {
    const artifacts = evidence.createArtifactStore(store, { now: () => 1000 })
    artifacts.put({
      artifactId: 'art-wal',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('wal line'),
    })
    assert.ok(existsSync(srcPath + '-wal'))

    const backup = await storage.coherentSqliteBackup(store, dstPath)
    assert.equal(backup.path, dstPath)
    assert.equal(backup.sqliteVersion, process.versions.sqlite)
    assert.equal(existsSync(dstPath), true)
    assert.equal(existsSync(dstPath + '-wal'), false)

    const copy = new DatabaseSync(dstPath)
    try {
      const row = copy.prepare('SELECT artifact_id FROM artifacts WHERE artifact_id = ?').get('art-wal')
      assert.equal(row?.artifact_id, 'art-wal')
    } finally {
      copy.close()
    }
    // Never overwrite an existing destination silently.
    await assert.rejects(() => storage.coherentSqliteBackup(store, dstPath), err => err.code === 'invalid-input')
  } finally {
    store.close()
  }
})

test('T17 export is coherent, reports unscanned binary, and the strict verifier rejects duplicates, bad kinds, and sizes', async () => {
  const dbDir = tempDir('dsh-t17-strict-db-')
  const baseOut = tempDir('dsh-t17-strict-out-')
  const store = await openEvidenceDb(dbDir)
  try {
    const artifacts = evidence.createArtifactStore(store, { now: () => 1000 })
    artifacts.put({
      artifactId: 'art-text',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('clean build log'),
    })
    artifacts.put({
      artifactId: 'art-bin',
      kind: 'build-log',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'application/octet-stream',
      bytes: Uint8Array.from([0, 159, 146, 150, 255]),
    })
    const out = join(baseOut, 'valid')
    const summary = evidence.exportEvidenceBundle(store, out, { now: () => 2000 })
    assert.equal(summary.coherent, true, 'a real store exports from one snapshot')
    assert.equal(summary.unscannedBinary, 1, 'the binary body is not pretended to be scanned')
    const verified = evidence.verifyEvidenceExport(out)
    assert.equal(verified.unscannedBinary, 1)
    assert.match(verified.bundleDigest, /^[0-9a-f]{64}$/)

    const raw = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))

    const duplicate = join(baseOut, 'duplicate')
    evidence.exportEvidenceBundle(store, duplicate, { now: () => 2000 })
    const mDup = JSON.parse(JSON.stringify(raw))
    mDup.artifacts.push({ ...mDup.artifacts[0] })
    writeFileSync(join(duplicate, 'manifest.json'), JSON.stringify(mDup))
    assert.throws(() => evidence.verifyEvidenceExport(duplicate), err => err.code === 'invalid-input')

    const badKind = join(baseOut, 'bad-kind')
    evidence.exportEvidenceBundle(store, badKind, { now: () => 2000 })
    const mKind = JSON.parse(JSON.stringify(raw))
    mKind.artifacts[0].kind = 'not-a-kind'
    writeFileSync(join(badKind, 'manifest.json'), JSON.stringify(mKind))
    assert.throws(() => evidence.verifyEvidenceExport(badKind), err => err.code === 'invalid-input')

    const badSize = join(baseOut, 'bad-size')
    evidence.exportEvidenceBundle(store, badSize, { now: () => 2000 })
    const mSize = JSON.parse(JSON.stringify(raw))
    mSize.artifacts[0].size = mSize.artifacts[0].size + 1
    writeFileSync(join(badSize, 'manifest.json'), JSON.stringify(mSize))
    assert.throws(() => evidence.verifyEvidenceExport(badSize), err => err.code === 'hash-mismatch' || err.code === 'invalid-input')
  } finally {
    store.close()
  }
})

test('T17 export handles colon ids, redacts complete PEM blocks, and rejects audit extras or nested secrets', async () => {
  const dbDir = tempDir('dsh-t17-edge-db-')
  const baseOut = tempDir('dsh-t17-edge-out-')
  const store = await openEvidenceDb(dbDir)
  try {
    const artifacts = evidence.createArtifactStore(store, { now: () => 1000 })
    const audit = evidence.createAuditLog(store)
    const colon = artifacts.put({
      artifactId: 'review-verdict:R-1:r1',
      kind: 'review-verdict',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('colon-safe'),
    }).ref
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0123456789abcdef',
      '-----END RSA PRIVATE KEY-----',
      'tail',
    ].join('\n')
    artifacts.put({
      artifactId: 'art-pem',
      kind: 'worker-report',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode(pem),
    })
    artifacts.put({
      artifactId: 'art-pem-broken',
      kind: 'worker-report',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      contentType: 'text/plain',
      bytes: new TextEncoder().encode('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA broken\nno end line'),
    })
    audit.append({
      schema: contracts.AUDIT_SCHEMA,
      auditId: 'audit-edge',
      type: 'artifact.published',
      workspaceId: 'ws-1',
      correlationId: 'corr-1',
      occurredAt: 1000,
      artifactId: colon.artifactId,
    })
    const out = join(baseOut, 'valid')
    const summary = evidence.exportEvidenceBundle(store, out, { now: () => 2000 })
    assert.equal(summary.redactedCount, 2)
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    const colonEntry = manifest.artifacts.find(entry => entry.artifactId === 'review-verdict:R-1:r1')
    assert.ok(colonEntry, 'the colon id survives in the manifest')
    assert.doesNotMatch(colonEntry.path, /:/, 'the filesystem path is safe on Windows')
    const pemEntry = manifest.artifacts.find(entry => entry.artifactId === 'art-pem')
    const pemBody = readFileSync(join(out, pemEntry.path), 'utf8')
    assert.doesNotMatch(pemBody, /MIIEowIBAAKCAQEA|END RSA PRIVATE KEY/, 'the PEM body is gone, not just the header')
    assert.match(pemBody, /\[REDACTED:pem-block\]/)
    const broken = manifest.artifacts.find(entry => entry.artifactId === 'art-pem-broken')
    const brokenBody = readFileSync(join(out, broken.path), 'utf8')
    assert.doesNotMatch(brokenBody, /MIIEowIBAAKCAQEA/, 'a truncated PEM body is not left behind')
    assert.equal(evidence.verifyEvidenceExport(out).ok, true)

    const extra = join(baseOut, 'audit-extra')
    evidence.exportEvidenceBundle(store, extra, { now: () => 2000 })
    const mExtra = JSON.parse(readFileSync(join(extra, 'manifest.json'), 'utf8'))
    mExtra.audit[0].notes = 'unknown field'
    writeFileSync(join(extra, 'manifest.json'), JSON.stringify(mExtra))
    assert.throws(() => evidence.verifyEvidenceExport(extra), err => err.code === 'invalid-input')

    const nested = join(baseOut, 'audit-nested')
    evidence.exportEvidenceBundle(store, nested, { now: () => 2000 })
    const mNested = JSON.parse(readFileSync(join(nested, 'manifest.json'), 'utf8'))
    mNested.audit[0].notes = { token: 'sk-abcdefghijklmnopqrstuvwxyz1234' }
    writeFileSync(join(nested, 'manifest.json'), JSON.stringify(mNested))
    assert.throws(() => evidence.verifyEvidenceExport(nested), err => err.code === 'invalid-input')
  } finally {
    store.close()
  }
})
