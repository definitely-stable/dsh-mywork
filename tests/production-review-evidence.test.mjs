/**
 * The production evidence door (§19, §32, R-74; plan 24 T05-A).
 *
 * The review path admits a review only on a package of stored artifacts, and the
 * seam that assembles it was injected by tests only. This suite pins the one the
 * row composes over its isolation: the run's own references are checked against
 * the store, and the diff is read from the attempt's checkout, hashed the way an
 * approval re-reads it, and stored.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { adapterTesting } from './lib/fixtures.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

const TEMP_PREFIX = 'dsh-mywork-review-evidence-'
const tempDirs = []
const apps = []

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(async () => {
  for (const app of apps) await app.stop()
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`)
  return result.stdout.trim()
}

const meta = core.defineOperationMeta({ operationId: 'op-evidence', correlationId: 'evidence' })

/**
 * A started application, a repository, and one attempt's checkout with a commit in
 * it, plus the artifacts the run left in the store.
 */
async function harness() {
  const checkout = tempDir()
  git(['init', '-q', '-b', 'main'], checkout)
  git(['config', 'user.email', 'mywork-tests@example.invalid'], checkout)
  git(['config', 'user.name', 'MyWork Tests'], checkout)
  writeFileSync(join(checkout, 'README.md'), '# fixture\n')
  git(['add', '--', 'README.md'], checkout)
  git(['commit', '-q', '-m', 'fixture: initial commit'], checkout)
  const base = git(['rev-parse', 'HEAD'], checkout)

  const app = controller.createMyWorkApplication({ dshHome: tempDir(), clock: new adapterTesting.FakeClock(1_000) })
  apps.push(app)
  await app.start()
  const isolation = controller.createProductionIsolation({ config: { repository: checkout }, myworkRoot: tempDir(), store: () => app.store })
  const prepared = await isolation.isolation.worktrees.prepare({ workspaceId: 'W-1', taskId: 'T-1', attemptId: 'A-1', baseSha: base }, meta)
  assert.equal(prepared.ok, true, prepared.ok ? '' : prepared.error.message)
  const path = prepared.value.path
  writeFileSync(join(path, 'feature.txt'), 'the attempt\'s change\n')
  git(['add', '--', 'feature.txt'], path)
  git(['commit', '-q', '-m', 'attempt: add feature'], path)

  const put = (artifactId, kind, attemptId = 'A-1') => app.evidence.artifacts.put({
    artifactId,
    kind,
    workspaceId: 'W-1',
    correlationId: 'evidence',
    contentType: 'application/json',
    bytes: Buffer.from(JSON.stringify({ artifactId })),
    taskId: 'T-1',
    attemptId,
  }).ref
  const refs = {
    report: put('A-1.report', 'worker-report'),
    snapshot: put('A-1.context', 'context-snapshot'),
    gate: put('A-1.gate.test', 'gate-result'),
  }
  const evidence = controller.createProductionReviewEvidence({
    isolation: isolation.isolation,
    readHead: isolation.readHead,
    artifacts: () => app.evidence?.artifacts,
  })
  const request = (artifactRefs = [refs.report, refs.snapshot, refs.gate], attemptId = 'A-1') =>
    ({ taskId: 'T-1', attemptId, workspaceId: 'W-1', meta, artifactRefs })
  return { app, isolation, path, base, put, refs, evidence, request }
}

function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got a success`)
  assert.equal(result.error.code, code, result.error.message)
  return result.error
}

test('the package is the run\'s own references and the diff of the attempt\'s checkout', async () => {
  const h = await harness()
  const assembled = await h.evidence.assemble(h.request())
  assert.equal(assembled.ok, true, assembled.ok ? '' : assembled.error.message)
  const pkg = assembled.value
  assert.deepEqual(pkg.workerReport, h.refs.report)
  assert.deepEqual(pkg.contextSnapshot, h.refs.snapshot)
  assert.deepEqual(pkg.gates, [h.refs.gate])
  assert.equal(pkg.checkpoint, undefined)

  // The reviewed head is the checkout's, and the reviewed hash is the one an
  // approval re-reads through the same git port.
  const head = git(['rev-parse', 'HEAD'], h.path)
  assert.notEqual(head, h.base)
  assert.equal(pkg.reviewed.headSha, head)
  const rehash = await h.isolation.isolation.git.diffHash(h.path, h.base, head, meta)
  assert.equal(pkg.reviewed.diffHash, rehash.value)

  // The stored diff is the patch itself, hashed to the reviewed value.
  const stored = h.app.evidence.artifacts.get(pkg.diff)
  assert.equal(stored.metadata.kind, 'diff')
  assert.equal(stored.metadata.attemptId, 'A-1')
  assert.equal(stored.metadata.contentType, controller.REVIEW_DIFF_CONTENT_TYPE)
  const bytes = Buffer.from(stored.bytes)
  assert.match(bytes.toString('utf8'), /\+the attempt's change/)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), pkg.reviewed.diffHash)

  // The same change assembled twice is one artifact.
  const again = await h.evidence.assemble(h.request())
  assert.deepEqual(again.value.diff, pkg.diff)

  // A checkpoint, when the run took one, rides along.
  const checkpoint = h.put('A-1.checkpoint', 'checkpoint')
  assert.deepEqual((await h.evidence.assemble(h.request([h.refs.report, h.refs.snapshot, checkpoint]))).value.checkpoint, checkpoint)
})

test('a package with a hole, a foreign or altered reference, or no store is refused', async () => {
  const h = await harness()
  const missing = refused(await h.evidence.assemble(h.request([h.refs.snapshot])), 'CONTRACT_MISMATCH')
  assert.deepEqual([missing.details.kind, missing.details.count], ['worker-report', 0])
  const twice = h.put('A-1.report-2', 'worker-report')
  assert.equal(refused(await h.evidence.assemble(h.request([h.refs.report, twice, h.refs.snapshot])), 'CONTRACT_MISMATCH').details.count, 2)

  const foreign = h.put('A-2.context', 'context-snapshot', 'A-2')
  assert.equal(refused(await h.evidence.assemble(h.request([h.refs.report, foreign])), 'CONTRACT_MISMATCH').details.reason, 'artifact-foreign')
  const altered = { ...h.refs.report, hash: '0'.repeat(64) }
  assert.equal(refused(await h.evidence.assemble(h.request([altered, h.refs.snapshot])), 'CONTRACT_MISMATCH').details.reason, 'artifact-hash-mismatch')
  const ghost = { artifactId: 'A-1.ghost', hash: '0'.repeat(64) }
  assert.equal(refused(await h.evidence.assemble(h.request([ghost, h.refs.snapshot])), 'CONTRACT_MISMATCH').details.reason, 'artifact-not-stored')

  // An attempt with no checkout has no diff to state.
  const stranger = h.put('A-9.report', 'worker-report', 'A-9')
  const strangerSnapshot = h.put('A-9.context', 'context-snapshot', 'A-9')
  assert.equal((await h.evidence.assemble(h.request([stranger, strangerSnapshot], 'A-9'))).ok, false)

  const closed = controller.createProductionReviewEvidence({ isolation: h.isolation.isolation, readHead: h.isolation.readHead, artifacts: () => undefined })
  assert.equal(refused(await closed.assemble(h.request()), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')
})

test('a checkout whose diff does not hash to the reviewed value is refused, not stored', async () => {
  const h = await harness()
  const git = h.isolation.isolation.git
  const moved = controller.createProductionReviewEvidence({
    isolation: { ...h.isolation.isolation, git: { ...git, diffHash: async () => core.ok('f'.repeat(64), meta) } },
    readHead: h.isolation.readHead,
    artifacts: () => h.app.evidence?.artifacts,
  })
  assert.equal(refused(await moved.assemble(h.request()), 'TASK_CONFLICT').details.reason, 'worktree-moved')
  const diffs = h.app.store.read(reader => reader.all("SELECT artifact_id FROM artifacts WHERE kind = 'diff'"))
  assert.deepEqual(diffs, [], 'no patch of an unreviewed change is recorded')
})
