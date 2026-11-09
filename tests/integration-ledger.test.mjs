/**
 * The integration ledger's terminal `cancelled` state (T08-B, plan 24 §T08 `:409`).
 *
 * The ledger is the one authority on whether a commit landed. A stop may withdraw
 * an operation only while the barrier proves nothing was committed; once
 * `landed_head_sha`/`commit_sha` exist the stop must finish the real result
 * instead. This suite pins the two halves that make that safe:
 *
 * - the **state vocabulary**: `cancelled` is terminal, is listed last-but-two in
 *   lifecycle order, and the open-operations read never returns it again;
 * - the **rebuild migration** (`integration-cancelled`): the frozen old CHECK is
 *   replaced by the frozen new one on a database that already holds rows, rows and
 *   the index survive, and the widened CHECK accepts `cancelled` while the old
 *   definition still fails the rebuild's text match (which is what makes a foreign
 *   definition fail loudly instead of being rewritten).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { controller } from './lib/board-state.mjs'
import { execution, storage } from './lib/fixtures.mjs'

/** Temporary directories this suite created. */
const dirs = []
process.on('exit', () => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // The OS cleans its own temp directory; a leftover probe must not fail a suite.
    }
  }
})

/** A fresh directory for one probe database. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-ledger-'))
  dirs.push(dir)
  return dir
}

/** The SQL of a stored object, or `undefined`. */
function storedSql(store, type, name) {
  return store.read(reader => reader.get('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?', type, name))?.sql
}

/** One ledger row with every required member filled. */
function ledgerRow(overrides = {}) {
  return {
    operationId: 'IOP-1',
    taskId: 'T-1',
    attemptId: 'A-1',
    workspaceId: 'W-1',
    state: 'landing',
    strategy: 'merge-no-ff',
    baseSha: 'a'.repeat(40),
    approvedHeadSha: 'b'.repeat(40),
    approvedDiffHash: 'c'.repeat(64),
    landedHeadSha: null,
    commitSha: null,
    graphRevision: null,
    gates: null,
    refusal: null,
    attentionReason: null,
    attentionMarker: null,
    decisionMarker: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

test('the ledger vocabulary treats cancelled as terminal and keeps it out of the open list', async t => {
  assert.equal(execution.INTEGRATION_STATES.includes('cancelled'), true)
  assert.equal(execution.INTEGRATION_TERMINAL_STATES.includes('cancelled'), true)
  assert.equal(execution.isIntegrationTerminal('cancelled'), true)
  assert.equal(execution.isIntegrationTerminal('landing'), false)
  // The lifecycle order keeps the in-progress states first: a retry resumes them.
  assert.deepEqual(execution.INTEGRATION_STATES.slice(0, 3), ['landing', 'landed', 'gated'])

  const dir = tempDir()
  const store = await storage.openStore({
    path: join(dir, 'ledger.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      execution.createIntegrationMigration(100),
      controller.createIntegrationCancelledMigration(101),
    ],
  })
  t.after(() => store.close())
  store.transaction(tx => execution.insertIntegrationOperation(tx, ledgerRow({ operationId: 'open-1' })))
  store.transaction(tx => execution.insertIntegrationOperation(tx, ledgerRow({
    operationId: 'cancelled-1', state: 'cancelled', refusal: '{"code":"GATE_CANCELLED"}', updatedAt: 2_000,
  })))
  const open = store.read(reader => execution.listOpenIntegrationOperations(reader))
  assert.deepEqual(open.map(row => row.operationId), ['open-1'])
  assert.equal(store.read(reader => execution.readIntegrationOperation(reader, 'cancelled-1')).state, 'cancelled')
})

test('advancing a landing to cancelled is guarded by the observed state and stays a replay afterwards', async t => {
  const dir = tempDir()
  const store = await storage.openStore({
    path: join(dir, 'ledger.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      execution.createIntegrationMigration(100),
      controller.createIntegrationCancelledMigration(101),
    ],
  })
  t.after(() => store.close())
  store.transaction(tx => execution.insertIntegrationOperation(tx, ledgerRow()))
  const at = 2_000
  const advanced = store.transaction(tx =>
    execution.advanceIntegrationOperation(tx, 'IOP-1', 'landing', {
      state: 'cancelled',
      refusal: JSON.stringify({ code: 'GATE_CANCELLED', message: 'withdrawn before any commit', details: {} }),
      at,
    }))
  assert.equal(advanced, true)
  const row = store.read(reader => execution.readIntegrationOperation(reader, 'IOP-1'))
  assert.equal(row.state, 'cancelled')
  assert.match(row.refusal, /GATE_CANCELLED/)
  // A second writer that observed `landing` loses the compare-and-set: the state
  // it re-states is no longer current.
  const lost = store.transaction(tx => execution.advanceIntegrationOperation(tx, 'IOP-1', 'landing', { state: 'cancelled', at }))
  assert.equal(lost, false)
  // A retry of the settled operation replays instead of working: it is not listed.
  assert.deepEqual(store.read(reader => execution.listOpenIntegrationOperations(reader)), [])
})

test('the rebuild migrations widen the CHECK on a table that already holds rows, keeping the rows and the index', async t => {
  const dir = tempDir()
  const first = await storage.openStore({
    path: join(dir, 'ledger.sqlite'),
    migrations: [...storage.MYWORK_MIGRATIONS, execution.createIntegrationMigration(100)],
  })
  first.transaction(tx => execution.insertIntegrationOperation(tx, ledgerRow({ operationId: 'before-cancel' })))
  const before = storedSql(first, 'table', 'integration_operation')
  assert.ok(before.includes("'needs-attention'"), 'the pre-rebuild CHECK is the frozen old literal')
  assert.equal(before.includes("'cancelled'"), false)
  first.close()

  // Re-open the same database with the rebuilds appended: the stored definition is
  // the one the migrations were written for, and it is replaced in place. The full
  // T09 `integration-work-types` rebuild follows the accepted `cancelled` one.
  const second = await storage.openStore({
    path: join(dir, 'ledger.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      execution.createIntegrationMigration(100),
      controller.createIntegrationCancelledMigration(101),
      controller.createIntegrationWorkTypesMigration(102),
    ],
  })
  t.after(() => second.close())
  const after = storedSql(second, 'table', 'integration_operation')
  // The rebuild recreates the table under a quoted name, so the identity compared
  // is the definition text, not the quoting of the CREATE statement.
  assert.equal(after.includes(execution.INTEGRATION_CANCELLED_STATE_CHECK), true)
  assert.equal(after.includes(execution.INTEGRATION_STATE_CHECK), false)
  assert.equal(after.includes(execution.INTEGRATION_WORK_TYPES_STRATEGY_CHECK), true)
  assert.equal(after.includes(execution.INTEGRATION_STRATEGY_CHECK), false)
  // The full expected definition: the create migration's DDL with the two rewrites
  // of the accepted cancel rebuild and the four frozen fragments of this one.
  const expected = execution.INTEGRATION_GIT_BINDING_REWRITES.reduce(
    (sql, rewrite) => sql.replace(rewrite.from, rewrite.to),
    execution.INTEGRATION_OPERATION_DDL
      .replace(execution.INTEGRATION_STATE_CHECK, execution.INTEGRATION_CANCELLED_STATE_CHECK),
  )
  assert.equal(after.replace('"integration_operation"', 'integration_operation').trim(), expected.trim())
  const kept = second.read(reader => execution.readIntegrationOperation(reader, 'before-cancel'))
  assert.equal(kept.state, 'landing')
  assert.equal(kept.baseSha, 'a'.repeat(40), 'the existing row kept its Git binding through both rebuilds')
  const index = storedSql(second, 'index', 'integration_operation_task')
  assert.notEqual(index, undefined, 'the task index survives the table rebuild')
  // The widened CHECK now accepts the terminal state by direct insert.
  second.transaction(tx => execution.insertIntegrationOperation(tx, ledgerRow({ operationId: 'after-cancel', state: 'cancelled' })))
  const inserted = second.read(reader => execution.readIntegrationOperation(reader, 'after-cancel'))
  assert.equal(inserted.state, 'cancelled')
  // And the widened strategy vocabulary + nullable binding accept a non-Git row:
  // the durable record a publication integration writes (plan 28 §D1).
  second.transaction(tx => execution.insertIntegrationOperation(tx, ledgerRow({
    operationId: 'published-1',
    strategy: 'artifact-publish',
    baseSha: null,
    approvedHeadSha: null,
    approvedDiffHash: null,
  })))
  const published = second.read(reader => execution.readIntegrationOperation(reader, 'published-1'))
  assert.equal(published.strategy, 'artifact-publish')
  assert.equal(published.baseSha, null)
  assert.equal(published.approvedHeadSha, null)
  assert.equal(published.approvedDiffHash, null)
  assert.equal(execution.gitBoundIntegrationOperation(published), undefined, 'a non-Git row is not a Git-bound row')
})

test('the frozen literals are exactly the two definitions the rebuild matches', async t => {
  // A substring match is what the rebuild does; the two literals must therefore be
  // the exact stored texts and differ only in the new state.
  assert.equal(execution.INTEGRATION_STATE_CHECK, "('landing', 'landed', 'gated', 'done', 'needs-attention')")
  assert.equal(execution.INTEGRATION_CANCELLED_STATE_CHECK, "('landing', 'landed', 'gated', 'cancelled', 'done', 'needs-attention')")
  // Full T09 (plan 28 §D1, deviation D-D1): the strategy vocabulary is the two Git
  // landing values plus the three non-Git integration strategies — never
  // `git-merge`, which is represented by its two landing strategies.
  assert.equal(execution.INTEGRATION_STRATEGY_CHECK, "('merge-no-ff', 'rebase')")
  assert.equal(
    execution.INTEGRATION_WORK_TYPES_STRATEGY_CHECK,
    "('merge-no-ff', 'rebase', 'artifact-publish', 'manual-receipt', 'none')",
  )
  assert.deepEqual(execution.NON_GIT_INTEGRATION_STRATEGIES, ['artifact-publish', 'manual-receipt', 'none'])
  assert.equal(execution.INTEGRATION_OPERATION_DDL.includes(execution.INTEGRATION_STRATEGY_CHECK), true)
  assert.equal(execution.INTEGRATION_OPERATION_DDL.includes(execution.INTEGRATION_STATE_CHECK), true)
  // The create migration keeps the OLD literal: a fresh database must create the
  // definition existing databases carry, and the rebuild is what widens it. If the
  // create statement were derived from the widened dictionary a fresh database
  // would skip the rebuild — and the rebuild would fail on it.
  const dir = tempDir()
  const store = await storage.openStore({
    path: join(dir, 'ledger.sqlite'),
    migrations: [...storage.MYWORK_MIGRATIONS, execution.createIntegrationMigration(100)],
  })
  t.after(() => store.close())
  const fresh = storedSql(store, 'table', 'integration_operation')
  assert.ok(fresh.includes(execution.INTEGRATION_STATE_CHECK), 'a fresh database creates the frozen old definition')
  assert.equal(fresh.includes(execution.INTEGRATION_CANCELLED_STATE_CHECK), false)
  assert.equal(fresh.includes('base_sha           TEXT    NOT NULL'), true, 'and keeps the Git binding NOT NULL')
  // The rebuild, applied where it belongs, widens the very same stored text.
  store.transaction(tx => controller.createIntegrationCancelledMigration(101).up(tx))
  const widened = storedSql(store, 'table', 'integration_operation')
  assert.ok(widened.includes(execution.INTEGRATION_CANCELLED_STATE_CHECK))
  // The second rebuild widens the strategy and makes the Git binding nullable, and
  // its rewritten definition is exactly the create DDL with the frozen fragments
  // applied.
  store.transaction(tx => controller.createIntegrationWorkTypesMigration(102).up(tx))
  const rebuilt = storedSql(store, 'table', 'integration_operation')
  assert.ok(rebuilt.includes(execution.INTEGRATION_WORK_TYPES_STRATEGY_CHECK))
  assert.equal(rebuilt.includes(execution.INTEGRATION_STRATEGY_CHECK), false)
  assert.equal(rebuilt.includes('base_sha           TEXT    NOT NULL'), false)
  assert.equal(rebuilt.includes('base_sha           TEXT'), true)
  // Applying it again must fail loudly: the stored definition is no longer the one
  // the migration was written for, and `replaceOnce` refuses to rewrite a shape it
  // does not recognise instead of silently doing nothing.
  assert.throws(
    () => store.transaction(tx => controller.createIntegrationWorkTypesMigration(103).up(tx)),
    /the stored definition is not the one this migration was written for|changes nothing/,
  )
  assert.throws(
    () => store.transaction(tx => controller.createIntegrationCancelledMigration(102).up(tx)),
    /the stored definition is not the one this migration was written for|changes nothing/,
  )
})
