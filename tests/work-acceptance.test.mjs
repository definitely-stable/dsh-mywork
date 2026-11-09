/**
 * Full T09 slice C — the `work-acceptance` gate and its production carrier.
 *
 * The gate is admitted by its own CHECK-widening migration (`rebuildTable`), a
 * deployed database survives the rebuild with its legacy rows, and the carrier
 * files one deterministic question per task, answers it through the existing
 * decision store, and projects `pending`/`answered`/`expired` for the finish
 * criteria — with no delivery row and no session prompt owed.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'

import { contracts, core, evidence, execution, storage } from './lib/fixtures.mjs'
import { controller, manualClock, memoryGraph, tempDir } from './lib/board-state.mjs'

const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })

/** The first migration's frozen gate literal, written out so an edit to it fails here. */
const FROZEN_HUMAN_GATE_CHECK =
  "('dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access')"

/**
 * The full-T09 migrations, in the order plan 28 §D3 appends them: the durable
 * attempt work type (slice B), the gate widening and the publication ledger (this
 * slice), and the integration-strategy widening (slice D). The legacy-upgrade
 * helper withholds **all** of them by version, so a later migration after them
 * (slice E) cannot leave the reopened journal with a gap (C-review F7).
 */
const T09_MIGRATION_NAMES = Object.freeze([
  execution.ATTEMPT_WORK_TYPE_SCHEMA_NAME,
  controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME,
  controller.ARTIFACT_PUBLISH_SCHEMA_NAME,
  controller.INTEGRATION_WORK_TYPES_SCHEMA_NAME ?? 'integration-work-types',
])

/** Operation identity of one call. */
function meta(operationId, correlationId = 'corr-accept') {
  return { operationId, correlationId }
}

/** A `work-acceptance` answer command for `decisionId`. */
function answer(decisionId, overrides = {}) {
  return {
    decisionId,
    workspaceId: 'W-1',
    expectedRevision: 1,
    controllerEpoch: 3,
    answer: { choice: 'accept' },
    ...overrides,
  }
}

/**
 * The canonical migration list plus the two full-T09 controller migrations this
 * slice adds. When the composition root already carries them (slice D), they are
 * not appended twice — the helper is stable across the campaign's slices.
 */
function migrationsWithFullT09(allocator) {
  const list = [...controller.myworkDatabaseMigrations(allocator)]
  const names = new Set(list.map(entry => entry.name))
  for (const [name, key, create] of [
    [controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME, controller.WORK_ACCEPTANCE_GATE_ALLOCATION_KEY, controller.createWorkAcceptanceGateMigration],
    [controller.ARTIFACT_PUBLISH_SCHEMA_NAME, controller.ARTIFACT_PUBLISH_ALLOCATION_KEY, controller.createArtifactPublishMigration],
  ]) {
    if (!names.has(name)) list.push(create(allocator.allocate({ key })))
  }
  return list
}

/** Open the controller database of `dir` with the migrations this slice ships. */
async function openFullState(dir) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = migrationsWithFullT09(allocator)
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  return {
    store,
    book,
    allocator,
    migrations,
    close() {
      store.close()
      book.close()
    },
  }
}

/** Open the database as the previous deployment numbered it: without the full-T09 migrations. */
async function openLegacyState(dir) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const allocator = controller.createMigrationAllocator(book)
  const production = controller.myworkDatabaseMigrations(allocator)
  // Withhold the whole T09 tail by version: the four plan-D3 migrations and every
  // later one. Filtering by names alone would leave a gap once a migration lands
  // after them (C-review F7); before slice D wires the tail the list has none of
  // them and nothing is withheld.
  const present = production.filter(entry => T09_MIGRATION_NAMES.includes(entry.name))
  const firstT09Version = present.length === 0 ? undefined : Math.min(...present.map(entry => entry.version))
  const migrations = firstT09Version === undefined
    ? production
    : production.filter(entry => entry.version < firstT09Version)
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  return {
    store,
    book,
    allocator,
    migrations,
    t09: present.map(entry => entry.name),
    close() {
      store.close()
      book.close()
    },
  }
}

/** A task graph with one `integrating` task. */
function graphFixture({ taskId = 'T-1', workspaceId = 'W-1', revision = 3 } = {}) {
  return memoryGraph([
    { id: taskId, workspaceId, title: 'Accept the finished work', description: '', state: 'integrating', revision, dependsOn: [] },
  ])
}

/**
 * The acceptance carrier over a fresh database, with a manual clock, a movable
 * lease epoch and a graph the test can take away.
 */
async function harness(dir = tempDir(), options = {}) {
  const state = await openFullState(dir)
  const clock = manualClock(10_000)
  let epoch = 3
  const graph = options.graph ?? graphFixture()
  const acceptance = controller.createWorkAcceptance({
    store: () => state.store,
    graph: () => (options.graphAvailable === false ? undefined : graph),
    clock,
    currentEpoch: () => epoch,
    ...(options.deps ?? {}),
  })
  const decisions = controller.createHumanDecisionStore({ store: state.store, clock, currentEpoch: () => epoch })
  return {
    state,
    clock,
    graph,
    acceptance,
    decisions,
    setEpoch(value) {
      epoch = value
    },
    count(sql) {
      return Number(state.store.read(reader => reader.get(sql).n))
    },
    events() {
      return state.store.outbox.pending().map(record => record.envelope)
    },
    close() {
      state.close()
    },
  }
}

/**
 * Record one attempt row the way the claim saga would have written it.
 *
 * `state: 'completed'`/`settledAt` describe a settled attempt; a live attempt
 * has a non-terminal state and no `settledAt`. The acceptance carrier reads this
 * row to refuse binding a live attempt (C-review F2).
 */
function insertAttempt(h, overrides = {}) {
  const row = {
    attemptId: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    agentId: 'agent-1',
    state: 'completed',
    settledAt: 10_001,
    ...overrides,
  }
  h.state.store.transaction(tx => tx.run(
    `INSERT INTO attempt
       (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
        lease_expires_at, operation_id, created_at, settled_at)
     VALUES (?, ?, ?, ?, ?, 2, 1, 3, 999999, ?, 10000, ?)`,
    row.attemptId,
    row.taskId,
    row.workspaceId,
    row.agentId,
    row.state,
    `op-attempt-${row.attemptId}`,
    row.settledAt ?? null,
  ))
}

/** The value of a successful result. */
function value(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The error of a refusal, checked against `code`. */
function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got a success`)
  assert.equal(result.error.code, code, result.error.message)
  return result.error
}

/** The contract list rendered the way a SQLite CHECK literal renders it. */
function sqlList(values) {
  return `(${values.map(entry => `'${entry}'`).join(', ')})`
}

test('C1: the gate literal is widened by a new frozen migration, not by editing the first one', async () => {
  // The first migration's literal is frozen; the effective one is the contract list.
  assert.equal(controller.HUMAN_GATE_CHECK, FROZEN_HUMAN_GATE_CHECK, 'the first migration literal must never be edited')
  assert.equal(
    controller.HUMAN_GATE_ACCEPTANCE_CHECK,
    sqlList(contracts.HUMAN_GATES),
    'HUMAN_GATES changed: widen the CHECK in a new migration',
  )
  assert.notEqual(controller.HUMAN_GATE_ACCEPTANCE_CHECK, controller.HUMAN_GATE_CHECK)
  assert.deepEqual([...contracts.HUMAN_GATES], [
    'dependency-upgrade',
    'schema-migration',
    'security-change',
    'release',
    'production-access',
    'work-acceptance',
  ])
  assert.equal(controller.HUMAN_DECISION_STATE_CHECK, sqlList(contracts.HUMAN_DECISION_STATES))

  const h = await harness()
  try {
    // The migration is numbered by the allocator and recorded under its journal name.
    const journal = h.state.store.migrations.find(entry => entry.name === controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME)
    assert.ok(journal, 'the widening migration is in the journal')
    assert.equal(journal.version, h.state.allocator.allocate({ key: controller.WORK_ACCEPTANCE_GATE_ALLOCATION_KEY }))
    assert.ok(
      h.state.store.migrations.every((entry, index, all) => index === 0 || entry.version > all[index - 1].version),
      'the journal is strictly increasing',
    )

    // The live table definition carries the widened literal and both indexes survived.
    const sql = h.state.store.read(reader => reader.get('SELECT sql FROM sqlite_master WHERE name = ?', controller.HUMAN_DECISION_TABLE)).sql
    assert.ok(sql.includes(`gate IN ${controller.HUMAN_GATE_ACCEPTANCE_CHECK}`), sql)
    assert.ok(sql.includes(`state IN ${controller.HUMAN_DECISION_STATE_CHECK}`), sql)
    const indexes = h.state.store.read(reader => reader.all(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name",
      controller.HUMAN_DECISION_TABLE,
    )).map(row => String(row.name))
    assert.deepEqual(indexes, ['human_decision_queue', 'human_decision_task'])

    // The table admits the new gate through the existing store, and the pure layer
    // admits it too; an undeclared gate is still refused by both.
    const request = {
      decisionId: 'D-accept-1',
      workspaceId: 'W-1',
      gate: 'work-acceptance',
      question: 'Accept the work?',
      choices: ['accept'],
      deadlineAt: 30_000,
      bindings: { taskId: 'T-1' },
    }
    value(h.decisions.requestDecision(request, meta('op-direct-accept')))
    refused(h.decisions.requestDecision({ ...request, decisionId: 'D-deploy', gate: 'deploy' }, meta('op-deploy')), 'CONTRACT_MISMATCH')
    assert.throws(
      () => h.state.store.transaction(tx => tx.run(
        `INSERT INTO human_decision
           (decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at,
            closed_at, request_operation_id, request_digest, close_operation_id, close_digest, document)
         VALUES ('D-raw', 'W-1', 'T-1', NULL, 'deploy', 'pending', 1, 20000, 10000, NULL, 'op-raw', 'digest', NULL, NULL, '{}')`,
      )),
      /CHECK/i,
      'the rebuilt CHECK still refuses an undeclared gate',
    )
  } finally {
    h.close()
  }
})

test('C1: an already-deployed database gains the widened CHECK by migration and keeps its legacy rows', async () => {
  // The plan-D3 tail is explicit, so the legacy helper withholds the same four
  // migrations slice D appends — and every later one (C-review F7).
  assert.deepEqual([...T09_MIGRATION_NAMES], [
    'attempt-work-type',
    'work-acceptance-gate',
    'artifact-publish',
    'integration-work-types',
  ])
  const dir = tempDir()
  const legacy = await openLegacyState(dir)
  let legacyDecision
  let legacyJournal
  let gateVersion
  try {
    const clock = manualClock(10_000)
    const decisions = controller.createHumanDecisionStore({ store: legacy.store, clock, currentEpoch: () => 3 })
    legacyDecision = value(decisions.requestDecision({
      decisionId: 'D-legacy',
      workspaceId: 'W-1',
      gate: 'release',
      question: 'Ship the old build?',
      choices: ['approve', 'reject'],
      reasonRequired: ['reject'],
      deadlineAt: 30_000,
      bindings: { taskId: 'T-1', requestedBy: 'agent-1' },
    }, meta('op-legacy-ask')))

    // Negative control: the deployed CHECK cannot store the new gate before the migration.
    refused(decisions.requestDecision({
      decisionId: 'D-early',
      workspaceId: 'W-1',
      gate: 'work-acceptance',
      question: 'Accept before the migration?',
      choices: ['accept'],
      deadlineAt: 30_000,
      bindings: { taskId: 'T-1' },
    }, meta('op-early')), 'ADAPTER_UNAVAILABLE')
    assert.equal(legacy.store.read(reader => reader.get('SELECT 1 AS present FROM human_decision WHERE decision_id = ?', 'D-early')), undefined)

    legacyJournal = legacy.store.migrations.map(entry => `${entry.name}@${entry.version}`)
    assert.equal(legacy.store.schemaVersion, legacy.migrations.at(-1).version, 'the deployed database stands at the old version')
    assert.equal(
      legacy.store.migrations.some(entry => T09_MIGRATION_NAMES.includes(entry.name)),
      false,
      'the deployed database predates the whole full-T09 tail',
    )
    assert.deepEqual(
      legacy.store.migrations.map(entry => entry.version),
      legacy.store.migrations.map((_entry, index) => index + 1),
      'the legacy list is gapless (withholding the tail left no hole)',
    )
    gateVersion = legacy.allocator.allocate({ key: controller.WORK_ACCEPTANCE_GATE_ALLOCATION_KEY })
  } finally {
    legacy.close()
  }

  // The same file, opened by the build that carries the migration.
  const upgraded = await openFullState(dir)
  try {
    assert.equal(upgraded.store.schemaVersion, upgraded.migrations.at(-1).version, 'the upgrade moved the schema version to the tail')
    assert.equal(
      upgraded.store.migrations.length,
      upgraded.migrations.length,
      'the reopened journal is exactly the full canonical list (no migration-journal-inconsistent gap)',
    )
    // The whole plan-D3 full-T09 tail is now wired and applied, in order.
    assert.deepEqual(
      upgraded.migrations.filter(entry => T09_MIGRATION_NAMES.includes(entry.name)).map(entry => entry.name),
      [...T09_MIGRATION_NAMES],
      'the full-T09 tail is exactly the plan-D3 four, in order',
    )
    const journal = upgraded.store.migrations.find(entry => entry.name === controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME)
    assert.ok(journal, 'the upgrade recorded the widening migration')
    assert.equal(journal.version, gateVersion, 'the version is the one the allocator handed out')
    assert.deepEqual(
      upgraded.store.migrations.slice(0, legacyJournal.length).map(entry => `${entry.name}@${entry.version}`),
      legacyJournal,
      'every version the deployed database recorded is kept, in order',
    )

    // The legacy row survived the rebuild byte for byte and is still readable.
    const decisions = controller.createHumanDecisionStore({ store: upgraded.store, clock: manualClock(10_000), currentEpoch: () => 3 })
    assert.deepEqual(decisions.getDecision('D-legacy'), legacyDecision)

    // The widened table admits the new gate, and the new decision is a real row.
    const accepted = value(decisions.requestDecision({
      decisionId: 'D-after',
      workspaceId: 'W-1',
      gate: 'work-acceptance',
      question: 'Accept after the migration?',
      choices: ['accept'],
      deadlineAt: 30_000,
      bindings: { taskId: 'T-1' },
    }, meta('op-after')))
    assert.equal(accepted.gate, 'work-acceptance')
    assert.deepEqual(
      decisions.pendingDecisions({ workspaceId: 'W-1' }).map(entry => entry.decisionId).sort(),
      ['D-after', 'D-legacy'],
    )

    const sql = upgraded.store.read(reader => reader.get('SELECT sql FROM sqlite_master WHERE name = ?', controller.HUMAN_DECISION_TABLE)).sql
    assert.ok(sql.includes(`gate IN ${controller.HUMAN_GATE_ACCEPTANCE_CHECK}`), sql)
  } finally {
    upgraded.close()
  }
})

test('C2: request files one deterministic question per attempt and reads it back as pending', async () => {
  const h = await harness()
  try {
    const state = value(await h.acceptance.request('T-1', 'A-1', 'research', meta('op-integrate')))
    assert.deepEqual(state, { decisionId: controller.workAcceptanceDecisionId('A-1'), state: 'pending' })

    const stored = h.decisions.getDecision(state.decisionId)
    assert.equal(stored.gate, 'work-acceptance')
    assert.deepEqual([...stored.choices], ['accept'], 'accept-only: no rejection state exists')
    assert.deepEqual([...stored.reasonRequired], [])
    assert.equal(stored.deadlineAt, 10_000 + controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS)
    assert.deepEqual(stored.bindings, { taskId: 'T-1', attemptId: 'A-1' })
    assert.equal(stored.requestOperationId, controller.workAcceptanceOperationId('A-1'))
    assert.equal(stored.workspaceId, 'W-1')
    assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 1)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM audit_events WHERE type = 'gate.asked'"), 1)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM artifacts WHERE kind = 'gate-decision'"), 1)

    // A retried request answers the same question; nothing is filed twice.
    assert.deepEqual(value(await h.acceptance.request('T-1', 'A-1', 'research', meta('op-integrate'))), state)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 1)

    // Reading needs no question and no graph: it is the task's acceptance state.
    assert.deepEqual(value(await h.acceptance.read('T-1', 'A-1', meta('op-read'))), state)

    // The request is only for the `always` work types.
    const code = refused(await h.acceptance.request('T-1', 'A-1', 'code', meta('op-code')), 'CONTRACT_MISMATCH')
    assert.equal(code.details.reason, 'acceptance-not-required')
  } finally {
    h.close()
  }
})

test('C2: a store that is closed, a missing lease and an unreadable task all fail closed', async () => {
  const h = await harness()
  try {
    const closed = controller.createWorkAcceptance({ store: () => undefined, graph: () => undefined, clock: h.clock })
    const unavailable = refused(await closed.request('T-1', 'A-1', 'research', meta('op-closed')), 'ADAPTER_UNAVAILABLE')
    assert.equal(unavailable.details.reason, 'store-unavailable')
    assert.equal(refused(await closed.read('T-1', 'A-1', meta('op-closed-read')), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')

    const leaderless = controller.createWorkAcceptance({
      store: () => h.state.store,
      graph: () => h.graph,
      clock: h.clock,
      currentEpoch: () => undefined,
    })
    assert.equal(refused(await leaderless.request('T-1', 'A-1', 'research', meta('op-no-lease')), 'LEASE_LOST').details.reason, 'lease-lost')
    assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 0, 'no leader, no question')

    const graphless = controller.createWorkAcceptance({ store: () => h.state.store, graph: () => undefined, clock: h.clock })
    assert.equal(refused(await graphless.request('T-1', 'A-1', 'research', meta('op-no-graph')), 'ADAPTER_UNAVAILABLE').details.reason, 'graph-unavailable')

    // A missing task is the graph's typed refusal, not a new question.
    assert.equal(refused(await h.acceptance.request('T-404', 'A-1', 'research', meta('op-missing')), 'TASK_CONFLICT').code, 'TASK_CONFLICT')
    assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 0)

    // An already-filed question is answered from the decision store alone, even
    // with no graph: the read path must not depend on the graph.
    value(await h.acceptance.request('T-1', 'A-1', 'document', meta('op-ask')))
    const graphGone = controller.createWorkAcceptance({ store: () => h.state.store, graph: () => undefined, clock: h.clock })
    assert.equal(value(await graphGone.request('T-1', 'A-1', 'document', meta('op-ask'))).state, 'pending')
  } finally {
    h.close()
  }
})

test('C2: an answer through the existing decision store is read back as answered, and satisfies the finish criteria', async () => {
  const h = await harness()
  try {
    const state = value(await h.acceptance.request('T-1', 'A-1', 'research', meta('op-integrate')))
    // Before the answer: pending, and the evaluator refuses `always` acceptance.
    const pendingFacts = { present: ['worker-report', 'review-verdict'], acceptance: value(await h.acceptance.read('T-1', 'A-1', meta('op-read'))).state }
    assert.equal(pendingFacts.acceptance, 'pending')
    const refusedCriteria = core.evaluateFinishCriteria('research', pendingFacts, meta('op-eval-pending'))
    assert.equal(refusedCriteria.ok, false)
    assert.equal(refusedCriteria.error.code, 'FINISH_CRITERIA_UNMET')
    assert.equal(refusedCriteria.error.details.humanAcceptance.observed, 'pending')

    // The answer travels the ordinary decision store: no new route, no new store.
    const answered = value(h.decisions.decideDecision(answer(state.decisionId), OWNER, meta('op-answer')))
    assert.equal(answered.state, 'answered')
    assert.equal(answered.revision, 2)
    assert.deepEqual(answered.answer, { choice: 'accept' })
    assert.deepEqual(answered.answeredBy, OWNER)

    // Read and request both report the answered acceptance instead of asking again.
    assert.deepEqual(value(await h.acceptance.read('T-1', 'A-1', meta('op-read'))), { decisionId: state.decisionId, state: 'answered' })
    assert.deepEqual(value(await h.acceptance.request('T-1', 'A-1', 'research', meta('op-integrate'))), { decisionId: state.decisionId, state: 'answered' })
    assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 1, 'the answered acceptance is never re-asked')

    // The completion path now passes its acceptance fact.
    const criteria = value(core.evaluateFinishCriteria('research', { present: ['worker-report', 'review-verdict'], acceptance: 'answered' }, meta('op-eval')))
    assert.equal(criteria.humanAcceptance, 'always')
  } finally {
    h.close()
  }
})

test('C2: pending past the deadline projects expired before the sweep, and the sweep writes it once', async () => {
  const h = await harness()
  try {
    const state = value(await h.acceptance.request('T-1', 'A-1', 'manual', meta('op-integrate')))
    h.clock.advance(controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS)
    // The clock already says expired; the row is still pending until the sweep.
    assert.equal(h.decisions.getDecision(state.decisionId).state, 'pending')
    assert.deepEqual(value(await h.acceptance.read('T-1', 'A-1', meta('op-read'))), { decisionId: state.decisionId, state: 'expired' })
    assert.equal(
      core.evaluateFinishCriteria('manual', { present: ['manual-receipt'], acceptance: 'expired' }, meta('op-eval')).error.details.humanAcceptance.observed,
      'expired',
    )
    assert.deepEqual(h.decisions.expireDueDecisions('corr-sweep').map(entry => entry.decisionId), [state.decisionId])
    assert.deepEqual(h.decisions.expireDueDecisions('corr-sweep'), [], 'a second sweep finds nothing')
    assert.equal(h.decisions.getDecision(state.decisionId).state, 'expired')
    // An expired acceptance is not re-asked by this slice: the port reports it.
    assert.deepEqual(value(await h.acceptance.request('T-1', 'A-1', 'manual', meta('op-integrate'))), { decisionId: state.decisionId, state: 'expired' })
    assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 1)
  } finally {
    h.close()
  }
})

test('C2/F2: a settled attempt\'s acceptance answer owes no delivery row and no session prompt', async () => {
  const h = await harness()
  try {
    // The real finalize shape: the attempt exists and is settled.
    insertAttempt(h, { attemptId: 'A-1', state: 'completed' })
    const state = value(await h.acceptance.request('T-1', 'A-1', 'document', meta('op-integrate')))
    assert.equal(h.decisions.getDecision(state.decisionId).bindings.attemptId, 'A-1')
    value(h.decisions.decideDecision(answer(state.decisionId), OWNER, meta('op-answer')))
    assert.equal(h.count('SELECT COUNT(*) AS n FROM decision_delivery'), 0, 'a settled attempt is owed no delivery')
    const types = h.events().map(event => event.type)
    assert.deepEqual(types, ['gate.asked', 'gate.decided'], 'no delivery event was queued')
    assert.equal(h.count("SELECT COUNT(*) AS n FROM audit_events WHERE type = 'gate.decided'"), 1)
  } finally {
    h.close()
  }
})

test('C2/F2: a live attempt cannot be bound to an acceptance question (no delivery prompt can be steered)', async () => {
  const h = await harness()
  try {
    for (const state of ['running', 'waiting-human']) {
      insertAttempt(h, { attemptId: `A-${state}`, state, settledAt: null })
      const refusal = refused(
        await h.acceptance.request('T-1', `A-${state}`, 'manual', meta(`op-live-${state}`)),
        'TASK_CONFLICT',
      )
      assert.equal(refusal.details.reason, 'attempt-not-settled')
      assert.equal(refusal.details.state, state)
      // Nothing was filed and nothing can be delivered for it.
      assert.equal(h.count('SELECT COUNT(*) AS n FROM human_decision'), 0, `${state}: no question was filed`)
      assert.equal(h.count('SELECT COUNT(*) AS n FROM decision_delivery'), 0, `${state}: no delivery row`)
      assert.equal(h.events().length, 0, `${state}: no gate event`)
      h.state.store.transaction(tx => tx.run('DELETE FROM attempt WHERE attempt_id = ?', `A-${state}`))
    }

    // A foreign attempt cannot be bound to this task's acceptance (checked before
    // any question is filed for the task).
    insertAttempt(h, { attemptId: 'A-foreign', taskId: 'T-2', state: 'completed' })
    assert.equal(
      refused(await h.acceptance.request('T-1', 'A-foreign', 'manual', meta('op-foreign')), 'SECURITY_DENIED').details.reason,
      'foreign-attempt',
    )

    // A settled attempt is accepted, so the refusal is about liveness, not about
    // the attempt binding as such.
    insertAttempt(h, { attemptId: 'A-settled', state: 'completed' })
    assert.equal(value(await h.acceptance.request('T-1', 'A-settled', 'manual', meta('op-settled'))).state, 'pending')
  } finally {
    h.close()
  }
})

test('C2 (Q-14): replay, a stale revision, a second answer and a late answer meet the store\'s existing rules', async () => {
  const h = await harness()
  try {
    const state = value(await h.acceptance.request('T-1', 'A-1', 'analysis', meta('op-integrate')))
    const first = value(h.decisions.decideDecision(answer(state.decisionId), OWNER, meta('op-answer')))
    h.setEpoch(4)
    h.clock.advance(60_000)
    assert.deepEqual(value(h.decisions.decideDecision(answer(state.decisionId), OWNER, meta('op-answer'))), first, 'a retried answer replays')
    refused(h.decisions.decideDecision(answer(state.decisionId, { answer: { choice: 'accept', reason: 'late' } }), OWNER, meta('op-answer')), 'OPERATION_ID_REUSED')
    assert.equal(refused(h.decisions.decideDecision(answer(state.decisionId, { expectedRevision: 2 }), OWNER, meta('op-late')), 'GATE_ALREADY_ANSWERED').code, 'GATE_ALREADY_ANSWERED')

    // A fresh question for another attempt is filed by another producer (this
    // carrier asks one question per task, so it would answer the first): a stale
    // revision is stale, a late answer is refused and recorded as expired by the
    // same transaction.
    const second = value(h.decisions.requestDecision({
      decisionId: 'D-second',
      workspaceId: 'W-1',
      gate: 'work-acceptance',
      question: 'Accept the second attempt?',
      choices: ['accept'],
      deadlineAt: h.clock.now() + controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS,
      bindings: { taskId: 'T-1', attemptId: 'A-2' },
    }, meta('op-ask-second')))
    assert.equal(refused(h.decisions.decideDecision(answer(second.decisionId, { expectedRevision: 7 }), OWNER, meta('op-stale')), 'STALE_REVISION').code, 'STALE_REVISION')
    h.clock.advance(controller.DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS)
    refused(h.decisions.decideDecision(answer(second.decisionId, { controllerEpoch: 4 }), OWNER, meta('op-expired-answer')), 'GATE_EXPIRED')
    assert.equal(h.decisions.getDecision(second.decisionId).state, 'expired')
  } finally {
    h.close()
  }
})

test('C2: the answer survives a cold restart, and the acceptance still reads answered', async () => {
  const dir = tempDir()
  let first
  let decisionId
  let h = await harness(dir)
  try {
    const state = value(await h.acceptance.request('T-1', 'A-1', 'non-git-ops', meta('op-integrate')))
    decisionId = state.decisionId
    first = value(h.decisions.decideDecision(answer(decisionId), OWNER, meta('op-answer')))
  } finally {
    h.close()
  }
  h = await harness(dir)
  try {
    h.setEpoch(9)
    assert.deepEqual(h.decisions.getDecision(decisionId), first)
    assert.deepEqual(value(await h.acceptance.read('T-1', 'A-1', meta('op-read'))), { decisionId, state: 'answered' })
    assert.deepEqual(value(await h.acceptance.request('T-1', 'A-1', 'non-git-ops', meta('op-integrate'))), { decisionId, state: 'answered' })
  } finally {
    h.close()
  }
})

test('C2: a request that names its agent cannot be answered by that agent (self-approval)', async () => {
  const h = await harness(tempDir(), { deps: { requestedBy: 'owner-1' } })
  try {
    const state = value(await h.acceptance.request('T-1', 'A-1', 'manual', meta('op-integrate')))
    const stored = h.decisions.getDecision(state.decisionId)
    assert.equal(stored.bindings.requestedBy, 'owner-1')
    assert.equal(
      refused(h.decisions.decideDecision(answer(state.decisionId), { kind: 'owner', id: 'owner-1' }, meta('op-self')), 'SECURITY_DENIED').details.reason,
      'self-approval',
    )
    assert.equal(value(h.decisions.decideDecision(answer(state.decisionId), { kind: 'owner', id: 'owner-2' }, meta('op-other'))).state, 'answered')
  } finally {
    h.close()
  }
})
