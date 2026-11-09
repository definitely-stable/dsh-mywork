/**
 * The durable work-type plan on an attempt (full T09; ADR028, plan 28 §B1/B2).
 *
 * The plan is decided once, when §9's claim mints the attempt, and read back by
 * every later consumer instead of being re-derived from mutable task metadata. This
 * suite proves the storage half of that decision:
 *
 * - the migration is **additive**: it adds one nullable `TEXT` column with a CHECK
 *   derived from the contract's closed six to the existing `attempt` table, at the
 *   allocator's tail, and the frozen old DDL is not edited;
 * - a **fresh** database accepts exactly the six work types and `NULL`, and refuses
 *   a seventh value through the CHECK;
 * - an **upgrade** keeps every pre-existing row, reads a legacy row as "no plan
 *   recorded" (the documented `absent ⇒ code` rule), and accepts new plan rows;
 * - the **store** round-trips `AttemptRecord.workType` (all six values and absent),
 *   writes the plan in the same INSERT that mints the attempt, and refuses to
 *   write a plan into a database that never got the migration with a typed
 *   `schema-missing` rather than a misleading "already leased" conflict.
 *
 * What this suite does not claim: the saga's plan refusal and the launch/worker
 * revalidation live in `claim-saga.test.mjs`, `worker-flow.test.mjs`,
 * `attempt-launch.test.mjs` and `human-wait-lifecycle.test.mjs`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { contracts, execution, storage } from './lib/fixtures.mjs'

const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-attempt-work-type-'

/** A fresh temporary directory, removed when the suite ends. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the database file locked on Windows.
    }
  }
})

/** The schema every claim-saga database carries before this slice's migration. */
function baseMigrations() {
  return [...storage.MYWORK_MIGRATIONS, ...execution.CLAIM_SAGA_MIGRATIONS]
}

/** The next version an allocator would hand out for a list of migrations. */
function nextVersion(migrations) {
  return Math.max(...migrations.map(migration => migration.version)) + 1
}

/** Open one temporary controller database with `migrations`. */
async function openDatabase(migrations) {
  return storage.openStore({ path: join(tempDir(), 'controller.sqlite'), migrations })
}

/** One attempt row as the store writes it, without a work type. */
function attemptRecord(overrides = {}) {
  return {
    id: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    agentId: 'Neo-1',
    state: 'leased',
    revision: 1,
    fence: 1,
    controllerEpoch: 1,
    leaseExpiresAt: 9_000,
    operationId: 'op-1',
    createdAt: 1_000,
    ...overrides,
  }
}

/** Raw `PRAGMA table_info(attempt)` rows, keyed by column name. */
function attemptColumns(store) {
  const rows = store.read(reader => reader.all('PRAGMA table_info(attempt)').map(row => ({ ...row })))
  return new Map(rows.map(row => [row.name, row]))
}

/**
 * Insert one attempt through the raw statement, so the CHECK is exercised directly.
 * Each attempt gets its own task, because the schema's partial unique index allows
 * one live attempt per task. `legacy` writes the pre-migration statement (no plan
 * column), which is how a database of the previous build recorded an attempt.
 */
function insertRawAttempt(store, { id, workType, legacy = false }) {
  const taskId = `T-${id}`
  if (legacy) {
    store.transaction(tx => tx.run(
      `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence,
         controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
       VALUES (?, ?, 'W-1', 'Neo-1', 'leased', 1, 1, 1, 9000, ?, 1000, NULL)`,
      id, taskId, `op-${id}`,
    ))
    return
  }
  store.transaction(tx => tx.run(
    `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence,
       controller_epoch, lease_expires_at, operation_id, created_at, settled_at, work_type)
     VALUES (?, ?, 'W-1', 'Neo-1', 'leased', 1, 1, 1, 9000, ?, 1000, NULL, ?)`,
    id, taskId, `op-${id}`, workType ?? null,
  ))
}

/** The whole attempt table, ordered, as plain objects. */
function attemptRows(store) {
  return store.read(reader => reader.all('SELECT * FROM attempt ORDER BY attempt_id').map(row => ({ ...row })))
}

test('the migration is additive, nullable, and its CHECK is the frozen six-name literal', () => {
  assert.equal(execution.ATTEMPT_WORK_TYPE_SCHEMA_NAME, 'attempt-work-type')
  assert.equal(execution.ATTEMPT_WORK_TYPE_TABLE, 'attempt')
  assert.equal(execution.ATTEMPT_WORK_TYPE_COLUMN, 'work_type')
  // Slice-B review finding F3: the migration is a historical statement, so its CHECK
  // is a **frozen literal** — not recomputed from the mutable contract vocabulary at
  // load time. The exact DDL is pinned, so a fresh database at this version always
  // creates the same constraint.
  assert.equal(
    execution.ATTEMPT_WORK_TYPE_CHECK,
    "('code', 'research', 'analysis', 'document', 'manual', 'non-git-ops')",
    'the CHECK is the frozen six-name literal this migration shipped',
  )
  assert.equal(
    execution.ATTEMPT_WORK_TYPE_DDL,
    "ALTER TABLE attempt ADD COLUMN work_type TEXT CHECK (work_type IN ('code', 'research', 'analysis', 'document', 'manual', 'non-git-ops'))",
    'the whole additive statement is pinned; a vocabulary append needs a widening migration, not a rewritten DDL',
  )
  // Derivation test: the frozen literal still equals today's closed contract
  // vocabulary, in ADR order. It is compared here, deliberately not computed there —
  // an append must fail this assertion until a widening migration is written.
  assert.deepEqual(
    [...execution.ATTEMPT_WORK_TYPE_CHECK.replace(/[()']/g, '').split(', ')],
    [...contracts.WORK_TYPES],
  )
  assert.equal(execution.ATTEMPT_WORK_TYPE_CHECK.includes('NOT NULL'), false, 'legacy rows must survive the ADD COLUMN')
  assert.equal(execution.ATTEMPT_WORK_TYPE_DDL.includes('DEFAULT'), false, 'no default is invented for a pre-plan row')
  // The old DDL is not rewritten: the frozen claim-saga migration still creates the
  // attempt table without the column, and the new statement is the only change.
  const sagaDdl = execution.CLAIM_SAGA_MIGRATIONS.find(migration => migration.name === 'claim-saga')
  assert.ok(sagaDdl !== undefined)
  assert.equal(
    execution.CLAIM_SAGA_MIGRATIONS.length,
    1,
    'the frozen claim-saga migration list is untouched; the plan column is a separate allocated migration',
  )
})

test('the factory takes the allocated version and refuses a malformed one', () => {
  const migration = execution.createAttemptWorkTypeMigration(41)
  assert.equal(migration.version, 41)
  assert.equal(migration.name, 'attempt-work-type')
  assert.equal(typeof migration.up, 'function')
  for (const version of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '41', null, undefined]) {
    assert.throws(
      () => execution.createAttemptWorkTypeMigration(version),
      error => error.code === 'invalid-input',
      `version ${String(version)} must be refused as invalid input`,
    )
  }
})

test('a fresh database holds a nullable plan column and the CHECK refuses a seventh value', async () => {
  const base = baseMigrations()
  const migration = execution.createAttemptWorkTypeMigration(nextVersion(base))
  const store = await openDatabase([...base, migration])
  try {
    const column = attemptColumns(store).get('work_type')
    assert.ok(column !== undefined, 'the column exists after the migration')
    assert.equal(column.type, 'TEXT')
    assert.equal(column.notnull, 0, 'the column is nullable, so a legacy row reads as absent')
    assert.equal(column.dflt_value, null, 'no default is invented')

    // Every declared work type is accepted, and so is the absence of one.
    insertRawAttempt(store, { id: 'A-null' })
    for (const workType of contracts.WORK_TYPES) insertRawAttempt(store, { id: `A-${workType}`, workType })
    assert.deepEqual(
      attemptRows(store)
        .map(row => [row.attempt_id, row.work_type])
        .sort((left, right) => left[0].localeCompare(right[0])),
      [
        ['A-analysis', 'analysis'],
        ['A-code', 'code'],
        ['A-document', 'document'],
        ['A-manual', 'manual'],
        ['A-non-git-ops', 'non-git-ops'],
        ['A-null', null],
        ['A-research', 'research'],
      ].sort((left, right) => left[0].localeCompare(right[0])),
    )

    // A seventh value is refused by SQLite itself, not stored for a consumer to
    // misread; the CHECK is the database's, so no writer can bypass it.
    assert.throws(
      () => insertRawAttempt(store, { id: 'A-bogus', workType: 'qa' }),
      /CHECK constraint failed/,
    )
    assert.throws(
      () => insertRawAttempt(store, { id: 'A-empty', workType: '' }),
      /CHECK constraint failed/,
    )
    // The whole journal records the migration under its allocated version, last.
    const journal = store.migrations.map(entry => ({ version: entry.version, name: entry.name }))
    assert.deepEqual(journal.at(-1), { version: migration.version, name: 'attempt-work-type' })
  } finally {
    store.close()
  }
})

test('an upgrade keeps every row and reads a legacy row as no plan recorded', async () => {
  const base = baseMigrations()
  const migration = execution.createAttemptWorkTypeMigration(nextVersion(base))
  const path = join(tempDir(), 'controller.sqlite')

  // The database as the previous build left it: the attempt table without the plan.
  const before = await storage.openStore({ path, migrations: base })
  let beforeRows
  try {
    assert.equal(attemptColumns(before).has('work_type'), false, 'the pre-upgrade table has no plan column')
    insertRawAttempt(before, { id: 'A-legacy-live', legacy: true })
    insertRawAttempt(before, { id: 'A-legacy-done', legacy: true })
    beforeRows = attemptRows(before)
    assert.deepEqual(beforeRows.map(row => row.attempt_id), ['A-legacy-done', 'A-legacy-live'])
  } finally {
    before.close()
  }

  // Reopening with the allocated migration upgrades in place.
  const after = await storage.openStore({ path, migrations: [...base, migration] })
  try {
    const rows = attemptRows(after)
    assert.equal(rows.length, 2, 'no row was lost by the upgrade')
    assert.deepEqual(
      rows.map(row => ({ ...row, work_type: row.work_type === null ? null : row.work_type })),
      beforeRows.map(row => ({ ...row, work_type: null })),
      'every pre-existing column is byte-for-byte what it was; the plan reads as absent',
    )
    assert.ok(rows.every(row => row.work_type === null), 'a legacy row records no plan, never a guessed one')

    // And a post-upgrade write records the plan, with the CHECK still enforcing.
    insertRawAttempt(after, { id: 'A-new', workType: 'research' })
    assert.equal(attemptRows(after).find(row => row.attempt_id === 'A-new').work_type, 'research')
    assert.throws(() => insertRawAttempt(after, { id: 'A-bogus', workType: 'qa' }), /CHECK constraint failed/)
    assert.deepEqual(
      after.migrations.map(entry => entry.name).slice(-2),
      ['claim-saga', 'attempt-work-type'],
      'the new migration is the tail of the journal',
    )
  } finally {
    after.close()
  }
})

test('the store round-trips the plan on the attempt record', async () => {
  const base = baseMigrations()
  const store = await openDatabase([...base, execution.createAttemptWorkTypeMigration(nextVersion(base))])
  try {
    store.transaction(tx => execution.insertAttempt(tx, attemptRecord({ id: 'A-absent' })))
    let read = store.transaction(tx => execution.readAttempt(tx, 'A-absent'))
    assert.equal(read.id, 'A-absent')
    assert.equal('workType' in read, false, 'absent stays absent: no plan was recorded')

    for (const workType of contracts.WORK_TYPES) {
      const id = `A-${workType}`
      store.transaction(tx => execution.insertAttempt(tx, attemptRecord({ id, taskId: `T-${workType}`, operationId: `op-${workType}`, workType })))
      read = store.transaction(tx => execution.readAttempt(tx, id))
      assert.equal(read.workType, workType, `${workType} round-trips`)
      assert.equal(read.state, 'leased')
    }

    // The read of every attempt keeps the plan too (the batched board read).
    const grouped = store.transaction(tx => execution.attemptsForTasks(tx, ['T-research', 'T-code']))
    assert.equal(grouped.get('T-research')[0].workType, 'research')
    assert.equal(grouped.get('T-code')[0].workType, 'code')
    const live = store.transaction(tx => execution.listLiveAttempts(tx))
    assert.equal(live.find(attempt => attempt.id === 'A-manual').workType, 'manual')
  } finally {
    store.close()
  }
})

test('a plan write into a database without the migration is a typed schema refusal', async () => {
  // The pre-upgrade schema: no plan column.
  const store = await openDatabase(baseMigrations())
  try {
    // A pre-T09 claim — no work type named — keeps writing exactly as it did.
    store.transaction(tx => execution.insertAttempt(tx, attemptRecord({ id: 'A-legacy' })))
    assert.equal(store.transaction(tx => execution.readAttempt(tx, 'A-legacy')).workType, undefined)

    // A claim that names a plan cannot be written here, and the refusal names the
    // migration factory instead of reporting a lost lease race.
    assert.throws(
      () => store.transaction(tx => execution.insertAttempt(tx, attemptRecord({ id: 'A-plan', workType: 'research' }))),
      error => error.code === 'schema-missing'
        && /attempt\.work_type/.test(error.message)
        && /createAttemptWorkTypeMigration/.test(error.message),
    )
    assert.equal(store.transaction(tx => execution.readAttempt(tx, 'A-plan')), undefined, 'nothing was inserted')
  } finally {
    store.close()
  }
})

test('the schema assertion passes only when the column is on disk', async () => {
  const base = baseMigrations()
  const without = await openDatabase(base)
  try {
    assert.throws(
      () => without.transaction(tx => execution.assertAttemptWorkTypeSchema(tx)),
      error => error.code === 'schema-missing' && error.details.column === 'work_type',
    )
  } finally {
    without.close()
  }
  const withColumn = await openDatabase([...base, execution.createAttemptWorkTypeMigration(nextVersion(base))])
  try {
    assert.doesNotThrow(() => withColumn.transaction(tx => execution.assertAttemptWorkTypeSchema(tx)))
  } finally {
    withColumn.close()
  }
})

test('the migration is allocated at the tail: a colliding version is refused by the store', async () => {
  const base = baseMigrations()
  const tail = nextVersion(base)
  // The allocator's next number is one past every migration the database already
  // carries, and the store refuses a second migration claiming a used version.
  const store = await openDatabase([...base, execution.createAttemptWorkTypeMigration(tail)])
  try {
    assert.equal(store.migrations.at(-1).version, tail)
    assert.equal(store.migrations.at(-1).name, 'attempt-work-type')
  } finally {
    store.close()
  }
  await assert.rejects(
    () => openDatabase([...base, execution.createAttemptWorkTypeMigration(execution.CLAIM_SAGA_MIGRATIONS[0].version)]),
    /version|conflict/i,
    'a hand-typed number colliding with the claim-saga version must not open',
  )
})
