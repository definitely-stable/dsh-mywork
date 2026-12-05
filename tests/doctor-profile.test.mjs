/**
 * D-31-3: the doctor has read-only sources for profile drift and quota failures.
 *
 * The profile reader never writes; the call journal keeps a provider error code
 * as its outcome, so quota failures are counted from durable evidence rather
 * than inferred. A missing side is `unknown`, never `ok`.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

const tempDirs = []
function tempDir(prefix = 'dsh-doctor-profile-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

test('profile fingerprint is read-only, present, and reports the changed file', () => {
  const home = tempDir()
  mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
  writeFileSync(join(home, 'settings.yaml'), 'locale: en\n')
  writeFileSync(join(home, 'profiles', 'web', 'package.json'), '{"name":"web"}\n')
  writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: mywork\n')
  const before = readFileSync(join(home, 'settings.yaml'), 'utf8')
  const baseline = controller.readProfileFingerprint(home)
  assert.equal(baseline.state, 'present')
  assert.equal(baseline.files.length, 3)
  assert.match(baseline.fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(readFileSync(join(home, 'settings.yaml'), 'utf8'), before, 'the reader does not write')

  const same = controller.profileFingerprintDrift(baseline, controller.readProfileFingerprint(home))
  assert.equal(same.state, 'same')
  assert.deepEqual(same.changedFiles, [])

  writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: mywork\n  config: changed\n')
  const drifted = controller.profileFingerprintDrift(baseline, controller.readProfileFingerprint(home))
  assert.equal(drifted.state, 'changed')
  assert.deepEqual(drifted.changedFiles, ['profiles/web/cordis.patch.yml'])
  assert.match(controller.profileFingerprintSummary(controller.readProfileFingerprint(home)), /^\S{12} \(3 files\)$/)
})

test('an absent profile is `unknown` for drift, never `same`', () => {
  const home = join(tempDir(), 'missing')
  const absent = controller.readProfileFingerprint(home)
  assert.equal(absent.state, 'absent')
  const drift = controller.profileFingerprintDrift(undefined, absent)
  assert.equal(drift.state, 'unknown')
  assert.match(drift.reason, /no profile baseline/)
})

test('quota failures are counted from the durable call journal', async () => {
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
      tx.run(
        'INSERT INTO model_session (session_id, attempt_id, task_id, workspace_id, registered_at) VALUES (?, ?, ?, ?, ?)',
        'S-1', 'A-1', 'T-1', 'ws-1', 100,
      )
      tx.run(
        `INSERT INTO model_request (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id, turn, step, state, reserved_at)
         VALUES ('key-1', 'S-1', 'S-1', 'A-1', 'T-1', 'ws-1', 1, 1, 'settled', 100)`,
      )
      tx.run(
        `INSERT INTO model_request_call (request_key, ordinal, provider, model, state, queued_at, dispatched_at, closed_at, outcome, queue_wait_ms, wall_time_ms, peak_concurrency)
         VALUES ('key-1', 1, 'deepseek', 'chat', 'closed', 100, 110, 120, 'error:QUOTA', 10, 10, 1)`,
      )
    })
    const calls = controller.createModelRequestCalls({
      store: () => store,
      clock: { now: () => 1000 },
      validateDispatch() {},
    })
    const diagnostics = calls.diagnostics()
    assert.equal(diagnostics.available, true)
    assert.equal(diagnostics.quotaFailures, 1)
    assert.equal(diagnostics.lastQuotaFailureAt, 120)
    calls.shutdown()
  } finally {
    store.close()
    book.close()
  }
})

test('a journal without the call table says unavailable instead of zero failures', () => {
  const calls = controller.createModelRequestCalls({
    store: () => ({ read: () => { throw new Error('closed') } }),
    clock: { now: () => 1000 },
    validateDispatch() {},
  })
  const diagnostics = calls.diagnostics()
  assert.equal(diagnostics.available, false)
  assert.equal(diagnostics.quotaFailures, 0)
})
