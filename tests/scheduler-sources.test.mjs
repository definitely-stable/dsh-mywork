/**
 * Durable team state -> scheduler projection sources.
 *
 * The controller owns the projection of one scheduler observation; the durable
 * workspaces and identities are owned by the team-state store. What these tests
 * pin is the one distinction the projection exists for: "nobody is declared"
 * (the table is empty, the source answers `[]`) and "the store is not composed"
 * (there is no truthful answer, and the source fails closed) are different
 * facts. A source that returned `[]` for the second one would let an incomplete
 * controller look like a healthy idle deployment.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('scheduler-sources tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** One resolved workspace row, shaped as `SchedulerWorkspaceState` requires. */
function workspace(workspaceId, overrides = {}) {
  return {
    workspaceId,
    enabled: true,
    agentIds: ['Neo-1'],
    root: `H:/repo/${workspaceId}`,
    harnessPolicy: 'workspace-write',
    pools: { workers: { minActive: 1, maxActive: 4 }, reviewers: { minActive: 1, maxActive: 2 } },
    roles: { 'Neo-worker': { maxActive: 4 } },
    limits: { maxWorkers: 4, maxReviewers: 2 },
    budget: { maxTokensPerTask: 100_000, maxAttempts: 3 },
    ledgers: [{
      scope: 'task',
      consumption: {
        tokens: { kind: 'known', value: 1_024 },
        cost: { kind: 'known', value: 0.25 },
        attempts: 1,
        reviewLoops: 0,
        plannerCalls: 0,
        steps: 4,
      },
    }],
    ...overrides,
  }
}

/** One durable identity row, shaped as `SchedulerAgent` requires. */
function agent(id, overrides = {}) {
  return {
    identity: {
      id,
      name: `${id} the worker`,
      roleId: 'Neo-worker',
      blueprintId: 'BP-worker',
      blueprintRevision: 3,
      status: 'sleeping',
      workspaceOverlays: ['W-1'],
      sessionRefs: ['S-1'],
      performanceRefs: [],
      experienceRefs: [],
      learningProvenance: ['manual'],
      revision: 7,
    },
    role: {
      id: 'Neo-worker',
      contract: {
        purpose: 'execute one attempt of a task',
        requiredCapabilities: ['workspace.write'],
        workflowPermissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'git.read', 'git.write'],
        prohibitedActions: ['approve own work'],
        outputContract: 'a committed attempt with its evidence',
        reviewContract: 'a reviewer that is not this identity',
      },
      contractRevision: 1,
      strategy: {
        researchApproach: ['read the task', 'read the tests'],
        strategyModules: [],
        modelPolicy: { preferred: 'deepseek/v4.1-flash', fallback: [], escalation: [] },
        skillPolicy: { allowed: [], denied: [] },
        learningPolicy: { strategyEvolution: false, memoryPromotion: false },
      },
      strategyRevision: 1,
    },
    blueprint: {
      id: 'BP-worker',
      revision: 3,
      roleId: 'Neo-worker',
      modelPolicy: { preferred: 'deepseek/v4.1-flash', fallback: [], escalation: [] },
      reasoning: 'medium',
      preset: 'default',
      permissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'git.read', 'git.write'],
      skills: [],
      pool: 'workers',
    },
    ...overrides,
  }
}

/** A store double whose snapshots are fresh per call, as the store contract requires. */
function store(rows = {}) {
  const calls = { workspaces: 0, agents: 0 }
  return {
    calls,
    workspaces() {
      calls.workspaces += 1
      return [...(rows.workspaces ?? [])]
    },
    agents() {
      calls.agents += 1
      return [...(rows.agents ?? [])]
    },
  }
}

test('an uncomposed team-state store is unavailable, never an empty team', () => {
  const workspaces = controller.createWorkspaceSchedulerSource(() => undefined)
  const agents = controller.createAgentSchedulerSource(() => undefined)

  assert.throws(
    () => workspaces.read(),
    error => controller.isControllerRuntimeError(error)
      && error.code === 'state-unavailable'
      && error.details.source === 'workspaces',
  )
  assert.throws(
    () => agents.read(),
    error => controller.isControllerRuntimeError(error)
      && error.code === 'state-unavailable'
      && error.details.source === 'agents',
  )
})

test('a source built without a store resolver is refused at construction', () => {
  assert.throws(
    () => controller.createWorkspaceSchedulerSource(undefined),
    error => error instanceof TypeError && /resolver/.test(error.message),
  )
  assert.throws(
    () => controller.createAgentSchedulerSource('team-state'),
    error => error instanceof TypeError && /resolver/.test(error.message),
  )
})

test('an empty table is an honest empty collection, not a missing source', () => {
  const empty = store()
  const workspaces = controller.createWorkspaceSchedulerSource(() => empty)
  const agents = controller.createAgentSchedulerSource(() => empty)

  const workspaceRows = workspaces.read()
  const agentRows = agents.read()
  assert.deepEqual(workspaceRows, [])
  assert.deepEqual(agentRows, [])
  assert.equal(Object.isFrozen(workspaces), true, 'the port the projection holds must not be replaceable')
  assert.equal(Object.isFrozen(workspaceRows), true)
  assert.equal(Object.isFrozen(agentRows), true)
  assert.equal(empty.calls.workspaces, 1)
  assert.equal(empty.calls.agents, 1)
})

test('resolution is lazy: a store composed after the port was built becomes visible', () => {
  let composed
  const workspaces = controller.createWorkspaceSchedulerSource(() => composed)

  assert.throws(() => workspaces.read(), error => error.code === 'state-unavailable')

  composed = store({ workspaces: [workspace('W-1')] })
  assert.deepEqual(workspaces.read().map(row => row.workspaceId), ['W-1'])
  assert.equal(composed.calls.workspaces, 1)
})

test('every read re-resolves the store, so a store dropped at shutdown fails closed again', () => {
  let composed = store({ agents: [agent('Neo-1')] })
  const agents = controller.createAgentSchedulerSource(() => composed)

  assert.deepEqual(agents.read().map(row => row.identity.id), ['Neo-1'])

  // What the composition root does when the controller stops leading: the store
  // handle is dropped, and the very next read must refuse rather than answer
  // from a database this deployment no longer owns.
  composed = undefined
  assert.throws(
    () => agents.read(),
    error => error.code === 'state-unavailable' && error.details.source === 'agents',
  )
})

test('the workspace source hands the store snapshot through, in store order', () => {
  const rows = [workspace('W-2', { enabled: false }), workspace('W-1')]
  const workspaces = controller.createWorkspaceSchedulerSource(() => store({ workspaces: rows }))

  const first = workspaces.read()
  assert.deepEqual(first, rows)
  assert.deepEqual(first.map(row => row.workspaceId), ['W-2', 'W-1'], 'the source orders nothing: the store owns the order')
  assert.equal(Object.isFrozen(first), true)
  assert.notEqual(workspaces.read(), first, 'each read takes its own snapshot instead of caching the last one')

  // Disabling a workspace is durable state, not a filter this source may apply:
  // whether a disabled workspace can be filled is the scheduler policy's call.
  assert.equal(first[0].enabled, false)
  assert.deepEqual(first[0].budget, rows[0].budget)
})

test('the agent source hands identity, role, and blueprint through untouched', () => {
  const reviewer = agent('Neo-2')
  reviewer.blueprint = { ...reviewer.blueprint, pool: 'reviewers' }
  const rows = [agent('Neo-1'), reviewer]
  const agents = controller.createAgentSchedulerSource(() => store({ agents: rows }))

  const observed = agents.read()
  assert.deepEqual(observed, rows)
  assert.equal(Object.isFrozen(observed), true)
  assert.deepEqual(
    Object.keys(observed[0]),
    ['identity', 'role', 'blueprint'],
    'a scheduler agent is exactly the durable identity, its role, and its blueprint',
  )
  assert.equal(observed[1].blueprint.pool, 'reviewers')
})

test('the two sources resolve independently', () => {
  const composed = store({ workspaces: [workspace('W-1')] })
  const workspaces = controller.createWorkspaceSchedulerSource(() => composed)
  const agents = controller.createAgentSchedulerSource(() => undefined)

  assert.deepEqual(workspaces.read().map(row => row.workspaceId), ['W-1'])
  assert.throws(
    () => agents.read(),
    error => error.details.source === 'agents',
    'one composed source must not make its sibling read as empty',
  )
  assert.equal(composed.calls.workspaces, 1)
})

test('a composed source over an uncomposed store fails the projection read, not the observation', async () => {
  const graph = {
    async ready() {
      return []
    },
    async get(id) {
      throw new Error(`no fixture task ${id}`)
    },
  }
  const catalog = { read: () => ({ providers: [], models: [], outages: [] }) }
  const agentRows = [agent('Neo-1')]

  // Every port exists, so the projection reports no missing *source*; the
  // workspaces store itself is absent, which is a state failure, and it must
  // surface as one instead of as an empty workspaces collection.
  const incomplete = controller.createSchedulerStateProjection({
    graph,
    catalog,
    sources: {
      reviews: { read: () => [] },
      instances: { read: () => [] },
      agents: controller.createAgentSchedulerSource(() => store({ agents: agentRows })),
      workspaces: controller.createWorkspaceSchedulerSource(() => undefined),
    },
  })
  assert.deepEqual(incomplete.missingSources(), [], 'the port is composed; the state is what is missing')

  await assert.rejects(
    incomplete.read(),
    error => controller.isControllerRuntimeError(error)
      && error.code === 'state-unavailable'
      && error.details.source === 'workspaces',
  )

  // The positive control: the same four ports over a composed store observe
  // exactly the durable rows, and nothing here fabricates an instance.
  const composed = controller.createSchedulerStateProjection({
    graph,
    catalog,
    sources: {
      reviews: { read: () => [] },
      instances: { read: () => [] },
      agents: controller.createAgentSchedulerSource(() => store({ agents: agentRows })),
      workspaces: controller.createWorkspaceSchedulerSource(() => store({ workspaces: [workspace('W-1')] })),
    },
  })
  const observed = await composed.read()
  assert.deepEqual(observed.workspaces.map(row => row.workspaceId), ['W-1'])
  assert.deepEqual(observed.agents.map(row => row.identity.id), ['Neo-1'])
  assert.deepEqual(observed.instances, [], 'instances stay an explicit empty observation in this slice')
})
