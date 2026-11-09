/**
 * An attempt that waits for a person (ADR-034, plan 24 §7.4, T07-B): the
 * lifecycle edge, what the wait charges, the detector that must not call it a
 * stall, and the two table rebuilds that let a deployed database hold it.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { contracts, core, execution, leasedAttemptFixture, meta, storage } from './lib/fixtures.mjs'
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
    // Slice B's additive `attempt.work_type` column arrives with the rebuilt schema
    // (its `attempt-work-type` migration is allocated after the rebuild): a row that
    // predates the column records no plan, so it reads `NULL` — the documented
    // absent ⇒ `code` rule, never a guessed value. The whole-row comparison below
    // still proves every pre-existing column survived; the new column is asserted
    // separately so the additive change is visible instead of normalized away.
    const rebuiltAttempts = rows(db.store, 'attempt', 'attempt_id')
    assert.deepEqual(
      rebuiltAttempts,
      before.attempt.map(row => ({ ...row, work_type: null })),
      'every attempt row survived unchanged; slice B\'s additive plan column is NULL for a legacy row',
    )
    const attemptColumns = db.store.read(reader => reader.all('PRAGMA table_info(attempt)').map(row => ({ ...row })))
    assert.equal(attemptColumns.some(column => column.name === 'work_type'), true, 'slice B\'s additive plan column is part of the rebuilt table')
    assert.ok(rebuiltAttempts.every(row => row.work_type === null), 'a migrated legacy row records no plan')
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

// ---------------------------------------------------------------------------
// T08-C: the durable human wait — store lifecycle, guards, and the lease pass
// ---------------------------------------------------------------------------

/** A fixed clock for the wait store writes that need one. */
const WAIT_NOW = 5_000

/**
 * One live attempt row, inserted directly: the wait store guards, it does not claim.
 *
 * The default state is `leased` because that is what a real worker's attempt holds
 * for the whole run (the §9 claim writes it; the settlement is the only state
 * write on the ordinary path) — the yield event must record that state, not a
 * `running` the row never had.
 */
function insertRunningAttempt(store, overrides = {}) {
  const row = {
    attemptId: 'A-wait',
    taskId: 'T-1',
    workspaceId: 'W-1',
    state: 'leased',
    revision: 7,
    fence: 3,
    controllerEpoch: 2,
    leaseExpiresAt: 2_000,
    operationId: 'op-attempt',
    createdAt: 1_000,
    ...overrides,
  }
  store.transaction(tx => tx.run(
    `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
       lease_expires_at, operation_id, created_at, settled_at)
     VALUES (?, ?, ?, 'Neo-1', ?, ?, ?, ?, ?, ?, ?, NULL)`,
    row.attemptId, row.taskId, row.workspaceId, row.state, row.revision, row.fence,
    row.controllerEpoch, row.leaseExpiresAt, row.operationId, row.createdAt,
  ))
  return row
}

/** The checkpoint one confirmed yield hands the store. */
function waitCheckpoint(overrides = {}) {
  return {
    schema: contracts.ATTEMPT_WAIT_SCHEMA,
    decisionId: 'D-1',
    attemptId: 'A-wait',
    taskId: 'T-1',
    workspaceId: 'W-1',
    runId: contracts.attemptRunId('A-wait'),
    sessionId: 'S-1',
    turnFloor: 4,
    endTurn: 5,
    endKind: 'completed',
    frozenSnapshot: { artifactId: 'ev-snapshot', hash: 'a'.repeat(64) },
    fence: 3,
    controllerEpoch: 2,
    decisionDeadlineAt: 90_000,
    leaseExpiresAt: 20_000,
    yieldedAt: 2_100,
    ...overrides,
  }
}

/** The authority a wait write presents. */
function waitAuthority(overrides = {}) {
  return { attemptId: 'A-wait', expectedRevision: 7, controllerEpoch: 2, expectedFence: 3, at: 2_100, ...overrides }
}

/** The wait store over one open database. */
function waitStoreFor(store) {
  return execution.createAttemptWaitStore({ store, clock: { now: () => WAIT_NOW } })
}

/** Count the rows of one table matching a WHERE clause. */
function count(store, table, where = '1 = 1') {
  return Number(store.read(reader => reader.get(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).n)
}

test('T08-C: a confirmed yield writes the durable wait, moves the attempt, and replays without a second write', async () => {
  const db = await open(tempDir(), full => full)
  try {
    insertRunningAttempt(db.store)
    const waits = waitStoreFor(db.store)
    const first = waits.yieldToHuman({
      attemptId: 'A-wait',
      authority: waitAuthority(),
      checkpoint: waitCheckpoint(),
      meta: meta({ operationId: 'op-yield' }),
    })
    assert.equal(first.ok, true, first.ok ? '' : first.error.message)
    assert.equal(first.value, 'yielded')

    const attempt = db.store.read(reader => reader.get('SELECT * FROM attempt WHERE attempt_id = ?', 'A-wait'))
    assert.equal(attempt.state, 'waiting-human', 'only the wait store writes the non-terminal suspension')
    assert.equal(attempt.revision, 8, 'the transition is a compare-and-set revision bump')
    assert.equal(attempt.settled_at, null, 'a wait never settles: the task lease stays held')
    assert.equal(attempt.lease_expires_at, 20_000)

    const wait = waits.waitOf('A-wait')
    assert.equal(wait.schema, contracts.ATTEMPT_WAIT_SCHEMA)
    assert.equal(wait.state, 'open')
    assert.equal(wait.decisionId, 'D-1')
    assert.equal(wait.endTurn, 5)
    assert.equal(wait.sessionId, 'S-1')
    assert.equal(wait.closedAt, undefined, 'an open wait carries no close evidence')

    assert.equal(count(db.store, 'audit_events', "type = 'attempt.suspended'"), 1, 'one audit row names the suspension')
    assert.equal(count(db.store, 'outbox', "type = 'attempt.state.changed'"), 1, 'one event announces the move')
    // The event names the state the durable row actually held: a worker's attempt is
    // `leased` while it runs, so an event that said `running` would announce a
    // transition that never happened (T08-C review finding P3).
    const suspensionEvent = db.store.read(reader => reader.get(
      "SELECT payload FROM outbox WHERE type = 'attempt.state.changed' ORDER BY sequence LIMIT 1",
    ))
    const suspensionPayload = JSON.parse(String(suspensionEvent.payload))
    assert.equal(suspensionPayload.from, 'leased', 'the suspension records the real from-state')
    assert.equal(suspensionPayload.to, 'waiting-human')
    assert.equal(suspensionPayload.attemptId, 'A-wait')
    assert.equal(suspensionPayload.decisionId, 'D-1')

    // The same yield arriving twice is a replay, not a second transition.
    const again = waits.yieldToHuman({
      attemptId: 'A-wait',
      authority: waitAuthority({ expectedRevision: 8 }),
      checkpoint: waitCheckpoint(),
      meta: meta({ operationId: 'op-yield-2' }),
    })
    assert.equal(again.ok, true, again.ok ? '' : again.error.message)
    assert.equal(again.value, 'already-waiting')
    assert.equal(count(db.store, 'audit_events', "type = 'attempt.suspended'"), 1, 'the replay wrote no second audit')
    assert.equal(db.store.read(reader => reader.get('SELECT revision FROM attempt WHERE attempt_id = ?', 'A-wait')).revision, 8)
  } finally {
    db.close()
  }
})

test('T08-C: a yield with a stale revision, fence or epoch is refused with the §42 code it earned', async () => {
  const db = await open(tempDir(), full => full)
  try {
    insertRunningAttempt(db.store)
    const waits = waitStoreFor(db.store)
    const refusal = overrides => waits.yieldToHuman({
      attemptId: 'A-wait',
      authority: waitAuthority(overrides),
      checkpoint: waitCheckpoint(),
      meta: meta({ operationId: `op-refused-${Object.keys(overrides).join('-')}` }),
    })
    assert.equal(refusal({ expectedRevision: 6 }).error.code, 'STALE_REVISION')
    assert.equal(refusal({ expectedFence: 4 }).error.code, 'STALE_FENCE')
    assert.equal(refusal({ controllerEpoch: 3 }).error.code, 'LEASE_LOST')
    assert.equal(
      waits.yieldToHuman({ attemptId: 'A-missing', authority: waitAuthority({ attemptId: 'A-missing' }), checkpoint: waitCheckpoint({ attemptId: 'A-missing' }), meta: meta({ operationId: 'op-missing' }) }).error.code,
      'TASK_CONFLICT',
    )
    // Nothing moved on any refusal.
    assert.equal(db.store.read(reader => reader.get('SELECT state FROM attempt WHERE attempt_id = ?', 'A-wait')).state, 'leased')
    assert.equal(count(db.store, 'audit_events', "type = 'attempt.suspended'"), 0)
  } finally {
    db.close()
  }
})

test('T08-C: the answer resumes the wait, and a second yield reopens the same row for the next question', async () => {
  const db = await open(tempDir(), full => full)
  try {
    insertRunningAttempt(db.store)
    const waits = waitStoreFor(db.store)
    const yieldWait = (decisionId, at, revision, leaseExpiresAt) => waits.yieldToHuman({
      attemptId: 'A-wait',
      authority: waitAuthority({ at, expectedRevision: revision }),
      checkpoint: waitCheckpoint({ decisionId, yieldedAt: at, leaseExpiresAt }),
      meta: meta({ operationId: `op-yield-${decisionId}` }),
    })
    assert.equal(yieldWait('D-1', 2_100, 7, 20_000).value, 'yielded')

    const resumed = waits.resumeFromHuman({
      attemptId: 'A-wait',
      authority: waitAuthority({ at: 3_000, expectedRevision: 8 }),
      decisionRevision: 1,
      meta: meta({ operationId: 'op-resume' }),
    })
    assert.equal(resumed.ok, true, resumed.ok ? '' : resumed.error.message)
    assert.equal(resumed.value, 'resumed')
    const attempt = db.store.read(reader => reader.get('SELECT * FROM attempt WHERE attempt_id = ?', 'A-wait'))
    assert.equal(attempt.state, 'running', 'the answer continues the same attempt')
    assert.equal(attempt.settled_at, null)
    assert.equal(attempt.revision, 9)
    assert.equal(attempt.lease_expires_at, 3_000 + contracts.ATTEMPT_WAIT_LEASE_MS, 'the resumed run gets a fresh lease window')
    let wait = waits.waitOf('A-wait')
    assert.equal(wait.state, 'resumed')
    assert.equal(wait.closedAt, 3_000)

    // A repeated resume is the recorded fact, not a second transition.
    const replay = waits.resumeFromHuman({
      attemptId: 'A-wait',
      authority: waitAuthority({ at: 3_100, expectedRevision: 9 }),
      decisionRevision: 1,
      meta: meta({ operationId: 'op-resume-2' }),
    })
    assert.equal(replay.ok, true, replay.ok ? '' : replay.error.message)
    assert.equal(replay.value, 'already-running')
    assert.equal(db.store.read(reader => reader.get('SELECT revision FROM attempt WHERE attempt_id = ?', 'A-wait')).revision, 9)

    // The continued run may ask a second question: the closed row is replaced, not duplicated.
    assert.equal(yieldWait('D-2', 4_000, 9, 40_000).value, 'yielded')
    wait = waits.waitOf('A-wait')
    assert.equal(wait.state, 'open')
    assert.equal(wait.decisionId, 'D-2')
    assert.equal(wait.closedAt, undefined)
    assert.equal(count(db.store, 'attempt_wait', "state = 'open'"), 1, 'one attempt has one wait row')
    assert.equal(db.store.read(reader => reader.get('SELECT revision FROM attempt WHERE attempt_id = ?', 'A-wait')).revision, 10)
  } finally {
    db.close()
  }
})

test('T08-C: renew and adopt are compare-and-set on the fence and the epoch', async () => {
  const db = await open(tempDir(), full => full)
  try {
    insertRunningAttempt(db.store)
    const waits = waitStoreFor(db.store)
    assert.equal(waits.yieldToHuman({
      attemptId: 'A-wait', authority: waitAuthority(), checkpoint: waitCheckpoint(), meta: meta({ operationId: 'op-yield' }),
    }).value, 'yielded')

    assert.equal(waits.renew({ attemptId: 'A-wait', fence: 3, controllerEpoch: 2, at: 10_000, leaseMs: 900_000 }), true)
    assert.equal(waits.waitOf('A-wait').leaseExpiresAt, 910_000, 'the wait record and the attempt row agree')
    assert.equal(db.store.read(reader => reader.get('SELECT lease_expires_at FROM attempt WHERE attempt_id = ?', 'A-wait')).lease_expires_at, 910_000)
    assert.equal(waits.renew({ attemptId: 'A-wait', fence: 4, controllerEpoch: 2, at: 10_000, leaseMs: 900_000 }), false, 'a foreign fence renews nothing')
    assert.equal(waits.renew({ attemptId: 'A-wait', fence: 3, controllerEpoch: 3, at: 10_000, leaseMs: 900_000 }), false, 'a foreign epoch renews nothing')

    assert.equal(waits.adopt({ attemptId: 'A-wait', fromEpoch: 2, toEpoch: 3, at: 11_000, leaseMs: 900_000 }), true)
    assert.equal(db.store.read(reader => reader.get('SELECT controller_epoch FROM attempt WHERE attempt_id = ?', 'A-wait')).controller_epoch, 3)
    assert.equal(waits.waitOf('A-wait').controllerEpoch, 3)
    assert.equal(waits.adopt({ attemptId: 'A-wait', fromEpoch: 2, toEpoch: 4, at: 12_000, leaseMs: 900_000 }), false, 'a wait already adopted is not adopted from the old epoch again')
    assert.equal(waits.renew({ attemptId: 'A-wait', fence: 3, controllerEpoch: 3, at: 13_000, leaseMs: 10 }), true, 'the new epoch owns the renewal')
    assert.throws(
      () => waits.adopt({ attemptId: 'A-wait', fromEpoch: 3, toEpoch: 3, at: 14_000, leaseMs: 900_000 }),
      error => error.code === 'invalid-input',
      'adoption transfers to a strictly newer epoch only',
    )
    // The evolution is evidence, not a state change.
    assert.equal(db.store.read(reader => reader.get('SELECT state FROM attempt WHERE attempt_id = ?', 'A-wait')).state, 'waiting-human')
    assert.equal(count(db.store, 'audit_events', "type = 'attempt.assigned'"), 1, 'the adoption is audited as an assignment')
  } finally {
    db.close()
  }
})

test('T08-C: closing an open wait records its reason and is a no-op afterwards', async () => {
  const db = await open(tempDir(), full => full)
  try {
    insertRunningAttempt(db.store)
    const waits = waitStoreFor(db.store)
    assert.equal(waits.yieldToHuman({
      attemptId: 'A-wait', authority: waitAuthority(), checkpoint: waitCheckpoint(), meta: meta({ operationId: 'op-yield' }),
    }).value, 'yielded')
    assert.equal(waits.openWaits().length, 1)
    assert.equal(waits.openWaits('W-2').length, 0, 'openWaits is filtered by workspace')
    assert.equal(waits.close({ attemptId: 'A-wait', state: 'timed-out', closeReason: 'human-gate-deadline-exceeded' }), true)
    const wait = waits.waitOf('A-wait')
    assert.equal(wait.state, 'timed-out')
    assert.equal(wait.closeReason, 'human-gate-deadline-exceeded')
    assert.equal(wait.closedAt, WAIT_NOW)
    assert.equal(waits.openWaits().length, 0)
    assert.equal(waits.close({ attemptId: 'A-wait', state: 'cancelled', closeReason: 'withdrawn' }), false, 'a closed wait is not closed twice')
    assert.equal(
      db.store.read(reader => reader.get('SELECT state FROM attempt WHERE attempt_id = ?', 'A-wait')).state,
      'waiting-human',
      'closing the wait is not settling the attempt: the saga owns that',
    )
  } finally {
    db.close()
  }
})

/** A minimal attempt record the pure guards read. */
function guardAttempt(overrides = {}) {
  return {
    id: 'A-wait',
    taskId: 'T-1',
    workspaceId: 'W-1',
    agentId: 'Neo-1',
    state: 'running',
    revision: 7,
    fence: 3,
    controllerEpoch: 2,
    leaseExpiresAt: 2_000,
    operationId: 'op-attempt',
    createdAt: 1_000,
    ...overrides,
  }
}

/** A minimal pending decision the pure guards read. */
function guardDecision(overrides = {}) {
  return {
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'security-change',
    question: 'Proceed?',
    choices: ['proceed', 'rework'],
    reasonRequired: [],
    bindings: { taskId: 'T-1', attemptId: 'A-wait' },
    state: 'pending',
    revision: 1,
    deadlineAt: 90_000,
    createdAt: 5_000,
    requestOperationId: 'op-decision',
    ...overrides,
  }
}

/** The turn boundary one run reports. */
function turnBoundary(overrides = {}) {
  return { turnFloor: 4, endTurn: 5, endKind: 'completed', observedAt: 2_600, ...overrides }
}

test('T08-C: the pure yield guard answers every discriminant and accepts one admissible yield', () => {
  const admissible = core.attemptYieldRefusal({
    attempt: guardAttempt(), decision: guardDecision(), boundary: turnBoundary(), at: 2_600,
  })
  assert.equal(admissible, undefined, 'a running attempt with a pending, bound, live question may yield')
  assert.equal(
    core.attemptYieldRefusal({ attempt: guardAttempt({ state: 'completed', settledAt: 2_500 }), decision: guardDecision(), boundary: turnBoundary(), at: 2_600 }),
    'attempt-not-running',
  )
  for (const boundary of [turnBoundary({ endTurn: 4 }), turnBoundary({ endKind: 'aborted' }), turnBoundary({ endKind: 'unknown' })]) {
    assert.equal(core.attemptYieldRefusal({ attempt: guardAttempt(), decision: guardDecision(), boundary, at: 2_600 }), 'boundary-invalid')
  }
  assert.equal(core.attemptYieldRefusal({ attempt: guardAttempt(), decision: guardDecision({ state: 'answered' }), boundary: turnBoundary(), at: 2_600 }), 'decision-not-pending')
  assert.equal(core.attemptYieldRefusal({ attempt: guardAttempt(), decision: guardDecision({ bindings: { taskId: 'T-1', attemptId: 'A-other' } }), boundary: turnBoundary(), at: 2_600 }), 'decision-foreign')
  // D-19: without the request-turn binding, the durable floor is the attempt's own start.
  assert.equal(core.attemptYieldRefusal({ attempt: guardAttempt({ createdAt: 6_000 }), decision: guardDecision(), boundary: turnBoundary(), at: 2_600 }), 'decision-below-floor')
  assert.equal(core.attemptYieldRefusal({ attempt: guardAttempt(), decision: guardDecision({ deadlineAt: 2_600 }), boundary: turnBoundary(), at: 2_600 }), 'decision-expired')
})

test('T08-C: the pure resume guard answers every discriminant and accepts one answered wait', () => {
  const wait = { ...waitCheckpoint(), state: 'open' }
  const decision = guardDecision({ state: 'answered', revision: 2, answer: { choice: 'proceed' } })
  const input = { attempt: guardAttempt({ state: 'waiting-human' }), wait, decision, decisionRevision: 2 }
  assert.equal(core.attemptResumeRefusal(input), undefined, 'an open wait on an answered decision at the recorded revision resumes')
  assert.equal(core.attemptResumeRefusal({ ...input, attempt: guardAttempt() }), 'attempt-not-waiting')
  assert.equal(core.attemptResumeRefusal({ ...input, wait: { ...wait, state: 'resumed' } }), 'wait-closed')
  assert.equal(core.attemptResumeRefusal({ ...input, decision: guardDecision({ state: 'pending' }) }), 'decision-not-answered')
  assert.equal(core.attemptResumeRefusal({ ...input, decisionRevision: 3 }), 'decision-moved')
  assert.equal(core.attemptResumeRefusal({ ...input, wait: { ...wait, decisionId: 'D-2' } }), 'wrong-decision')
  assert.equal(core.attemptResumeRefusal({ ...input, decision: guardDecision({ state: 'answered', revision: 2, bindings: { taskId: 'T-1', attemptId: 'A-other' } }) }), 'wrong-decision')
})

test('T08-C: the renewal pass keeps a wait ahead of the reaper, and only under its own epoch', () => {
  const journal = []
  const waits = {
    openWaits: () => [
      { attemptId: 'A-1', fence: 3, controllerEpoch: 2, leaseExpiresAt: 1_000 },
      { attemptId: 'A-2', fence: 4, controllerEpoch: 2, leaseExpiresAt: 800_000 },
      { attemptId: 'A-3', fence: 5, controllerEpoch: 1, leaseExpiresAt: 1_000 },
    ],
    adopt: adoption => { journal.push(['adopt', adoption.attemptId, adoption.fromEpoch, adoption.toEpoch]); return true },
    renew: renewal => { journal.push(['renew', renewal.attemptId, renewal.controllerEpoch]); return true },
  }
  const pass = execution.renewWaitingAttempts({ waits, at: 10_000, currentEpoch: 2 })
  assert.deepEqual(pass, { renewed: 1, adopted: 1 })
  assert.deepEqual(journal, [
    // A-1 is inside the window's last third and under the current epoch: renewed.
    ['renew', 'A-1', 2],
    // A-2 is far from lapsed: untouched.
    // A-3 was recorded under an older epoch: adopted (which renews) instead.
    ['adopt', 'A-3', 1, 2],
  ])
  journal.length = 0
  assert.deepEqual(execution.renewWaitingAttempts({ waits, at: 10_000 }), { renewed: 2, adopted: 0 })
  assert.deepEqual(journal, [['renew', 'A-1', 2], ['renew', 'A-3', 1]], 'no leadership means no adoption; both due waits renew under their own epoch')
})

