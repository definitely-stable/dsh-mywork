/**
 * The durable human decision (ADR-034, MW-030, T07-A): its contract, its pure
 * lifecycle, and its store over a real MyWork database — idempotency in the
 * order Q-14 fixes, compare-and-set, one winner among answer, expiry and
 * withdrawal, a server-stamped actor, and the record, its audit and its event
 * committed together.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'

import { contracts, core, evidence, storage } from './lib/fixtures.mjs'
import { controller, manualClock, tempDir } from './lib/board-state.mjs'

const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })
const HEAD = 'a'.repeat(40)

/** The first migration's frozen gate literal, written out so an edit to it fails here. */
const FROZEN_HUMAN_GATE_CHECK =
  "('dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access')"

/**
 * The canonical migration list plus the work-acceptance gate widening (full T09,
 * slice C). When the composition root already carries the migration, it is not
 * appended twice — the helper is stable across the campaign's slices.
 */
function migrationsWithAcceptanceGate(allocator) {
  const list = [...controller.myworkDatabaseMigrations(allocator)]
  if (!list.some(entry => entry.name === controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME)) {
    list.push(controller.createWorkAcceptanceGateMigration(
      allocator.allocate({ key: controller.WORK_ACCEPTANCE_GATE_ALLOCATION_KEY }),
    ))
  }
  return list
}

/**
 * Open the controller database of `dir` with the migrations this build ships: the
 * full-T09 gate widening included, so the stored CHECK is the effective one.
 * @param dir - the state directory.
 */
async function openWidenedState(dir) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = migrationsWithAcceptanceGate(allocator)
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

/** Operation identity of one call. */
function meta(operationId, correlationId = 'corr-decision') {
  return { operationId, correlationId }
}

/** A decision request, with overrides. */
function request(overrides = {}) {
  return {
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'release',
    question: 'Ship the release build?',
    choices: ['approve', 'reject'],
    reasonRequired: ['reject'],
    deadlineAt: 20_000,
    bindings: { taskId: 'T-1', attemptId: 'A-1', requestedBy: 'agent-1', headSha: HEAD },
    ...overrides,
  }
}

/** An answer command for revision `expectedRevision`. */
function command(overrides = {}) {
  return {
    decisionId: 'D-1',
    workspaceId: 'W-1',
    expectedRevision: 1,
    controllerEpoch: 3,
    answer: { choice: 'approve' },
    ...overrides,
  }
}

/** A decision store over a fresh database, with a clock and a lease epoch the test moves. */
async function harness(dir = tempDir()) {
  const state = await openWidenedState(dir)
  const clock = manualClock(10_000)
  let epoch = 3
  const store = controller.createHumanDecisionStore({ store: state.store, clock, currentEpoch: () => epoch })
  // The work is at the head the fixture decision is bound to, unless a test says otherwise.
  const decisions = Object.freeze({
    ...store,
    decideDecision: (command, actor, operation, site = { currentHeadSha: HEAD }) => store.decideDecision(command, actor, operation, site),
  })
  return {
    state,
    clock,
    store,
    decisions,
    setEpoch(value) {
      epoch = value
    },
    audits(type) {
      return state.store.read(reader => evidence.readAuditLog(reader, { workspaceId: 'W-1', ...(type === undefined ? {} : { type }) }))
    },
    events() {
      return state.store.outbox.pending().map(record => record.envelope)
    },
    close() {
      state.close()
    },
  }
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

test('T07: the contract is closed — four states, three terminal, and the new codes in the registry', () => {
  assert.deepEqual([...contracts.HUMAN_DECISION_STATES], ['pending', 'answered', 'expired', 'cancelled'])
  assert.ok(Object.isFrozen(contracts.HUMAN_DECISION_STATES))
  assert.deepEqual([...contracts.HUMAN_DECISION_TERMINAL_STATES], ['answered', 'expired', 'cancelled'])
  for (const code of ['GATE_EXPIRED', 'GATE_CANCELLED', 'GATE_ALREADY_ANSWERED', 'OPERATION_ID_REUSED']) {
    assert.ok(contracts.MYWORK_ERROR_CODES.includes(code), code)
  }
  assert.equal(new Set(contracts.MYWORK_ERROR_CODES).size, contracts.MYWORK_ERROR_CODES.length)
  // HumanGate keeps its meaning: the decision names one, it does not replace the catalog.
  // `work-acceptance` is the full-T09 append (plan 28 §A3/C1); its DB CHECK is widened by
  // the `work-acceptance-gate` migration, not by editing the first schema's literal.
  assert.deepEqual([...contracts.HUMAN_GATES], ['dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access', 'work-acceptance'])
  assert.ok(contracts.AUDIT_EVENT_TYPES.includes('gate.asked'))
  assert.ok(contracts.MYWORK_EVENT_TYPES.includes('gate.asked'))
  for (const from of contracts.HUMAN_DECISION_STATES) {
    for (const to of contracts.HUMAN_DECISION_STATES) {
      const allowed = from === 'pending' && to !== 'pending'
      assert.equal(core.isAllowedHumanDecisionTransition(from, to), allowed, `${from} → ${to}`)
    }
  }
})

test('T07: opening validates the request before anything is stored', () => {
  const at = 10_000
  const M = meta('op-open')
  assert.equal(value(core.openHumanDecision(request(), at, M)).state, 'pending')
  const cases = [
    [{ gate: 'deploy' }, 'gate'],
    [{ question: '   ' }, 'question'],
    [{ choices: [] }, 'choices'],
    [{ choices: ['approve', 'approve'] }, 'choices'],
    [{ choices: ['Approve'] }, 'choices'],
    [{ reasonRequired: ['maybe'] }, 'reasonRequired'],
    [{ deadlineAt: at }, 'deadlineAt'],
    [{ bindings: {} }, 'bindings.taskId'],
  ]
  for (const [overrides, field] of cases) {
    assert.equal(refused(core.openHumanDecision(request(overrides), at, M), 'CONTRACT_MISMATCH').details.field, field, field)
  }
})

test('T07: the table comes from the allocator, and a request is stored with its gate.asked audit and event', async () => {
  const h = await harness()
  try {
    const journal = h.state.store.migrations.map(entry => entry.name)
    assert.ok(journal.includes(controller.HUMAN_DECISION_SCHEMA_NAME), 'the migration is in the journal')
    const allocated = h.state.allocator.allocate({ key: controller.HUMAN_DECISION_ALLOCATION_KEY })
    assert.equal(h.state.store.migrations.find(entry => entry.name === controller.HUMAN_DECISION_SCHEMA_NAME).version, allocated)

    const opened = value(h.decisions.requestDecision(request(), meta('op-ask')))
    assert.equal(opened.revision, 1)
    assert.equal(opened.requestOperationId, 'op-ask')
    assert.deepEqual(h.decisions.getDecision('D-1'), opened)
    assert.equal(h.audits('gate.asked').length, 1)
    const [event] = h.events()
    assert.equal(event.type, 'gate.asked')
    assert.equal(event.payload.decisionId, 'D-1')
    assert.equal(JSON.stringify(event.payload).includes('Ship the release'), false, 'the question stays in the artifact')

    // The same request again is answered from the record; nothing is written twice.
    assert.deepEqual(value(h.decisions.requestDecision(request(), meta('op-ask'))), opened)
    assert.equal(h.audits('gate.asked').length, 1)
    refused(h.decisions.requestDecision(request({ question: 'Something else?' }), meta('op-ask')), 'OPERATION_ID_REUSED')
    assert.equal(refused(h.decisions.requestDecision(request(), meta('op-ask-again')), 'TASK_CONFLICT').details.reason, 'decision-exists')
  } finally {
    h.close()
  }
})

test('T07 (Q-14): the actor is the server\'s — a body naming one, a foreign workspace and self-approval are refused', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    refused(h.decisions.decideDecision({ ...command(), answeredBy: { kind: 'owner', id: 'mallory' } }, OWNER, meta('op-forged')), 'CONTRACT_MISMATCH')
    refused(h.decisions.decideDecision(command({ answer: { choice: 'approve', actor: 'mallory' } }), OWNER, meta('op-forged-2')), 'CONTRACT_MISMATCH')
    assert.equal(refused(h.decisions.decideDecision(command({ workspaceId: 'W-2' }), OWNER, meta('op-foreign')), 'SECURITY_DENIED').details.reason, 'foreign-workspace')
    assert.equal(refused(h.decisions.decideDecision(command(), { kind: 'owner', id: 'agent-1' }, meta('op-self')), 'SECURITY_DENIED').details.reason, 'self-approval')
    refused(h.decisions.decideDecision(command(), { kind: 'agent', id: 'agent-2' }, meta('op-agent')), 'SECURITY_DENIED')
    assert.equal(h.decisions.getDecision('D-1').state, 'pending', 'nothing was answered')

    const answered = value(h.decisions.decideDecision(command(), OWNER, meta('op-answer')))
    assert.equal(answered.state, 'answered')
    assert.equal(answered.revision, 2)
    assert.deepEqual(answered.answeredBy, OWNER)
    assert.equal(answered.answeredAt, 10_000)
    assert.equal(h.audits('gate.decided').length, 1)
  } finally {
    h.close()
  }
})

test('T07 (Q-14): a retry after a lost reply replays the stored answer — across a new epoch — and a reused id is refused', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    const first = value(h.decisions.decideDecision(command(), OWNER, meta('op-answer')))
    // The reply was lost; the leader changed before the retry arrived.
    h.setEpoch(4)
    h.clock.advance(60_000)
    assert.deepEqual(value(h.decisions.decideDecision(command(), OWNER, meta('op-answer'))), first, 'the stored outcome, not LEASE_LOST or GATE_EXPIRED')
    assert.equal(h.audits('gate.decided').length, 1, 'one answer, one audit entry')
    refused(h.decisions.decideDecision(command({ answer: { choice: 'reject', reason: 'no' } }), OWNER, meta('op-answer')), 'OPERATION_ID_REUSED')
    refused(h.decisions.decideDecision(command(), { kind: 'owner', id: 'owner-2' }, meta('op-answer')), 'OPERATION_ID_REUSED')
    const lost = refused(h.decisions.decideDecision(command({ expectedRevision: 2, controllerEpoch: 4 }), OWNER, meta('op-late')), 'GATE_ALREADY_ANSWERED')
    assert.equal(lost.details.winner, 'op-answer')
    assert.deepEqual(lost.details.answeredBy, OWNER)
  } finally {
    h.close()
  }
})

test('T07 (Q-13): a stale revision, a stale or absent epoch, and a moved head are refused before any write', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    assert.deepEqual(refused(h.decisions.decideDecision(command({ expectedRevision: 0 }), OWNER, meta('op-1')), 'STALE_REVISION').details, { expected: 0, actual: 1 })
    refused(h.decisions.decideDecision(command({ controllerEpoch: 2 }), OWNER, meta('op-2')), 'LEASE_LOST')
    h.setEpoch(undefined)
    refused(h.decisions.decideDecision(command(), OWNER, meta('op-3')), 'LEASE_LOST')
    h.setEpoch(3)
    refused(h.decisions.decideDecision(command(), OWNER, meta('op-4'), { currentHeadSha: 'b'.repeat(40) }), 'STALE_APPROVAL')
    refused(h.decisions.decideDecision(command({ answer: { choice: 'maybe' } }), OWNER, meta('op-5')), 'CONTRACT_MISMATCH')
    refused(h.decisions.decideDecision(command({ answer: { choice: 'reject' } }), OWNER, meta('op-6')), 'REASON_REQUIRED')
    assert.equal(h.decisions.getDecision('D-1').revision, 1)
    assert.equal(h.audits('gate.decided').length, 0)
    // None of the refused ids is taken: the next one may still be used.
    assert.equal(value(h.decisions.decideDecision(command({ answer: { choice: 'reject', reason: '  tests fail  ' } }), OWNER, meta('op-1'))).answer.reason, 'tests fail')
  } finally {
    h.close()
  }
})

test('T07: at the deadline the expiry wins — the late answer is refused and the decision is recorded expired', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    h.clock.advance(10_000) // now === deadlineAt: the boundary belongs to the expiry
    refused(h.decisions.decideDecision(command(), OWNER, meta('op-late')), 'GATE_EXPIRED')
    const stored = h.decisions.getDecision('D-1')
    assert.equal(stored.state, 'expired')
    assert.equal(stored.answer, undefined, 'an expired decision never becomes answered after the fact')
    refused(h.decisions.decideDecision(command({ expectedRevision: 2 }), OWNER, meta('op-later')), 'GATE_EXPIRED')
    refused(h.decisions.cancelDecision('D-1', { workspaceId: 'W-1', reason: 'too late' }, meta('op-cancel')), 'GATE_EXPIRED')
    assert.deepEqual(h.audits('gate.decided').map(entry => entry.type), ['gate.decided'])
  } finally {
    h.close()
  }
})

test('T07: a sweep expires only due pending decisions, once', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask-1')))
    value(h.decisions.requestDecision(request({ decisionId: 'D-2', deadlineAt: 50_000 }), meta('op-ask-2')))
    value(h.decisions.requestDecision(request({ decisionId: 'D-3' }), meta('op-ask-3')))
    value(h.decisions.decideDecision(command({ decisionId: 'D-3' }), OWNER, meta('op-answer-3')))
    h.clock.advance(15_000)
    assert.deepEqual(h.decisions.expireDueDecisions('corr-sweep').map(entry => entry.decisionId), ['D-1'])
    assert.deepEqual(h.decisions.expireDueDecisions('corr-sweep'), [], 'a second sweep finds nothing')
    assert.deepEqual(h.decisions.pendingDecisions({ workspaceId: 'W-1' }).map(entry => entry.decisionId), ['D-2'])
    assert.equal(h.decisions.getDecision('D-3').state, 'answered')
  } finally {
    h.close()
  }
})

test('T07: a withdrawal names its replacement, and every later operation meets one winner', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    refused(h.decisions.cancelDecision('D-1', { workspaceId: 'W-1', reason: '  ' }, meta('op-cancel-blank')), 'REASON_REQUIRED')
    const cancelled = value(h.decisions.cancelDecision('D-1', { workspaceId: 'W-1', expectedRevision: 1, reason: 'the head moved', replacedBy: 'D-1b' }, meta('op-cancel')))
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.replacedBy, 'D-1b')
    const late = refused(h.decisions.decideDecision(command(), OWNER, meta('op-answer')), 'GATE_CANCELLED')
    assert.equal(late.details.replacedBy, 'D-1b')
    assert.deepEqual(value(h.decisions.cancelDecision('D-1', { workspaceId: 'W-1', expectedRevision: 1, reason: 'the head moved', replacedBy: 'D-1b' }, meta('op-cancel'))), cancelled, 'a retried withdrawal replays')

    value(h.decisions.requestDecision(request({ decisionId: 'D-2' }), meta('op-ask-2')))
    value(h.decisions.decideDecision(command({ decisionId: 'D-2' }), OWNER, meta('op-answer-2')))
    refused(h.decisions.cancelDecision('D-2', { workspaceId: 'W-1', reason: 'stop' }, meta('op-cancel-2')), 'GATE_ALREADY_ANSWERED')
  } finally {
    h.close()
  }
})

test('T07: the decision survives a cold restart, and a retry after it still replays', async () => {
  const dir = tempDir()
  let h = await harness(dir)
  let answered
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    value(h.decisions.requestDecision(request({ decisionId: 'D-2' }), meta('op-ask-2')))
    answered = value(h.decisions.decideDecision(command(), OWNER, meta('op-answer')))
  } finally {
    h.close()
  }
  h = await harness(dir)
  try {
    h.setEpoch(9)
    assert.deepEqual(h.decisions.getDecision('D-1'), answered)
    assert.deepEqual(value(h.decisions.decideDecision(command(), OWNER, meta('op-answer'))), answered)
    assert.deepEqual(h.decisions.pendingDecisions().map(entry => entry.decisionId), ['D-2'], 'the open decision is still open')
    assert.equal(value(h.decisions.decideDecision(command({ decisionId: 'D-2', controllerEpoch: 9 }), OWNER, meta('op-answer-2'))).state, 'answered')
  } finally {
    h.close()
  }
})

test('T07: the record, its audit and its event commit together — a failed append leaves none of them', async () => {
  const h = await harness()
  try {
    // An event already queued under the id the request would use, with other content.
    h.state.store.transaction(tx => tx.outbox.append({
      event: { type: 'gate.asked', payload: { taken: true } },
      workspaceId: 'W-1',
      correlationId: 'elsewhere',
      eventId: evidence.evidenceIdentifier('audit-human-decision-D-1-r1'),
    }))
    refused(h.decisions.requestDecision(request(), meta('op-ask')), 'ADAPTER_UNAVAILABLE')
    assert.equal(h.decisions.getDecision('D-1'), undefined, 'no row without its event')
    assert.equal(h.audits('gate.asked').length, 0, 'no audit entry either')
    assert.equal(h.events().length, 1, 'only the earlier event')
  } finally {
    h.close()
  }
})

test('T07: retention cannot delete a decision\'s evidence while its audit entry names it', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    const [entry] = h.audits('gate.asked')
    assert.ok(entry.artifactId, 'the audit entry names the record artifact')
    h.state.store.transaction(tx => {
      evidence.markArtifactForDeletion(tx, { artifactId: entry.artifactId, markedAt: 10_001 })
      const pruned = evidence.pruneArtifacts(tx, { olderThan: Number.MAX_SAFE_INTEGER })
      assert.equal(pruned.deleted, 0)
    })
    assert.ok(h.state.store.read(reader => reader.get('SELECT 1 AS present FROM artifacts WHERE artifact_id = ?', entry.artifactId)))
  } finally {
    h.close()
  }
})

test('the gate CHECK is the frozen first literal, widened by its own migration, and still the contract list', async () => {
  // A gate added to the contract needs a migration of its own: the first migration's
  // literal is frozen, and the effective (widened) literal is the contract list.
  const list = values => `(${values.map(value => `'${value}'`).join(', ')})`
  assert.equal(controller.HUMAN_GATE_CHECK, FROZEN_HUMAN_GATE_CHECK, 'the first migration literal must never be edited')
  assert.equal(controller.HUMAN_GATE_ACCEPTANCE_CHECK, list(contracts.HUMAN_GATES), 'HUMAN_GATES changed: widen the CHECK in a new migration')
  assert.notEqual(controller.HUMAN_GATE_ACCEPTANCE_CHECK, controller.HUMAN_GATE_CHECK)
  assert.equal(controller.HUMAN_DECISION_STATE_CHECK, list(contracts.HUMAN_DECISION_STATES), 'HUMAN_DECISION_STATES changed: widen the CHECK in a new migration')
  const h = await harness()
  try {
    const sql = h.state.store.read(reader => reader.get('SELECT sql FROM sqlite_master WHERE name = ?', controller.HUMAN_DECISION_TABLE)).sql
    assert.ok(sql.includes(`gate IN ${controller.HUMAN_GATE_ACCEPTANCE_CHECK}`), sql)
    assert.ok(sql.includes(`state IN ${controller.HUMAN_DECISION_STATE_CHECK}`), sql)
    // The widening migration is the one the allocator numbered, and it is in the journal.
    const journal = h.state.store.migrations.find(entry => entry.name === controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME)
    assert.ok(journal, 'the gate widening is in the journal')
    assert.equal(journal.version, h.state.allocator.allocate({ key: controller.WORK_ACCEPTANCE_GATE_ALLOCATION_KEY }))
    // The effective CHECK admits the new gate and still refuses an undeclared one.
    value(h.decisions.requestDecision(request({ decisionId: 'D-accept', gate: 'work-acceptance', choices: ['accept'], reasonRequired: [], bindings: { taskId: 'T-1' } }), meta('op-accept')))
    refused(h.decisions.requestDecision(request({ decisionId: 'D-deploy', gate: 'deploy' }), meta('op-deploy')), 'CONTRACT_MISMATCH')
  } finally {
    h.close()
  }
})

test('T07 (Q-13): an answer without its revision or its epoch is not an answer', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    for (const field of ['expectedRevision', 'controllerEpoch']) {
      const { [field]: _omitted, ...body } = command()
      const error = refused(h.decisions.decideDecision(body, OWNER, meta(`op-no-${field}`)), 'CONTRACT_MISMATCH')
      assert.equal(error.details.field, field)
      refused(h.decisions.decideDecision(command({ [field]: '1' }), OWNER, meta(`op-text-${field}`)), 'CONTRACT_MISMATCH')
    }
    assert.equal(h.decisions.getDecision('D-1').state, 'pending')
  } finally {
    h.close()
  }
})

test('T07 (Q-13): a decision about a head is not answered while the head cannot be read', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    const error = refused(h.store.decideDecision(command(), OWNER, meta('op-blind')), 'ADAPTER_UNAVAILABLE')
    assert.equal(error.details.reason, 'head-unread')
    assert.equal(h.decisions.getDecision('D-1').state, 'pending')
    // A decision bound to no head needs none.
    value(h.decisions.requestDecision(request({ decisionId: 'D-2', bindings: { taskId: 'T-1' } }), meta('op-ask-2')))
    assert.equal(value(h.store.decideDecision(command({ decisionId: 'D-2' }), OWNER, meta('op-answer-2'))).state, 'answered')
  } finally {
    h.close()
  }
})

test('T07 (Q-14): with no leader, a closed decision still names its winner and a stale revision is still stale', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    value(h.decisions.requestDecision(request({ decisionId: 'D-2' }), meta('op-ask-2')))
    value(h.decisions.decideDecision(command(), OWNER, meta('op-answer')))
    h.setEpoch(undefined)
    refused(h.decisions.decideDecision(command({ expectedRevision: 2 }), OWNER, meta('op-late')), 'GATE_ALREADY_ANSWERED')
    refused(h.decisions.decideDecision(command({ decisionId: 'D-2', expectedRevision: 7 }), OWNER, meta('op-stale')), 'STALE_REVISION')
    refused(h.decisions.decideDecision(command({ decisionId: 'D-2' }), OWNER, meta('op-leaderless')), 'LEASE_LOST')
  } finally {
    h.close()
  }
})

test('T07 (Q-14): a retried opening replays what it opened, even after the decision was answered', async () => {
  const h = await harness()
  try {
    const opened = value(h.decisions.requestDecision(request(), meta('op-ask')))
    value(h.decisions.decideDecision(command(), OWNER, meta('op-answer')))
    const replayed = value(h.decisions.requestDecision(request(), meta('op-ask')))
    assert.deepEqual(replayed, opened)
    assert.equal(replayed.state, 'pending')
    assert.equal(h.decisions.getDecision('D-1').state, 'answered', 'the replay changed nothing')
  } finally {
    h.close()
  }
})

test('T07: the expiry sweep owns its operation ids, so no caller can take one from it', async () => {
  const h = await harness()
  try {
    value(h.decisions.requestDecision(request(), meta('op-ask')))
    value(h.decisions.requestDecision(request({ decisionId: 'D-2', deadlineAt: 30_000 }), meta('op-ask-2')))
    const error = refused(h.decisions.decideDecision(command({ decisionId: 'D-2' }), OWNER, meta('expire:D-1')), 'CONTRACT_MISMATCH')
    assert.equal(error.details.reason, 'reserved-operation-id')
    refused(h.decisions.requestDecision(request({ decisionId: 'D-3' }), meta('expire:D-3')), 'CONTRACT_MISMATCH')
    refused(h.decisions.cancelDecision('D-2', { workspaceId: 'W-1', reason: 'not needed' }, meta('expire:D-2')), 'CONTRACT_MISMATCH')
    h.clock.advance(10_000)
    assert.deepEqual(h.decisions.expireDueDecisions('corr-sweep').map(decision => decision.decisionId), ['D-1'])
  } finally {
    h.close()
  }
})
