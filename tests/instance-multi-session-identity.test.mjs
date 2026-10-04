/**
 * One durable identity, two live sessions, two instances.
 *
 * A `team_agent` row is a *declared* identity: a long-lived thing that can be
 * mounted more than once. The binding table is the runtime side — one row per
 * live session — so one identity may legitimately hold two instances at the same
 * moment, and each of them charges its own §15 capacity. What this suite pins:
 *
 * - two live sessions of one identity are two observations with two distinct
 *   instance handles, and both are charged by `countSchedulerOccupancy`, so the
 *   counters grow with the second session instead of being shared by it;
 * - `pool` and `roleId` of both observations come from the resolved blueprint and
 *   the declared identity, not from a default and not from the blueprint preset;
 * - binding sessions does not rewrite the declared identity: no session handle and
 *   no revision change lands in `team_agent` (§5 criterion 9, the regression
 *   against the `sessionRefs` variant of this design);
 * - one session ending and its row closing leaves the sibling instance observed
 *   and charged exactly as it was, and `read()` never closes a row itself.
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
const workRoot = join(repoRoot, '.tmp', 'instance-multi-session-identity')

/** The base migration set the composition root assembles (F-18/F-29). */
const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** The policy a deployment that states nothing runs with. */
const policy = contracts.DEFAULT_SCHEDULER_POLICY

/** A fresh scenario directory. */
function scenario(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Open one state database whose team-state and instance-binding migrations were
 * numbered by the allocator, the way `createMyWorkApplication` numbers them.
 */
async function openState(name) {
  const dir = scenario(name)
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  const allocator = controller.createMigrationAllocator(book)
  const teamState = allocator.allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })
  const binding = allocator.allocate({ key: controller.INSTANCE_BINDING_ALLOCATION_KEY })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([baseMigrations, [
      controller.createTeamStateMigration(teamState),
      controller.createInstanceBindingMigration(binding),
    ]]),
  })
  return { store, book, clock: new adapterTesting.FakeClock(1_000) }
}

/** Run one scenario against a fresh state database and close it afterwards. */
async function withState(name, body) {
  const opened = await openState(name)
  try {
    await body(opened)
  } finally {
    opened.store.close()
    opened.book.close()
  }
}

/** One workspace declaration, as the declaring slice will store it. */
function workspaceRow(overrides = {}) {
  return {
    workspaceId: 'W-1',
    enabled: 1,
    agentIds: null,
    root: 'H:\\Repo\\DSH-MyWork',
    harnessPolicy: 'workspace-write',
    pools: { workers: { minActive: 1, maxActive: 4 }, reviewers: { minActive: 0, maxActive: 2 } },
    roles: { 'backend-developer': { maxActive: 2 }, 'code-reviewer': { maxActive: 1 } },
    limits: null,
    scheduling: null,
    budget: { maxAttempts: 3, workspaceDailyBudget: 0 },
    ledgers: [{ scope: 'workspace-day', consumption: {
      tokens: { kind: 'known', value: 1_500 },
      cost: { kind: 'unknown', reason: 'the route had no published rate' },
      attempts: 2,
      reviewLoops: 0,
      plannerCalls: 1,
      steps: 7,
    } }],
    ...overrides,
  }
}

/** Insert one workspace declaration through the store's own write transaction. */
function declareWorkspace(store, row) {
  store.transaction(tx => tx.run(
    `INSERT INTO ${controller.TEAM_WORKSPACE_TABLE} `
      + '(workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    row.workspaceId,
    row.enabled,
    row.agentIds === null ? null : JSON.stringify(row.agentIds),
    row.root,
    row.harnessPolicy,
    JSON.stringify(row.pools),
    JSON.stringify(row.roles),
    row.limits === null ? null : JSON.stringify(row.limits),
    row.scheduling === null ? null : JSON.stringify(row.scheduling),
    JSON.stringify(row.budget),
    JSON.stringify(row.ledgers),
  ))
}

/**
 * One declared identity whose identity, role, and blueprint all name one role.
 *
 * The blueprint preset is deliberately a different string from the role id: an
 * observation that substituted `agentPreset` for `RoleId` (which the owner
 * forbade) would be visible in the assertions below.
 */
function declaredAgent({
  agentId = 'Neo-1',
  roleId = 'code-reviewer',
  pool = 'reviewers',
  preset = 'code',
} = {}) {
  const blueprintId = `${roleId}-blueprint`
  return {
    agentId,
    identity: identityFixture({ id: agentId, roleId, blueprintId, blueprintRevision: 17 }),
    role: roleFixture({ id: roleId }),
    blueprint: blueprintFixture({ id: blueprintId, roleId, revision: 17, pool, preset }),
  }
}

/** Insert one identity declaration, with the role and blueprint it resolved. */
function declareAgent(store, declaration) {
  store.transaction(tx => tx.run(
    `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
    declaration.agentId,
    JSON.stringify(declaration.identity),
    JSON.stringify(declaration.role),
    JSON.stringify(declaration.blueprint),
  ))
}

/**
 * A live-agent registry double over one mutable id list.
 *
 * The list is read on every call, so a scenario can make a session end exactly
 * the way the platform would.
 */
function registry(live) {
  return {
    get: id => (live.includes(id) ? { id } : undefined),
    list: () => live.map(id => ({ id })),
  }
}

/** The liveness port the composition root builds over a platform registry. */
function livenessOf(live) {
  return controller.createAgentLivenessPort(registry(live))
}

/**
 * Bind one session through the durable store the source reads.
 *
 * The seed is asserted rather than assumed: a rejected seed would make the
 * assertions below test nothing at all.
 */
function bind(bindings, row) {
  const result = bindings.bind({
    sessionId: row.sessionId,
    agentId: row.agentId,
    workspaceId: row.workspaceId,
    resource: row.resource,
    producer: row.producer,
    ...(row.attemptId === undefined ? {} : { attemptId: row.attemptId }),
    meta: meta({ operationId: `op-bind-${row.sessionId}` }),
  })
  assert.equal(result.ok, true, `the binding store refused ${row.sessionId}: ${result.ok ? '' : result.error.message}`)
  return result.value
}

/** The instances source over the store, the team state, and the registry. */
function sourceOver(bindings, team, liveness) {
  return controller.createInstanceSchedulerSource({
    bindings: () => bindings,
    team: () => team,
    liveness: () => liveness,
  })
}

test('two live sessions of one identity are two instances, and both of them charge capacity', async () => {
  await withState('two-sessions', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    // A non-default pool and role on purpose: an observation that defaulted to
    // the worker pool or to the first row's role would be visible.
    declareAgent(store, declaredAgent({ agentId: 'Neo-1', roleId: 'code-reviewer', pool: 'reviewers' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      attemptId: 'A-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    bind(bindings, {
      sessionId: 'S-2',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'waiting-dependency',
      producer: 'task-graph',
    })

    // Two durable rows for one identity: `instance_id` is per session, so the
    // second session of the same identity is not a conflict but a second row.
    const rows = bindings.openBindings()
    assert.deepEqual(rows.map(row => row.sessionId), ['S-1', 'S-2'])
    assert.deepEqual(rows.map(row => row.agentId), ['Neo-1', 'Neo-1'], 'both rows are the same declared identity')
    assert.deepEqual(rows.map(row => row.instanceId), [controller.instanceIdOf('S-1'), controller.instanceIdOf('S-2')])
    assert.equal(new Set(rows.map(row => row.instanceId)).size, 2, 'one session is one instance')

    const source = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-1', 'S-2']))
    const observed = source.read()

    assert.equal(observed.length, 2, 'two sessions of one identity are two instances')
    assert.deepEqual(
      observed.map(entry => entry.instanceId),
      [controller.instanceIdOf('S-1'), controller.instanceIdOf('S-2')],
    )
    assert.equal(new Set(observed.map(entry => entry.instanceId)).size, 2, 'the two instances are distinguishable')
    assert.deepEqual(observed.map(entry => entry.agentId), ['Neo-1', 'Neo-1'], 'and both run as the one identity')
    assert.deepEqual(observed.map(entry => entry.pool), ['reviewers', 'reviewers'], 'the resolved blueprint pool')
    assert.deepEqual(observed.map(entry => entry.roleId), ['code-reviewer', 'code-reviewer'], 'the declared identity role')
    for (const observation of observed) {
      assert.equal(Object.hasOwn(observation, 'sessionId'), false, 'a session handle is not part of an observation')
      assert.equal(observation.workspaceId, 'W-1')
    }

    const both = core.countSchedulerOccupancy(observed, policy)
    assert.equal(both.activeAttempts, 2, 'both instances charge a §15 active attempt')
    assert.equal(both.llmCalls, 1, 'only the instance with a model call in flight charges an LLM slot')
    assert.equal(both.heavyTools, 0)
    assert.equal(both.pools.reviewers, 2, 'both hold a slot of the resolved pool')
    assert.equal(both.roles['code-reviewer'], 2, 'and both are counted under the role they resolved')
    assert.deepEqual(both.workspaces['W-1'], { workers: 0, reviewers: 2 }, 'the resolved pool names the reviewer counter')

    // The counters are the reason the second observation matters: one session
    // alone would leave half of them at one.
    const single = core.countSchedulerOccupancy([observed[0]], policy)
    assert.equal(single.activeAttempts, 1)
    assert.equal(single.pools.reviewers, 1)
    assert.equal(both.activeAttempts, single.activeAttempts + 1, 'the second session really adds capacity')

    const again = source.read()
    assert.deepEqual(
      again.map(entry => entry.instanceId),
      observed.map(entry => entry.instanceId),
      'the instance of a session is stable across reads',
    )
    assert.notEqual(again[0], observed[0], 'each read hands out its own snapshot')
  })
})

test('binding a session does not rewrite the durable identity it runs as (criterion 9)', async () => {
  await withState('identity-untouched', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const team = controller.createTeamStateStore(store)
    const before = team.agents()
    assert.equal(before.length, 1)
    assert.equal(before[0].identity.revision, 3, 'the declared revision before any session is bound')
    assert.deepEqual(before[0].identity.sessionRefs, [], 'the identity declares no session yet')

    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    bind(bindings, {
      sessionId: 'S-2',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })

    const after = team.agents()
    assert.deepEqual(after, before, 'a runtime session belongs to the binding table, not to the declared identity')
    assert.equal(after[0].identity.revision, 3, 'no revision bump from binding a session')
    assert.deepEqual(after[0].identity.sessionRefs, [], 'and no session handle was recorded on the identity')
    assert.equal(bindings.openBindings().length, 2, 'both sessions live in the runtime table')
  })
})

test('the session that ended stops being observed and charged, and its sibling is untouched', async () => {
  await withState('one-session-ends', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    bind(bindings, {
      sessionId: 'S-2',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'waiting-dependency',
      producer: 'task-graph',
    })

    const live = ['S-1', 'S-2']
    const source = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(live))
    assert.equal(source.read().length, 2, 'both bound sessions observe first')
    assert.equal(core.countSchedulerOccupancy(source.read(), policy).activeAttempts, 2)
    const siblingBefore = bindings.bindingOf('S-2')

    // The first session ends. Its row is now stale, and the read says so without
    // touching it: a read never closes rows.
    live.splice(live.indexOf('S-1'), 1)
    assert.deepEqual(
      source.read().map(entry => entry.instanceId),
      [controller.instanceIdOf('S-2')],
      'the ended session is no longer an instance',
    )
    assert.deepEqual(source.diagnostics(), { live: 1, stale: ['S-1'], unboundLiveSessions: 0 })
    assert.equal(bindings.bindingOf('S-1').closedAt, undefined, 'read() observed the stale row and left it open')
    assert.equal(bindings.openBindings().length, 2, 'closing rows is the reconcile pass\'s work, not a read\'s')

    // The explicit pass the safety reconcile will run: it closes the row of the
    // session that is gone, and nothing else.
    const closed = bindings.close({ sessionId: 'S-1', meta: meta({ operationId: 'op-close-S-1' }) })
    assert.equal(closed.ok, true, 'closing an open row is accepted')
    assert.equal(closed.value, true, 'the row was open and is now closed')

    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-2'])
    assert.equal(bindings.bindingOf('S-1').closedAt, clock.now(), 'closed at the clock reading of the pass')
    assert.deepEqual(bindings.bindingOf('S-2'), siblingBefore, 'the sibling row is exactly what it was')

    const remaining = source.read()
    assert.deepEqual(
      remaining.map(entry => entry.instanceId),
      [controller.instanceIdOf('S-2')],
      'the sibling instance is still observed',
    )
    assert.equal(remaining[0].resource, 'waiting-dependency', 'with the state it had all along')
    assert.deepEqual(source.diagnostics(), { live: 1, stale: [], unboundLiveSessions: 0 })
    const occupancy = core.countSchedulerOccupancy(remaining, policy)
    assert.equal(occupancy.activeAttempts, 1, 'the closed instance released its slot')
    assert.equal(occupancy.llmCalls, 0, 'and the model call it was holding')
    assert.equal(occupancy.pools.reviewers, 1)
  })
})

test('the two instances of one identity carry independent resource states', async () => {
  await withState('independent-states', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    bind(bindings, {
      sessionId: 'S-2',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'sleeping',
      producer: 'instance-lifecycle',
    })

    const source = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-1', 'S-2']))
    const first = source.read()
    assert.deepEqual(first.map(entry => entry.resource), ['model-active', 'sleeping'], 'each instance has its own state')
    const sleepingCharges = core.countSchedulerOccupancy(first, policy)
    assert.equal(sleepingCharges.activeAttempts, 1, 'only the running instance charges an active attempt')
    assert.equal(sleepingCharges.pools.reviewers, 1, 'and only it holds a pool slot: a sleeping instance holds nothing (§15)')

    // A transition of the second session is visible on the next read, and the
    // first instance is untouched by it.
    const transitioned = bindings.transition({
      sessionId: 'S-2',
      resource: 'tool-active',
      producer: 'attempt-run',
      meta: meta({ operationId: 'op-transition-S-2' }),
    })
    assert.equal(transitioned.ok, true, `the transition of S-2 was refused: ${transitioned.ok ? '' : transitioned.error.message}`)

    const after = source.read()
    assert.deepEqual(
      after.map(entry => entry.resource),
      ['model-active', 'tool-active'],
      'a read reports the durable state, not the snapshot it answered with before',
    )
    assert.deepEqual(
      after.map(entry => entry.instanceId),
      [controller.instanceIdOf('S-1'), controller.instanceIdOf('S-2')],
      'a resource transition does not mint a new instance',
    )
    const charges = core.countSchedulerOccupancy(after, policy)
    assert.equal(charges.activeAttempts, 2, 'the woken instance charges an active attempt too')
    assert.equal(charges.llmCalls, 1, 'but only the first instance is calling a model')
    assert.equal(charges.heavyTools, 1, 'the heavy tool the second instance started')
    assert.equal(charges.pools.reviewers, 2)
  })
})
