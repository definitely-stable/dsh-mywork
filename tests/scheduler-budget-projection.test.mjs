import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { adapterTesting, blueprintFixture, contracts, evidence, execution, identityFixture, lease, planner, repoRoot, roleFixture, scheduler, storage, taskFixture } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const known = value => ({ kind: 'known', value })
const DAY = 86_400_000
const route = { provider: 'deepseek', model: 'flash' }

async function book(name) {
  const dir = join(repoRoot, '.tmp', 'scheduler-budget-projection', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const base = storage.canonicalMigrations([
    storage.MYWORK_MIGRATIONS, evidence.EVIDENCE_MIGRATIONS, lease.LEASE_MIGRATIONS,
    planner.PLAN_MUTATION_MIGRATIONS, execution.CLAIM_SAGA_MIGRATIONS,
  ])
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: base })
  let migrations
  try {
    const allocator = controller.createMigrationAllocator(registry)
    migrations = [
      ['review_claim', version => execution.createReviewClaimMigration({ version })],
      ['model-request', controller.createModelRequestMigration],
      ['model-request-events', controller.createModelRequestEventsMigration],
      ['model-request-pricing', controller.createModelRequestPricingMigration],
      ['model-request-accounting', controller.createModelRequestAccountingMigration],
      ['model-request-call', controller.createModelRequestCallMigration],
      ['review-run', controller.createReviewRunMigration],
    ].map(([key, create]) => create(allocator.allocate({ key })))
  } finally { registry.close() }
  return storage.openStore({ path: join(dir, 'controller.sqlite'), migrations: storage.canonicalMigrations([base, migrations]) })
}

function attempt(store, id, { settled = true, operation = 'claim', agentId = 'Neo-1' } = {}) {
  store.transaction(tx => tx.run(
    `INSERT INTO attempt VALUES (?, 'T-1', 'W-1', ?, ?, 1, 1, 1, 9999999999, ?, 0, ?)`,
    id, agentId, settled ? 'failed' : 'running', operation, settled ? 1 : null,
  ))
}

function review(store, id, reviewerId) {
  store.transaction(tx => tx.run(
    `INSERT INTO review_claim (review_id, attempt_id, task_id, workspace_id, worker_agent_id, head_sha, diff_hash,
      state, revision, reviewer_id, requested_at, updated_at) VALUES (?, 'old', 'T-1', 'W-1', 'Neo-1', ?, 'diff', ?, 1, ?, 0, 0)`,
    id, id, reviewerId === null ? 'cancelled' : 'approved', reviewerId,
  ))
}

function workspace(budget = {}) {
  return { workspaceId: 'W-1', enabled: true, root: '/w', harnessPolicy: 'workspace-write', pools: {}, roles: {},
    budget, ledgers: [{ scope: 'workspace-day', consumption: { ...contracts.EMPTY_BUDGET_CONSUMPTION, cost: known(999) } }] }
}

function stateOver(store, clock, budget, workerAgentId) {
  const task = taskFixture({ id: 'T-1', workspaceId: 'W-1', state: 'ready' })
  const role = roleFixture({ contract: { ...roleFixture().contract, workflowPermissions: ['workspace.read', 'task.transition'] } })
  const blueprint = blueprintFixture({ permissions: ['workspace.read', 'task.transition'], skills: [], modelPolicy: { preferred: 'deepseek/flash', fallback: [], escalation: [] } })
  // Keep role's required capabilities consistent with the small scheduler fixture.
  role.contract.requiredCapabilities = ['workspace.read']
  return controller.createSchedulerStateProjection({
    graph: { ready: async () => [{ id: task.id }], get: async () => task },
    catalog: { read: () => ({ providers: [{ id: 'deepseek', name: 'DeepSeek' }], models: [], outages: [] }) },
    sources: { reviews: { read: () => [] }, instances: { read: () => [] },
      agents: { read: () => [{ identity: identityFixture(), role, blueprint }] }, workspaces: { read: () => [workspace(budget)] } },
    budgets: controller.createSchedulerBudgetSource({ store: () => store, clock }),
    ...(workerAgentId === undefined ? {} : { workerAgentId: () => workerAgentId }),
  })
}

async function run(state, clock) {
  const admitted = []
  const runtime = scheduler.createScheduler({ state, clock, admit: { admit: admission => { admitted.push(admission) } } })
  const plan = await runtime.reconcile()
  return { plan, admitted }
}

test('composed fake provider worker, parallel subagents, review and restart share reservations and projections', async () => {
  const store = await book('composed-stream')
  const clock = new adapterTesting.FakeClock(DAY + 100)
  let ledger
  try {
    attempt(store, 'A-worker', { settled: false })
    const rates = { 'deepseek/flash': { ...route, inputPerToken: 1, outputPerToken: 1, cacheReadPerToken: 1, cacheWritePerToken: 1 } }
    ledger = controller.createModelRequestLedger({ store: () => store, limits: () => ({ maxTokensPerTask: 25 }), rates, clock, providerConcurrency: { deepseek: 2 } })
    ledger.register('S-worker', 'A-worker')
    const sessions = new Map([['S-worker', { header: { id: 'S-worker' } }], ...['S-child-1', 'S-child-2', 'S-child-3'].map(id => [id, { header: { id, origin: 'subagent', parentSession: 'S-worker' } }])])
    const listeners = new Map()
    controller.mountModelRequestGuard({ on: (name, listener) => listeners.set(name, listener) }, ledger, { estimate: () => known(5), sessionById: id => sessions.get(id) })
    let dispatched = 0
    const usage = { inputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1, outputTokens: 1 }
    async function call(id, hold) {
      const session = sessions.get(id)
      const verdict = await listeners.get('agent/pre-step')({ agent: { session, options: route }, turn: 0, step: 0 }, async () => ({ kind: 'enter' }))
      assert.equal(verdict.kind, 'enter')
      for await (const _ of listeners.get('llm/stream')({ sessionId: id, ...route }, async function* () {
        dispatched++
        await hold?.()
        await clock.advance(10)
        yield { type: 'finish', reason: { kind: 'stop' } }
      })) {}
      listeners.get('session/event')(session, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, usage } })
    }
    await call('S-worker')
    const twoDispatched = Promise.withResolvers()
    const release = Promise.withResolvers()
    let active = 0
    const child = id => call(id, async () => {
      active++
      if (active === 2) twoDispatched.resolve()
      await release.promise
    })
    const children = ['S-child-1', 'S-child-2', 'S-child-3'].map(child)
    await twoDispatched.promise
    const during = ledger.calls.diagnostics().providers[0]
    assert.equal(during.active, 2)
    assert.equal(during.queued, 1)
    assert.equal(dispatched, 3, 'third child has not reached provider')
    release.resolve()
    await Promise.all(children)
    store.transaction(tx => tx.run("UPDATE attempt SET state = 'failed', settled_at = 1 WHERE attempt_id = 'A-worker'"))
    review(store, 'R-composed', 'Neo-2')
    const reviews = controller.createReviewRunBook(() => store, clock)
    reviews.begin({ reviewId: 'R-composed', taskId: 'T-1', attemptId: 'A-worker', workspaceId: 'W-1', reviewerId: 'Neo-2', blueprintId: 'BP-review', preset: 'code' })
    reviews.bind('R-composed', 'S-reviewer')
    ledger.registerReview('S-reviewer', 'review-run:R-composed')
    sessions.set('S-reviewer', { header: { id: 'S-reviewer' } })
    await call('S-reviewer')
    assert.equal(dispatched, 5)
    assert.equal(ledger.calls.diagnostics().providers[0].peakConcurrency, 2)
    const observation = await stateOver(store, clock, { maxTokensPerTask: 25 }).read()
    assert.deepEqual(observation.workers[0].budget.consumption.tokens, known(25))
    assert.deepEqual(observation.workers[0].budget.consumption.cost, known(25))
    assert.equal(observation.workers[0].budget.consumption.reviewLoops, 1)
    ledger.shutdown()
    const restarted = controller.createModelRequestLedger({ store: () => store, limits: () => ({ maxTokensPerTask: 25 }), rates, clock, providerConcurrency: { deepseek: 2 } })
    restarted.recoverCalls()
    const blocked = await restarted.preStep({ sessionId: 'S-reviewer', turn: 1, step: 0, route }, () => known(1))
    assert.equal(blocked.kind, 'reject')
    assert.equal(blocked.decision.refusal.reason, 'limit-exceeded')
    assert.equal(dispatched, 5, 'refused model request never reached provider')
    restarted.shutdown()
  } finally { ledger?.shutdown(); store.close() }
})

test('a reviewer subagent keeps its durable review owner across multiple model steps', async () => {
  const store = await book('reviewer-child-steps')
  const clock = new adapterTesting.FakeClock(DAY + 100)
  let ledger
  try {
    attempt(store, 'A-review')
    review(store, 'R-child', 'Neo-2')
    const reviews = controller.createReviewRunBook(() => store, clock)
    reviews.begin({ reviewId: 'R-child', taskId: 'T-1', attemptId: 'A-review', workspaceId: 'W-1', reviewerId: 'Neo-2', blueprintId: 'BP-review', preset: 'code' })
    reviews.bind('R-child', 'S-reviewer')
    const rates = { 'deepseek/flash': { ...route, inputPerToken: 1, outputPerToken: 1, cacheReadPerToken: 1, cacheWritePerToken: 1 } }
    ledger = controller.createModelRequestLedger({ store: () => store, limits: () => ({ maxTokensPerTask: 100 }), rates, clock, providerConcurrency: { deepseek: 1 } })
    ledger.registerReview('S-reviewer', 'review-run:R-child')
    const child = { header: { id: 'S-child', origin: 'subagent', parentSession: 'S-reviewer' } }
    const root = { header: { id: 'S-reviewer' } }
    const listeners = new Map()
    controller.mountModelRequestGuard({ on: (name, listener) => listeners.set(name, listener) }, ledger,
      { estimate: () => known(5), sessionById: id => id === 'S-child' ? child : root })
    let dispatched = 0
    for (const step of [0, 1]) {
      assert.equal((await listeners.get('agent/pre-step')({ agent: { session: child, options: route }, turn: 0, step }, async () => ({ kind: 'enter' }))).kind, 'enter')
      for await (const _ of listeners.get('llm/stream')({ sessionId: 'S-child', ...route }, async function* () { dispatched++; yield { type: 'finish', reason: { kind: 'stop' } } })) {}
      listeners.get('session/event')(child, { type: 'assistant/message', seq: step + 1, data: { turn: 0, step, usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
    }
    assert.equal(dispatched, 2)
    assert.deepEqual(ledger.budgetProjection([{ workspaceId: 'W-1', taskId: 'T-1' }]).tasks.get(JSON.stringify(['W-1', 'T-1'])).tokens, known(6))
  } finally { ledger?.shutdown(); store.close() }
})

test('real scheduler admits a new task with token/cost ceilings and zero claim charge', async () => {
  const store = await book('new')
  try {
    const clock = new adapterTesting.FakeClock(DAY + 100)
    const state = stateOver(store, clock, { maxTokensPerTask: 10, maxCostPerTask: 10, workspaceDailyBudget: 10, maxAttempts: 1 })
    assert.equal((await run(state, clock)).admitted.length, 1, 'task projection lets the real claim gate verify a new task')
    const observation = await state.read()
    assert.deepEqual(observation.workers[0].budget.charge, { tokens: known(0), cost: known(0) })
    assert.equal(observation.workspaces[0].ledgers[0].consumption.cost.value, 0)
    const withoutTaskProjection = { read: async () => ({ ...observation, workers: observation.workers.map(({ budget, ...candidate }) => candidate) }) }
    assert.equal((await run(withoutTaskProjection, clock)).admitted.length, 0, 'negative control: task projection is required for admission')
  } finally { store.close() }
})

test('projection includes previous attempts, reviewer/subagent usage and retries without carrying steps', async () => {
  const store = await book('spend')
  try {
    const clock = new adapterTesting.FakeClock(DAY + 100)
    attempt(store, 'A-old', { settled: false })
    attempt(store, 'A-review')
    review(store, 'R-started', 'Neo-2')
    review(store, 'R-never-started', null)
    store.transaction(tx => tx.run(
      `INSERT INTO review_run (review_id, run_id, task_id, attempt_id, workspace_id, reviewer_id, blueprint_id, preset, state, started_at, updated_at)
       VALUES ('R-started', 'review-run:R-started', 'T-1', 'A-review', 'W-1', 'Neo-2', 'BP-review', 'code', 'running', 0, 0)`,
    ))
    const ledger = controller.createModelRequestLedger({ store: () => store, limits: () => ({}), clock,
      rates: { 'deepseek/flash': { ...route, inputPerToken: 1, outputPerToken: 1, cacheReadPerToken: 1, cacheWritePerToken: 1 } } })
    for (const [sessionId, attemptId, lineage] of [['S-worker', 'A-old', undefined], ['S-reviewer', 'A-review', undefined], ['S-child', 'A-old', ['S-worker']]]) {
      if (sessionId === 'S-reviewer') ledger.registerReview(sessionId, 'review-run:R-started')
      else if (!lineage) ledger.register(sessionId, attemptId)
      const step = { sessionId, turn: 0, step: 0, route, ...(lineage ? { lineage } : {}) }
      assert.equal((await ledger.preStep(step, () => known(5))).kind, 'enter')
      ledger.settle({ ...step, seq: 1 }, { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })
      if (sessionId === 'S-child') ledger.retried({ ...step, seq: 2 })
    }
    const state = stateOver(store, clock, { maxTokensPerTask: 8, maxCostPerTask: 100 })
    const observation = await state.read()
    assert.equal(observation.workers[0].budget.consumption.tokens.value, 14)
    assert.equal(observation.workers[0].budget.consumption.cost.value, 14)
    assert.equal(observation.workers[0].budget.consumption.attempts, 2)
    assert.equal(observation.workers[0].budget.consumption.reviewLoops, 1)
    assert.equal(observation.workers[0].budget.consumption.plannerCalls, 0)
    assert.equal(observation.workers[0].budget.consumption.steps, 0)
    assert.equal((await run(state, clock)).admitted.length, 0)
    assert.equal((await run(stateOver(store, clock, { maxTokensPerTask: 14, maxCostPerTask: 14 }), clock)).admitted.length, 1,
      'claim preflight preserves the inclusive token/cost boundary')
    let snapshots = 0
    const queued = controller.createSchedulerBudgetSource({ store: () => ({ transaction(body) {
      snapshots += 1
      return store.transaction(body)
    } }), clock }).project({
      workers: observation.workers, reviews: [{ reviewId: 'R-next', taskId: 'T-1', workspaceId: 'W-1', producerAgentId: 'Neo-1' }], workspaces: [workspace()],
    }).reviews[0]
    assert.equal(snapshots, 1, 'workers/reviews/workspace budgets share one controller snapshot')
    assert.equal(queued.budget.consumption.tokens.value, 14)
    assert.equal(queued.budget.consumption.attempts, 2)
    assert.equal(queued.budget.consumption.reviewLoops, 1)
    assert.equal(queued.budget.consumption.steps, 0)
    assert.deepEqual(queued.budget.charge, { tokens: known(0), cost: known(0) })
    const reviewPermissions = ['workspace.read', 'review.approve']
    const reviewer = {
      identity: identityFixture({ id: 'Neo-2', roleId: 'code-reviewer' }),
      role: roleFixture({ id: 'code-reviewer', contract: { ...roleFixture().contract, requiredCapabilities: ['workspace.read'], workflowPermissions: reviewPermissions } }),
      blueprint: blueprintFixture({ roleId: 'code-reviewer', pool: 'reviewers', permissions: reviewPermissions }),
    }
    for (const [maxReviewLoops, expected] of [[1, 0], [2, 1]]) {
      const reviewState = { read: () => ({ ...observation, workers: [], reviews: [queued], agents: [reviewer],
        workspaces: [workspace({ maxReviewLoops, maxTokensPerTask: 14, maxCostPerTask: 14 })] }) }
      assert.equal((await run(reviewState, clock)).admitted.length, expected, 'only an actually started review consumes a loop')
    }
  } finally { store.close() }
})

test('unknown prior request refuses scheduler; next UTC day clears workspace spend only', async () => {
  const store = await book('unknown-rollover')
  try {
    const clock = new adapterTesting.FakeClock(DAY - 1)
    attempt(store, 'A-old', { settled: false })
    const ledger = controller.createModelRequestLedger({ store: () => store, limits: () => ({}), clock })
    ledger.register('S-old', 'A-old')
    assert.equal((await ledger.preStep({ sessionId: 'S-old', turn: 0, step: 0 }, () => ({ kind: 'unknown', reason: 'missing estimate' }))).kind, 'enter')
    const state = stateOver(store, clock, { maxTokensPerTask: 100, workspaceDailyBudget: 100 })
    assert.equal((await run(state, clock)).admitted.length, 0)
    await clock.advance(2)
    const observation = await state.read()
    assert.equal(observation.workers[0].budget.consumption.tokens.kind, 'unknown')
    assert.equal(observation.workspaces[0].ledgers[0].consumption.cost.value, 0)
    assert.equal((await run(stateOver(store, clock, { workspaceDailyBudget: 100 }), clock)).admitted.length, 1)
  } finally { store.close() }
})

test('already created reject successor is counted once, and equal ceilings admit claim', async () => {
  const store = await book('successor')
  try {
    const clock = new adapterTesting.FakeClock(DAY)
    attempt(store, 'A-old')
    attempt(store, 'A-successor', { settled: false, operation: 'review-reject:abc' })
    const state = stateOver(store, clock, { maxAttempts: 2, maxTokensPerTask: 0, maxCostPerTask: 0 }, 'Neo-1')
    assert.equal((await run(state, clock)).admitted.length, 1)
    assert.equal((await run(stateOver(store, clock, { maxAttempts: 2 }), clock)).admitted.length, 0,
      'an admission without durable successor ownership still charges a new attempt')
  } finally { store.close() }
})

test('unavailable or unreadable request store fails closed before scheduler admission', async () => {
  const clock = new adapterTesting.FakeClock(DAY)
  const store = await book('closed')
  store.close()
  for (const current of [undefined, store]) {
    const state = stateOver(current, clock, { maxTokensPerTask: 100 })
    await assert.rejects(run(state, clock), error => error.code === 'state-unavailable')
  }
})
