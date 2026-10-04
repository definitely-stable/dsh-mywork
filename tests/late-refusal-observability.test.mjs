/**
 * Late-refusal observability (E-49, §50): a stale-fence refusal is counted and
 * never journalled.
 *
 * The property under test is not "the counter goes up" — it is that the two
 * halves hold *together*: an unauthorized caller (a late result of a superseded
 * attempt) becomes visible in `ClaimSaga.refusals()`, and the append-only
 * `audit_events` table is left exactly as it was. The refusal is answered before
 * any `record(...)` runs, so the count is a metric and not a second journal —
 * which is why the positive control matters: the same `SELECT count(*)` that
 * stays flat across the refusals does grow by one row when an authorized
 * `settle` runs, so a flat count cannot be an artefact of a query that sees
 * nothing at all.
 *
 * Time comes from `FakeClock`; databases live in fresh temporary directories; the
 * live `$DSH_HOME` state, the board, and the DSH profile are never touched. The
 * task graph is a local fake, so the suite needs neither `bd` nor a model.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { adapterTesting, core, evidence, execution, lease, storage } from './lib/fixtures.mjs'

/** Temporary directories created by this suite, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-late-'

/** Clock reading the fixture starts at; the saga is composed at this instant. */
const START = 1_000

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

/** Operation identity for one call. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', controllerEpoch: 3, ...overrides })
}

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
 * A deterministic `TaskGraphPort` for the claim path.
 *
 * Only the four calls the claim path makes are implemented — `capabilities`,
 * `get`, `claim`, `transition` — plus the read-only surface a port declares, so
 * the fake cannot quietly stand in for a backend the saga never talks to.
 */
function fakeGraph() {
  const tasks = new Map()
  const calls = []
  return {
    tasks,
    calls,
    addTask(id, state = 'ready') {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision: 1, dependsOn: [] })
      return this
    },
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        calls.push(`get:${id}`)
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => [...tasks.values()].filter(task => task.state === 'ready').map(task => ({ id: task.id, state: task.state })),
      blocked: async () => [],
      claim: async command => {
        calls.push(`claim:${command.id}:${command.claimant}`)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        // `bd update --claim` is idempotent for the same actor and refuses a
        // different one, which is exactly the semantics the saga depends on.
        if (task.assignee !== undefined && task.assignee !== command.claimant) {
          return Object.freeze({ won: false, holder: task.assignee })
        }
        task.assignee = command.claimant
        return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
      },
      transition: async command => {
        calls.push(`transition:${command.id}->${command.to}`)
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

/** A saga over a fresh store and a fresh fake graph. */
async function sagaFixture() {
  const clock = new adapterTesting.FakeClock(START)
  const store = await openSagaDatabase(clock)
  const graph = fakeGraph()
  graph.addTask('T-1')
  const saga = execution.createClaimSaga({ store, graph: graph.port, clock })
  return { clock, store, graph, saga }
}

/** A claim command for the fixture. */
function claimCommand(overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: 'W-1',
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    meta: meta(),
    ...overrides,
  }
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/**
 * A settlement that carries the superseded attempt's own fence.
 *
 * `expectedRevision` is deliberately the attempt's live revision: the fence is
 * compared against the **task's** current token before the revision is looked at,
 * so the refusal under test is the late-fence one and not a stale revision.
 */
function lateSettlement(attempt, operationId) {
  return {
    authority: {
      attemptId: attempt.attemptId,
      expectedRevision: 1,
      controllerEpoch: 3,
      expectedFence: attempt.fence,
      at: 4_000,
    },
    to: 'completed',
    meta: meta({ operationId }),
  }
}

/**
 * Claim the task, then hand it to a second worker so the first attempt's fence is
 * no longer the task's current token — the late-result situation §17 exists for.
 *
 * Operationally the first worker stopped holding the task (the graph released it
 * back to `ready`) and only then did a second saga win the claim; modelling it
 * the other way round would be the race the graph's own compare-and-set refuses.
 */
async function supersededAttempts({ clock, graph, saga }) {
  const first = unwrap(await saga.claim(claimCommand()))
  const task = graph.tasks.get('T-1')
  task.state = 'ready'
  task.assignee = undefined
  clock.advance(3_000)
  const second = unwrap(await saga.claim(claimCommand({
    claimant: 'worker-2',
    meta: meta({ operationId: 'op-2' }),
    expectedRevision: task.revision,
  })))
  return { first, second }
}

/** The exact number of rows in the append-only journal, read straight from SQL. */
function auditCount(store) {
  return store.transaction(tx => Number(tx.get('SELECT count(*) AS n FROM audit_events').n))
}

/** Every table a refusal could plausibly reach, counted straight from SQL. */
function writeCounts(store) {
  return store.transaction(tx => ({
    audit: Number(tx.get('SELECT count(*) AS n FROM audit_events').n),
    artifacts: Number(tx.get('SELECT count(*) AS n FROM artifacts').n),
    outbox: Number(tx.get('SELECT count(*) AS n FROM outbox').n),
  }))
}

/** The attempt row as the database holds it, so "nothing moved" is checkable. */
function attemptRow(store, attemptId) {
  return store.transaction(tx => {
    // Spread into a plain object: a SQLite row carries a null prototype, and
    // `deepStrictEqual` against a literal would fail on the prototype alone.
    const row = tx.get('SELECT state, revision, settled_at FROM attempt WHERE attempt_id = ?', attemptId)
    return row === undefined ? undefined : { ...row }
  })
}

// ---------------------------------------------------------------------------
// A. A late result is refused and counted (acceptance 13, first half)
// ---------------------------------------------------------------------------

test('a late result is refused with STALE_FENCE and grows the counter', async () => {
  const { clock, store, graph, saga } = await sagaFixture()
  try {
    // The counter starts at zero on the saga's own clock reading: the number is
    // read before anything is refused, so "it grew" cannot be satisfied by a
    // counter that was never zero.
    assert.deepEqual(saga.refusals(), { staleFence: 0, since: START })

    const { first, second } = await supersededAttempts({ clock, graph, saga })
    assert.equal(first.fence, 1)
    assert.equal(second.fence, 2, 'every new attempt on a task gets a higher fence')
    assert.deepEqual(
      saga.refusals(),
      { staleFence: 0, since: START },
      'an authorized claim is not a refusal, and composing the saga is not a refusal either',
    )

    // A1 comes back late, still holding fence 1, while the task's token is 2.
    const late = await saga.settle(lateSettlement(first, 'op-1-late'))
    assert.equal(late.ok, false)
    assert.equal(late.error.code, 'STALE_FENCE', 'a late result of a superseded attempt must be rejected')
    assert.equal(late.error.details.actual, 2, 'the refusal names the fence the task actually holds')
    assert.equal(late.error.details.expected, 1)
    assert.equal(saga.refusals().staleFence, 1, 'the late refusal is counted exactly once')
    assert.equal(saga.refusals().since, START, 'the window start does not move with the counter')

    // And the refusal changed nothing: the second attempt still holds the task.
    assert.equal(saga.attemptOf('T-1').id, second.attemptId)
    assert.equal(saga.attemptOf('T-1').state, 'leased')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// B. The journal is untouched, with a positive control (acceptance 13, second half)
// ---------------------------------------------------------------------------

test('late refusals leave audit_events untouched while an authorized settle adds one row', async () => {
  const { clock, store, graph, saga } = await sagaFixture()
  try {
    const { first, second } = await supersededAttempts({ clock, graph, saga })

    // Two authorized claims, three audit rows each: the number is asserted, not
    // merely read, so a change in what a claim journals cannot hide behind a
    // "before/after are equal" comparison.
    const before = auditCount(store)
    assert.equal(before, 6, 'two authorized claims write three audit rows each')
    const countsBefore = writeCounts(store)
    assert.deepEqual(
      countsBefore,
      { audit: 6, artifacts: 6, outbox: 6 },
      'each recorded fact is one audit row, one artifact and one outbox event',
    )
    // The supersession already settled the first attempt — at the clock reading of
    // the second claim — and that is the row a late refusal must leave alone.
    const supersededBefore = attemptRow(store, first.attemptId)
    assert.deepEqual(supersededBefore, { state: 'stale', revision: 2, settled_at: 4_000 })

    const refusals = 50
    for (let index = 0; index < refusals; index += 1) {
      const refused = await saga.settle(lateSettlement(first, `op-1-late-${index}`))
      assert.equal(refused.ok, false)
      assert.equal(refused.error.code, 'STALE_FENCE')
    }
    assert.equal(saga.refusals().staleFence, refusals)

    const after = auditCount(store)
    assert.equal(after, before, 'a late refusal must not append to the append-only journal')
    assert.deepEqual(
      writeCounts(store),
      countsBefore,
      'a refusal writes nothing at all — no audit row, no artifact, no outbox event',
    )
    assert.deepEqual(
      attemptRow(store, first.attemptId),
      supersededBefore,
      'the superseded attempt is exactly as the supersession left it',
    )

    // Positive control: the very same SQL, through an authorized settlement, does
    // grow — so a flat count above is evidence of a missing write, not of a blind
    // query.
    const settled = unwrap(await saga.settle({
      authority: {
        attemptId: second.attemptId,
        expectedRevision: 1,
        controllerEpoch: 3,
        expectedFence: second.fence,
        at: 4_000,
      },
      to: 'completed',
      meta: meta({ operationId: 'op-2-settle' }),
    }))
    assert.equal(settled.state, 'completed')
    assert.equal(auditCount(store), before + 1, 'an authorized settle adds exactly one audit row')
    assert.equal(saga.refusals().staleFence, refusals, 'an authorized settle is not a late refusal')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// C. Volume: 1000 refusals are a counter, not a journal (acceptance 13, §50)
// ---------------------------------------------------------------------------

test('1000 late refusals give a counter of exactly 1000 and not one audit row', async () => {
  const { clock, store, graph, saga } = await sagaFixture()
  try {
    const { first, second } = await supersededAttempts({ clock, graph, saga })
    const before = auditCount(store)
    const countsBefore = writeCounts(store)
    assert.equal(saga.refusals().staleFence, 0, 'the counter is read at zero before the series')

    const attempts = 1_000
    let refused = 0
    for (let index = 0; index < attempts; index += 1) {
      const result = await saga.settle(lateSettlement(first, `op-1-late-${index}`))
      // Count only the refusal the counter exists for: `STALE_FENCE` raised by the
      // task-fence comparison, which the details name. A refusal from anywhere else
      // would be a different code or a different pair of numbers, and the count
      // below would come up short instead of passing quietly.
      if (!result.ok && result.error.code === 'STALE_FENCE'
        && result.error.details.expected === first.fence && result.error.details.actual === second.fence) {
        refused += 1
      }
    }
    assert.equal(refused, attempts, 'every call in the series must be refused by the task-fence check')

    // Exactly 1000 — not "more than zero": the counter is the number of refusals,
    // and a metric that under- or over-counts is not a metric.
    assert.equal(saga.refusals().staleFence, attempts)
    assert.equal(saga.refusals().since, START)

    const after = auditCount(store)
    assert.equal(after, before, '1000 refusals must not add 1000 rows — or any row')
    assert.equal(after - before, 0, 'the journal grew by exactly zero rows across the series')
    assert.deepEqual(writeCounts(store), countsBefore, 'the whole write surface is untouched')
  } finally {
    store.close()
  }
})
