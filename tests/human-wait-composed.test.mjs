/**
 * The waiting-human lifecycle in the production composition (T08-C; plan 24
 * §7.4, §T08 `:411`; review finding BLOCKER-1).
 *
 * `worker-restart.test.mjs` builds the worker by hand, so it proved the yield
 * branch but not the composition: the production root's `createWorker` is what
 * supplies `waits` and `readDecision`, and a composition that forgot one of them
 * would refuse every real yield with `ADAPTER_UNAVAILABLE` — or worse, settle an
 * attempt that asked a person. These tests drive the real
 * `createMyWorkApplication` over a throwaway `DSH_HOME`: a decision admitted by
 * the real scheduler, claimed by the real saga, run by the real worker, with the
 * attempt-run port answering a yield exactly as the production port would when
 * its durable probe finds a pending decision.
 *
 * Two facts are asserted, and both are read from the database rather than from
 * the report:
 * - a real yield writes the `attempt_wait` row, leaves the attempt
 *   `waiting-human` and unsettled (it keeps its task and lease), and the
 *   scheduler projection charges the attempt with no pool slot;
 * - a yield whose decision cannot be read is **refused instead of settled**: the
 *   attempt stays live for recovery, because a run that asked a person must never
 *   be reported as finished.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('human-wait-composed')
assertScratchHome()

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)
const { createAttemptFakes } = await import('./lib/attempt-fakes.mjs')

const LEASE_MS = 3_000
const START_MS = 1_000
const WORKSPACE_ID = 'W-1'
const REPOSITORY = repoRoot
const OPERATION_ID = 'scheduler-claim:T-1:r1:Neo-1'
const ATTEMPT_ID = `attempt-${OPERATION_ID}`
const DECISION_ID = 'D-yield-composed-1'
const MODEL_POLICY = Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] })

const homes = []
const started = []

after(async () => {
  for (const app of started) {
    try { await app.stop() } catch (error) { process.stderr.write(`human-wait-composed: stop failed: ${error.message}\n`) }
  }
  for (const dir of homes) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) } catch { /* assertion done */ }
  }
})

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-human-wait-composed-'))
  homes.push(dir)
  return dir
}

function appAt(home, clock, options = {}) {
  const app = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS, ...options })
  started.push(app)
  return app
}

/** The worker role/blueprint/identity the fixture declares (shape from the scheduler's own reads). */
function workerRole() {
  return {
    id: 'backend-developer',
    contractRevision: 4,
    strategyRevision: 7,
    contract: {
      purpose: 'Implement backend changes',
      requiredCapabilities: ['workspace.read', 'shell'],
      workflowPermissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
      prohibitedActions: ['approve own work'],
      outputContract: 'A diff plus the commands that verify it',
      reviewContract: 'An independent reviewer sees the diff and the evidence',
    },
    strategy: {
      researchApproach: ['read the failing test first'],
      strategyModules: ['small-diff'],
      modelPolicy: MODEL_POLICY,
      skillPolicy: { allowed: ['testing'], denied: [] },
      learningPolicy: { strategyEvolution: true, memoryPromotion: false },
    },
  }
}

function workerBlueprint() {
  return {
    id: 'backend-developer-default',
    revision: 17,
    roleId: 'backend-developer',
    modelPolicy: MODEL_POLICY,
    reasoning: 'high',
    preset: 'worker-composition-e2e',
    permissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
    skills: [],
    pool: 'workers',
  }
}

function workerAgent() {
  return {
    identity: {
      id: 'Neo-1',
      name: 'Neo-1',
      roleId: 'backend-developer',
      blueprintId: 'backend-developer-default',
      blueprintRevision: 17,
      status: 'sleeping',
      workspaceOverlays: [],
      sessionRefs: [],
      performanceRefs: [],
      experienceRefs: [],
      learningProvenance: [],
      revision: 3,
    },
    role: workerRole(),
    blueprint: workerBlueprint(),
  }
}

function workerWorkspace() {
  return {
    workspaceId: WORKSPACE_ID,
    enabled: true,
    root: REPOSITORY,
    harnessPolicy: 'workspace-write',
    pools: { workers: { minActive: 0, maxActive: 6 }, reviewers: { minActive: 0, maxActive: 2 } },
    roles: {},
    limits: { maxWorkers: 4, maxReviewers: 2 },
    budget: {},
    ledgers: [],
  }
}

/** The graph the tick decides against: one ready task that stops being ready after the first launch. */
function taskGraphFixture() {
  let ready = true
  return {
    stopReady() { ready = false },
    port: {
      capabilities: async () => ({}),
      ready: async () => (ready ? [{ id: 'T-1' }] : []),
      blocked: async () => [],
      get: async () => ({
        id: 'T-1', workspaceId: WORKSPACE_ID, title: 'Task 1', description: 'Do the work',
        state: ready ? 'ready' : 'assigned', revision: 1, dependsOn: [],
      }),
      claim: async () => ({ won: true }),
      transition: async () => ({ id: 'T-1', state: 'assigned', revision: 2, dependsOn: [] }),
      dependencies: async () => [],
      mutatePlan: async () => ({ applied: false }),
      doctor: async () => [],
    },
  }
}

/** Mounted `taskgraph` + `model-catalog`, so the tick can route a decision at all. */
function gateAdapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'human-wait-composed-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'human-wait-composed-catalog',
    contractVersion: adapterSdk.portContractVersion('model-catalog'),
    capabilities: {},
    create: () => ({ listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], listModels: async () => [] }),
  })
  return registry
}

function workerSources() {
  return { reviews: { read: () => [] }, instances: { read: () => [] } }
}

/**
 * A home prepared by a setup application: the declared team, and — when asked —
 * the pending decision the yield will be bound to. The decision is written
 * **before** the application under test starts, because the yield happens during
 * its activation tick and `readDecision` reads the durable row.
 */
async function preparedHome(clock, instanceId, options = {}) {
  const home = tempHome()
  const setup = appAt(home, clock, { instanceId })
  await setup.start()
  const agent = workerAgent()
  const workspace = workerWorkspace()
  const decisions = controller.createHumanDecisionStore({
    store: setup.store,
    clock,
    currentEpoch: () => 1,
  })
  setup.store.transaction(tx => {
    tx.run(
      `INSERT INTO ${controller.TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)`,
      agent.identity.id, JSON.stringify(agent.identity), JSON.stringify(agent.role), JSON.stringify(agent.blueprint),
    )
    tx.run(
      `INSERT INTO ${controller.TEAM_WORKSPACE_TABLE} `
        + '(workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      workspace.workspaceId, workspace.enabled ? 1 : 0, null, workspace.root, workspace.harnessPolicy,
      JSON.stringify(workspace.pools), JSON.stringify(workspace.roles), JSON.stringify(workspace.limits),
      null, JSON.stringify(workspace.budget), JSON.stringify(workspace.ledgers),
    )
  })
  let decision
  if (options.decision === true) {
    const requested = decisions.requestDecision({
      decisionId: DECISION_ID,
      workspaceId: WORKSPACE_ID,
      gate: 'release',
      question: 'Continue the attempt?',
      choices: ['approve', 'reject'],
      reasonRequired: [],
      deadlineAt: clock.now() + 600_000,
      bindings: { taskId: 'T-1', attemptId: ATTEMPT_ID },
    }, { operationId: 'op-prepare-decision', correlationId: 'prepare' })
    assert.equal(requested.ok, true, requested.ok ? '' : `${requested.error.code}: ${requested.error.message}`)
    decision = requested.value
    assert.equal(decision.state, 'pending')
  }
  await setup.stop()
  return home
}

/** Every raw row of a table through the application's store. */
function rawRows(app, sql, ...params) {
  return app.store.read(reader => reader.all(sql, ...params).map(row => ({ ...row })))
}

/** Wait until a predicate holds (the activation tick is asynchronous). */
async function waitFor(predicate, what, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * One composed attempt whose run port answers a yield.
 *
 * The port is the recording fake's `run` replaced by a yield answer: everything
 * else (worktree, context, session identity) is the standard fake, and the
 * production worker under test is the one the composition root builds.
 */
function yieldingPipeline(fakes, clock) {
  const runRequests = [];
  return {
    runRequests,
    attemptRun: {
      ...fakes.run,
      run: async (request, callMeta) => {
        runRequests.push(request);
        return core.ok(Object.freeze({
        runId: request.runId,
        attemptId: request.attemptId,
        report: 'yielded',
        decisionId: DECISION_ID,
        sessionId: 'session-attempt-1',
        boundary: { turnFloor: 0, endTurn: 1, endKind: 'completed', observedAt: clock.now() },
          artifactRefs: Object.freeze([]),
        }), callMeta);
      },
    },
    attemptIsolation: Object.freeze({ worktrees: fakes.worktrees, repository: REPOSITORY, git: fakes.git }),
    attemptContext: fakes.context,
  }
}

test('T08-C composed: a real yield writes the durable wait, leaves the attempt unsettled, and charges no pool slot', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = await preparedHome(clock, 'wait-composed', { decision: true })
  const graph = taskGraphFixture()
  const fakes = createAttemptFakes({ worktreeRoot: join(home, 'worktrees') })
  const pipeline = yieldingPipeline(fakes, clock)
  const app = appAt(home, clock, {
    instanceId: 'wait-composed',
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...pipeline,
  })
  try {
    assert.equal(app.attempts.composed, true, 'the case needs the full three-seam pipeline')
    await app.start()
    await waitFor(() => app.attempts.entries().length === 1, 'the launch record of the yield')
    const launched = app.attempts.entries().at(-1)
    assert.equal(launched.outcome, 'launched', JSON.stringify(launched))
    assert.equal(launched.decisionId, DECISION_ID, 'the launch record names the decision the run yielded to')

    const attempt = rawRows(app, 'SELECT state, settled_at, revision FROM attempt WHERE attempt_id = ?', ATTEMPT_ID)[0]
    assert.equal(attempt.state, 'waiting-human', 'the worker wrote the non-terminal suspension')
    assert.equal(attempt.settled_at, null, 'a wait is not a settlement: the attempt keeps its task and lease')
    const waits = rawRows(app, 'SELECT decision_id, state, session_id, end_turn FROM attempt_wait WHERE attempt_id = ?', ATTEMPT_ID)
    assert.equal(waits.length, 1, 'exactly one durable wait row')
    assert.equal(waits[0].state, 'open')
    assert.equal(waits[0].decision_id, DECISION_ID)
    assert.equal(waits[0].session_id, 'session-attempt-1')

    // Capacity: the projection must see the durable wait after the launch returned —
    // no in-memory ids take part (D-24). The attempt counts; the pool slot is free.
    graph.stopReady()
    const tick = await app.scheduler.reconcile()
    assert.equal(tick.occupancy.activeAttempts, 1, 'the waiting attempt still counts against maxAttempts')
    assert.equal(tick.occupancy.pools[policyPool()] ?? 0, 0, 'and holds no worker pool slot')
    assert.equal(tick.occupancy.llmCalls, 0, 'and no model call')

    // No automatic repeat: the attempt is not observed by a second worker/reviewer.
    assert.equal(pipeline.runRequests.length, 1, 'the run was started once')
    assert.equal(rawRows(app, 'SELECT count(*) AS n FROM attempt')[0].n, 1)
  } finally {
    await app.stop()
  }
})

/** The worker pool name the default policy uses (`workers`). */
function policyPool() {
  return 'workers'
}

test('T08-C composed: a yield whose decision cannot be read is refused instead of settling the attempt', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  // No decision was written: the production worker's `readDecision` answers
  // `undefined`, which is the missing-seam shape (the same contract as a decision
  // store that is not composed or cannot read the record).
  const home = await preparedHome(clock, 'wait-missing', {})
  const graph = taskGraphFixture()
  const fakes = createAttemptFakes({ worktreeRoot: join(home, 'worktrees') })
  const pipeline = yieldingPipeline(fakes, clock)
  const app = appAt(home, clock, {
    instanceId: 'wait-missing',
    adapters: gateAdapters(graph),
    schedulerStateSources: workerSources(),
    ...pipeline,
  })
  try {
    await app.start()
    await waitFor(() => app.attempts.entries().length === 1, 'the launch record of the refused yield')
    const launched = app.attempts.entries().at(-1)
    assert.equal(launched.outcome, 'failed', JSON.stringify(launched))
    assert.equal(launched.code, 'CONTRACT_MISMATCH', 'the unreadable decision is a typed refusal')

    const attempt = rawRows(app, 'SELECT state, settled_at FROM attempt WHERE attempt_id = ?', ATTEMPT_ID)[0]
    assert.equal(attempt.state, 'leased', 'the live attempt is not settled')
    assert.equal(attempt.settled_at, null, 'a run that asked a person is never reported as finished')
    assert.equal(rawRows(app, 'SELECT count(*) AS n FROM attempt_wait')[0].n, 0, 'and no wait was invented')
    assert.equal(pipeline.runRequests.length, 1)
  } finally {
    await app.stop()
  }
})
