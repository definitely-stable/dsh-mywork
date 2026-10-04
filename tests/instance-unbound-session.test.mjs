/**
 * Unbound sessions: a live session is not an instance, and a durable row that
 * cannot be resolved is not a session.
 *
 * The scheduler observes instances, not sessions: an instance exists only where
 * a durable binding says so. This suite pins the two different ways a session can
 * be "unbound", because they must not be answered the same way:
 *
 * - a **live session with no binding row** is not an observation at all, and it
 *   does not stop a tick. It is counted in `diagnostics().unboundLiveSessions`
 *   — "the platform mounts a session MyWork never started" is a diagnostic, and
 *   a source that returned `[]` here is right;
 * - a **binding row whose declaration is missing** (`team_agent` or
 *   `team_workspace`) is a contradiction of the durable state. It refuses with
 *   `instance-unbound` / `agent-not-declared` or `workspace-not-declared`, and
 *   neither the source read nor the scheduler projection may go ahead: a
 *   substituted `pool`, `roleId`, or workspace would admit work against an
 *   instance nobody declared.
 *
 * The last suite pins the positive half of the same rule: when both halves are
 * declared, the observation carries *that* declaration's pool and role — so a
 * single substituted default is caught here, not read as an answer.
 *
 * A liveness port that cannot enumerate reports `undefined`, not zero: "unknown"
 * and "nothing unbound" are different facts, and only one of them is safe to
 * aggregate over.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  adapterTesting,
  blueprintFixture,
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

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('instance-unbound tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** Root every scenario below works in; never the user's home. */
const workRoot = join(repoRoot, '.tmp', 'instance-unbound-session')

/** The base migration set the composition root assembles (F-18/F-29, INTERFACE §8). */
const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** A fresh scenario directory. */
function scenario(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Open the controller database of one scenario, with the team-state and the
 * instance-binding migrations numbered by the allocator, the way
 * `createMyWorkApplication` numbers them (INTERFACE §8).
 */
async function openControllerStore(dir) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  let teamVersion
  let bindingVersion
  try {
    const allocator = controller.createMigrationAllocator(book)
    teamVersion = allocator.allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })
    bindingVersion = allocator.allocate({ key: controller.INSTANCE_BINDING_ALLOCATION_KEY })
  } finally {
    book.close()
  }
  return storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([
      baseMigrations,
      [
        controller.createTeamStateMigration(teamVersion),
        controller.createInstanceBindingMigration(bindingVersion),
      ],
    ]),
  })
}

/** §30 consumption fixture: one known counter and one honestly unknown amount. */
function consumption(overrides = {}) {
  return {
    tokens: { kind: 'known', value: 1_500 },
    cost: { kind: 'unknown', reason: 'the route had no published rate' },
    attempts: 2,
    reviewLoops: 0,
    plannerCalls: 1,
    steps: 7,
    ...overrides,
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
    ledgers: [{ scope: 'workspace-day', consumption: consumption() }],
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

/** The declaration of the fixture identity, role, and blueprint. */
function agentRow(overrides = {}) {
  return {
    agentId: 'Neo-1',
    identity: identityFixture(),
    role: roleFixture(),
    blueprint: blueprintFixture(),
    ...overrides,
  }
}

/** Write one binding, asserting it was accepted. */
function bind(bindings, sessionId, overrides = {}) {
  const result = bindings.bind({
    sessionId,
    agentId: 'Neo-1',
    workspaceId: 'W-1',
    resource: 'idle',
    producer: 'instance-lifecycle',
    meta: meta(),
    ...overrides,
  })
  assert.equal(result.ok, true, `the binding of ${sessionId} is written`)
  return result.value
}

/**
 * A mutable registry double, shaped as the platform's agent registry is: `get`
 * answers one id at a time, `list` enumerates what is mounted right now.
 */
function liveRegistry(...sessionIds) {
  const mounted = new Set(sessionIds)
  return {
    mounted,
    source: {
      get: id => (mounted.has(id) ? { id } : undefined),
      list: () => [...mounted].map(id => ({ id })),
    },
    mount(sessionId) {
      mounted.add(sessionId)
    },
  }
}

/** The instance source over one store, with the injected liveness port. */
function instanceSource(bindings, team, liveness) {
  return controller.createInstanceSchedulerSource({
    bindings: () => bindings,
    team: () => team,
    liveness: () => liveness,
  })
}

/**
 * The scheduler state projection over the same ports, with a task graph that has
 * nothing ready and an empty catalog observation: what a tick refuses on is the
 * instances source, never a missing source or an empty queue.
 */
function projectionOver(instances, team) {
  return controller.createSchedulerStateProjection({
    graph: {
      async ready() {
        return []
      },
      async get(id) {
        throw new Error(`dsh-mywork: no task ${id} in this fixture`)
      },
    },
    catalog: { read: () => ({ providers: [], models: [], outages: [] }) },
    sources: {
      reviews: { read: () => [] },
      instances,
      agents: controller.createAgentSchedulerSource(() => team),
      workspaces: controller.createWorkspaceSchedulerSource(() => team),
    },
  })
}

/** One expected observation: the row and the declaration it belongs to. */
function observationOf(sessionId, overrides = {}) {
  return {
    instanceId: controller.instanceIdOf(sessionId),
    agentId: 'Neo-1',
    pool: 'workers',
    roleId: 'backend-developer',
    workspaceId: 'W-1',
    resource: 'idle',
    ...overrides,
  }
}

test('a live session MyWork never started is counted as unbound and is not observed', async () => {
  const dir = scenario('unbound-live-session')
  const store = await openControllerStore(dir)
  try {
    declareWorkspace(store, workspaceRow())
    declareAgent(store, agentRow())
    const bindings = controller.createInstanceBindingStore(store, { clock: new adapterTesting.FakeClock(1_000) })
    bind(bindings, 'S-bound')

    // The ghost is mounted on the platform and could be fabricated from the
    // declarations above — the same identity, the same workspace — and it is
    // still not an instance: only a durable row makes one.
    const registry = liveRegistry('S-bound', 'S-ghost')
    const team = controller.createTeamStateStore(store)
    const instances = instanceSource(bindings, team, controller.createAgentLivenessPort(registry.source))

    const observed = instances.read()
    assert.deepEqual(
      observed,
      [observationOf('S-bound')],
      'only the session with a durable binding is observed',
    )
    assert.equal(Object.isFrozen(observed), true, 'the source owns the array it hands out')

    const diagnostics = instances.diagnostics()
    assert.equal(diagnostics.live, 1, 'one binding resolves into one observed instance')
    assert.deepEqual(diagnostics.stale, [], 'the ghost has no row, so there is nothing to reconcile')
    assert.equal(
      diagnostics.unboundLiveSessions,
      1,
      'the live session without a binding is counted, not silently dropped',
    )
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-bound'], 'and no row was written for it')
  } finally {
    store.close()
  }
})

test('the same read answers [] for a session with no row and refuses a row it cannot resolve', async () => {
  const dir = scenario('empty-vs-contradiction')
  const store = await openControllerStore(dir)
  try {
    // Nobody declared anything and no binding was written: the only session the
    // platform lists is one MyWork never started. That is an honest empty
    // observation — not a missing source, and not a refusal.
    const bindings = controller.createInstanceBindingStore(store, { clock: new adapterTesting.FakeClock(1_000) })
    const team = controller.createTeamStateStore(store)
    const registry = liveRegistry('S-ghost')
    const instances = instanceSource(bindings, team, controller.createAgentLivenessPort(registry.source))

    const observed = instances.read()
    assert.deepEqual(observed, [], 'a live session without a binding is not an instance')
    assert.equal(Object.isFrozen(observed), true)
    assert.equal(instances.diagnostics().unboundLiveSessions, 1, 'and the ghost is still counted')

    // The other half of the same distinction, through the same call: a row that
    // *does* exist, for a session the platform lists right now, and cannot be
    // resolved. That is a contradiction and refuses — never `[]`. The two
    // assertions together are what makes either of them mean something.
    bind(bindings, 'S-durable', { agentId: 'Neo-nobody', workspaceId: 'W-nobody' })
    registry.mount('S-durable')
    assert.throws(
      () => instances.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.reason === 'agent-not-declared',
      'a durable row whose identity nobody declared refuses instead of answering []',
    )
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-durable'], 'the refusal changed nothing')
  } finally {
    store.close()
  }
})

test('a registry that cannot enumerate reports unknown, not zero', async () => {
  const dir = scenario('unknown-liveness')
  const store = await openControllerStore(dir)
  try {
    declareWorkspace(store, workspaceRow())
    declareAgent(store, agentRow())
    const bindings = controller.createInstanceBindingStore(store, { clock: new adapterTesting.FakeClock(1_000) })
    bind(bindings, 'S-1')

    // The platform knows one session is live but cannot list what is mounted:
    // "unknown" is not "no unbound sessions", and aggregating over it as zero
    // would hide every session this deployment never started.
    const team = controller.createTeamStateStore(store)
    const instances = instanceSource(bindings, team, {
      isLive: sessionId => sessionId === 'S-1',
      liveSessions: () => undefined,
    })

    assert.deepEqual(instances.read(), [observationOf('S-1')], 'the bound session is still observed')
    assert.equal(
      instances.diagnostics().unboundLiveSessions,
      undefined,
      'the count is unknown, which is not the number zero',
    )
  } finally {
    store.close()
  }
})

test('a binding whose identity is not declared refuses by name and stops the tick', async () => {
  const dir = scenario('agent-not-declared')
  const store = await openControllerStore(dir)
  try {
    declareWorkspace(store, workspaceRow())
    declareAgent(store, agentRow())
    const bindings = controller.createInstanceBindingStore(store, { clock: new adapterTesting.FakeClock(1_000) })
    bind(bindings, 'S-1')

    const team = controller.createTeamStateStore(store)
    const registry = liveRegistry('S-1')
    const instances = instanceSource(bindings, team, controller.createAgentLivenessPort(registry.source))
    const projection = projectionOver(instances, team)

    // The positive control, over the very same rows: while the identity is
    // declared, the binding resolves and the projection reads it.
    assert.deepEqual((await projection.read()).instances.map(row => row.agentId), ['Neo-1'])
    assert.deepEqual(
      projection.missingSources(),
      [],
      'every port is composed, so the refusal below is durable state and not a missing source',
    )

    // Only the declaration goes away; the binding does not.
    store.transaction(tx => tx.run(`DELETE FROM ${controller.TEAM_AGENT_TABLE}`))

    assert.throws(
      () => instances.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.reason === 'agent-not-declared',
      'the binding names an identity nobody declared: a typed refusal, never a substituted pool or role',
    )

    // read() is a read: the contradiction is reported, not repaired.
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-1'], 'the row is still open')
    assert.equal(bindings.bindingOf('S-1').closedAt, undefined, 'and nothing closed it behind the caller\'s back')

    // The tick does not go ahead on a partial observation either: the projection
    // is the scheduler's own read, and it fails the same way.
    await assert.rejects(
      projection.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.reason === 'agent-not-declared',
      'the projection refuses the contradiction the source refuses',
    )
  } finally {
    store.close()
  }
})

test('a binding whose workspace is not declared refuses by name and stops the tick', async () => {
  const dir = scenario('workspace-not-declared')
  const store = await openControllerStore(dir)
  try {
    declareWorkspace(store, workspaceRow())
    declareAgent(store, agentRow())
    const bindings = controller.createInstanceBindingStore(store, { clock: new adapterTesting.FakeClock(1_000) })
    bind(bindings, 'S-1')

    const team = controller.createTeamStateStore(store)
    const registry = liveRegistry('S-1')
    const instances = instanceSource(bindings, team, controller.createAgentLivenessPort(registry.source))
    const projection = projectionOver(instances, team)

    assert.deepEqual(instances.read(), [observationOf('S-1')], 'the declared halves resolve first')
    assert.deepEqual(projection.missingSources(), [])

    store.transaction(tx => tx.run(`DELETE FROM ${controller.TEAM_WORKSPACE_TABLE}`))

    assert.throws(
      () => instances.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.reason === 'workspace-not-declared',
      'the binding names a workspace nobody declared',
    )
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-1'], 'the row is still open')

    await assert.rejects(
      projection.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.reason === 'workspace-not-declared',
      'and the projection does not go ahead without the workspace half either',
    )
  } finally {
    store.close()
  }
})

test('an observation is described by the declaration it belongs to, not by one substituted for it', async () => {
  const dir = scenario('declared-halves')
  const store = await openControllerStore(dir)
  try {
    declareWorkspace(store, workspaceRow({
      pools: { workers: { minActive: 1, maxActive: 4 }, 'pool-alpha': { minActive: 0, maxActive: 2 } },
      roles: { 'backend-developer': { maxActive: 2 }, 'reviewer-alpha': { maxActive: 1 } },
    }))
    declareAgent(store, agentRow())
    declareAgent(store, {
      agentId: 'Neo-2',
      identity: identityFixture({
        id: 'Neo-2',
        name: 'Neo-2',
        roleId: 'reviewer-alpha',
        blueprintId: 'reviewer-alpha-default',
        blueprintRevision: 5,
      }),
      role: roleFixture({ id: 'reviewer-alpha' }),
      blueprint: blueprintFixture({ id: 'reviewer-alpha-default', revision: 5, roleId: 'reviewer-alpha', pool: 'pool-alpha' }),
    })

    const bindings = controller.createInstanceBindingStore(store, { clock: new adapterTesting.FakeClock(1_000) })
    bind(bindings, 'S-1')
    bind(bindings, 'S-2', { agentId: 'Neo-2' })

    const team = controller.createTeamStateStore(store)
    const registry = liveRegistry('S-1', 'S-2')
    const instances = instanceSource(bindings, team, controller.createAgentLivenessPort(registry.source))

    const observed = instances.read()
    assert.deepEqual(observed, [
      observationOf('S-1'),
      observationOf('S-2', { agentId: 'Neo-2', pool: 'pool-alpha', roleId: 'reviewer-alpha' }),
    ], 'each instance carries the pool of its own blueprint and the role of its own identity')
    assert.notEqual(observed[0].pool, observed[1].pool, 'a single substituted default would show up here')
    assert.notEqual(observed[0].roleId, observed[1].roleId)

    // The negative control for the pair above: remove the identity half of the
    // second instance and the *same* read refuses rather than describing it with
    // the first instance's declaration, which is exactly the substitution the
    // `instance-unbound` code exists to prevent.
    store.transaction(tx => tx.run(`DELETE FROM ${controller.TEAM_AGENT_TABLE} WHERE agent_id = ?`, 'Neo-2'))
    assert.throws(
      () => instances.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.reason === 'agent-not-declared',
      'the surviving declaration is not borrowed for the instance that lost its own',
    )
    assert.deepEqual(
      bindings.openBindings().map(row => row.sessionId),
      ['S-1', 'S-2'],
      'both rows are still there: the refusal is a description of the state, not a change to it',
    )
  } finally {
    store.close()
  }
})
