/**
 * Durable team state: the declared workspaces and identities the scheduler
 * projection reads (slice "Runtime Composition: authority → sources").
 *
 * The controller owns the tables; nothing in this slice declares a team yet, so
 * every scenario below writes the rows the way the declaring slice will and then
 * reads them back through the public surface. Five facts are pinned here:
 *
 * - an empty table is `[]` — "nobody declared a workspace" — and never a
 *   substituted default;
 * - a row that is stored is returned **whole**: every required field came from
 *   the row, an optional field the declarer left `NULL` is absent, and a
 *   declarer that stated `[]` gets `[]` back;
 * - a row that cannot be read faithfully makes the read refuse with a typed
 *   `state-unavailable`, naming the row and the field — it is never skipped and
 *   never repaired with `0`, `false`, or an empty list;
 * - the reads take no transaction (R-56): they are served inside an open store
 *   transaction and while a parallel writer holds the write lock, and a read the
 *   store cannot serve — a closed store, or an installed surface that opens a
 *   transaction where one is already open — is a typed `state-unavailable` whose
 *   `details.reason` names which of the two it is, so no raw store error reaches
 *   a scheduler tick;
 * - the migration's version comes from the allocator (F-63), so the journal
 *   names `team-state` at the number the allocator handed out.
 */

import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  blueprintFixture,
  contracts,
  evidence,
  execution,
  identityFixture,
  lease,
  planner,
  repoRoot,
  roleFixture,
  storage,
} from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

/** Root every scenario below works in; never the user's home. */
const workRoot = join(repoRoot, '.tmp', 'team-state')

/** The base migration set the composition root assembles (F-18/F-29). */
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
 * Open one state database whose team-state migration was numbered by the
 * allocator, the way `createMyWorkApplication` numbers it.
 */
async function openState(name) {
  const dir = scenario(name)
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  const allocator = controller.createMigrationAllocator(book)
  const version = allocator.allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })
  const store = await storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([baseMigrations, [controller.createTeamStateMigration(version)]]),
  })
  return { store, book, version }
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

/**
 * Open the store at one exact path, with the team-state migration numbered by
 * the allocator.
 *
 * The version is asked for in the book beside the store and the book is closed
 * at once: this helper exists for scenarios that need the *same* database on two
 * connections, where `.tmp/team-state/<name>/state.sqlite` is the thing they
 * share.
 */
async function openStateAt(path, dir) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  try {
    const version = controller.createMigrationAllocator(book)
      .allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })
    return await storage.openStore({
      path,
      migrations: storage.canonicalMigrations([baseMigrations, [controller.createTeamStateMigration(version)]]),
    })
  } finally {
    book.close()
  }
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

/**
 * Insert one workspace declaration through the store's own write transaction.
 *
 * `null` is the declarer stating nothing: the column stays NULL, which is the
 * only thing this store reads as "absent".
 */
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

test('the harness-policy CHECK is the literal the migration shipped with, and still the contract list', async () => {
  // A policy added to the contract needs a migration of its own: the shipped one
  // must create the same table on a fresh database as it did on the first.
  assert.equal(
    controller.HARNESS_POLICY_CHECK,
    `(${contracts.HARNESS_POLICIES.map(policy => `'${policy}'`).join(', ')})`,
    'HARNESS_POLICIES changed: add a migration that widens the CHECK instead of editing this one',
  )
  await withState('frozen-check', ({ store }) => {
    const sql = store.read(reader => reader.get('SELECT sql FROM sqlite_master WHERE name = ?', controller.TEAM_WORKSPACE_TABLE)).sql
    assert.ok(sql.includes(`harness_policy IN ${controller.HARNESS_POLICY_CHECK}`), sql)
  })
})

test('an empty table is an empty declaration, and it is a frozen snapshot', async () => {
  await withState('empty', ({ store }) => {
    const team = controller.createTeamStateStore(store)
    const workspaces = team.workspaces()
    const agents = team.agents()

    assert.deepEqual(workspaces, [], 'nobody declared a workspace')
    assert.deepEqual(agents, [], 'nobody declared an identity')
    assert.equal(Object.isFrozen(workspaces), true)
    assert.equal(Object.isFrozen(agents), true)
  })
})

test('a declared workspace is read whole, in a stable order by workspaceId', async () => {
  await withState('workspaces', ({ store }) => {
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-2', enabled: 0 }))
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-1' }))
    const team = controller.createTeamStateStore(store)

    const observed = team.workspaces()
    assert.deepEqual(observed, [
      {
        workspaceId: 'W-1',
        enabled: true,
        root: 'H:\\Repo\\DSH-MyWork',
        harnessPolicy: 'workspace-write',
        pools: { workers: { minActive: 1, maxActive: 4 }, reviewers: { minActive: 0, maxActive: 2 } },
        roles: { 'backend-developer': { maxActive: 2 }, 'code-reviewer': { maxActive: 1 } },
        budget: { maxAttempts: 3, workspaceDailyBudget: 0 },
        ledgers: [{ scope: 'workspace-day', consumption: consumption() }],
      },
      {
        workspaceId: 'W-2',
        enabled: false,
        root: 'H:\\Repo\\DSH-MyWork',
        harnessPolicy: 'workspace-write',
        pools: { workers: { minActive: 1, maxActive: 4 }, reviewers: { minActive: 0, maxActive: 2 } },
        roles: { 'backend-developer': { maxActive: 2 }, 'code-reviewer': { maxActive: 1 } },
        budget: { maxAttempts: 3, workspaceDailyBudget: 0 },
        ledgers: [{ scope: 'workspace-day', consumption: consumption() }],
      },
    ])
    assert.equal(
      Object.hasOwn(observed[0], 'agentIds'),
      false,
      'a NULL roster is "not declared", never an empty roster',
    )
    assert.equal(Object.hasOwn(observed[0], 'limits'), false, 'a NULL limit set is not declared')
    assert.equal(Object.hasOwn(observed[0], 'scheduling'), false, 'a NULL scheduling entry is not declared')
    assert.equal(observed[0].enabled, true, 'the stored 1 is the declared boolean, not a default')
    assert.equal(observed[1].enabled, false, 'the stored 0 is the declared boolean, not a missing one')
  })
})

test('a declared roster and limit set are read as declared, including an empty roster', async () => {
  await withState('optional', ({ store }) => {
    declareWorkspace(store, workspaceRow({
      workspaceId: 'W-stated',
      agentIds: ['Neo-1'],
      limits: { maxWorkers: 2 },
      scheduling: { weight: 1.5, maxWorkers: 3 },
    }))
    declareWorkspace(store, workspaceRow({ workspaceId: 'W-empty-roster', agentIds: [] }))
    const team = controller.createTeamStateStore(store)

    // The read is ordered by workspaceId, and "W-empty-roster" sorts before
    // "W-stated": resolve each row by its id instead of by position, so the
    // assertions below are about what was declared, not about sort order.
    const byId = new Map(team.workspaces().map(workspace => [workspace.workspaceId, workspace]))
    const stated = byId.get('W-stated')
    const emptyRoster = byId.get('W-empty-roster')
    assert.deepEqual(stated.agentIds, ['Neo-1'])
    assert.deepEqual(stated.limits, { maxWorkers: 2 }, 'the limit the declarer stated, and only that one')
    assert.deepEqual(stated.scheduling, { weight: 1.5, maxWorkers: 3 })
    assert.deepEqual(emptyRoster.agentIds, [], 'a declarer that stated an empty roster gets an empty roster back')
    assert.equal(Object.hasOwn(emptyRoster, 'limits'), false)
  })
})

test('a declared identity is read with the role and blueprint it resolved', async () => {
  await withState('agents', ({ store }) => {
    declareAgent(store, agentRow())
    const team = controller.createTeamStateStore(store)

    const observed = team.agents()
    assert.deepEqual(observed, [{
      identity: identityFixture(),
      role: roleFixture(),
      blueprint: blueprintFixture(),
    }])
    assert.equal(Object.isFrozen(observed[0]), true)
    assert.equal(Object.isFrozen(observed[0].identity), true)
    assert.equal(Object.isFrozen(observed[0].role.strategy.modelPolicy.fallback), true)
  })
})

test('every read returns a fresh snapshot the caller cannot write through', async () => {
  await withState('snapshots', ({ store }) => {
    declareWorkspace(store, workspaceRow())
    declareAgent(store, agentRow())
    const team = controller.createTeamStateStore(store)

    const first = team.workspaces()
    const second = team.workspaces()
    assert.notEqual(first, second, 'a later read does not hand back the earlier array')
    assert.notEqual(first[0], second[0], 'a later read does not hand back the earlier row')
    assert.deepEqual(first, second)

    assert.throws(() => { first[0].enabled = false }, TypeError, 'the snapshot is frozen')
    assert.deepEqual(team.workspaces()[0].enabled, true, 'and a mutation attempt changed nothing')

    const agentsFirst = team.agents()
    assert.notEqual(agentsFirst, team.agents())
    assert.equal(agentsFirst[0].identity.id, 'Neo-1', 'the identity is the one that was declared')
  })
})

test('a declaration that contradicts itself is refused, never repaired or skipped', async () => {
  await withState('contradiction', ({ store }) => {
    declareAgent(store, agentRow({ agentId: 'Neo-2', identity: identityFixture({ id: 'Neo-2' }) }))
    declareAgent(store, agentRow({
      agentId: 'Neo-3',
      identity: identityFixture({ id: 'Neo-3', blueprintRevision: 18 }),
    }))
    const team = controller.createTeamStateStore(store)

    assert.throws(
      () => team.agents(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'state-unavailable'
        && error.details.source === 'agents'
        && error.details.id === 'Neo-3'
        && error.details.field === 'identity.blueprintRevision'
        && error.details.reason === undefined,
      'the row whose identity resolved another blueprint revision is refused, not read with either half',
    )
  })
})

test('team-state reads take no transaction, so an open transaction and a parallel writer are no obstacle', async () => {
  await withState('no-transaction', ({ store }) => {
    declareWorkspace(store, workspaceRow())
    const team = controller.createTeamStateStore(store)

    // Inside an open store transaction the read is served, not refused: the
    // default surface runs on the store's connection without a `BEGIN`.
    const insideTransaction = store.transaction(() => team.workspaces())
    assert.equal(insideTransaction.length, 1, 'a read inside an open transaction is served, not refused')
    assert.equal(insideTransaction[0].workspaceId, 'W-1')

    // The negative control, on the other half of the surface: nesting a *write*
    // transaction is refused exactly as it was. Reads stopped taking the lock;
    // writes did not change.
    assert.throws(
      () => store.transaction(() => store.transaction(tx => tx.run('SELECT 1'))),
      error => storage.isStorageError(error) && error.code === 'transaction-conflict',
      'a nested write transaction is still refused',
    )
  })

  // A second connection on the same database holds the write lock while the
  // first one reads: that is a scheduler tick next to a writer.
  const dir = scenario('parallel-writer')
  const path = join(dir, 'state.sqlite')
  const writer = await openStateAt(path, dir)
  const reader = await openStateAt(path, dir)
  try {
    declareWorkspace(writer, workspaceRow({ workspaceId: 'W-writer' }))
    const team = controller.createTeamStateStore(reader)

    const observed = writer.transaction(tx => {
      tx.run(
        `INSERT INTO ${controller.TEAM_WORKSPACE_TABLE} `
          + '(workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers) '
          + "VALUES ('W-uncommitted', 1, NULL, '/tmp/declared', 'read-only', '{}', '{}', NULL, NULL, '{}', '[]')",
      )
      // The write lock is held right now. A read that opened its own write
      // transaction would wait for it and fail `busy` after the timeout; this
      // read answers with the committed declaration instead.
      return team.workspaces()
    })
    assert.deepEqual(
      observed.map(workspace => workspace.workspaceId),
      ['W-writer'],
      'the reader answered under the writer lock, and saw only the committed declaration',
    )
    assert.deepEqual(
      team.workspaces().map(workspace => workspace.workspaceId),
      ['W-uncommitted', 'W-writer'],
      'and the committed write once the writer left, still with no transaction on the reading side',
    )
  } finally {
    reader.close()
    writer.close()
  }
})

test('a durable identity that carries a runtime handle is refused by name (ADR-004)', async () => {
  await withState('runtime-handle', ({ store }) => {
    declareAgent(store, agentRow({ identity: identityFixture({ sessionId: 'S-live' }) }))
    const team = controller.createTeamStateStore(store)

    assert.throws(
      () => team.agents(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'state-unavailable'
        && error.details.id === 'Neo-1'
        && error.details.field === 'identity.sessionId'
        // The message is what distinguishes this branch from requireClosed(),
        // which refuses the same field with the same id/source/field: without
        // it this test passes even when the ADR-004 check is deleted (review M1).
        && /is a runtime handle/.test(error.message),
      'the handle is refused as a runtime handle, not as one anonymous unknown field',
    )
  })
})

test('a database the read cannot answer from is a typed read-failed, not a raw SQL error', async () => {
  await withState('read-failed', ({ store }) => {
    declareWorkspace(store, workspaceRow())
    const team = controller.createTeamStateStore(store)
    assert.equal(team.workspaces().length, 1, 'the declaration is readable first')

    // A partial or damaged database is what a read has to survive: the table the
    // source names is gone, so the statement itself fails.
    store.transaction(tx => tx.exec(`DROP TABLE ${controller.TEAM_WORKSPACE_TABLE}`))

    assert.throws(
      () => team.workspaces(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'state-unavailable'
        && error.details.source === 'workspaces'
        && error.details.reason === 'read-failed'
        && error.cause !== undefined,
      'a failing statement is reported as an unreadable state, with the store error as its cause',
    )
  })
})

test('an executor that opens a transaction where one is already open is still a typed refusal', async () => {
  await withState('installed-transaction-executor', ({ store }) => {
    declareWorkspace(store, workspaceRow())
    // The surface an earlier build used: a caller may still install it, and its
    // `transaction-conflict` must be reported the same typed way it was then.
    const team = controller.createTeamStateStore(store, { executor: body => store.transaction(body) })

    assert.throws(
      () => store.transaction(() => team.workspaces()),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'state-unavailable'
        && error.details.source === 'workspaces'
        && error.details.reason === 'transaction-conflict',
      'the reason vocabulary is preserved for an installed surface that takes a transaction',
    )
    assert.equal(team.workspaces().length, 1, 'and the installed surface is served outside the transaction')
  })
})

test('a read the store cannot serve is a typed refusal, not a raw store error', async () => {
  const { store, book } = await openState('closed-store')
  try {
    const team = controller.createTeamStateStore(store)
    store.close()
    assert.throws(
      () => team.agents(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'state-unavailable'
        && error.details.source === 'agents'
        && error.details.reason === 'store-closed',
      'a closed store is reported as an unreadable state, not as a store failure',
    )
  } finally {
    book.close()
  }
})

test('a caller can install the statement surface the reads run through', async () => {
  await withState('executor', ({ store }) => {
    declareWorkspace(store, workspaceRow())
    let calls = 0
    const team = controller.createTeamStateStore(store, {
      executor: body => {
        calls += 1
        return body({ exec: () => {}, run: () => 0, get: () => undefined, all: () => [] })
      },
    })

    assert.deepEqual(team.workspaces(), [], 'the installed surface is the one that answers')
    assert.equal(calls, 1, 'and it answered once, with no fall back to the store transaction')
  })
})

test('a document the contract does not define is refused by name', async () => {
  await withState('unknown-field', ({ store }) => {
    declareWorkspace(store, workspaceRow({ budget: { maxAttempt: 3 } }))
    const team = controller.createTeamStateStore(store)

    assert.throws(
      () => team.workspaces(),
      error => controller.isControllerRuntimeError(error)
        && error.code === 'state-unavailable'
        && error.details.source === 'workspaces'
        && error.details.id === 'W-1'
        && error.details.field === 'budget.maxAttempt',
      'a limit nobody can check is not read as "no limit declared"',
    )
  })
})

test('the version comes from the allocator and the journal names team-state', async () => {
  await withState('version', ({ store, version }) => {
    assert.equal(controller.TEAM_STATE_SCHEMA_NAME, 'team-state')
    assert.equal(controller.TEAM_STATE_ALLOCATION_KEY, 'team-state')
    assert.equal(
      store.migrations.find(row => row.name === controller.TEAM_STATE_SCHEMA_NAME).version,
      version,
      'the journal records the number the allocator handed out',
    )
    assert.ok(version >= 1, `expected an allocated version, received ${String(version)}`)
    assert.equal(
      typeof controller.createTeamStateStore(store).workspaces,
      'function',
      'the tables opened with the allocated migration',
    )
  })
})

test('a version that is not the allocator\'s is refused before it reaches the store', () => {
  for (const version of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, '7', undefined, null]) {
    assert.throws(
      () => controller.createTeamStateMigration(version),
      TypeError,
      `createTeamStateMigration(${String(version)}) must be refused`,
    )
  }
  assert.equal(controller.createTeamStateMigration(7).name, 'team-state')
  assert.equal(controller.createTeamStateMigration(7).version, 7)
})

test('a missing store is a TypeError, and an uncomposed source is not an empty team', async () => {
  assert.throws(() => controller.createTeamStateStore(undefined), TypeError)
  assert.throws(() => controller.createTeamStateStore({}), TypeError)

  const workspaces = controller.createWorkspaceSchedulerSource(() => undefined)
  assert.throws(
    () => workspaces.read(),
    error => controller.isControllerRuntimeError(error)
      && error.code === 'state-unavailable'
      && error.details.source === 'workspaces',
  )
  const agents = controller.createAgentSchedulerSource(() => undefined)
  assert.throws(
    () => agents.read(),
    error => controller.isControllerRuntimeError(error)
      && error.code === 'state-unavailable'
      && error.details.source === 'agents',
  )
})

test('the declared store feeds the scheduler sources it is composed into', async () => {
  await withState('sources', async ({ store }) => {
    declareWorkspace(store, workspaceRow())
    declareAgent(store, agentRow())
    const team = controller.createTeamStateStore(store)

    const workspaces = controller.createWorkspaceSchedulerSource(() => team)
    const agents = controller.createAgentSchedulerSource(() => team)

    assert.deepEqual(workspaces.read(), team.workspaces())
    assert.deepEqual(agents.read(), team.agents())
    assert.notEqual(workspaces.read(), team.workspaces(), 'the source hands out its own snapshot')
  })
})
