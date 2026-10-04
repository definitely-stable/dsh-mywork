/**
 * Instance bindings are durable across a restart of the process that wrote them.
 *
 * A binding lives in the `runtime_binding` table, and the one thing this suite
 * pins is that "durable" is not a claim about the object that wrote the row: the
 * store is closed and opened again at the same path, and the restarted process —
 * a new connection, a new binding store, a new scheduler source — must observe
 * exactly the instances the previous process declared.
 *
 * What is pinned here:
 *
 * - the row read back after the restart carries the clock reading the injected
 *   `ClockPort` handed out when it was written (`openedAt`), never the wall clock;
 * - the restarted process resolves a binding into a scheduler observation from
 *   the durable halves alone (the row plus the declared identity and workspace),
 *   and follows a `transition` made after the restart;
 * - a session the platform stops listing stops being observed, and `read()` does
 *   **not** close its row: the reconcile is a separate explicit call, and only
 *   there is `closedAt` stamped, again from the injected clock;
 * - a `reconcile` after the restart closes exactly the sessions the platform no
 *   longer lists, and leaves the live ones alone;
 * - a row closed before the restart is still closed afterwards, and is never an
 *   instance again;
 * - the negative control for the durability claim: a fresh database at another
 *   path answers empty, so what the restarted process read came off the disk and
 *   not out of a process-wide cache.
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
  throw new Error('instance-binding durability tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** Root every scenario below works in; never the user's home. */
const workRoot = join(repoRoot, '.tmp', 'instance-binding-durability')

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
 *
 * The version book lives beside the store and is closed again, so calling this
 * helper twice with the same `path` — which is what a restart does — hands out
 * the same numbers and the same table set over a fresh connection.
 */
async function openControllerStore(dir, path = join(dir, 'controller.sqlite')) {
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
    path,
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

/**
 * A mutable registry double, shaped as the platform's agent registry is: `get`
 * answers one id at a time, `list` enumerates what is mounted right now.
 * Unmounting a session is what one process exiting looks like to the scheduler.
 */
function liveRegistry(...sessionIds) {
  const mounted = new Set(sessionIds)
  return {
    mounted,
    source: {
      get: id => (mounted.has(id) ? { id } : undefined),
      list: () => [...mounted].map(id => ({ id })),
    },
    unmount(sessionId) {
      mounted.delete(sessionId)
    },
    mount(sessionId) {
      mounted.add(sessionId)
    },
  }
}

/** The observation the durable halves below resolve into. */
function observation(overrides = {}) {
  return {
    instanceId: controller.instanceIdOf('S-1'),
    agentId: 'Neo-1',
    pool: 'workers',
    roleId: 'backend-developer',
    workspaceId: 'W-1',
    resource: 'idle',
    ...overrides,
  }
}

test('a binding written before the restart is observed by the process that reopens the same database', async () => {
  const dir = scenario('restart')
  const path = join(dir, 'controller.sqlite')
  const clock = new adapterTesting.FakeClock(4_242)

  const writer = await openControllerStore(dir, path)
  try {
    declareWorkspace(writer, workspaceRow())
    declareAgent(writer, agentRow())
    const bindings = controller.createInstanceBindingStore(writer, { clock })

    const opened = bindings.bind({
      sessionId: 'S-1',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
      meta: meta(),
    })
    assert.equal(opened.ok, true, 'the binding is written')
    assert.equal(opened.value.openedAt, 4_242, 'opened_at is the injected clock reading, not the wall clock')
    assert.equal(opened.value.closedAt, undefined, 'a row that was just written is open')
    assert.equal(opened.value.instanceId, controller.instanceIdOf('S-1'), 'the instance id belongs to the session')
    assert.equal(controller.INSTANCE_ID_PREFIX, 'mywork-instance-')
  } finally {
    writer.close()
  }

  // The restart: the same file, a new connection, a new binding store, and a new
  // scheduler source. Nothing of the writer survives but the rows on disk.
  const restarted = await openControllerStore(dir, path)
  try {
    assert.notEqual(restarted, writer, 'the restarted process holds its own connection')
    assert.equal(restarted.path, writer.path, 'opened at the same database file')

    const bindings = controller.createInstanceBindingStore(restarted, { clock })
    const team = controller.createTeamStateStore(restarted)
    const registry = liveRegistry('S-1')
    const instances = controller.createInstanceSchedulerSource({
      bindings: () => bindings,
      team: () => team,
      liveness: () => controller.createAgentLivenessPort(registry.source),
    })

    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-1'], 'the row survived the restart')
    assert.equal(bindings.bindingOf('S-1').openedAt, 4_242, 'with the clock reading the writing process stamped')
    assert.equal(bindings.bindingOf('S-never-bound'), undefined, 'a session nobody bound has no row')

    assert.deepEqual(
      instances.read(),
      [observation()],
      'the restarted process observes the instance, resolved from the row and the declarations',
    )
    const liveAndOpen = instances.diagnostics()
    assert.equal(liveAndOpen.live, 1)
    assert.deepEqual(liveAndOpen.stale, [])
    assert.equal(
      liveAndOpen.unboundLiveSessions,
      0,
      'a live session with an open binding is not unbound; the closed-row scenario below pins the other half',
    )

    // A transition after the restart is durable state too: the observation is
    // read from the row, not from a value the source took at open time.
    const moved = bindings.transition({
      sessionId: 'S-1',
      resource: 'model-active',
      producer: 'attempt-run',
      meta: meta(),
    })
    assert.equal(moved.ok, true, 'the open row accepts a transition')
    assert.deepEqual(
      instances.read(),
      [observation({ resource: 'model-active' })],
      'the observation follows the durable resource state',
    )

    // A reconcile that still sees the session closes nothing: "not listed" is
    // the only reason to close a row, and it is not "not listed in this call".
    const alive = bindings.reconcile({ liveSessions: ['S-1'], meta: meta() })
    assert.equal(alive.ok, true)
    assert.deepEqual(alive.value, [], 'a session the platform still lists is not reconciled away')
    assert.equal(bindings.bindingOf('S-1').closedAt, undefined)

    // The session exits. read() refuses to observe it — and, because a read is
    // not a write, the row stays open: only the explicit reconcile closes it.
    registry.unmount('S-1')
    assert.deepEqual(instances.read(), [], 'a session the platform no longer lists is not observed')
    assert.equal(bindings.bindingOf('S-1').closedAt, undefined, 'read() closed nothing')
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-1'], 'the row is still open')
    const stranded = instances.diagnostics()
    assert.equal(stranded.live, 0)
    assert.deepEqual(stranded.stale, ['S-1'], 'the dead session is reported as stale, not as observed')
    assert.equal(stranded.unboundLiveSessions, 0)

    await clock.advance(1_000)
    const closed = bindings.reconcile({ liveSessions: [], meta: meta() })
    assert.equal(closed.ok, true)
    assert.deepEqual(closed.value, ['S-1'], 'the run that sees no session closes the row and names it')
    assert.equal(
      bindings.bindingOf('S-1').closedAt,
      5_242,
      'closed_at is the injected clock reading at reconcile time, not the opening one',
    )
    assert.deepEqual(bindings.openBindings(), [], 'the closed row left the open set')
    assert.deepEqual(bindings.allBindings().map(row => row.sessionId), ['S-1'], 'closing is not deleting')
    assert.equal(bindings.allBindings()[0].closedAt, 5_242)
    assert.deepEqual(instances.read(), [], 'a closed row is not an instance')
    const settled = instances.diagnostics()
    assert.equal(settled.live, 0)
    assert.deepEqual(settled.stale, [], 'a closed row is nothing left to reconcile')
    assert.equal(settled.unboundLiveSessions, 0)

    const again = bindings.reconcile({ liveSessions: [], meta: meta() })
    assert.equal(again.ok, true)
    assert.deepEqual(again.value, [], 'a second run has nothing to close')
    assert.equal(bindings.bindingOf('S-1').closedAt, 5_242, 'and does not re-stamp the row')

    // The negative control for the durability claim: an empty database at
    // another path answers empty, so the row read above came off the disk.
    const otherDir = scenario('other-database')
    const other = await openControllerStore(otherDir)
    try {
      const otherBindings = controller.createInstanceBindingStore(other, { clock })
      assert.deepEqual(otherBindings.allBindings(), [], 'a database nobody wrote to holds no binding')
      assert.equal(otherBindings.bindingOf('S-1'), undefined)
    } finally {
      other.close()
    }
  } finally {
    restarted.close()
  }
})

test('a reconcile after the restart closes exactly the sessions the platform no longer lists', async () => {
  const dir = scenario('partial-reconcile')
  const path = join(dir, 'controller.sqlite')
  const clock = new adapterTesting.FakeClock(1_000)

  const writer = await openControllerStore(dir, path)
  try {
    declareWorkspace(writer, workspaceRow())
    declareAgent(writer, agentRow())
    const bindings = controller.createInstanceBindingStore(writer, { clock })
    for (const sessionId of ['S-2', 'S-1']) {
      const bound = bindings.bind({
        sessionId,
        agentId: 'Neo-1',
        workspaceId: 'W-1',
        resource: 'idle',
        producer: 'instance-lifecycle',
        meta: meta(),
      })
      assert.equal(bound.ok, true, `the binding of ${sessionId} is written`)
    }
    assert.deepEqual(
      bindings.openBindings().map(row => row.sessionId),
      ['S-1', 'S-2'],
      'open bindings are ordered by session id, and the write order is not the read order',
    )
  } finally {
    writer.close()
  }

  const restarted = await openControllerStore(dir, path)
  try {
    const bindings = controller.createInstanceBindingStore(restarted, { clock })
    const team = controller.createTeamStateStore(restarted)
    const registry = liveRegistry('S-2')
    const instances = controller.createInstanceSchedulerSource({
      bindings: () => bindings,
      team: () => team,
      liveness: () => controller.createAgentLivenessPort(registry.source),
    })

    assert.deepEqual(
      instances.read().map(row => row.instanceId),
      [controller.instanceIdOf('S-2')],
      'after the restart only the session the platform still lists is an instance',
    )
    const before = instances.diagnostics()
    assert.equal(before.live, 1)
    assert.deepEqual(before.stale, ['S-1'])
    assert.equal(before.unboundLiveSessions, 0)

    await clock.advance(250)
    const closed = bindings.reconcile({ liveSessions: [...registry.mounted], meta: meta() })
    assert.equal(closed.ok, true)
    assert.deepEqual(closed.value, ['S-1'], 'exactly the session the platform stopped listing is closed')
    assert.equal(bindings.bindingOf('S-1').closedAt, 1_250, 'the closed row is stamped by the injected clock')
    assert.equal(bindings.bindingOf('S-2').closedAt, undefined, 'the live session was not touched')
    assert.deepEqual(bindings.openBindings().map(row => row.sessionId), ['S-2'])
    assert.deepEqual(
      instances.read().map(row => row.instanceId),
      [controller.instanceIdOf('S-2')],
      'and the live instance is still observed after the reconcile',
    )
  } finally {
    restarted.close()
  }
})

test('a binding closed before the restart is still closed afterwards and is never an instance again', async () => {
  const dir = scenario('closed-restart')
  const path = join(dir, 'controller.sqlite')
  const clock = new adapterTesting.FakeClock(7_000)

  const writer = await openControllerStore(dir, path)
  try {
    declareWorkspace(writer, workspaceRow())
    declareAgent(writer, agentRow())
    const bindings = controller.createInstanceBindingStore(writer, { clock })
    const opened = bindings.bind({
      sessionId: 'S-closed',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'sleeping',
      producer: 'instance-lifecycle',
      meta: meta(),
    })
    assert.equal(opened.ok, true)

    await clock.advance(500)
    const closed = bindings.close({ sessionId: 'S-closed', meta: meta() })
    assert.equal(closed.ok, true)
    assert.equal(closed.value, true, 'the row was open and is now closed')
    assert.equal(bindings.bindingOf('S-closed').closedAt, 7_500, 'closed_at is the injected clock reading at close time')
  } finally {
    writer.close()
  }

  const restarted = await openControllerStore(dir, path)
  try {
    const bindings = controller.createInstanceBindingStore(restarted, { clock })
    assert.deepEqual(bindings.openBindings(), [], 'a closed row is not open after the restart')

    const row = bindings.bindingOf('S-closed')
    assert.equal(row.closedAt, 7_500, 'the close survived the restart with its own clock reading')
    assert.equal(row.resource, 'sleeping', 'and the row still carries the state it was closed in')
    assert.deepEqual(bindings.allBindings().map(entry => entry.sessionId), ['S-closed'])

    // The platform still lists the session: a closed row is not an instance, and
    // the registry listing it does not resurrect one. It *is* counted as unbound
    // — it is alive and nothing observes it — and that count is a diagnostic,
    // not a refusal: a closed row contradicts nothing.
    const registry = liveRegistry('S-closed')
    const team = controller.createTeamStateStore(restarted)
    const instances = controller.createInstanceSchedulerSource({
      bindings: () => bindings,
      team: () => team,
      liveness: () => controller.createAgentLivenessPort(registry.source),
    })
    assert.deepEqual(instances.read(), [], 'a closed binding is not observed, even while its session is mounted')
    const closedOnly = instances.diagnostics()
    assert.equal(closedOnly.live, 0)
    assert.deepEqual(closedOnly.stale, [], 'only open rows are stale: the closed row is not a reconcile target')
    assert.equal(
      closedOnly.unboundLiveSessions,
      1,
      'a live session with no open binding is unbound, whether its row was closed or never written',
    )

    // The differentiating half, on the same counter: with both sessions mounted
    // — one with an open row, one with a closed row — the count stays at 1, and
    // it is the closed row, not the open one, that is counted.
    const openedAgain = bindings.bind({
      sessionId: 'S-open',
      agentId: 'Neo-1',
      workspaceId: 'W-1',
      resource: 'idle',
      producer: 'instance-lifecycle',
      meta: meta(),
    })
    assert.equal(openedAgain.ok, true)
    registry.mount('S-open')
    const mixed = instances.diagnostics()
    assert.equal(mixed.live, 1, 'the open, live row is the one instance')
    assert.equal(mixed.unboundLiveSessions, 1, 'the open row takes its session out of the count, the closed one stays in')
    assert.deepEqual(
      instances.read().map(entry => entry.instanceId),
      [controller.instanceIdOf('S-open')],
      'and the observation follows the open row',
    )

    const closedAgain = bindings.close({ sessionId: 'S-open', meta: meta() })
    assert.equal(closedAgain.ok, true)
    assert.equal(closedAgain.value, true)
    assert.equal(
      instances.diagnostics().unboundLiveSessions,
      2,
      'with every row closed, both live sessions are unbound',
    )

    const reclosing = bindings.close({ sessionId: 'S-closed', meta: meta() })
    assert.equal(reclosing.ok, true)
    assert.equal(reclosing.value, false, 'closing a row that is already closed changes nothing')
    assert.equal(bindings.bindingOf('S-closed').closedAt, 7_500, 'and does not re-stamp it')
  } finally {
    restarted.close()
  }
})
