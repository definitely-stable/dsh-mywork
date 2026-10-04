/**
 * Live agent instances -> the scheduler's `instances` projection.
 *
 * The durable binding row says which session is running as which identity in
 * which workspace; the platform registry says which sessions are alive right
 * now. Neither half may invent the other. What this suite pins (§6 of the frozen
 * interface, §13.5/§15 of the architecture):
 *
 * - every field of `SchedulerInstanceObservation` is resolved from the binding
 *   row and the *declared* identity it names: the pool comes from the resolved
 *   blueprint and the role from the identity, never from the blueprint's
 *   `agentPreset`, and never from a default;
 * - a live session MyWork never bound is a diagnostic count, not an instance:
 *   nothing is fabricated for it, and "the registry cannot enumerate" is
 *   `undefined` rather than `0`;
 * - a session the platform no longer lists is stale: it is not observed, and
 *   `read()` leaves its row open — closing rows is `reconcile()`'s work, not a
 *   read's;
 * - a binding that cannot be resolved against the declared team is a typed
 *   `instance-unbound` naming the missing half, and a resolvable sibling row
 *   does not turn that into a partial observation;
 * - an empty durable state is `[]` (nobody is running), which is a different
 *   fact from a source that is not composed — that one fails closed with a
 *   `state-unavailable` naming the resolver that is missing.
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
const workRoot = join(repoRoot, '.tmp', 'scheduler-instances-source')

/** The base migration set the composition root assembles (F-18/F-29). */
const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** The six fields one observation is made of (§13.5), sorted for comparison. */
const OBSERVATION_FIELDS = ['agentId', 'instanceId', 'pool', 'resource', 'roleId', 'workspaceId']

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
 * The blueprint preset is deliberately a different string: a source that mapped
 * `agentPreset` into `RoleId` (which the owner forbade) would be visible.
 */
function declaredAgent({
  agentId = 'Neo-1',
  roleId = 'backend-developer',
  pool = 'workers',
  preset = 'code',
  status = 'sleeping',
} = {}) {
  const blueprintId = `${roleId}-blueprint`
  return {
    agentId,
    identity: identityFixture({ id: agentId, roleId, blueprintId, blueprintRevision: 17, status }),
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
 * The list is read on every call, so a scenario can make a session disappear
 * exactly the way the platform would.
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

/** A registry that can answer "is this one live" but cannot enumerate. */
function blindLivenessOf(live) {
  return controller.createAgentLivenessPort({ get: registry(live).get })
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

/** The source under test over three composed resolvers. */
function sourceOver(bindings, team, liveness) {
  return controller.createInstanceSchedulerSource({
    bindings: () => bindings,
    team: () => team,
    liveness: () => liveness,
  })
}

/** One observation is exactly the six declared fields, and nothing else. */
function assertObservationFields(observation, sessionId) {
  assert.deepEqual(
    Object.keys(observation).sort(),
    OBSERVATION_FIELDS,
    `${sessionId}: an observation carries the six declared fields and no session handle`,
  )
}

/** Assert one source refuses with the named uncomposed resolver. */
function assertNotComposed(source, reason) {
  assert.throws(
    () => source.read(),
    error => controller.isControllerRuntimeError(error)
      && error.code === 'state-unavailable'
      && error.details.source === 'instances'
      && error.details.reason === reason,
    `an instances source without a ${reason.replace(/-not-composed$/, '')} must fail closed, naming it`,
  )
}

test('an empty durable state is an empty observation, not a missing source', async () => {
  await withState('empty', ({ store, clock }) => {
    const bindings = controller.createInstanceBindingStore(store, { clock })
    const team = controller.createTeamStateStore(store)
    const source = sourceOver(bindings, team, livenessOf([]))

    const observed = source.read()
    assert.deepEqual(observed, [], 'nobody opened a binding, so no instance is running')
    assert.equal(Object.isFrozen(observed), true, 'the projection must not be able to write into the snapshot')
    assert.deepEqual(
      source.diagnostics(),
      { live: 0, stale: [], unboundLiveSessions: 0 },
      'an empty state is an honest zero, and zero is not a refusal',
    )
  })
})

test('every field of an observation is resolved from the binding row and its declared identity', async () => {
  await withState('fields', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-2' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1', roleId: 'backend-developer', pool: 'workers', preset: 'code' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-2', roleId: 'code-reviewer', pool: 'reviewers', preset: 'reviewer-preset' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })

    // Written in the opposite order on purpose: the observations must come out
    // in the store's order (by session id), not in the order the rows were
    // written.
    bind(bindings, {
      sessionId: 'S-live-2',
      agentId: 'Neo-2',
      workspaceId: 'W-2',
      resource: 'review-waiting',
      producer: 'review-queue',
    })
    bind(bindings, {
      sessionId: 'S-live-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const source = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-live-1', 'S-live-2']))
    const observed = source.read()

    assert.equal(observed.length, 2, 'two live bound sessions are two instances')
    assert.deepEqual(observed.map(entry => entry.agentId), ['Neo-1', 'Neo-2'], 'store order, by session id')

    const [first, second] = observed
    assertObservationFields(first, 'S-live-1')
    assertObservationFields(second, 'S-live-2')

    assert.equal(first.instanceId, controller.instanceIdOf('S-live-1'), 'the instance handle of that session')
    assert.equal(first.instanceId.startsWith(controller.INSTANCE_ID_PREFIX), true, 'a MyWork instance handle')
    assert.equal(first.agentId, 'Neo-1', 'the identity the binding names')
    assert.equal(first.pool, 'workers', 'the pool of the resolved blueprint')
    assert.equal(first.roleId, 'backend-developer', 'the role of the declared identity')
    assert.equal(first.workspaceId, 'W-1', 'the workspace the binding names')
    assert.equal(first.resource, 'model-active', 'the resource state of that instance')

    assert.equal(second.instanceId, controller.instanceIdOf('S-live-2'))
    assert.equal(second.pool, 'reviewers', 'the second pool comes from the second blueprint, not from the first row')
    assert.equal(second.roleId, 'code-reviewer', 'never the blueprint preset ("reviewer-preset" here)')
    assert.equal(second.workspaceId, 'W-2', 'the second workspace comes from the second row')
    assert.equal(second.resource, 'review-waiting', 'each instance carries its own state')
    assert.notEqual(first.instanceId, second.instanceId, 'one session is one instance, and two sessions are two')

    const again = source.read()
    assert.deepEqual(again, observed, 'a second read observes the same instances')
    assert.notEqual(again, observed, 'but hands out its own array')
    assert.notEqual(again[0], observed[0], 'and its own values, not the previous snapshot')
  })
})

test('a blueprint preset is never substituted for the identity role (owner decision 6)', async () => {
  await withState('preset-is-not-a-role', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    // Two identities share one blueprint preset while their roles differ: a
    // source that mapped `agentPreset` into `RoleId` would report one role for
    // both instances.
    declareAgent(store, declaredAgent({ agentId: 'Neo-1', roleId: 'backend-developer', preset: 'code' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-2', roleId: 'code-reviewer', pool: 'reviewers', preset: 'code' }))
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
      agentId: 'Neo-2',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const observed = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-1', 'S-2'])).read()

    assert.equal(observed.length, 2)
    assert.deepEqual(
      observed.map(entry => entry.roleId),
      ['backend-developer', 'code-reviewer'],
      'each instance reports the role its own declared identity resolved',
    )
    assert.equal(new Set(observed.map(entry => entry.roleId)).size, 2, 'one shared preset must not collapse two roles')
    for (const observation of observed) {
      assert.notEqual(observation.roleId, 'code', 'the preset string is not a RoleId')
    }
  })
})

test('a live session MyWork never bound is a count, never an instance', async () => {
  await withState('unbound-live', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-bound',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })
    const team = controller.createTeamStateStore(store)

    const enumerable = sourceOver(bindings, team, livenessOf(['S-bound', 'S-unbound']))
    const observed = enumerable.read()
    assert.deepEqual(observed.map(entry => entry.instanceId), [controller.instanceIdOf('S-bound')])
    assert.equal(
      observed.some(entry => entry.instanceId === controller.instanceIdOf('S-unbound')),
      false,
      'no instance may be fabricated for a session nobody bound',
    )
    assert.deepEqual(
      enumerable.diagnostics(),
      { live: 1, stale: [], unboundLiveSessions: 1 },
      'the session is visible where it belongs: as a diagnostic count',
    )

    // A registry that cannot enumerate is not an empty one: the count is
    // unknown, never zero, and the observations are unaffected.
    const blind = sourceOver(bindings, team, blindLivenessOf(['S-bound', 'S-unbound']))
    assert.deepEqual(blind.read(), observed, 'the per-row liveness answer is all read() needs')
    assert.deepEqual(
      blind.diagnostics(),
      { live: 1, stale: [], unboundLiveSessions: undefined },
      'unknown is not zero: a registry that cannot list must not report an empty platform',
    )
  })
})

test('the liveness port distinguishes "nobody is live" from "cannot enumerate"', () => {
  const empty = controller.createAgentLivenessPort({ get: () => undefined, list: () => [] })
  assert.equal(empty.isLive('S-1'), false)
  assert.equal(empty.isLive(''), false, 'a blank id is not live, and the port does not throw over it')
  assert.deepEqual(empty.liveSessions(), [], 'the registry enumerated, and nobody is live')

  const one = controller.createAgentLivenessPort({ get: id => (id === 'S-1' ? { id } : undefined), list: () => [{ id: 'S-1' }] })
  assert.equal(one.isLive('S-1'), true)
  assert.deepEqual(one.liveSessions(), ['S-1'])

  const blind = controller.createAgentLivenessPort({ get: () => undefined })
  assert.equal(blind.liveSessions(), undefined, 'no list() means unknown, which is not an empty list')

  assert.throws(() => controller.createAgentLivenessPort({}), TypeError, 'a registry without get() is refused')
  const broken = controller.createAgentLivenessPort({ get: () => undefined, list: () => [{ nope: true }] })
  assert.throws(
    () => broken.liveSessions(),
    TypeError,
    'a listed record without an id may not be silently dropped from the live count',
  )
})

test('a session the platform no longer lists is stale, and a read closes nothing', async () => {
  await withState('stale', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    // Written 9, 1, live: the stale list must come out in the store's order (by
    // session id), and both dead rows name an identity nobody declared.
    bind(bindings, {
      sessionId: 'S-9-dead',
      agentId: 'Neo-ghost',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })
    bind(bindings, {
      sessionId: 'S-1-dead',
      agentId: 'Neo-ghost',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })
    bind(bindings, {
      sessionId: 'S-live',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const source = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-live']))
    const observed = source.read()

    // Liveness is decided before the row is resolved against the declared team:
    // a dead row naming an undeclared identity is stale, not a refusal. Only the
    // live row's identity is looked up, and it is declared.
    assert.deepEqual(observed.map(entry => entry.instanceId), [controller.instanceIdOf('S-live')])
    assert.deepEqual(
      source.diagnostics(),
      { live: 1, stale: ['S-1-dead', 'S-9-dead'], unboundLiveSessions: 0 },
      'the dead sessions are reported as stale, in store order',
    )

    // read() observes; it never reconciles. The stale rows are still open after
    // the read, and closing them is an explicit reconcile pass.
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-1-dead', 'S-9-dead', 'S-live'])
    assert.equal(bindings.bindingOf('S-9-dead').closedAt, undefined, 'a read must not close the row it skipped')
    assert.equal(bindings.bindingOf('S-1-dead').closedAt, undefined)
    assert.equal(bindings.allBindings().length, 3)
  })
})

test('a live binding whose identity was never declared refuses by name, next to a resolvable sibling', async () => {
  await withState('agent-not-declared', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-a-ok',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    bind(bindings, {
      sessionId: 'S-b-ghost',
      agentId: 'Neo-ghost',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const source = sourceOver(
      bindings,
      controller.createTeamStateStore(store),
      livenessOf(['S-a-ok', 'S-b-ghost']),
    )
    assert.throws(
      () => source.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.source === 'instances'
        && error.details.reason === 'agent-not-declared',
      'the row names an identity the team never declared: a resolvable sibling does not make a partial observation servable',
    )
  })
})

test('a live binding whose workspace was never declared refuses by name, next to a resolvable sibling', async () => {
  await withState('workspace-not-declared', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-2', roleId: 'code-reviewer', pool: 'reviewers' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    // The workspace-less row sorts first, so the refusal is the one under test.
    bind(bindings, {
      sessionId: 'S-a-ghost-workspace',
      agentId: 'Neo-2',
      workspaceId: 'W-ghost',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    bind(bindings, {
      sessionId: 'S-b-ok',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const source = sourceOver(
      bindings,
      controller.createTeamStateStore(store),
      livenessOf(['S-a-ghost-workspace', 'S-b-ok']),
    )
    assert.throws(
      () => source.read(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'instance-unbound'
        && error.details.source === 'instances'
        // The identity of the first row *is* declared; the workspace is what is
        // missing, and the refusal must say so instead of blaming the agent.
        && error.details.reason === 'workspace-not-declared',
      'the row names a workspace the team never declared',
    )
  })
})

test('each resolver that is not composed fails closed and names itself', async () => {
  await withState('not-composed', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    const team = controller.createTeamStateStore(store)
    const liveness = livenessOf(['S-live'])
    bind(bindings, {
      sessionId: 'S-live',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    // The positive control: with all three composed, the same row observes.
    assert.deepEqual(sourceOver(bindings, team, liveness).read().map(entry => entry.agentId), ['Neo-1'])

    assertNotComposed(
      controller.createInstanceSchedulerSource({ bindings: () => undefined, team: () => team, liveness: () => liveness }),
      'binding-store-not-composed',
    )
    assertNotComposed(
      controller.createInstanceSchedulerSource({ bindings: () => bindings, team: () => undefined, liveness: () => liveness }),
      'team-state-not-composed',
    )
    assertNotComposed(
      controller.createInstanceSchedulerSource({ bindings: () => bindings, team: () => team, liveness: () => undefined }),
      'liveness-not-composed',
    )
  })
})

test('resolution is lazy: a source answers once the controller database opens, and fails closed again when it closes', async () => {
  await withState('lazy', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    // The source is built before the leader opens the controller database, the
    // way `createMyWorkApplication` builds it.
    let bindings
    const team = controller.createTeamStateStore(store)
    const liveness = livenessOf(['S-live'])
    const source = controller.createInstanceSchedulerSource({
      bindings: () => bindings,
      team: () => team,
      liveness: () => liveness,
    })
    assertNotComposed(source, 'binding-store-not-composed')

    bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-live',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    assert.deepEqual(
      source.read().map(entry => entry.agentId),
      ['Neo-1'],
      'the source resolved the store that appeared after it was built',
    )

    // What the composition root does when this controller stops leading: the
    // handle is dropped, and the next read must refuse rather than answer from a
    // database this deployment no longer owns.
    bindings = undefined
    assertNotComposed(source, 'binding-store-not-composed')
  })
})

test('diagnostics count what is live, what is stale, and what nobody bound', async () => {
  await withState('diagnostics', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-2', roleId: 'code-reviewer', pool: 'reviewers' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-live-2',
      agentId: 'Neo-2',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })
    bind(bindings, {
      sessionId: 'S-live-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })
    // A dead row that names an identity nobody declared: stale rows never reach
    // resolution, so this row must not turn the read into a refusal.
    bind(bindings, {
      sessionId: 'S-dead',
      agentId: 'Neo-ghost',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })
    bind(bindings, {
      sessionId: 'S-closed-live',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
    })
    const closed = bindings.close({ sessionId: 'S-closed-live', meta: meta({ operationId: 'op-close-1' }) })
    assert.equal(closed.ok, true, 'the seed closes one binding')
    assert.equal(closed.value, true)

    const live = ['S-live-1', 'S-live-2', 'S-closed-live', 'S-unbound-live']
    const source = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(live))

    assert.deepEqual(
      source.read().map(entry => entry.instanceId),
      [controller.instanceIdOf('S-live-1'), controller.instanceIdOf('S-live-2')],
      'only the open bindings of live sessions are observed',
    )
    assert.deepEqual(
      source.diagnostics(),
      {
        live: 2,
        stale: ['S-dead'],
        // S-closed-live and S-unbound-live are alive and unbound: a closed
        // binding no longer covers its session, which is exactly what this
        // diagnostic exists to report.
        unboundLiveSessions: 2,
      },
    )
  })
})

test('a live session of a revoked identity is an observed instance that still charges capacity (owner decision 5)', async () => {
  await withState('revoked-identity', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1', status: 'revoked' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-revoked',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const observed = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-revoked'])).read()
    assert.deepEqual(observed.map(entry => entry.agentId), ['Neo-1'], 'a revoked identity is not filtered out')
    assert.equal(observed[0].roleId, 'backend-developer', 'and it still resolves to its declared role')

    // The reason the instance stays observable: it is holding a model call right
    // now, and dropping it would free a slot that is not free.
    const occupancy = core.countSchedulerOccupancy(observed, contracts.DEFAULT_SCHEDULER_POLICY)
    assert.equal(occupancy.activeAttempts, 1, 'the instance still charges its §15 active attempt')
    assert.equal(occupancy.llmCalls, 1, 'and the model call in flight is still counted')
    assert.equal(occupancy.pools.workers, 1, 'and it still holds a pool slot')
  })
})

test('an instance in a declared-but-disabled workspace is still observed', async () => {
  await withState('disabled-workspace', ({ store, clock }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-off', enabled: 0 }))
    declareAgent(store, declaredAgent({ agentId: 'Neo-1' }))
    const bindings = controller.createInstanceBindingStore(store, { clock })
    bind(bindings, {
      sessionId: 'S-off',
      agentId: 'Neo-1',
      workspaceId: 'W-off',
      resource: 'model-active',
      producer: 'attempt-run',
    })

    const observed = sourceOver(bindings, controller.createTeamStateStore(store), livenessOf(['S-off'])).read()
    assert.deepEqual(
      observed.map(entry => entry.workspaceId),
      ['W-off'],
      'whether a disabled workspace may be filled is scheduler policy, not a filter of what already runs',
    )
  })
})
