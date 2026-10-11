/**
 * R-84 budget of the operation identity: the `evidenceIdentifier` funnel and the
 * `operationIdentityRefusal` precondition (FREEZE-opid.md §2).
 *
 * The funnel lives in the package's own `evidence-id.ts` module — module-local to
 * `packages/execution` until step 11, shared by `service.ts` and `worker.ts` since
 * then — so every observation here is taken from the outside: through the public
 * saga API and from the database the saga wrote. Nothing reimplements the funnel —
 * a test that computed the expected folded identity itself would be a restatement
 * of the code rather than evidence about it. What the tests assert about a folded
 * identity is its observable shape, its size, and the head it kept; all three are
 * readable from the row without hashing anything.
 *
 * The budget arithmetic the tests exercise (FREEZE-opid.md §1): the worst audit
 * branch is `-recovered-complete-XXXXXXXX` (28 characters) and the artifact suffix
 * is `-artifact` (9), so a readable operation id must fit 27 characters; anything
 * longer is folded to `<12-character head>-<32 hex>` (45 at most, 54 for the
 * artifact) while an identity that already fits is returned byte for byte.
 *
 * Time is a `FakeClock`, the graph is a local fake, and every database lives in a
 * fresh temporary directory: no model, no session, no live `$DSH_HOME`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { adapterTesting, contracts, core, evidence, execution, lease, storage } from './lib/fixtures.mjs'

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-opid-'

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    // Refuse anything this suite did not create, and treat a locked database as a
    // best-effort cleanup: the assertion above is what protects the filesystem.
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** The shape and size the evidence store accepts (`packages/evidence/src/metadata.ts:37-40`). */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const MAX_ID_LENGTH = 64

/** The shape of a folded identity: a readable head, a dash, 32 hex characters. */
const FOLDED_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*-[0-9a-f]{32}$/

/** Longest folded audit identity, and longest folded artifact identity (FREEZE-opid.md §1). */
const FOLDED_MAX = 45
const FOLDED_ARTIFACT_MAX = 54

/** Characters of the readable head a folded identity keeps (FREEZE-opid.md §2.1). */
const FOLDED_HEAD_LENGTH = 12

/**
 * The scheduler key the planner mints for an ordinary claim, at the length the
 * falsification probe used: `19 + len(taskId) + digits(revision) + len(agentId)`
 * with a UUID task and a UUID attempt.
 */
const LONG_SCHEDULER_KEY = 'scheduler-claim:T-12345678-1234-1234-1234-123456789012:r12:A-12345678-1234-1234-1234-123456789012'

/**
 * An operation id of 41 characters: long enough that the recovery branch
 * (`-recovered-complete-XXXXXXXX`, 28 characters) folds, short enough that every
 * branch of the ordinary claim stays readable (`-completed-artifact` is 60).
 * D4 needs both properties at once, so that the only identity a head-digest could
 * collapse is the one the two recoveries share.
 */
const RECOVERY_FOLD_KEY = 'scheduler-claim:T-1:r1:Neo-1-worker-alpha'

/** Open a temporary controller database carrying every schema the saga writes through. */
async function openSagaDatabase(clock) {
  return storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
    ],
    clock: { now: () => clock.now() },
  })
}

/**
 * A deterministic `TaskGraphPort` for the claim path: ready tasks, an idempotent
 * claim for one actor, and the transition table the saga is allowed to use.
 */
function fakeGraph() {
  const tasks = new Map()
  return {
    tasks,
    addTask(id, state = 'ready', extra = {}) {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision: 1, dependsOn: [], ...extra })
      return this
    },
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => [],
      blocked: async () => [],
      claim: async command => {
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (task.assignee !== undefined && task.assignee !== command.claimant) {
          return Object.freeze({ won: false, holder: task.assignee })
        }
        task.assignee = command.claimant
        return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
      },
      transition: async command => {
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} → ${command.to}`)
        }
        task.state = command.to
        task.revision += 1
        return Object.freeze({ ...task })
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ mode: 'atomic', created: {} }),
      doctor: async () => [],
    },
  }
}

/** A saga over a fresh store, a fresh fake graph, and a fresh clock. */
async function sagaFixture(options = {}) {
  const clock = new adapterTesting.FakeClock(options.start ?? 1_000)
  const store = await openSagaDatabase(clock)
  const graph = fakeGraph()
  const saga = execution.createClaimSaga({ store, graph: graph.port, clock })
  return { clock, store, graph, saga }
}

/** The operation identity one claim is admitted under. */
function operationMeta(operationId) {
  return core.defineOperationMeta({ operationId, correlationId: 'corr-1', controllerEpoch: 3 })
}

/** A claim command for the fixture. */
function claimCommand(operationId, overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: 'W-1',
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    ...overrides,
    meta: operationMeta(operationId),
  }
}

/** A saga that already claimed one task under `operationId`. */
async function fixtureAt(operationId) {
  const fixture = await sagaFixture()
  fixture.graph.addTask('T-1')
  const claimed = await fixture.saga.claim(claimCommand(operationId))
  return { ...fixture, claimed }
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** Put one intent back to the state the crash window leaves, so recovery re-enters its write branch. */
function rewindToAttempted(store, operationId) {
  store.transaction(tx => tx.run('UPDATE claim_intent SET state = ? WHERE operation_id = ?', 'attempted', operationId))
}

/** Run one action and answer what it threw, or `undefined` when it returned. */
function captureThrow(action) {
  try {
    action()
  } catch (error) {
    return error
  }
  return undefined
}

/** The audit rows one task carries, in append order. */
function auditRows(store, taskId) {
  return store.transaction(tx =>
    tx.all(
      'SELECT audit_id, artifact_id, attempt_id, type, occurred_at FROM audit_events WHERE task_id = ? ORDER BY position',
      taskId,
    ),
  )
}

/** The attempt row one task carries, as the database holds it. */
function attemptRow(store, taskId) {
  return store.transaction(tx =>
    tx.get('SELECT attempt_id, state, fence FROM attempt WHERE task_id = ? ORDER BY rowid DESC LIMIT 1', taskId),
  )
}

/** Every audit identity in the store, in append order. */
function auditIds(store) {
  return store.transaction(tx => tx.all('SELECT audit_id FROM audit_events ORDER BY position').map(row => row.audit_id))
}

/** Every outbox identity in the store, in queue order. */
function outboxIds(store) {
  return store.transaction(tx => tx.all('SELECT event_id FROM outbox ORDER BY sequence').map(row => row.event_id))
}

/** The number of intents recorded, read straight from the database. */
function intentCount(store) {
  return store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM claim_intent').n))
}

/** Sorted copy, so two collections can be compared as multisets. */
function sorted(values) {
  return [...values].sort()
}

// ---------------------------------------------------------------------------
// D1 — identities that fit are returned byte for byte, and the artifact boundary
// ---------------------------------------------------------------------------

test('D1: readable identities keep their bytes, and the artifact folds at 65', async () => {
  const { store, graph, saga } = await sagaFixture()
  try {
    // 1..27: every operation id the freeze names as readable, claimed for real.
    // The audit id, the artifact id, and the outbox event id must be exactly the
    // compositions this layer minted before the funnel existed, or every durable
    // identity steps 1..9 already wrote would change meaning.
    for (let length = 1; length <= 27; length += 1) {
      const operationId = 'x'.repeat(length)
      const taskId = `T-read-${length}`
      graph.addTask(taskId)
      unwrap(await saga.claim(claimCommand(operationId, { taskId })))
      const rows = auditRows(store, taskId)
      const recorded = rows.find(row => row.audit_id === `${operationId}-recorded`)
      const completed = rows.find(row => row.audit_id === `${operationId}-completed`)
      assert.ok(recorded !== undefined, `the recorded branch must keep its bytes at length ${length}`)
      assert.ok(completed !== undefined, `the completed branch must keep its bytes at length ${length}`)
      assert.equal(recorded.artifact_id, `${operationId}-recorded-artifact`)
      assert.equal(completed.artifact_id, `${operationId}-completed-artifact`)
    }
    // The event id is the audit id: one fact, one identity, in both tables.
    assert.deepEqual(sorted(outboxIds(store)), sorted(auditIds(store)))

    // The boundary pair, and both facts sit on the same claim. For a 46-character
    // operation id, `${op}-recorded` is 55 characters, so its artifact composes to
    // exactly 64 — the last artifact the funnel returns verbatim — while
    // `${op}-completed` (56) on that same claim already composes a 65-character
    // artifact, which is the first one that folds (asserted just below). For 47
    // characters even `-recorded` reaches 65. Both directions are asserted, so a
    // funnel that folded too eagerly fails here too.
    for (const [length, foldedArtifact] of [[46, false], [47, true]]) {
      const operationId = 'y'.repeat(length)
      const taskId = `T-boundary-${length}`
      graph.addTask(taskId)
      unwrap(await saga.claim(claimCommand(operationId, { taskId })))
      const rows = auditRows(store, taskId)
      const recordedAudit = `${operationId}-recorded`
      const recorded = rows.find(row => row.audit_id === recordedAudit)
      assert.ok(recorded !== undefined, `an audit id of ${recordedAudit.length} characters is readable and must stay verbatim`)
      const artifactComposition = `${recordedAudit}-artifact`
      assert.equal(artifactComposition.length, 64 + (length - 46), 'the boundary pair must be 64 and 65')
      if (foldedArtifact) {
        assert.notEqual(recorded.artifact_id, artifactComposition, 'a 65-character artifact must fold, not be stored')
        assert.match(recorded.artifact_id, FOLDED_PATTERN)
        assert.ok(recorded.artifact_id.length <= FOLDED_ARTIFACT_MAX)
        // The head is the readable part of the composition it folded.
        assert.ok(
          recorded.artifact_id.startsWith(`${artifactComposition.slice(0, FOLDED_HEAD_LENGTH)}-`),
          'a folded identity must keep the head of the composition it folded',
        )
      } else {
        assert.equal(recorded.artifact_id, artifactComposition)
      }
    }
    // The other half of the same claim: `-completed` is the branch that crosses,
    // so one claim carries both the last readable artifact and the first folded
    // one — 64 verbatim on `-recorded`, 65 folded here.
    const completedComposition = `${'y'.repeat(46)}-completed`
    assert.equal(`${completedComposition}-artifact`.length, 65)
    const completedAt46 = auditRows(store, 'T-boundary-46').find(row => row.audit_id === completedComposition)
    assert.ok(completedAt46 !== undefined, 'the completed branch keeps its 56-character audit id verbatim')
    assert.match(completedAt46.artifact_id, FOLDED_PATTERN, 'a 65-character artifact must fold on every branch')
    assert.ok(completedAt46.artifact_id.length <= FOLDED_ARTIFACT_MAX)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D2 — RED-first: the ordinary scheduler key on the recovery branch
// ---------------------------------------------------------------------------

test('D2: the 28-character scheduler key survives the recovery branch', async () => {
  // `scheduler-claim:T-1:r1:Neo-1` is the key the planner mints for an ordinary
  // claim (19 + len(taskId) + digits(revision) + len(agentId)). Its audit
  // composition on the recovery branch is 56 characters and its artifact
  // composition 65 — one over the store's limit — so before the funnel this
  // branch threw `EvidenceError invalid-input` out of `recover` instead of
  // answering, and the intent stayed open for every later activation.
  const operationId = 'scheduler-claim:T-1:r1:Neo-1'
  assert.equal(operationId.length, 28, 'the key under test must stay the ordinary scheduler key')
  const { store, saga } = await fixtureAt(operationId)
  try {
    rewindToAttempted(store, operationId)
    const recovered = await saga.recover({
      operationId,
      action: 'recover',
      decision: { decidedBy: 'operator', reason: 'crash between projection and completion', at: 3_000 },
    })
    assert.equal(recovered.ok, true, recovered.ok ? '' : `${recovered.error.code}: ${recovered.error.message}`)
    assert.equal(recovered.value.state, 'recovered', 'the crash window must be finishable on the scheduler key')
    assert.equal(recovered.value.reconciliation.action, 'complete')
    assert.equal(
      store.transaction(tx => tx.get('SELECT state FROM claim_intent WHERE operation_id = ?', operationId).state),
      'recovered',
    )
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D3 — a scheduler key of real length, on both reachable saga branches
// ---------------------------------------------------------------------------

test('D3: a 97-character scheduler key claims and recovers', async () => {
  assert.equal(LONG_SCHEDULER_KEY.length, 97, 'the key under test must stay the real-length key')
  const { store, graph, saga } = await fixtureAt(LONG_SCHEDULER_KEY)
  try {
    const claimed = unwrap(await saga.claim(claimCommand(LONG_SCHEDULER_KEY, { taskId: 'T-1' })))
    assert.equal(claimed.state, 'completed')

    // Every composition this claim built is over budget, so every identity is a
    // folded one: inside the store's limit, of the folded shape, and never the
    // raw composition. The three branches share their readable head, so the rows
    // are checked as a set rather than matched to a branch by their identity.
    const compositions = ['-recorded', '-attempt', '-completed'].map(branch => `${LONG_SCHEDULER_KEY}${branch}`)
    const rows = auditRows(store, 'T-1')
    assert.equal(rows.length, compositions.length)
    for (const row of rows) {
      assert.ok(!compositions.includes(row.audit_id), 'an over-budget composition must never be stored verbatim')
      assert.match(row.audit_id, FOLDED_PATTERN)
      assert.ok(row.audit_id.length <= FOLDED_MAX)
      assert.ok(row.audit_id.startsWith(`${LONG_SCHEDULER_KEY.slice(0, FOLDED_HEAD_LENGTH)}-`))
      // A folded audit id is 45 characters, so its artifact composition is 54 —
      // inside the budget, and therefore returned verbatim rather than folded.
      assert.equal(row.artifact_id, `${row.audit_id}-artifact`)
      assert.ok(row.artifact_id.length <= FOLDED_ARTIFACT_MAX)
      assert.ok(ID_PATTERN.test(row.artifact_id))
    }

    // The attempt's identity is composed from the operation id too, and it is what
    // the audit row's own `attemptId` column names: an unbounded
    // `attempt-<operationId>` (105 characters on this key) is refused by the same
    // rule that caps every other identifier, inside step 3 of the claim. The mint
    // is folded instead — and the audit row must name that same attempt, or the
    // fix would have replaced a refusal with a dangling reference.
    const attempt = attemptRow(store, 'T-1')
    assert.match(attempt.attempt_id, FOLDED_PATTERN, 'the attempt id of a 97-character key must be folded')
    assert.ok(attempt.attempt_id.length <= FOLDED_MAX)
    assert.ok(ID_PATTERN.test(attempt.attempt_id))
    const naming = rows.filter(row => row.attempt_id !== null)
    assert.equal(naming.length, 2, 'the attempt and completion rows name the attempt; the intent row predates it')
    for (const row of naming) {
      assert.equal(row.attempt_id, attempt.attempt_id, 'the audit row must name the attempt the saga created')
    }

    // And the recovery branch, the longest composition of all, answers instead
    // of throwing out of the transaction.
    const before = new Set(auditIds(store))
    rewindToAttempted(store, LONG_SCHEDULER_KEY)
    const recovered = unwrap(await saga.recover({
      operationId: LONG_SCHEDULER_KEY,
      action: 'recover',
      decision: { decidedBy: 'operator', reason: 'crash between projection and completion', at: 3_000 },
    }))
    assert.equal(recovered.state, 'recovered')
    const added = auditRows(store, 'T-1').filter(row => !before.has(row.audit_id))
    assert.equal(added.length, 1, 'the recovery writes exactly one new fact')
    assert.match(added[0].audit_id, FOLDED_PATTERN)
    assert.ok(added[0].audit_id.length <= FOLDED_MAX)
    assert.equal(added[0].artifact_id, `${added[0].audit_id}-artifact`)
    assert.ok(added[0].artifact_id.length <= FOLDED_ARTIFACT_MAX)
    assert.equal(added[0].attempt_id, attempt.attempt_id, 'and it names the same attempt')
    assert.deepEqual(sorted(outboxIds(store)), sorted(auditIds(store)))
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D3b — the byte-identity boundary of the attempt mint (Lead's delta, §5 R-90)
// ---------------------------------------------------------------------------

test('D3b: the attempt id keeps its bytes up to 56 characters and folds at 57', async () => {
  // `attempt-` is eight characters, so `attempt-<operationId>` sits exactly at the
  // store's limit of 64 when the operation id is 56 — the last case that keeps
  // today's bytes — and is over it from 57, which is where the mint folds. The
  // numbers are said out loud because this is the boundary a future reader will
  // want to move: 64 = 8 + 56, and 65 = 8 + 57.
  const { store, graph, saga } = await sagaFixture()
  try {
    for (const [length, folded] of [[56, false], [57, true]]) {
      const operationId = 'z'.repeat(length)
      const taskId = `T-attempt-${length}`
      graph.addTask(taskId)
      unwrap(await saga.claim(claimCommand(operationId, { taskId })))
      const composition = `attempt-${operationId}`
      assert.equal(composition.length, 64 + (length - 56), 'the boundary pair must be 64 and 65')
      const attempt = attemptRow(store, taskId)
      if (folded) {
        assert.notEqual(attempt.attempt_id, composition, 'an attempt id of 65 characters must fold')
        assert.match(attempt.attempt_id, FOLDED_PATTERN)
        assert.ok(attempt.attempt_id.length <= FOLDED_MAX)
        assert.ok(ID_PATTERN.test(attempt.attempt_id))
      } else {
        assert.equal(attempt.attempt_id, composition, 'an attempt id of 64 characters must keep its bytes')
      }
      for (const row of auditRows(store, taskId).filter(candidate => candidate.attempt_id !== null)) {
        assert.equal(row.attempt_id, attempt.attempt_id, `the audit row must name the attempt at operation length ${length}`)
      }
    }
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D4 — two recoveries of one operation stay distinct
// ---------------------------------------------------------------------------

test('D4: two recoveries of one operation keep two distinct audit identities', async () => {
  // The clock never moves, so the only thing that separates the two recovery
  // facts is their identity: the audit row is compared field by field
  // (`packages/evidence/src/audit.ts:130-137`), and a funnel that digested the
  // readable head instead of the full composition would make the second append
  // answer `appended: false` — one row, silently, instead of `audit-conflict`.
  assert.equal(RECOVERY_FOLD_KEY.length, 41, 'the key must keep the claim readable and the recovery over budget')
  const { store, saga } = await fixtureAt(RECOVERY_FOLD_KEY)
  try {
    // The ordinary claim is entirely readable, so the collapse this test looks for
    // cannot have happened earlier: the three claim branches share no identity.
    const claimed = auditRows(store, 'T-1')
    assert.equal(claimed.length, 3)
    assert.deepEqual(
      claimed.map(row => row.audit_id),
      ['-recorded', '-attempt', '-completed'].map(branch => `${RECOVERY_FOLD_KEY}${branch}`),
      'every claim branch must keep its bytes at this length',
    )

    const decision = { decidedBy: 'operator', reason: 'crash between projection and completion', at: 3_000 }
    for (const round of [1, 2]) {
      rewindToAttempted(store, RECOVERY_FOLD_KEY)
      const recovered = unwrap(await saga.recover({
        operationId: RECOVERY_FOLD_KEY,
        action: 'recover',
        decision,
      }))
      assert.equal(recovered.state, 'recovered', `recovery ${round} must finish the crash window`)
    }
    const recoveries = auditRows(store, 'T-1').filter(row => row.type === 'claim.recovered')
    assert.equal(recoveries.length, 2, 'each recovery is its own fact and gets its own row')
    const [first, second] = recoveries
    assert.notEqual(first.audit_id, second.audit_id, 'two recoveries must not share one identity')
    assert.notEqual(first.artifact_id, second.artifact_id, 'nor one artifact')
    assert.equal(first.occurred_at, second.occurred_at, 'the clock is frozen: identity is the only difference')
    for (const row of recoveries) {
      assert.match(row.audit_id, FOLDED_PATTERN)
      assert.ok(row.audit_id.length <= FOLDED_MAX)
      // 45 + 9 = 54: the artifact of a folded audit id is its verbatim
      // concatenation, which is exactly the bound the freeze states for it.
      assert.equal(row.artifact_id, `${row.audit_id}-artifact`)
      assert.ok(row.artifact_id.length <= FOLDED_ARTIFACT_MAX)
    }
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D5 — the precondition: an identity that cannot root evidence is refused
// ---------------------------------------------------------------------------

test('D5: an operation id the store cannot record under is refused, not thrown', async () => {
  const { store, graph, saga } = await sagaFixture()
  try {
    graph.addTask('T-1')

    // `op 1` is what a caller can build through `defineOperationMeta` and what the
    // store refuses: today it throws `EvidenceError invalid-input` from inside the
    // first transaction, after the intent has already been written.
    const spaced = await saga.claim(claimCommand('op 1'))
    assert.equal(spaced.ok, false)
    assert.equal(spaced.error.code, 'CONTRACT_MISMATCH')
    assert.equal(spaced.error.details.reason, 'operation-id-not-usable')
    assert.equal(spaced.error.details.operationId, 'op 1')

    // An empty id cannot even be built by `defineOperationMeta`, so it arrives the
    // way a decoded request does: as the object this layer is handed.
    const empty = await saga.claim({
      ...claimCommand('op-1'),
      meta: Object.freeze({ operationId: '', correlationId: 'corr-1', controllerEpoch: 3 }),
    })
    assert.equal(empty.ok, false)
    assert.equal(empty.error.code, 'CONTRACT_MISMATCH')
    assert.equal(empty.error.details.reason, 'operation-id-not-usable')
    assert.equal(empty.error.details.operationId, '')

    // Neither refusal left anything behind: the guard runs before the first write.
    assert.equal(intentCount(store), 0, 'a refused operation must leave no intent')
    assert.equal(auditIds(store).length, 0, 'and no audit row')
    assert.equal(outboxIds(store).length, 0, 'and no event')

    // The recovery half of the same precondition. A row that predates the
    // claim-side check is reproduced directly — an intent whose operation id is
    // not a usable identifier — because the funnel would fold such an id happily,
    // recording a fact under an operation name nobody can correlate.
    store.transaction(tx =>
      tx.run(
        `INSERT INTO claim_intent
           (operation_id, correlation_id, workspace_id, task_id, claimant, controller_epoch,
            base_revision, state, agent_id, lease_ms, recorded_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'op 1', 'corr-1', 'W-1', 'T-1', 'worker-1', 3, 1, 'attempted', 'Neo-1', 5_000, 1_000, 1_000,
      ),
    )
    const recovered = await saga.recover({
      operationId: 'op 1',
      action: 'recover',
      decision: { decidedBy: 'operator', at: 2_000 },
    })
    assert.equal(recovered.ok, false)
    assert.equal(recovered.error.code, 'CONTRACT_MISMATCH')
    assert.equal(recovered.error.details.reason, 'operation-id-not-usable')
    assert.equal(auditIds(store).length, 0, 'a refused recovery must write nothing')
    assert.equal(
      store.transaction(tx => tx.get('SELECT state FROM claim_intent WHERE operation_id = ?', 'op 1').state),
      'attempted',
      'and it must leave the legacy intent exactly where it found it',
    )
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D6a — the store boundary, measured on the real store
// ---------------------------------------------------------------------------

/** One audit entry the evidence layer will validate, at the identity given. */
function auditEntry(auditId) {
  return {
    schema: contracts.AUDIT_SCHEMA,
    auditId,
    type: 'claim.recorded',
    workspaceId: 'W-1',
    correlationId: 'corr-1',
    occurredAt: 1_000,
    taskId: 'T-1',
  }
}

/** One artifact request the evidence layer will validate, at the identity given. */
function artifactRequest(artifactId) {
  return {
    artifactId,
    kind: 'worker-report',
    workspaceId: 'W-1',
    correlationId: 'corr-1',
    contentType: 'application/json',
    bytes: new TextEncoder().encode('{}'),
  }
}

test('D6a: the store accepts 64 characters and refuses 65, on both tables', async () => {
  // The funnel's limit is not a restatement of a constant in another package: it
  // is this boundary, measured against the real store on both identities the
  // funnel produces.
  const clock = new adapterTesting.FakeClock(1_000)
  const store = await openSagaDatabase(clock)
  try {
    const accepted = 'a'.repeat(64)
    const refused = 'a'.repeat(65)
    const appended = store.transaction(tx => evidence.appendAuditEntry(tx, auditEntry(accepted)))
    assert.equal(appended.appended, true, '64 characters must be accepted as an audit id')
    const refusedAudit = captureThrow(() => store.transaction(tx => evidence.appendAuditEntry(tx, auditEntry(refused))))
    assert.equal(refusedAudit?.code, 'invalid-input')
    assert.equal(refusedAudit?.details.length, 65)

    const created = store.transaction(tx => evidence.putArtifact(tx, artifactRequest(accepted), clock.now()))
    assert.equal(created.created, true, '64 characters must be accepted as an artifact id')
    const refusedArtifact = captureThrow(() => store.transaction(tx => evidence.putArtifact(tx, artifactRequest(refused), clock.now())))
    assert.equal(refusedArtifact?.code, 'invalid-input')
    assert.equal(refusedArtifact?.details.length, 65)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// D6b — totality: no input length can leave the budget
// ---------------------------------------------------------------------------

test('D6b: every input of length 1..300 over three alphabets stays inside the budget', async () => {
  // 900 real claims, one per input. The alphabets are the shape-valid ones
  // (`a`, `Z`, `9`): an input the guard refuses never reaches the funnel, so
  // sweeping the refused classes here would measure the door rather than the
  // funnel — and the mutation that removes the guard would then redden this test
  // instead of D5 alone.
  const { store, graph, saga } = await sagaFixture()
  const observed = { audit: 0, artifact: 0, foldedAudit: 0, foldedArtifact: 0 }
  let index = 0
  try {
    for (const filler of ['a', 'Z', '9']) {
      for (let length = 1; length <= 300; length += 1) {
        const operationId = filler.repeat(length)
        const taskId = `T-${index}`
        index += 1
        graph.addTask(taskId)
        const claimed = await saga.claim(claimCommand(operationId, { taskId }))
        assert.equal(claimed.ok, true, `${filler} x ${length}: ${claimed.ok ? '' : `${claimed.error.code}: ${claimed.error.message}`}`)

        const compositions = ['-recorded', '-attempt', '-completed'].map(branch => `${operationId}${branch}`)
        const rows = auditRows(store, taskId)
        assert.equal(rows.length, 3, `${filler} x ${length}: every successful claim writes three facts`)
        for (const row of rows) {
          observed.audit = Math.max(observed.audit, row.audit_id.length)
          observed.artifact = Math.max(observed.artifact, row.artifact_id.length)
          // Whatever the funnel answered must be something the store took.
          assert.ok(row.audit_id.length <= MAX_ID_LENGTH, `${filler} x ${length}: audit id over the limit`)
          assert.ok(ID_PATTERN.test(row.audit_id), `${filler} x ${length}: audit id outside the shape`)
          assert.ok(row.artifact_id.length <= MAX_ID_LENGTH, `${filler} x ${length}: artifact id over the limit`)
          assert.ok(ID_PATTERN.test(row.artifact_id), `${filler} x ${length}: artifact id outside the shape`)

          const verbatim = compositions.find(composition => composition === row.audit_id)
          if (verbatim !== undefined) {
            // Inside the budget: byte for byte, no fold.
            assert.ok(verbatim.length <= MAX_ID_LENGTH)
          } else {
            // Over the budget: folded, and folded into the budget.
            observed.foldedAudit = Math.max(observed.foldedAudit, row.audit_id.length)
            assert.match(row.audit_id, FOLDED_PATTERN, `${filler} x ${length}: a folded audit id must carry a digest`)
            assert.ok(row.audit_id.length <= FOLDED_MAX, `${filler} x ${length}: folded audit id over ${FOLDED_MAX}`)
            assert.ok(
              row.audit_id.startsWith(`${operationId.slice(0, FOLDED_HEAD_LENGTH)}-`),
              `${filler} x ${length}: a folded audit id must keep the head of its composition`,
            )
          }

          // The artifact line composes from what the funnel answered, so the same
          // rule applies one level down.
          const artifactComposition = `${row.audit_id}-artifact`
          if (row.artifact_id === artifactComposition) {
            assert.ok(artifactComposition.length <= MAX_ID_LENGTH)
          } else {
            observed.foldedArtifact = Math.max(observed.foldedArtifact, row.artifact_id.length)
            assert.match(row.artifact_id, FOLDED_PATTERN)
            assert.ok(row.artifact_id.length <= FOLDED_ARTIFACT_MAX, `${filler} x ${length}: folded artifact over ${FOLDED_ARTIFACT_MAX}`)
            assert.ok(row.artifact_id.startsWith(`${artifactComposition.slice(0, FOLDED_HEAD_LENGTH)}-`))
          }
        }
      }
    }
    // The sweep must have exercised the fold, or it proves nothing about it.
    assert.ok(observed.foldedAudit > 0 && observed.foldedArtifact > 0, 'the sweep must reach the fold')
    assert.ok(observed.foldedAudit <= FOLDED_MAX, `longest folded audit id: ${observed.foldedAudit}`)
    assert.ok(observed.foldedArtifact <= FOLDED_ARTIFACT_MAX, `longest folded artifact id: ${observed.foldedArtifact}`)
    assert.ok(observed.audit <= MAX_ID_LENGTH && observed.artifact <= MAX_ID_LENGTH)
    // One identity per fact, in both tables, for all 900 claims.
    assert.deepEqual(sorted(outboxIds(store)), sorted(auditIds(store)))
  } finally {
    store.close()
  }
})
