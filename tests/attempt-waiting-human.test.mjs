/**
 * An attempt that waits for a person (ADR-034, plan 24 §7.4, T07-B): the
 * lifecycle edge, what the wait charges, the detector that must not call it a
 * stall, and the two table rebuilds that let a deployed database hold it.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { contracts, core, execution, leasedAttemptFixture, storage } from './lib/fixtures.mjs'
import { controller, tempDir } from './lib/board-state.mjs'

test('T07-B: an attempt yields to a person and resumes, and while it waits it can only end, never settle', () => {
  assert.ok(contracts.ATTEMPT_STATES.includes('waiting-human'))
  assert.equal(core.isAttemptTerminal('waiting-human'), false)
  assert.equal(core.isAttemptActive('waiting-human'), true, 'it keeps its task')
  assert.equal(core.canTransitionAttempt('running', 'waiting-human'), true)
  assert.equal(core.canTransitionAttempt('waiting-human', 'running'), true, 'the answer continues the same attempt')
  for (const to of ['timed-out', 'cancelled', 'revoked', 'stale']) {
    assert.equal(core.canTransitionAttempt('waiting-human', to), true, to)
  }
  for (const to of ['settling', 'completed', 'failed', 'leased', 'starting']) {
    assert.equal(core.canTransitionAttempt('waiting-human', to), false, `waiting-human → ${to}`)
  }
  for (const from of ['created', 'leased', 'starting', 'settling']) {
    assert.equal(core.canTransitionAttempt(from, 'waiting-human'), false, `only a running attempt yields, not ${from}`)
  }
})

test('T07-B: entering the wait is fenced, and the answer resumes the run with its original start', () => {
  const M = core.defineOperationMeta({ operationId: 'op-wait', correlationId: 'corr-wait', controllerEpoch: 3 })
  const running = { ...leasedAttemptFixture({ state: 'running', revision: 5 }), startedAt: 400 }
  assert.throws(() => core.transitionAttempt(running, { to: 'waiting-human', at: 500 }, M), TypeError, 'the wait asserts ownership')
  const stale = core.transitionAttempt(running, { to: 'waiting-human', at: 500, expectedFence: running.lease.fence + 1 }, M)
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'STALE_FENCE')
  const waiting = core.transitionAttempt(running, { to: 'waiting-human', at: 500, expectedFence: running.lease.fence }, M)
  assert.equal(waiting.ok, true, waiting.ok ? '' : waiting.error.message)
  const resumed = core.transitionAttempt(waiting.value.attempt, { to: 'running', at: 900, expectedFence: running.lease.fence }, M)
  assert.equal(resumed.ok, true, resumed.ok ? '' : resumed.error.message)
  assert.equal(resumed.value.attempt.startedAt, 400, 'the run started before the wait')
  assert.equal(resumed.value.attempt.settledAt, undefined)
})

test('T07-B: a wait keeps the attempt counted but frees the pool, the model and the tools', () => {
  assert.deepEqual(contracts.RESOURCE_STATE_CHARGES['waiting-human'], {
    poolSlot: false,
    activeAttempt: true,
    llmSlot: false,
    heavyToolSlot: false,
  })
  const policy = core.resolveSchedulerPolicy()
  const base = { agentId: 'Neo-1', pool: 'workers', roleId: 'backend-developer', workspaceId: 'W-1' }
  const occupancy = core.countSchedulerOccupancy([
    { ...base, instanceId: 'I-1', resource: 'model-active' },
    { ...base, instanceId: 'I-2', agentId: 'Neo-2', resource: 'waiting-human' },
  ], policy)
  assert.equal(occupancy.activeAttempts, 2, 'both attempts count against maxAttempts')
  assert.deepEqual(occupancy.pools, { workers: 1 }, 'only the running one holds a worker slot')
  assert.equal(occupancy.llmCalls, 1)
})

test('T07-B: a silent wait is not a stall, a silent run still is', () => {
  const attempt = (attemptId, state) => ({ attemptId, taskId: `T-${attemptId}`, workspaceId: 'W-1', agentId: 'Neo-1', state, createdAt: 0, leaseExpiresAt: 10 })
  const findings = execution.detectStalls({
    now: 24 * 60 * 60 * 1000,
    attempts: [attempt('A-run', 'running'), attempt('A-wait', 'waiting-human')],
    activity: [],
  })
  assert.deepEqual(findings.map(finding => finding.attemptId), ['A-run'])
})

/** Open a controller database migrated with `migrations`, numbered by one allocator book. */
async function open(dir, select) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const full = controller.myworkDatabaseMigrations(controller.createMigrationAllocator(book))
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations: select(full) })
  return { store, full, close: () => { store.close(); book.close() } }
}

/** The database as the build before T07-B left it: every migration numbered before the first rebuild. */
function beforeWait(full) {
  const first = full.find(migration => migration.name === 'attempt-waiting-human').version
  return full.filter(migration => migration.version < first)
}

/** Every row of a table, in key order, as plain objects. */
function rows(store, table, key) {
  return store.read(reader => reader.all(`SELECT * FROM ${table} ORDER BY ${key}`)).map(row => ({ ...row }))
}

test('T07-B: a deployed database is rebuilt in place — rows, children, indexes and keys survive', async () => {
  const dir = tempDir()
  // The database as the previous build left it: everything numbered before the two rebuilds.
  let db = await open(dir, beforeWait)
  try {
    db.store.transaction(tx => {
      const insert = (id, task, state, settled) => tx.run(
        `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
           lease_expires_at, operation_id, created_at, settled_at) VALUES (?, ?, 'W-1', 'Neo-1', ?, 1, 1, 1, 99, ?, 1, ?)`,
        id, task, state, `op-${id}`, settled,
      )
      insert('A-live', 'T-1', 'running', null)
      insert('A-done', 'T-2', 'completed', 5)
      tx.run(
        `INSERT INTO attempt_worktree (attempt_id, path, branch, base_sha, created_at) VALUES ('A-live', '/w/A-live', 'mywork/A-live', ?, 2)`,
        'a'.repeat(40),
      )
      tx.run(
        `INSERT INTO runtime_binding (session_id, instance_id, agent_id, workspace_id, attempt_id, resource_state, resource_producer, opened_at)
         VALUES ('S-1', 'I-1', 'Neo-1', 'W-1', 'A-live', 'model-active', 'attempt-run', 3)`,
      )
    })
    assert.throws(
      () => db.store.transaction(tx => tx.run("UPDATE attempt SET state = 'waiting-human' WHERE attempt_id = 'A-live'")),
      /CHECK constraint failed/,
      'the old table refuses the new state',
    )
  } finally {
    db.close()
  }
  const before = { attempt: null, worktree: null, binding: null }
  db = await open(dir, beforeWait)
  before.attempt = rows(db.store, 'attempt', 'attempt_id')
  before.worktree = rows(db.store, 'attempt_worktree', 'attempt_id')
  before.binding = rows(db.store, 'runtime_binding', 'session_id')
  db.close()

  db = await open(dir, full => full)
  try {
    const journal = db.store.migrations.map(entry => entry.name)
    // Later allocations may follow; the two rebuilds come in this order.
    const position = name => journal.indexOf(name)
    assert.ok(position('attempt-waiting-human') > 0 && position('runtime-binding-waiting-human') === position('attempt-waiting-human') + 1, journal.join(','))
    assert.deepEqual(rows(db.store, 'attempt', 'attempt_id'), before.attempt, 'every attempt row survived unchanged')
    assert.deepEqual(rows(db.store, 'attempt_worktree', 'attempt_id'), before.worktree, 'and the child rows')
    assert.deepEqual(rows(db.store, 'runtime_binding', 'session_id'), before.binding, 'and the bindings')
    assert.deepEqual(db.store.read(reader => reader.all('PRAGMA foreign_key_check')), [])

    // The new state is accepted on both tables, and nothing else is.
    db.store.transaction(tx => {
      tx.run("UPDATE attempt SET state = 'waiting-human' WHERE attempt_id = 'A-live'")
      tx.run("UPDATE runtime_binding SET resource_state = 'waiting-human', resource_producer = 'human-decision' WHERE session_id = 'S-1'")
    })
    assert.throws(() => db.store.transaction(tx => tx.run("UPDATE attempt SET state = 'bogus' WHERE attempt_id = 'A-live'")), /CHECK constraint failed/)
    // The partial unique index still guards the task's one live attempt…
    assert.throws(
      () => db.store.transaction(tx => tx.run(
        `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
           lease_expires_at, operation_id, created_at) VALUES ('A-second', 'T-1', 'W-1', 'Neo-1', 'leased', 1, 2, 1, 99, 'op-2', 6)`,
      )),
      /UNIQUE constraint failed/,
      'a waiting attempt still owns its task',
    )
    // …and the child's key still points at the rebuilt parent.
    assert.throws(
      () => db.store.transaction(tx => tx.run(
        `INSERT INTO attempt_worktree (attempt_id, path, branch, base_sha, created_at) VALUES ('A-ghost', '/w', 'b', ?, 7)`,
        'b'.repeat(40),
      )),
      /FOREIGN KEY constraint failed/,
    )
    const indexes = db.store.read(reader => reader.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attempt' AND sql IS NOT NULL ORDER BY name"))
    assert.deepEqual(indexes.map(row => row.name), ['attempt_live', 'attempt_task_live_lease'])
    assert.equal(db.store.read(reader => reader.all("SELECT name FROM sqlite_master WHERE name GLOB '*__rebuild' OR name GLOB '*__hold'")).length, 0, 'no scaffolding is left behind')
  } finally {
    db.close()
  }
})

test('T07-B: a rebuild that does not find the definition it was written for changes nothing', async () => {
  const dir = tempDir()
  const db = await open(dir, full => full)
  try {
    const schema = () => db.store.read(reader => reader.get("SELECT sql FROM sqlite_master WHERE name = 'attempt'")).sql
    const before = schema()
    assert.throws(
      () => db.store.transaction(tx => storage.rebuildTable(tx, {
        table: 'attempt',
        rewrite: sql => storage.replaceOnce(sql, "('a-list-that-is-not-there')", "('x')"),
      })),
      error => error.code === 'migration-failed',
    )
    assert.throws(
      () => db.store.transaction(tx => storage.rebuildTable(tx, { table: 'attempt', rewrite: sql => sql })),
      error => error.code === 'migration-failed',
      'a rebuild that changes nothing is refused',
    )
    assert.equal(schema(), before)
  } finally {
    db.close()
  }
})
