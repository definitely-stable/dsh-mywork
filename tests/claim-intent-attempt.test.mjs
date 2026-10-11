/**
 * Claim intent records the attempt it already knows (`R-85`, §9 step 1).
 *
 * The defect this suite holds closed: `insertIntent` wrote `attempt_id` as a
 * literal `NULL` in its VALUES list, so an intent could only ever learn its
 * attempt through `advanceIntent` — that is, *after* the state moved to
 * `claimed`. A caller that already holds the attempt it is about to adopt
 * (§9 step 3 exists to create it) had no way to state it, and a crash between
 * the insert and the transition left a durable `recorded` intent that could not
 * name the attempt it had made.
 *
 * Two properties, each read from the database rather than through the code that
 * claims them, and each asserted on the **whole** row so a shift in the
 * positional argument list is caught as loudly as a missing value:
 *
 * - `insertIntent` with a known attempt writes it, while the intent is still
 *   `recorded` — the acceptance is that the attempt is knowable before the
 *   transition to `claimed`, not merely that a column is writable.
 * - `insertIntent` without one writes `NULL`, so the optional contract field
 *   (`packages/contracts/src/claim.ts:174`) keeps its old meaning and no call
 *   site is forced to invent an attempt.
 *
 * The column list is pinned to the 18 columns the migration creates
 * (`packages/execution/src/schema.ts:88-107`), in order, because the change is
 * positional: the ninth placeholder is `attempt_id` and its neighbours (`state`
 * before, `fence` after) must not move.
 *
 * No model call, no live profile, no board ledger: the store is a fresh
 * temporary SQLite file carrying the claim-saga schema alone, and `$DSH_HOME`
 * is never addressed.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { execution, storage } from './lib/fixtures.mjs'

/** Temporary directories created by this suite, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-intent-attempt-'

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    // Refuse anything this suite did not create, and treat a locked database as a
    // best-effort cleanup: the assertion below is what protects the filesystem.
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/**
 * Every column of `claim_intent`, in the order the migration creates them.
 *
 * Pinned literally rather than derived: the value of this suite is that it fails
 * when the positional VALUES list and this list stop agreeing.
 */
const INTENT_COLUMNS = Object.freeze([
  'operation_id',
  'correlation_id',
  'workspace_id',
  'task_id',
  'claimant',
  'controller_epoch',
  'base_revision',
  'state',
  'attempt_id',
  'fence',
  'holder',
  'failure',
  'decided_by',
  'decision_reason',
  'agent_id',
  'lease_ms',
  'recorded_at',
  'updated_at',
])

/** Open a throwaway store carrying the claim-saga schema alone. */
async function openIntentStore() {
  return storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [...execution.CLAIM_SAGA_MIGRATIONS],
  })
}

/**
 * One complete intent, every field a distinct literal.
 *
 * Distinctness is the point: if the argument list shifts by one, the neighbours
 * land in each other's columns and the comparison below names which one moved.
 */
function intent(overrides = {}) {
  return Object.freeze({
    operationId: 'op-intent-1',
    correlationId: 'corr-intent-1',
    workspaceId: 'ws-intent-1',
    taskId: 'T-intent-1',
    claimant: 'Neo-intent',
    controllerEpoch: 7,
    baseRevision: 11,
    state: 'recorded',
    agentId: 'agent-intent-1',
    leaseMs: 45000,
    recordedAt: 1_700_000_000_001,
    updatedAt: 1_700_000_000_002,
    ...overrides,
  })
}

/** The exact row that intent must produce, column by column. */
function expectedRow(record) {
  return {
    operation_id: record.operationId,
    correlation_id: record.correlationId,
    workspace_id: record.workspaceId,
    task_id: record.taskId,
    claimant: record.claimant,
    controller_epoch: record.controllerEpoch,
    base_revision: record.baseRevision,
    state: record.state,
    attempt_id: record.attemptId ?? null,
    fence: null,
    holder: null,
    failure: null,
    decided_by: null,
    decision_reason: null,
    agent_id: record.agentId ?? null,
    lease_ms: record.leaseMs ?? null,
    recorded_at: record.recordedAt,
    updated_at: record.updatedAt,
  }
}

/**
 * Write one intent and read its raw row back.
 *
 * The driver hands rows back with a null prototype, so the row is spread into a
 * plain object: the comparison below is then about the values and the column
 * order, not about which prototype better-sqlite3 chose.
 */
function insertedRow(store, record) {
  store.transaction(tx => {
    execution.insertIntent(tx, record)
  })
  const row = store.read(reader => reader.get('SELECT * FROM claim_intent WHERE operation_id = ?', record.operationId))
  return row === undefined ? undefined : { ...row }
}

test('an intent recorded with a known attempt names it while still recorded', async () => {
  const store = await openIntentStore()
  try {
    const record = intent({ attemptId: 'A-9' })
    const row = insertedRow(store, record)

    assert.ok(row, `no claim_intent row for "${record.operationId}"`)
    assert.deepEqual(Object.keys(row), INTENT_COLUMNS)

    // The acceptance: the intent knows its attempt *before* the transition to
    // `claimed`, which is the state a claim that reached §9 step 3 would write.
    assert.equal(row.state, 'recorded')
    assert.equal(row.attempt_id, 'A-9')

    // Nothing shifted: every other column still carries the literal it was given.
    assert.deepEqual(row, expectedRow(record))

    // And it survives the contract mapper, not just the raw read.
    const readBack = store.transaction(tx => execution.readIntent(tx, record.operationId))
    assert.equal(readBack.attemptId, 'A-9')
    assert.equal(readBack.state, 'recorded')
  } finally {
    store.close()
  }
})

test('an intent recorded without an attempt leaves attempt_id NULL', async () => {
  const store = await openIntentStore()
  try {
    const record = intent({ operationId: 'op-intent-2' })
    const row = insertedRow(store, record)

    assert.ok(row, `no claim_intent row for "${record.operationId}"`)
    assert.deepEqual(Object.keys(row), INTENT_COLUMNS)

    // The negative control: an absent optional field is stored as absent, so a
    // caller that does not know an attempt is not made to invent one — and the
    // ninth argument is not silently filled with a neighbour.
    assert.equal(row.attempt_id, null)
    assert.deepEqual(row, expectedRow(record))

    const readBack = store.transaction(tx => execution.readIntent(tx, record.operationId))
    assert.equal('attemptId' in readBack, false)
  } finally {
    store.close()
  }
})
