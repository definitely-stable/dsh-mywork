/**
 * §15 resource states: the closed producer vocabulary, and the charge a refusal
 * never releases.
 *
 * §15 refuses to reduce an instance to "running or idle": the *state* decides
 * which limits an instance charges, and only the boundary that created the state
 * may declare it. These tests pin three facts about the durable half of that:
 *
 * - every one of the eight states is reachable through exactly the producer the
 *   contract declares for it — the sweep covers the whole 8×6 grid of states and
 *   producer names, so a state that changes owner, and a producer name that gains
 *   a state it does not own, both fail here;
 * - a write the store refuses leaves the durable row exactly where it was: the
 *   state is never repaired, never guessed, and never read as `idle`, whether the
 *   refusal comes from a foreign producer name, a state this build does not know,
 *   or a row a different build wrote;
 * - a refused write releases nothing: `countSchedulerOccupancy` over the
 *   projection still counts the charge the row was holding, while a real
 *   `close()` does release it — which is what makes the negative control
 *   sensitive instead of vacuous.
 */

import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  adapterTesting,
  blueprintFixture,
  contracts,
  core,
  evidence,
  execution,
  identityFixture,
  lease,
  meta,
  planner,
  repoRoot,
  roleFixture,
  storage,
} from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

/** Root every scenario below works in; never the user's home. */
const workRoot = join(repoRoot, '.tmp', 'instance-resource-state')

/** The base migration set the composition root assembles (F-18/F-29). */
const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/**
 * The eight resource states — §15's seven plus `waiting-human` (ADR-034) — and
 * the single producer the interface assigns to each.
 *
 * Transcribed from the frozen contract rather than read from the module under
 * test: a state that quietly changes owner must fail here, not agree with
 * whatever the implementation happens to say.
 */
const EXPECTED_PRODUCERS = Object.freeze({
  'model-active': 'attempt-run',
  'tool-active': 'attempt-run',
  'waiting-external': 'hold-path',
  'waiting-human': 'human-decision',
  'waiting-dependency': 'task-graph',
  'review-waiting': 'review-queue',
  idle: 'instance-lifecycle',
  sleeping: 'instance-lifecycle',
})

/** The closed producer vocabulary: the six boundaries that create a state. */
const PRODUCERS = Object.freeze([...new Set(Object.values(EXPECTED_PRODUCERS))])

/** What each state charges (§14, §15), transcribed from the architecture. */
const EXPECTED_CHARGES = Object.freeze({
  'model-active': Object.freeze({ poolSlot: true, activeAttempt: true, llmSlot: true, heavyToolSlot: false }),
  'tool-active': Object.freeze({ poolSlot: true, activeAttempt: true, llmSlot: false, heavyToolSlot: true }),
  'waiting-external': Object.freeze({ poolSlot: true, activeAttempt: true, llmSlot: false, heavyToolSlot: false }),
  // Plan 24 §7.4: an open decision keeps the task, releases the pool.
  'waiting-human': Object.freeze({ poolSlot: false, activeAttempt: true, llmSlot: false, heavyToolSlot: false }),
  'waiting-dependency': Object.freeze({ poolSlot: true, activeAttempt: true, llmSlot: false, heavyToolSlot: false }),
  'review-waiting': Object.freeze({ poolSlot: true, activeAttempt: true, llmSlot: false, heavyToolSlot: false }),
  idle: Object.freeze({ poolSlot: false, activeAttempt: false, llmSlot: false, heavyToolSlot: false }),
  sleeping: Object.freeze({ poolSlot: false, activeAttempt: false, llmSlot: false, heavyToolSlot: false }),
})

/** The policy the §15 counters are read against. */
const POLICY = contracts.DEFAULT_SCHEDULER_POLICY

/** Operation identity for these fixture calls. */
const M = meta()

/** A fresh scenario directory. */
function scenario(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Open one controller database whose binding migration was numbered by the
 * allocator, the way `createMyWorkApplication` numbers it.
 */
async function openScenario(name) {
  const dir = scenario(name)
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  const allocator = controller.createMigrationAllocator(book)
  const teamVersion = allocator.allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })
  const bindingVersion = allocator.allocate({ key: controller.INSTANCE_BINDING_ALLOCATION_KEY })
  // The rebuild that admits `waiting-human` (T07-B) is numbered after the binding.
  const waitVersion = allocator.allocate({ key: controller.RUNTIME_BINDING_WAIT_SCHEMA_NAME })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([
      baseMigrations,
      [
        controller.createTeamStateMigration(teamVersion),
        controller.createInstanceBindingMigration(bindingVersion),
        controller.createRuntimeBindingWaitMigration(waitVersion),
      ],
    ]),
  })
  return { dir, book, store, teamVersion, bindingVersion }
}

/** Run one scenario against a fresh state database and close it afterwards. */
async function withScenario(name, body) {
  const opened = await openScenario(name)
  try {
    await body(opened)
  } finally {
    opened.store.close()
    opened.book.close()
  }
}

/**
 * Declare the one workspace and the one identity every scenario here schedules.
 *
 * The rows are written the way the declaring slice will write them, because this
 * slice composes the projection and does not declare a team.
 */
function seedTeam(store) {
  store.transaction(tx => {
    tx.run(
      `INSERT INTO ${controller.TEAM_WORKSPACE_TABLE} `
        + '(workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'W-1',
      1,
      JSON.stringify(['Neo-1']),
      'H:/repo/W-1',
      'workspace-write',
      JSON.stringify({ workers: { minActive: 1, maxActive: 4 }, reviewers: { minActive: 0, maxActive: 2 } }),
      JSON.stringify({ 'backend-developer': { maxActive: 2 } }),
      null,
      null,
      JSON.stringify({ maxAttempts: 3, workspaceDailyBudget: 0 }),
      JSON.stringify([{
        scope: 'workspace-day',
        consumption: {
          tokens: { kind: 'known', value: 1_500 },
          cost: { kind: 'unknown', reason: 'the route had no published rate' },
          attempts: 2,
          reviewLoops: 0,
          plannerCalls: 1,
          steps: 7,
        },
      }]),
    )
    tx.run(
      `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
      'Neo-1',
      JSON.stringify(identityFixture()),
      JSON.stringify(roleFixture()),
      JSON.stringify(blueprintFixture()),
    )
  })
}

/**
 * The composition under test: the durable binding store, the declared team, and a
 * liveness port over the sessions this scenario says the platform runs.
 */
function compose(store, liveSessions = []) {
  const live = new Set(liveSessions)
  const clock = new adapterTesting.FakeClock(1_000)
  const bindings = controller.createInstanceBindingStore(store, { clock })
  const team = controller.createTeamStateStore(store)
  const liveness = controller.createAgentLivenessPort({
    get: id => (live.has(id) ? { id } : undefined),
    list: () => [...live].map(id => ({ id })),
  })
  const source = controller.createInstanceSchedulerSource({
    bindings: () => bindings,
    team: () => team,
    liveness: () => liveness,
  })
  return { clock, bindings, team, liveness, source, live }
}

/** Open one binding for `state`, under the producer the contract declares for it. */
function bind(bindings, sessionId, state) {
  return bindings.bind({
    sessionId,
    agentId: 'Neo-1',
    workspaceId: 'W-1',
    attemptId: 'A-1',
    resource: state,
    producer: EXPECTED_PRODUCERS[state],
    meta: M,
  })
}

/** The one observation the projection takes of this session's binding row. */
function observationOf(source, bindings, sessionId) {
  const row = bindings.bindingOf(sessionId)
  assert.ok(row !== undefined, `${sessionId} must have a binding row`)
  const observed = source.read().filter(entry => entry.instanceId === row.instanceId)
  assert.equal(observed.length, 1, `${sessionId} must be observed exactly once`)
  return observed[0]
}

/** The §15 counters the observed instances charge. */
function occupancyOf(source) {
  return core.countSchedulerOccupancy(source.read(), POLICY)
}

/** The counters one observation in `state` must charge, per the table above. */
function expectedOccupancy(state) {
  const charge = EXPECTED_CHARGES[state]
  return {
    activeAttempts: charge.activeAttempt ? 1 : 0,
    llmCalls: charge.llmSlot ? 1 : 0,
    heavyTools: charge.heavyToolSlot ? 1 : 0,
    pools: charge.poolSlot ? { workers: 1 } : {},
    roles: charge.poolSlot ? { 'backend-developer': 1 } : {},
    workspaces: charge.poolSlot ? { 'W-1': { workers: 1, reviewers: 0 } } : {},
  }
}

/**
 * Write one binding row the way a *foreign* build could have written it.
 *
 * The migration's DDL confines `resource_state` to the states this build knows,
 * so a row from a build with a different state list is only reachable with CHECK
 * enforcement off for that one insert — which is exactly the shape of the row
 * this reader must refuse instead of reading around it.
 */
function insertForeignRow(store, values, { ignoreStateCheck = false } = {}) {
  const columns = controller.INSTANCE_BINDING_FIELDS
  store.transaction(tx => {
    if (ignoreStateCheck) tx.exec('PRAGMA ignore_check_constraints = ON')
    try {
      tx.run(
        `INSERT INTO ${controller.INSTANCE_BINDING_TABLE} (${columns.join(', ')}) `
          + `VALUES (${columns.map(() => '?').join(', ')})`,
        ...columns.map(column => values[column]),
      )
    } finally {
      if (ignoreStateCheck) tx.exec('PRAGMA ignore_check_constraints = OFF')
    }
  })
}

test('the producer vocabulary covers exactly the eight resource states, each with its own producer', () => {
  const declared = controller.RESOURCE_STATE_PRODUCERS
  assert.equal(typeof declared, 'object', 'the producer dictionary is exported')
  assert.notEqual(declared, null)

  // The sweep below is only meaningful if the state list is the eight states
  // and the expected table is not empty; both are asserted before it runs.
  const states = [...contracts.RESOURCE_STATES]
  assert.equal(states.length, 8, `expected the eight resource states, received ${states.length}`)
  assert.equal(new Set(states).size, 8, 'no state is listed twice')
  assert.deepEqual([...states].sort(), Object.keys(EXPECTED_PRODUCERS).sort())
  assert.equal(Object.keys(EXPECTED_PRODUCERS).length, 8)
  assert.equal(PRODUCERS.length, 6, 'the vocabulary is the six declared boundaries')

  assert.deepEqual(
    Object.keys(declared).sort(),
    Object.keys(EXPECTED_PRODUCERS).sort(),
    'every state has a declared producer and no state is missing one',
  )
  for (const [state, producer] of Object.entries(EXPECTED_PRODUCERS)) {
    assert.equal(declared[state], producer, `${state} is created by ${producer} and by nobody else`)
  }
  assert.deepEqual(
    [...new Set(Object.values(declared))].sort(),
    [...PRODUCERS].sort(),
    'no producer outside the declared vocabulary is reachable through the dictionary',
  )

  // The §15 charge table is the architecture's, so the expectations the counters
  // are compared against below are the frozen ones.
  for (const [state, charge] of Object.entries(EXPECTED_CHARGES)) {
    assert.deepEqual({ ...contracts.RESOURCE_STATE_CHARGES[state] }, charge, `${state} charges per §15`)
  }
})

test('every state is reachable through its declared producer, by bind and by transition', async () => {
  await withScenario('reachable', ({ store }) => {
    seedTeam(store)
    const sessions = Object.keys(EXPECTED_PRODUCERS).map(state => `S-bind-${state}`)
    const app = compose(store, sessions)

    let bound = 0
    for (const [state, producer] of Object.entries(EXPECTED_PRODUCERS)) {
      const sessionId = `S-bind-${state}`
      const result = bind(app.bindings, sessionId, state)
      assert.equal(result.ok, true, `bind(${state}) must be accepted`)
      assert.equal(result.value.resource, state)
      assert.equal(result.value.producer, producer)

      const row = app.bindings.bindingOf(sessionId)
      assert.equal(row.resource, state, 'the state is read back from the durable row')
      assert.equal(row.producer, producer, 'and so is the boundary that declared it')
      assert.equal(row.sessionId, sessionId)

      // The row reaches the scheduler projection as the same observation, so the
      // state a caller declared is the state a tick charges for.
      assert.deepEqual(observationOf(app.source, app.bindings, sessionId), {
        instanceId: row.instanceId,
        agentId: 'Neo-1',
        pool: 'workers',
        roleId: 'backend-developer',
        workspaceId: 'W-1',
        resource: state,
      })
      bound += 1
    }
    assert.equal(bound, 8, 'all eight states were reached through `bind`')

    // The same eight states, reached in place on one open binding: a transition
    // is a second boundary that must be gated by the same dictionary.
    const walker = 'S-walk'
    app.live.add(walker)
    assert.equal(bind(app.bindings, walker, 'sleeping').ok, true, 'the walker starts asleep')

    let walked = 0
    for (const [state, producer] of Object.entries(EXPECTED_PRODUCERS)) {
      const result = app.bindings.transition({ sessionId: walker, resource: state, producer, meta: M })
      assert.equal(result.ok, true, `transition(${state}) must be accepted`)
      assert.equal(result.value.resource, state)
      assert.equal(app.bindings.bindingOf(walker).resource, state, 'the transition was written, not cached')
      assert.equal(observationOf(app.source, app.bindings, walker).resource, state)
      walked += 1
    }
    assert.equal(walked, 8, 'all eight states were reached through `transition`')
  })
})

test('each state charges exactly what §15 says, on its own observation', async () => {
  await withScenario('charges', ({ store }) => {
    seedTeam(store)
    const sessions = Object.keys(EXPECTED_PRODUCERS).map(state => `S-charge-${state}`)
    const app = compose(store, sessions)
    for (const [state] of Object.entries(EXPECTED_PRODUCERS)) {
      assert.equal(bind(app.bindings, `S-charge-${state}`, state).ok, true, `bind(${state})`)
    }

    let checked = 0
    for (const [state] of Object.entries(EXPECTED_PRODUCERS)) {
      const observed = observationOf(app.source, app.bindings, `S-charge-${state}`)
      const occupancy = core.countSchedulerOccupancy([observed], POLICY)
      assert.deepEqual(occupancy, expectedOccupancy(state), `${state} must charge exactly its §15 counters`)
      checked += 1
    }
    assert.equal(checked, 8, 'every state was charged and compared')

    // With all eight alive at once the counters are the sum of the table, which is
    // the reading a tick actually takes: two states hold nothing, five hold a
    // slot, and `waiting-human` holds its attempt without a slot.
    assert.deepEqual(occupancyOf(app.source), {
      activeAttempts: 6,
      llmCalls: 1,
      heavyTools: 1,
      pools: { workers: 5 },
      roles: { 'backend-developer': 5 },
      workspaces: { 'W-1': { workers: 5, reviewers: 0 } },
    })
  })
})

test('a producer that does not own the state is refused, and nothing it named moves', async () => {
  await withScenario('foreign-producer', ({ store }) => {
    seedTeam(store)
    const sessions = Object.keys(EXPECTED_PRODUCERS).map(state => `S-grid-${state}`)
    const app = compose(store, sessions)
    for (const [state] of Object.entries(EXPECTED_PRODUCERS)) {
      assert.equal(bind(app.bindings, `S-grid-${state}`, state).ok, true, `bind(${state})`)
    }

    const charged = occupancyOf(app.source)
    assert.deepEqual(charged, {
      activeAttempts: 6,
      llmCalls: 1,
      heavyTools: 1,
      pools: { workers: 5 },
      roles: { 'backend-developer': 5 },
      workspaces: { 'W-1': { workers: 5, reviewers: 0 } },
    }, 'the grid starts from eight open rows, five of them holding a slot')

    let refused = 0
    for (const [state, owner] of Object.entries(EXPECTED_PRODUCERS)) {
      const sessionId = `S-grid-${state}`
      for (const producer of PRODUCERS) {
        if (producer === owner) continue

        // `bind`: a foreign producer name is a programming error, and the row must
        // not appear — not even a closed or partially written one.
        const foreignSession = `S-foreign-bind-${state}-${producer}`
        const rowsBefore = app.bindings.allBindings().length
        assert.throws(
          () => app.bindings.bind({
            sessionId: foreignSession,
            agentId: 'Neo-1',
            workspaceId: 'W-1',
            attemptId: 'A-1',
            resource: state,
            producer,
            meta: M,
          }),
          error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
          `bind(${state} as ${producer}) must be refused`,
        )
        assert.equal(app.bindings.allBindings().length, rowsBefore, 'a refused bind wrote no row')
        assert.equal(app.bindings.bindingOf(foreignSession), undefined)

        // `transition`: the row keeps the state and the producer it had.
        assert.throws(
          () => app.bindings.transition({ sessionId, resource: state, producer, meta: M }),
          error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
          `transition(${state} as ${producer}) must be refused`,
        )
        const row = app.bindings.bindingOf(sessionId)
        assert.equal(row.resource, state, `${sessionId} keeps its own state`)
        assert.equal(row.producer, owner, `${sessionId} keeps the producer that declared it`)
        refused += 1
      }
    }
    assert.equal(refused, 40, 'eight states × the five producers that do not own them')

    // No refusal freed capacity or took any: the projection still charges exactly
    // what it charged before the grid ran.
    assert.deepEqual(occupancyOf(app.source), charged, '40 refusals changed no §15 counter')
  })
})

test('a refusal releases nothing: the row keeps its state and the §15 charge stays taken', async () => {
  await withScenario('charge-held', ({ store }) => {
    seedTeam(store)
    const held = 'S-held'
    const app = compose(store, [held])
    assert.equal(bind(app.bindings, held, 'model-active').ok, true)

    const charged = occupancyOf(app.source)
    assert.deepEqual(charged, {
      activeAttempts: 1,
      llmCalls: 1,
      heavyTools: 0,
      pools: { workers: 1 },
      roles: { 'backend-developer': 1 },
      workspaces: { 'W-1': { workers: 1, reviewers: 0 } },
    }, 'a model-active instance holds one slot, one attempt, and one LLM call')

    // A foreign producer name, a state this build does not know, and a foreign
    // bind: none of the three may release the slot the open row is holding.
    assert.throws(
      () => app.bindings.transition({ sessionId: held, resource: 'model-active', producer: 'review-queue', meta: M }),
      error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
    )
    assert.deepEqual(occupancyOf(app.source), charged, 'a refused producer changed nothing')

    assert.throws(
      () => app.bindings.transition({ sessionId: held, resource: 'running', producer: 'hold-path', meta: M }),
      error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
    )
    assert.deepEqual(occupancyOf(app.source), charged, 'a refused state changed nothing')

    assert.throws(
      () => app.bindings.bind({
        sessionId: 'S-held-second',
        agentId: 'Neo-1',
        workspaceId: 'W-1',
        resource: 'model-active',
        producer: 'review-queue',
        meta: M,
      }),
      error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
    )
    assert.deepEqual(occupancyOf(app.source), charged, 'a refused bind changed nothing')

    assert.equal(app.bindings.bindingOf(held).resource, 'model-active', 'and the row still holds its state')
    assert.equal(app.bindings.openBindings().length, 1)

    // The positive control: a real `close()` *does* release the charge, so the
    // counts above are read from a counter that can move.
    const closed = app.bindings.close({ sessionId: held, meta: M })
    assert.equal(closed.ok, true)
    assert.equal(closed.value, true)
    assert.deepEqual(occupancyOf(app.source), {
      activeAttempts: 0,
      llmCalls: 0,
      heavyTools: 0,
      pools: {},
      roles: {},
      workspaces: {},
    }, 'closing the row released the charge the refusals could not')
  })
})

test('a state this build does not know is refused, and a row holding one is never read as idle', async () => {
  await withScenario('unknown-state', ({ store }) => {
    seedTeam(store)
    const held = 'S-held'
    const app = compose(store, [held])
    assert.equal(bind(app.bindings, held, 'model-active').ok, true)

    // Writing an unknown state is a programming error under *every* declared
    // producer name: nothing about the vocabulary makes `running` a state.
    let refused = 0
    for (const producer of PRODUCERS) {
      assert.throws(
        () => app.bindings.bind({
          sessionId: `S-unknown-${producer}`,
          agentId: 'Neo-1',
          workspaceId: 'W-1',
          resource: 'running',
          producer,
          meta: M,
        }),
        error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
        `bind("running" as ${producer}) must be refused`,
      )
      assert.throws(
        () => app.bindings.transition({ sessionId: held, resource: 'running', producer, meta: M }),
        error => controller.isControllerRuntimeError(error) && error.code === 'invalid-input',
        `transition("running" as ${producer}) must be refused`,
      )
      refused += 2
    }
    assert.equal(refused, 12, 'six producer names × two write paths')

    const row = app.bindings.bindingOf(held)
    assert.equal(row.resource, 'model-active', 'the refused writes left the row alone')
    assert.deepEqual(
      app.bindings.allBindings().map(entry => entry.resource),
      ['model-active'],
      'no `idle` instance was invented by the refusals',
    )

    // A state that reached the policy anyway fails the tick closed: the §15 charge
    // table has no entry to read, so nothing is charged and nothing is `idle`.
    const heldObservation = observationOf(app.source, app.bindings, held)
    assert.throws(
      () => core.countSchedulerOccupancy([{ ...heldObservation, resource: 'running' }], POLICY),
      TypeError,
      'the §15 counters refuse a state the charge table does not define',
    )

    // The durable half: a row written by a build whose state list differs. The
    // table's CHECK confines the column, so the row is written with the check
    // disabled for that one insert — a row this build must refuse to read.
    insertForeignRow(store, {
      session_id: 'S-alien-state',
      instance_id: `${controller.INSTANCE_ID_PREFIX}alien-state`,
      agent_id: 'Neo-1',
      workspace_id: 'W-1',
      attempt_id: null,
      resource_state: 'paused',
      resource_producer: 'attempt-run',
      opened_at: 2_000,
      closed_at: null,
    }, { ignoreStateCheck: true })
    insertForeignRow(store, {
      session_id: 'S-alien-producer',
      instance_id: `${controller.INSTANCE_ID_PREFIX}alien-producer`,
      agent_id: 'Neo-1',
      workspace_id: 'W-1',
      attempt_id: null,
      resource_state: 'model-active',
      resource_producer: 'nobody-knows',
      opened_at: 2_000,
      closed_at: null,
    })

    for (const sessionId of ['S-alien-state', 'S-alien-producer']) {
      let observed
      let refusal
      try {
        observed = app.bindings.bindingOf(sessionId)
      } catch (error) {
        refusal = error
      }
      assert.equal(
        observed,
        undefined,
        `${sessionId} must not be read at all (read ${JSON.stringify(observed ?? null)})`,
      )
      assert.ok(refusal !== undefined, `${sessionId} must be refused`)
      assert.ok(controller.isControllerRuntimeError(refusal), `${sessionId} must be refused with a typed error`)
      assert.equal(refusal.code, 'instance-unbound', `${sessionId} is a durable row that cannot be resolved`)
      assert.equal(refusal.details.source, 'instances')
      assert.equal(refusal.details.table, controller.INSTANCE_BINDING_TABLE)
      assert.equal(refusal.details.sessionId, sessionId)
      assert.equal(typeof refusal.details.field, 'string', 'the refusal names the column it could not read')
      assert.ok(refusal.details.field.length > 0)
    }

    // An unreadable row is never skipped: the whole snapshot refuses, so no tick
    // can run on a partial reading that quietly dropped it.
    for (const [label, read] of [
      ['openBindings', () => app.bindings.openBindings()],
      ['allBindings', () => app.bindings.allBindings()],
      ['the instances source', () => app.source.read()],
    ]) {
      assert.throws(
        read,
        error => controller.isControllerRuntimeError(error) && error.code === 'instance-unbound',
        `${label} must refuse a snapshot holding an unreadable row`,
      )
    }
  })
})
