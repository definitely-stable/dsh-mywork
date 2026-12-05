/**
 * T05-C: the §30 guard in front of every model request of a MyWork session.
 *
 * What is pinned here:
 *
 * - the book is a durable row per step, keyed `session:turn:step`; a repeated
 *   pre-step reserves nothing new and a repeated usage report settles once;
 * - admission reserves the step's estimate, so the next step sees it before any
 *   usage arrives; usage then replaces the reservation;
 * - an unknown estimate is charged as unknown, and a declared token limit then
 *   refuses as unverifiable, never as "zero used";
 * - a provider call that committed no message is charged at the estimate;
 * - the step ceiling is per attempt, the token ceiling per task;
 * - only registered sessions (and their subagents) are guarded, and a session
 *   this process registered is refused, not passed, when the book is closed;
 * - the attempt-run port registers the session before the prompt, and a failed
 *   registration admits no prompt;
 * - the host mount lets the waterfall decide first and answers DSH's own
 *   `{ kind: 'reject' }`.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, core, evidence, execution, lease, planner, repoRoot, storage } from './lib/fixtures.mjs'
import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

// The controller opens its state under `$DSH_HOME`; pin it before the bundle
// loads, because one test mounts the whole row to read the doctor from the
// published service. The scratch guard fails before any real profile is reached.
scratchDshHome('model-request')
assertScratchHome()

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) throw new Error('model-request tests: missing controller build; run "pnpm run build" first')
const controller = await import(pathToFileURL(controllerEntry).href)
const contracts = await import(pathToFileURL(join(repoRoot, 'packages', 'contracts', 'lib', 'index.js')).href)

const workRoot = join(repoRoot, '.tmp', 'model-request')

test('source composition connects stream guard, leadership, scheduler projection and activation/safety recovery', () => {
  const row = readFileSync(join(repoRoot, 'packages/controller/src/index.ts'), 'utf8')
  const application = readFileSync(join(repoRoot, 'packages/controller/src/app.ts'), 'utf8')
  assert.match(row, /canDispatch: \(\) => app\.lease\?\.holdsLease\(\) === true/)
  assert.match(row, /modelRequestCalls: modelRequests/)
  assert.match(row, /callCompletion: steps => readCompletedModelRequests\(ctx\.get\('sessionController'\), steps\)/)
  assert.match(row, /modelRequests\.shutdown\(\)[\s\S]*?app\.stop\(\)/)
  assert.match(application, /budgets: createSchedulerBudgetSource\(\{ store: \(\) => controller, clock \}\)/)
  assert.match(application, /await arming\?\.safety\.reconcile\(\)[\s\S]*?options\.modelRequestCalls\?\.recoverCalls\(\)/)
  assert.match(application, /reconcile: async \(stores: ControllerStores<MyWorkStore>, leadership\) => \{\s*await options\.modelRequestCalls\?\.recoverCalls\(\)/)
})

const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** A store with the request book, numbered by the allocator as the application does. */
async function openBook(name, legacy = false) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  let teamStateVersion
  let version
  let eventsVersion
  let pricingVersion
  let accountingVersion
  let callVersion
  try {
    const allocator = controller.createMigrationAllocator(registry)
    teamStateVersion = allocator.allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })
    version = allocator.allocate({ key: controller.MODEL_REQUEST_ALLOCATION_KEY })
    eventsVersion = allocator.allocate({ key: controller.MODEL_REQUEST_EVENTS_ALLOCATION_KEY })
    pricingVersion = allocator.allocate({ key: controller.MODEL_REQUEST_PRICING_ALLOCATION_KEY })
    accountingVersion = allocator.allocate({ key: controller.MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY })
    callVersion = allocator.allocate({ key: controller.MODEL_REQUEST_CALL_ALLOCATION_KEY })
  } finally {
    registry.close()
  }
  return storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([
      baseMigrations,
      [
        controller.createTeamStateMigration(teamStateVersion),
        controller.createModelRequestMigration(version),
        controller.createModelRequestEventsMigration(eventsVersion),
        controller.createModelRequestPricingMigration(pricingVersion),
        ...(legacy ? [] : [controller.createModelRequestAccountingMigration(accountingVersion),
          controller.createModelRequestCallMigration(callVersion)]),
      ],
    ]),
  })
}

/** One live attempt row, the owner a session is registered to. */
function insertAttempt(store, attemptId, taskId = 'task-1', workspaceId = 'W-1', settledAt = null) {
  store.transaction(tx => tx.run(
    `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
       lease_expires_at, operation_id, created_at, settled_at) VALUES (?, ?, ?, 'agent-1', ?, 1, 1, 1, 9999999, 'op', 0, ?)`,
    attemptId, taskId, workspaceId, settledAt === null ? 'running' : 'failed', settledAt,
  ))
}

const known = value => ({ kind: 'known', value })
const unknown = { kind: 'unknown', reason: 'no meter' }

/** A ledger over one store with fixed limits and a manual clock. */
function ledgerOver(store, limits, clock = new adapterTesting.FakeClock(1_000)) {
  return controller.createModelRequestLedger({ store: () => store, limits: () => limits, clock })
}

/** A ledger with the T05-C tails configuration: rate table, retry envelope, meter probe. */
function pricedLedgerOver(store, limits, extra = {}, clock = new adapterTesting.FakeClock(1_000)) {
  return controller.createModelRequestLedger({ store: () => store, limits: () => limits, clock, ...extra })
}

const rows = store => store.read(reader => reader.all(
  'SELECT request_key, state, reserved_tokens, retried_calls, input_tokens, output_tokens, owner_session_id FROM model_request ORDER BY request_key',
))

/** Rows of the request book including the pricing columns T05-C tails added. */
const chargeRows = store => store.read(reader => reader.all(
  'SELECT request_key, state, reserved_tokens, retry_envelope, reserved_cost, cost, cost_unknown, route, input_tokens, output_tokens'
  + ' FROM model_request ORDER BY request_key',
))

/** One declared workspace row, as the scheduler projection and the ledger projection read it. */
function insertWorkspace(store, workspaceId = 'W-1', budget = {}, ledgers = '[]') {
  store.transaction(tx => tx.run(
    `INSERT INTO team_workspace (workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers)
     VALUES (?, 1, NULL, '/w', 'workspace-write', '{}', '{}', NULL, NULL, ?, ?)`,
    workspaceId, JSON.stringify(budget), ledgers,
  ))
}

/** The ledgers document the workspace row holds right now. */
const storedLedgers = (store, workspaceId = 'W-1') => store.read(reader => {
  const row = reader.get('SELECT ledgers FROM team_workspace WHERE workspace_id = ?', workspaceId)
  return row === undefined ? undefined : JSON.parse(String(row.ledgers))
})

/** One priced route and its published rate, used by the monetary suites. */
const ROUTE = Object.freeze({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
const RATE = Object.freeze({ provider: ROUTE.provider, model: ROUTE.model, inputPerToken: 2, outputPerToken: 3, cacheReadPerToken: 0, cacheWritePerToken: 0 })
const RATES = Object.freeze({ 'opencode-go/deepseek-v4.1-flash': RATE })

test('cache buckets charge 180 tokens and their own 320 cost without replay or repricing', async () => {
  const store = await openBook('cache-accounting')
  try {
    insertAttempt(store, 'attempt-1')
    const rates = { [ `${ROUTE.provider}/${ROUTE.model}` ]: { ...RATE, cacheReadPerToken: 0.2, cacheWritePerToken: 4 } }
    const ledger = pricedLedgerOver(store, {}, { rates })
    ledger.register('s-1', 'attempt-1')
    const step = { sessionId: 's-1', turn: 1, step: 0, route: ROUTE }
    await ledger.preStep(step, () => known(200))
    const usage = { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 20, outputTokens: 10 }
    assert.equal(ledger.settle({ ...step, seq: 1 }, usage), 'settled')
    assert.equal(ledger.settle({ ...step, seq: 1 }, usage), 'duplicate')
    assert.equal(chargeRows(store)[0].cost, 320)
    const limited = pricedLedgerOver(store, { maxTokensPerTask: 180 }, { rates })
    const refused = await limited.preStep({ ...step, step: 1 }, () => known(1))
    assert.equal(refused.kind, 'reject')
    assert.deepEqual(refused.decision.refusal.used, known(180))
  } finally { store.close() }
})

test('aggregate total remains a known token charge while its cache-aware price stays unknown', async () => {
  const store = await openBook('aggregate-accounting')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    const step = { sessionId: 's-1', turn: 1, step: 0, route: ROUTE }
    await ledger.preStep(step, () => known(200))
    ledger.settle({ ...step, seq: 1 }, { totalTokens: 180 })
    const projection = ledger.budgetProjection([{ workspaceId: 'W-1', taskId: 'task-1' }])
    const charge = projection.tasks.get(JSON.stringify(['W-1', 'task-1']))
    assert.deepEqual(charge.tokens, known(180))
    assert.equal(charge.cost.kind, 'unknown')
    assert.equal(chargeRows(store)[0].cost_unknown, 1)
    assert.equal((await pricedLedgerOver(store, { maxTokensPerTask: 181 }, { rates: RATES }).preStep({ ...step, step: 1 }, () => known(1))).kind, 'enter')
  } finally { store.close() }
})

test('legacy database upgrade preserves evidence and migration identities while exact charges remain unknown after restart', async () => {
  const name = 'legacy-upgrade'
  let store = await openBook(name, true)
  const path = store.path
  insertAttempt(store, 'attempt-1')
  store.transaction(tx => {
    tx.run("INSERT INTO model_session VALUES ('s-1', 'attempt-1', 'task-1', 'W-1', 100)")
    tx.run(`INSERT INTO model_request (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id,
      turn, step, state, reserved_tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reserved_at, settled_at, cost, route) VALUES ('s-1:1:0','s-1','s-1','attempt-1','task-1','W-1',1,0,'settled',200,100,10,50,20,100,200,230,'opencode-go/deepseek-v4.1-flash')`)
  })
  const before = store.read(r => r.get('SELECT * FROM model_request'))
  const journal = store.read(r => r.all('SELECT * FROM schema_migrations ORDER BY version'))
  store.close()
  const registry = await storage.openStore({ path: join(workRoot, name, 'registry.sqlite'), migrations: baseMigrations })
  const allocator = controller.createMigrationAllocator(registry)
  const oldMigrations = storage.canonicalMigrations([baseMigrations, [
    controller.createTeamStateMigration(allocator.allocate({ key: controller.TEAM_STATE_ALLOCATION_KEY })),
    controller.createModelRequestMigration(allocator.allocate({ key: controller.MODEL_REQUEST_ALLOCATION_KEY })),
    controller.createModelRequestEventsMigration(allocator.allocate({ key: controller.MODEL_REQUEST_EVENTS_ALLOCATION_KEY })),
    controller.createModelRequestPricingMigration(allocator.allocate({ key: controller.MODEL_REQUEST_PRICING_ALLOCATION_KEY })),
  ]])
  const accounting = allocator.allocate({ key: controller.MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY })
  const call = allocator.allocate({ key: controller.MODEL_REQUEST_CALL_ALLOCATION_KEY })
  registry.close()
  const migrations = storage.canonicalMigrations([oldMigrations, [controller.createModelRequestAccountingMigration(accounting), controller.createModelRequestCallMigration(call)]])
  store = await storage.openStore({ path, migrations })
  try {
    const after = store.read(r => r.get('SELECT * FROM model_request'))
    for (const [key, value] of Object.entries(before)) assert.equal(after[key], value, `legacy evidence ${key} preserved`)
    assert.deepEqual(store.read(r => r.all('SELECT * FROM schema_migrations ORDER BY version')).slice(0, journal.length), journal)
    assert.equal(after.charge_semantics, 0)
    const ledger = pricedLedgerOver(store, { maxTokensPerTask: 1000 }, { rates: RATES })
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, () => known(1))).decision.refusal.reason, 'limit-unverifiable')
    store.close()
    store = await storage.openStore({ path, migrations })
    const restarted = pricedLedgerOver(store, { maxCostPerTask: 1000 }, { rates: RATES })
    assert.equal((await restarted.preStep({ sessionId: 's-1', turn: 1, step: 2, route: ROUTE }, () => known(1))).decision.refusal.reason, 'limit-unverifiable')
    assert.equal(store.read(r => r.get('SELECT cost FROM model_request')).cost, 230, 'today rates never reconstruct historical price')
  } finally { store.close() }
})

test('missing cache rate refuses money reservation but token-only policy and proven zero pricing work', async () => {
  const store = await openBook('missing-cache-rate')
  try {
    insertAttempt(store, 'attempt-1')
    const rate = { provider: ROUTE.provider, model: ROUTE.model, inputPerToken: 2, outputPerToken: 3 }
    const rates = { [`${ROUTE.provider}/${ROUTE.model}`]: rate }
    const limited = pricedLedgerOver(store, { maxCostPerTask: 100 }, { rates })
    limited.register('s-1', 'attempt-1')
    const step = { sessionId: 's-1', turn: 1, step: 0, route: ROUTE }
    assert.equal((await limited.preStep(step, () => known(1))).decision.refusal.reason, 'limit-unverifiable')
    const tokenOnly = pricedLedgerOver(store, { maxTokensPerTask: 10 }, { rates })
    assert.equal((await tokenOnly.preStep(step, () => known(1))).kind, 'enter')
    tokenOnly.settle({ ...step, seq: 1 }, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    assert.equal(chargeRows(store)[0].cost, 0)
    const unpriced = pricedLedgerOver(store, {})
    await unpriced.preStep({ ...step, step: 1 }, () => known(0))
    unpriced.settle({ ...step, step: 1, route: undefined, seq: 2 }, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    assert.equal(chargeRows(store)[1].cost, 0, 'proven zero needs no configured rate')
  } finally { store.close() }
})

test('stream boundary refuses missing reservation and a more expensive actual route before provider dispatch', async () => {
  const store = await openBook('dispatch-reservation')
  try {
    insertAttempt(store, 'attempt-1')
    const costly = { provider: 'costly', model: 'model' }
    const ledger = pricedLedgerOver(store, { maxCostPerTask: 30 }, { rates: {
      ...RATES, 'costly/model': { ...costly, inputPerToken: 10, outputPerToken: 10, cacheReadPerToken: 10, cacheWritePerToken: 10 },
    } })
    ledger.register('s-1', 'attempt-1')
    const host = recordingHost()
    controller.mountModelRequestGuard(host, ledger, { estimate: () => known(10) })
    const stream = host.listeners.get('llm/stream')
    let dispatched = 0
    const next = async function* () { dispatched++; yield { type: 'finish', reason: { kind: 'stop' } } }
    const consume = async options => { for await (const _ of stream(options, next)) {} }
    await assert.rejects(consume({ sessionId: 's-1', ...ROUTE }), /coordinates|reservation/)
    assert.equal(dispatched, 0)
    const answer = await host.listeners.get('agent/pre-step')({ agent: { session: { header: { id: 's-1' } }, options: ROUTE }, turn: 1, step: 0 }, async () => ({ kind: 'enter' }))
    assert.equal(answer.kind, 'enter')
    await assert.rejects(consume({ sessionId: 's-1', ...costly }), /dispatch budget refused/)
    assert.equal(dispatched, 0)
    assert.equal(store.read(r => r.get('SELECT outcome FROM model_request_call')).outcome, 'not-dispatched')
    assert.equal(ledger.retried({ sessionId: 's-1', turn: 1, step: 0, seq: 1 }), 'not-guarded')
    assert.equal(rows(store)[0].retried_calls, 0)
    const projection = store.transaction(tx => controller.readModelRequestBudgetProjection(tx, [{ workspaceId: 'W-1', taskId: 'task-1' }], 1000))
    assert.deepEqual(projection.tasks.get(JSON.stringify(['W-1', 'task-1'])).tokens, known(0))
    await consume({ sessionId: 'foreign', ...costly })
    assert.equal(dispatched, 1)
  } finally { store.close() }
})

test('a provider quota finish chunk is persisted as a quota failure the doctor can count', async () => {
  const store = await openBook('quota-finish')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    const host = recordingHost()
    controller.mountModelRequestGuard(host, ledger, { estimate: () => known(10) })
    const answer = await host.listeners.get('agent/pre-step')(
      { agent: { session: { header: { id: 's-1' } }, options: ROUTE }, turn: 1, step: 0 },
      async () => ({ kind: 'enter' }),
    )
    assert.equal(answer.kind, 'enter')
    const next = async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA' } } }
    }
    for await (const _ of host.listeners.get('llm/stream')({ sessionId: 's-1', ...ROUTE }, next)) { /* consume */ }
    const call = store.read(reader => reader.get('SELECT outcome FROM model_request_call'))
    assert.equal(call.outcome, 'error:ACCOUNT_QUOTA')
    const quota = ledger.diagnostics().find(report => report.check === 'model-request.quota')
    assert.equal(quota.severity, 'warning')
    assert.match(quota.detail, /quota failures: 1/)
  } finally {
    store.close()
  }
})

test('dispatch rechecks controller leadership and the attempt lease after waiting', async () => {
  const store = await openBook('dispatch-owner')
  try {
    insertAttempt(store, 'attempt-1')
    let leading = true
    const ledger = pricedLedgerOver(store, {}, { rates: RATES, canDispatch: () => leading })
    ledger.register('s-1', 'attempt-1')
    const step = { sessionId: 's-1', turn: 1, step: 0, route: ROUTE }
    await ledger.preStep(step, () => known(10))
    const lost = ledger.calls.queue({ requestKey: 's-1:1:0', route: ROUTE })
    leading = false
    await assert.rejects(ledger.calls.acquire(lost), /leadership/)
    leading = true
    store.transaction(tx => tx.run("UPDATE attempt SET lease_expires_at = 999 WHERE attempt_id = 'attempt-1'"))
    const expired = ledger.calls.queue({ requestKey: 's-1:1:0', route: ROUTE })
    await assert.rejects(ledger.calls.acquire(expired), /lease|owner/)
    assert.equal(store.read(r => r.get("SELECT COUNT(*) AS n FROM model_request_call WHERE dispatched_at IS NOT NULL")).n, 0)
  } finally { store.close() }
})

test('a cold unavailable book cannot classify an inherited model call as foreign', async () => {
  const ledger = controller.createModelRequestLedger({ store: () => undefined, limits: () => ({}), canDispatch: () => false })
  const host = recordingHost()
  controller.mountModelRequestGuard(host, ledger, { estimate: () => known(1) })
  let dispatched = 0
  await assert.rejects(async () => {
    for await (const _ of host.listeners.get('llm/stream')({ sessionId: 'inherited', ...ROUTE }, async function* () { dispatched++; yield 'unexpected' })) {}
  }, /coordinates|reservation|unavailable/)
  assert.equal(dispatched, 0)
})

test('compaction and title calls cannot reuse a prior or current agent step reservation', async () => {
  const store = await openBook('auxiliary-reservation')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    const host = recordingHost()
    const session = { header: { id: 's-1' } }
    controller.mountModelRequestGuard(host, ledger, { estimate: () => known(10) })
    const preStep = host.listeners.get('agent/pre-step')
    const payload = step => ({ agent: { session, options: ROUTE }, turn: 1, step })
    let dispatched = 0
    const consumeAuxiliary = async purpose => { for await (const _ of host.listeners.get('llm/stream')({ sessionId: 's-1', ...ROUTE, purpose }, async function* () { dispatched++; yield 'unexpected' })) {} }
    await preStep(payload(0), async () => ({ kind: 'enter' }))
    ledger.settle({ sessionId: 's-1', turn: 1, step: 0, seq: 1, route: ROUTE }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
    await preStep(payload(1), async () => {
      await assert.rejects(consumeAuxiliary('compaction'), /auxiliary|coordinates|reservation/)
      return { kind: 'enter' }
    })
    await assert.rejects(consumeAuxiliary('compaction'), /auxiliary|reservation/)
    await assert.rejects(consumeAuxiliary('session-title'), /auxiliary|reservation/)
    assert.equal(dispatched, 0)
    assert.equal(store.read(r => r.get('SELECT COUNT(*) AS n FROM model_request_call')).n, 0)
  } finally { store.close() }
})

test('cancellation after slot acquisition but before next never dispatches or charges a retry', async () => {
  const store = await openBook('dispatch-cancel-race')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    const abort = new AbortController()
    const calls = { ...ledger.calls, async acquire(...args) {
      const call = await ledger.calls.acquire(...args)
      abort.abort()
      return call
    } }
    const host = recordingHost()
    controller.mountModelRequestGuard(host, { ...ledger, calls }, { estimate: () => known(10) })
    await host.listeners.get('agent/pre-step')({ agent: { session: { header: { id: 's-1' } }, options: ROUTE }, turn: 1, step: 0 }, async () => ({ kind: 'enter' }))
    let dispatched = 0
    for await (const _ of host.listeners.get('llm/stream')({ sessionId: 's-1', ...ROUTE, signal: abort.signal }, async function* () { dispatched++; yield 'unexpected' })) {}
    assert.equal(dispatched, 0, 'cancellation is rechecked immediately before next()')
    const call = store.read(r => r.get('SELECT * FROM model_request_call'))
    assert.equal(call.outcome, 'not-dispatched')
    assert.equal(call.dispatched_at, null)
    assert.equal(call.wall_time_ms, null)
    assert.equal(ledger.retried({ sessionId: 's-1', turn: 1, step: 0, seq: 1 }), 'not-guarded')
    assert.deepEqual(ledger.budgetProjection([{ workspaceId: 'W-1', taskId: 'task-1' }]).tasks.get(JSON.stringify(['W-1', 'task-1'])).tokens, known(0))
  } finally { store.close() }
})

test('a cancelled retry releases its unused reserve while a previous call without usage stays charged', async () => {
  const store = await openBook('dispatch-partial-cancel')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    const step = { sessionId: 's-1', turn: 1, step: 0, route: ROUTE }
    await ledger.preStep(step, () => known(10))
    const first = ledger.calls.queue({ requestKey: 's-1:1:0', route: ROUTE })
    await ledger.calls.acquire(first)
    ledger.calls.close(first, 'error')
    ledger.retried({ ...step, seq: 1 })
    const abort = new AbortController()
    abort.abort()
    ledger.calls.queue({ requestKey: 's-1:1:0', route: ROUTE, signal: abort.signal })
    assert.equal(ledger.retried({ ...step, seq: 2 }), 'not-guarded')
    const charge = ledger.budgetProjection([{ workspaceId: 'W-1', taskId: 'task-1' }]).tasks.get(JSON.stringify(['W-1', 'task-1']))
    assert.deepEqual(charge.tokens, known(10))
    assert.deepEqual(charge.cost, known(30))
  } finally { store.close() }
})

test('production completion evidence releases recovered capacity without refunding possible spend', async () => {
  const store = await openBook('production-call-recovery')
  let current
  try {
    insertAttempt(store, 'attempt-1')
    const old = pricedLedgerOver(store, {}, { rates: RATES, providerConcurrency: { [ROUTE.provider]: 1 } })
    old.register('s-1', 'attempt-1')
    await old.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    const lost = old.calls.queue({ requestKey: 's-1:1:0', route: ROUTE })
    await old.calls.acquire(lost)
    let kind = 'interrupted'
    const api = { async inspect(id) { return { meta: { id }, inheritedEventCount: 0,
      events: [{ type: 'turn/end', seq: 0, data: { turn: 1, reason: { kind } } }] } } }
    current = pricedLedgerOver(store, {}, { rates: RATES, providerConcurrency: { [ROUTE.provider]: 1 },
      callCompletion: steps => controller.readCompletedModelRequests(api, steps) })
    await current.recoverCalls()
    assert.equal(store.read(r => r.get('SELECT state FROM model_request_call WHERE request_key = ?', lost.requestKey)).state, 'unknown')
    current.register('s-2', 'attempt-1')
    await current.preStep({ sessionId: 's-2', turn: 2, step: 0, route: ROUTE }, () => known(10))
    const waiting = current.calls.queue({ requestKey: 's-2:2:0', route: ROUTE })
    const pending = current.calls.acquire(waiting)
    pending.catch(() => {})
    assert.equal(current.calls.diagnostics().providers[0].queued, 1)
    kind = 'completed'
    await current.recoverCalls()
    const recovered = store.read(r => r.get('SELECT * FROM model_request_call WHERE request_key = ?', lost.requestKey))
    assert.equal(recovered.state, 'closed')
    assert.equal(recovered.outcome, 'recovered-complete')
    assert.equal(recovered.closed_at, null)
    assert.equal(recovered.wall_time_ms, null, 'completion proof does not invent an end timestamp')
    await pending
    assert.equal(current.calls.diagnostics().providers[0].active, 1)
    const charge = current.budgetProjection([{ workspaceId: 'W-1', taskId: 'task-1' }]).tasks.get(JSON.stringify(['W-1', 'task-1']))
    assert.deepEqual(charge.tokens, known(20))
    assert.deepEqual(charge.cost, known(60))
    current.calls.close(waiting)
    old.shutdown()
  } finally { current?.shutdown(); store.close() }
})

test('stream boundary holds provider capacity through iterator cancellation and accounts concurrent subagents', async () => {
  const store = await openBook('dispatch-subagents')
  let release
  try {
    insertAttempt(store, 'attempt-1')
    let now = 100
    const clock = { now: () => now }
    const ledger = pricedLedgerOver(store, { maxTokensPerTask: 1000 }, { rates: RATES, providerConcurrency: { [ROUTE.provider]: 1 } }, clock)
    ledger.register('parent', 'attempt-1')
    const sessions = new Map(['one', 'two'].map(id => [id, { header: { id, origin: 'subagent', parentSession: 'parent' } }]))
    const host = recordingHost()
    controller.mountModelRequestGuard(host, ledger, { estimate: () => known(100), sessionById: id => sessions.get(id) })
    for (const id of sessions.keys()) {
      assert.equal((await host.listeners.get('agent/pre-step')({ agent: { session: sessions.get(id), options: ROUTE }, turn: 1, step: 0 }, async () => ({ kind: 'enter' }))).kind, 'enter')
    }
    const held = new Promise(resolve => { release = resolve })
    let dispatched = 0
    const abort = new AbortController()
    const stream = host.listeners.get('llm/stream')
    const first = stream({ sessionId: 'one', ...ROUTE, signal: abort.signal }, async function* () { dispatched++; yield 'started'; await held; yield 'ended' })[Symbol.asyncIterator]()
    assert.equal((await first.next()).value, 'started')
    const second = stream({ sessionId: 'two', ...ROUTE }, async function* () { dispatched++; yield 'second' })[Symbol.asyncIterator]()
    const waiting = second.next()
    await new Promise(resolve => setTimeout(resolve, 20))
    abort.abort()
    assert.equal(dispatched, 1, 'abort alone cannot release an iterator still running')
    now = 130
    release()
    assert.equal((await first.next()).value, 'ended')
    now = 170
    await first.next()
    assert.equal((await waiting).value, 'second')
    now = 200
    await second.next()
    const calls = store.read(r => r.all('SELECT * FROM model_request_call ORDER BY call_id'))
    assert.deepEqual(calls.map(call => call.wall_time_ms), [70, 30])
    assert.equal(calls[1].queue_wait_ms, 70)
    assert.equal(Math.max(...calls.map(call => call.peak_concurrency)), 1)
    host.listeners.get('session/event')(sessions.get('one'), { type: 'assistant/message', seq: 1, data: { turn: 1, step: 0, usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
    const projection = store.transaction(tx => controller.readModelRequestBudgetProjection(tx, [{ workspaceId: 'W-1', taskId: 'task-1' }], now))
    assert.deepEqual(projection.tasks.get(JSON.stringify(['W-1', 'task-1'])).tokens, known(103), 'completed call without usage retains its estimate')
  } finally { release?.(); store.close() }
})

test('provider concurrency config validates exact positive safe integer caps without a default', () => {
  assert.equal(controller.providerConcurrencyOf(), undefined)
  assert.deepEqual({ ...controller.providerConcurrencyOf({ providerConcurrency: { provider: 2 } }) }, { provider: 2 })
  for (const value of [null, [], { provider: 0 }, { provider: 1.5 }, { provider: Number.MAX_SAFE_INTEGER + 1 }, { '': 1 }]) {
    assert.throws(() => controller.providerConcurrencyOf({ providerConcurrency: value }), TypeError)
  }
})

test('the request book is an allocated migration, and the application lists it before the later T05/T08 books', () => {
  assert.throws(() => controller.createModelRequestMigration(0), TypeError)
  const migration = controller.createModelRequestMigration(7)
  assert.equal(migration.name, controller.MODEL_REQUEST_SCHEMA_NAME)
  let next = controller.MYWORK_DATABASE_MIGRATIONS.at(-1).version
  const schema = controller.myworkDatabaseMigrations({ allocate: () => (next += 1) })
  assert.deepEqual(schema.slice(-18).map(migration => migration.name), [
    'model-request', 'model-request-events', 'review-run', 'review-run-escalation',
    'attempt-wait-record', 'task-stop-intent', 'integration-cancelled', 'decision-delivery', 'model-request-pricing', 'model-request-accounting', 'model-request-call',
    'attempt-work-type', 'work-acceptance-gate', 'artifact-publish', 'integration-work-types',
    'artifact-import', 'audit-retention', 'legal-hold',
  ])
  assert.throws(() => controller.createModelRequestEventsMigration(-1), TypeError)
  assert.throws(() => controller.createModelRequestPricingMigration(-1), TypeError)
})

test('a session is registered to one attempt, and only to an attempt that exists', async () => {
  const store = await openBook('register')
  try {
    const ledger = ledgerOver(store, {})
    assert.throws(() => ledger.register('s-1', 'attempt-missing'), /no attempt "attempt-missing"/)
    insertAttempt(store, 'attempt-1')
    insertAttempt(store, 'attempt-2', 'task-2')
    ledger.register('s-1', 'attempt-1')
    ledger.register('s-1', 'attempt-1')
    assert.throws(() => ledger.register('s-1', 'attempt-2'), /already runs attempt "attempt-1"/)
    const closed = controller.createModelRequestLedger({ store: () => undefined, limits: () => ({}) })
    assert.throws(() => closed.register('s-9', 'attempt-1'), /not open/)
  } finally {
    store.close()
  }
})

test('a step reserves its estimate, a repeat reserves nothing, and usage replaces the reservation', async () => {
  const store = await openBook('reserve')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 1_000 })
    assert.deepEqual(await ledger.preStep({ sessionId: 'foreign', turn: 1, step: 0 }, () => known(10_000)), { kind: 'pass' },
      'a session nobody registered is not MyWork\'s business')
    ledger.register('s-1', 'attempt-1')

    assert.deepEqual(await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(600)), { kind: 'enter', repeated: false })
    assert.deepEqual(await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(600)), { kind: 'enter', repeated: true })
    const refused = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(600))
    assert.equal(refused.kind, 'reject', 'the reservation counts before any usage arrives')
    assert.equal(refused.decision.refusal.reason, 'limit-exceeded')
    assert.equal(refused.decision.refusal.limit, 'maxTokensPerTask')

    assert.equal(ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 150, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0 }), 'settled')
    assert.equal(ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 900, outputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'duplicate',
      'without an event position a second report of the step is not known to be new')
    assert.equal(ledger.settle({ sessionId: 's-1', turn: 9, step: 0 }, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'not-guarded')
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(600))).kind, 'enter',
      'the reported 300 tokens replaced the 600 reserved')
    assert.deepEqual(rows(store).map(row => [row.request_key, row.state, row.reserved_tokens, row.input_tokens, row.output_tokens]), [
      ['s-1:1:0', 'settled', 600, 150, 50],
      ['s-1:1:1', 'reserved', 600, null, null],
    ])
  } finally {
    store.close()
  }
})

test('an unknown estimate is charged as unknown, never as zero', async () => {
  const store = await openBook('unknown')
  try {
    insertAttempt(store, 'attempt-1')
    const open = ledgerOver(store, { maxSteps: 10 })
    open.register('s-1', 'attempt-1')
    assert.equal((await open.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => unknown)).kind, 'enter',
      'without a token limit an unmeasured step may run')
    assert.equal((await open.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => { throw new Error('meter gone') })).kind, 'enter')
    assert.equal(rows(store)[0].reserved_tokens, null)

    const limited = ledgerOver(store, { maxTokensPerTask: 1_000_000 })
    const refused = await limited.preStep({ sessionId: 's-1', turn: 1, step: 2 }, () => known(1))
    assert.equal(refused.kind, 'reject')
    assert.equal(refused.decision.refusal.reason, 'limit-unverifiable', 'an earlier unmeasured step makes the total unknown')

    // A usage report makes the step known again; a report without usage does not.
    open.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
    open.settle({ sessionId: 's-1', turn: 1, step: 1 }, undefined)
    assert.equal((await limited.preStep({ sessionId: 's-1', turn: 1, step: 2 }, () => known(1))).decision.refusal.reason,
      'limit-unverifiable')
    open.settle({ sessionId: 's-1', turn: 1, step: 1 }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
    assert.equal(rows(store)[1].state, 'settled', 'a settled row is not settled again')
    const fresh = await openBook('unknown-settled')
    try {
      insertAttempt(fresh, 'attempt-1')
      const ledger = ledgerOver(fresh, { maxTokensPerTask: 100 })
      ledger.register('s-1', 'attempt-1')
      await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => unknown)
      ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 40, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 })
      assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(20))).kind, 'enter',
        'the reported usage replaced the unknown reservation')
    } finally {
      fresh.close()
    }
  } finally {
    store.close()
  }
})

test('a retried provider call is charged at the step estimate', async () => {
  const store = await openBook('retried')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 1_000 })
    ledger.register('s-1', 'attempt-1')
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(300))
    assert.equal(ledger.retried({ sessionId: 's-1', turn: 1, step: 0 }), 'retry-counted')
    assert.equal(ledger.retried({ sessionId: 's-1', turn: 1, step: 0 }), 'retry-counted')
    ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 50, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 })
    // 100 reported + 2 × 300 for the calls that reported nothing = 700; 400 more passes the ceiling.
    const refused = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(301))
    assert.equal(refused.kind, 'reject')
    assert.deepEqual(refused.decision.refusal.used, known(700))
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(300))).kind, 'enter')
  } finally {
    store.close()
  }
})

test('the step ceiling is per attempt, the token ceiling per task', async () => {
  const store = await openBook('per-attempt')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxSteps: 2, maxTokensPerTask: 250 })
    ledger.register('s-1', 'attempt-1')
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(50))).kind, 'enter')
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(50))).kind, 'enter')
    const third = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 2 }, () => known(50))
    assert.equal(third.decision.refusal.limit, 'maxSteps')
    // The first attempt settles; the task retries in a second one.
    store.transaction(tx => tx.run("UPDATE attempt SET state = 'failed', settled_at = 500 WHERE attempt_id = 'attempt-1'"))
    insertAttempt(store, 'attempt-2')
    ledger.register('s-2', 'attempt-2')
    const outlived = await ledger.preStep({ sessionId: 's-1', turn: 2, step: 0 }, () => known(1))
    assert.equal(outlived.kind, 'reject')
    assert.match(outlived.reason, /already settled/, 'a session that outlived its attempt spends nothing more')
    assert.equal((await ledger.preStep({ sessionId: 's-2', turn: 1, step: 0 }, () => known(100))).kind, 'enter',
      'a new attempt starts the step count over')
    const tokens = await ledger.preStep({ sessionId: 's-2', turn: 1, step: 1 }, () => known(100))
    assert.equal(tokens.decision.refusal.limit, 'maxTokensPerTask', 'the earlier attempt\'s tokens still count against the task')
    assert.deepEqual(tokens.decision.refusal.used, known(200))
  } finally {
    store.close()
  }
})

test('a declared limit the book cannot measure refuses the step', async () => {
  const store = await openBook('unmeasured')
  try {
    insertAttempt(store, 'attempt-1')
    for (const [limits, reason] of [
      [{ maxCostPerTask: 10 }, 'limit-unverifiable'],
      [{ workspaceDailyBudget: 10 }, 'limit-unverifiable'],
      [{ providerDailyBudget: 10 }, 'scope-not-measured'],
    ]) {
      const ledger = ledgerOver(store, limits)
      ledger.register('s-1', 'attempt-1')
      const verdict = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))
      assert.equal(verdict.decision?.refusal.reason, reason, JSON.stringify(limits))
    }
    const noLimits = controller.createModelRequestLedger({ store: () => store, limits: () => undefined })
    assert.match((await noLimits.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))).reason, /cannot be read/)
    const failing = controller.createModelRequestLedger({ store: () => store, limits: () => { throw new Error('bad row') } })
    assert.match((await failing.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))).reason, /bad row/)
    const malformed = ledgerOver(store, {})
    assert.equal((await malformed.preStep({ sessionId: 's-1', turn: -1, step: 0 }, () => known(1))).kind, 'reject')
    assert.equal(rows(store).length, 0, 'no refused step left a reservation')
  } finally {
    store.close()
  }
})

test('a session this process registered is refused, not passed, when the book is closed', async () => {
  const store = await openBook('closed')
  let open = true
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = controller.createModelRequestLedger({ store: () => (open ? store : undefined), limits: () => ({}) })
    ledger.register('s-1', 'attempt-1')
    open = false
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))).kind, 'reject')
    assert.deepEqual(await ledger.preStep({ sessionId: 'foreign', turn: 1, step: 0 }, () => known(1)), { kind: 'pass' })
    assert.equal(ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, {}), 'not-guarded')
  } finally {
    store.close()
  }
})

test('a subagent step is charged to the registered session it descends from', async () => {
  const store = await openBook('lineage')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 100 })
    ledger.register('s-1', 'attempt-1')
    assert.equal((await ledger.preStep({ sessionId: 'sub-1', turn: 1, step: 0, lineage: ['s-1'] }, () => known(80))).kind, 'enter')
    const refused = await ledger.preStep({ sessionId: 'sub-2', turn: 1, step: 0, lineage: ['sub-1', 's-1'] }, () => known(80))
    assert.equal(refused.decision.refusal.limit, 'maxTokensPerTask')
    assert.equal(rows(store)[0].owner_session_id, 's-1')
  } finally {
    store.close()
  }
})

/** A host that records the listeners the guard installs. */
function recordingHost() {
  const listeners = new Map()
  return { on: (name, listener) => listeners.set(name, listener), listeners }
}

test('the host mount charges only a step the waterfall enters and answers DSH\'s own reject', async () => {
  const store = await openBook('mount')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 100 })
    ledger.register('s-1', 'attempt-1')
    const host = recordingHost()
    const warnings = []
    const measured = []
    controller.mountModelRequestGuard(host, ledger, {
      estimate: session => { measured.push(session.header.id); return known(60) },
      sessionById: id => ({ header: { id } }),
      warn: message => warnings.push(message),
    })
    const preStep = host.listeners.get('agent/pre-step')
    const sessionEvent = host.listeners.get('session/event')
    const session = { header: { id: 's-1' } }
    const payload = (turn, step) => ({ agent: { session }, turn, step, messages: [], signal: new AbortController().signal })

    const rejectedUpstream = await preStep(payload(1, 0), async () => ({ kind: 'reject' }))
    assert.deepEqual(rejectedUpstream, { kind: 'reject' })
    assert.equal(rows(store).length, 0, 'a step another listener rejected reserves nothing')

    const entered = { kind: 'enter', messages: [] }
    assert.equal(await preStep(payload(1, 0), async () => entered), entered)
    sessionEvent(session, { type: 'assistant/attempt', data: { turn: 1, step: 0, stream: [] } })
    sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 0, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
    sessionEvent(session, { type: 'tool/call', data: { turn: 1, step: 0 } })
    assert.deepEqual(rows(store).map(row => [row.state, row.retried_calls, row.input_tokens]), [['settled', 1, 10]])

    // 20 reported + 60 for the retried call = 80; 60 more passes 100.
    assert.deepEqual(await preStep(payload(1, 1), async () => entered), { kind: 'reject' })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /maxTokensPerTask/)
    assert.deepEqual(measured, ['s-1', 's-1'])

    const foreign = { header: { id: 'foreign' } }
    assert.equal(await preStep({ agent: { session: foreign }, turn: 1, step: 0 }, async () => entered), entered)
    assert.deepEqual(measured, ['s-1', 's-1'], 'a foreign session is never measured')
  } finally {
    store.close()
  }
})

test('the mount prices a settlement on its request/context route, and only that event sets the route', async () => {
  const store = await openBook('mount-routes')
  try {
    insertAttempt(store, 'attempt-1')
    const routes = {
      'a/one': { provider: 'a', model: 'one', inputPerToken: 2, outputPerToken: 3, cacheReadPerToken: 0, cacheWritePerToken: 0 },
      'b/two': { provider: 'b', model: 'two', inputPerToken: 10, outputPerToken: 10, cacheReadPerToken: 0, cacheWritePerToken: 0 },
      'x/y': { provider: 'x', model: 'y', inputPerToken: 100, outputPerToken: 100, cacheReadPerToken: 0, cacheWritePerToken: 0 },
    }
    const ledger = pricedLedgerOver(store, {}, { rates: routes })
    ledger.register('s-1', 'attempt-1')
    const host = recordingHost()
    controller.mountModelRequestGuard(host, ledger, {
      estimate: () => known(60),
      sessionById: id => ({ header: { id } }),
    })
    const preStep = host.listeners.get('agent/pre-step')
    const sessionEvent = host.listeners.get('session/event')
    const session = { header: { id: 's-1' } }
    const entered = { kind: 'enter', messages: [] }
    const payload = (turn, step) => ({
      agent: { session, options: { provider: 'a', model: 'one' } },
      turn,
      step,
      messages: [],
      signal: new AbortController().signal,
    })

    assert.equal(await preStep(payload(1, 0), async () => entered), entered)
    // The durable route of the request, then an unrelated event that happens to carry
    // provider/model fields — the second must not be read as a route statement.
    sessionEvent(session, { type: 'request/context', data: { provider: 'b', model: 'two' } })
    sessionEvent(session, { type: 'tool/call', data: { turn: 1, step: 0, provider: 'x', model: 'y' } })
    sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 0, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
    let charged = chargeRows(store)
    assert.equal(charged[0].route, 'b/two', 'the row names the request/context route, not the foreign event')
    assert.equal(charged[0].cost, 1_500, '100 × 10 + 50 × 10 on b/two; the foreign route would make it 15 000')

    // A later step of the same session settles on the tracked route too: the foreign
    // event did not overwrite what `request/context` said.
    assert.equal(await preStep(payload(1, 1), async () => entered), entered)
    sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
    charged = chargeRows(store)
    assert.equal(charged[1].route, 'b/two')
    assert.equal(charged[1].cost, 200, '10 × 10 + 10 × 10 on b/two; x/y would make it 2 000')
  } finally {
    store.close()
  }
})

const meta = () => ({ operationId: 'op-model-request', correlationId: 'model-request' })

function runRequest(attemptId) {
  return {
    runId: contracts.attemptRunId(attemptId),
    attemptId,
    worktree: { attemptId, path: '/w/attempt', branch: 'mywork/attempt', baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40) },
    frozen: {},
    scope: { agentPreset: 'worker' },
    prompt: 'work',
  }
}

test('the attempt-run port registers the session before its prompt, and a failed registration admits none', async () => {
  const host = new adapterTesting.FakeAgentHost()
  const clock = new adapterTesting.FakeClock(0)
  const registered = []
  const port = controller.createAttemptRunPort({
    runtime: new adapterTesting.FakeAgentRuntime({ host }),
    clock,
    sessions: {
      register(sessionId, attemptId) {
        registered.push([sessionId, attemptId, host.bySessionId(sessionId).turns])
        if (attemptId === 'attempt-refused') throw new Error('the book is closed')
      },
    },
  })
  const pending = port.run(runRequest('attempt-ok'), meta())
  await new Promise(resolve => setImmediate(resolve))
  const [sessionId] = host.sessionIds
  assert.deepEqual(registered, [[sessionId, 'attempt-ok', 0]], 'registered while no turn was admitted yet')
  assert.equal(host.bySessionId(sessionId).turns, 1)
  host.settle(sessionId)
  await clock.advance(controller.ATTEMPT_RUN_POLL_MS)
  assert.equal((await pending).value.outcome, 'completed')

  const refused = await port.run(runRequest('attempt-refused'), meta())
  assert.equal(refused.ok, true)
  assert.equal(refused.value.outcome, 'failed')
  assert.match(refused.value.reason, /the book is closed/)
  const refusedSession = host.sessionIds[1]
  assert.equal(host.bySessionId(refusedSession).turns, 0, 'the prompt of an unregistered session is never admitted')
})

test('the DSH runtime binds the session before the prompt and admits none when the binding fails', async () => {
  const state = { prompts: 0, seenAtBind: [] }
  const api = {
    controller: {
      async inspect(sessionId) { return { meta: { id: sessionId, cwd: '/w' }, events: [] } },
      async resolveAgent(sessionId) { return { agent: { session: { id: sessionId } } } },
      async create() { return { sessionId: 'session-bind-1' } },
      async list() { return { items: [{ sessionId: 'session-bind-1', running: false }] } },
      async selectModel() { return { selected: undefined } },
      async prompt() { state.prompts += 1; return { accepted: true } },
      async cancel() { return { accepted: true } },
      follow() { throw new Error('not read here') },
    },
    agents: { get: () => ({ session: { id: 'session-bind-1' }, status: 'idle', inbox: { hasPending: false } }) },
    commands: { execute: async () => undefined },
  }
  const runtime = new controller.DshAgentRuntime(api)
  await runtime.start({ runId: 'run-bind', workspacePath: '/w', prompt: 'work' }, {
    beforePrompt: ({ sessionId }) => { state.seenAtBind.push([sessionId, state.prompts]) },
  })
  assert.deepEqual(state.seenAtBind, [['session-bind-1', 0]], 'bound before any prompt')
  assert.equal(state.prompts, 1)
  await assert.rejects(runtime.start({ runId: 'run-unbound', workspacePath: '/w', prompt: 'work' }, {
    beforePrompt: () => { throw new Error('the book is closed') },
  }), /the book is closed/)
  assert.equal(state.prompts, 1, 'a session that could not be bound is never prompted')
})

test('a report is applied once per event position, and a later call of the same step adds to it', async () => {
  const store = await openBook('event-seq')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 1_000 })
    ledger.register('s-1', 'attempt-1')
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(300))
    const at = seq => ({ sessionId: 's-1', turn: 1, step: 0, seq })
    assert.equal(ledger.retried(at(10)), 'retry-counted')
    assert.equal(ledger.retried(at(10)), 'duplicate', 'the same retry event delivered twice counts once')
    assert.equal(ledger.settle(at(11), { inputTokens: 60, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'settled')
    assert.equal(ledger.settle(at(11), { inputTokens: 60, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'duplicate')
    assert.equal(ledger.retried(at(9)), 'duplicate', 'an older event is not applied after a newer one')
    assert.equal(ledger.settle(at(12), { inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'settled', 'a later call of the step')
    const [row] = rows(store)
    assert.deepEqual([row.input_tokens, row.output_tokens, row.retried_calls], [560, 40, 1])
    // 600 reported + 300 for the retried call = 900; 101 more passes 1 000.
    const refused = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(101))
    assert.deepEqual(refused.decision.refusal.used, known(900))
  } finally {
    store.close()
  }
})

test('a usage report with one count missing leaves the step unknown, not charged at its estimate', async () => {
  const store = await openBook('partial-usage')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 1_000 })
    ledger.register('s-1', 'attempt-1')
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(100))
    ledger.settle({ sessionId: 's-1', turn: 1, step: 0, seq: 5 }, { inputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0 })
    const refused = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(1))
    assert.equal(refused.decision.refusal.reason, 'limit-unverifiable', 'the known 5 000 is not replaced by the 100 reserved')
  } finally {
    store.close()
  }
})

test('a restarted controller guards the sessions it inherited, even while its book is closed', async () => {
  const store = await openBook('restart')
  try {
    insertAttempt(store, 'attempt-1')
    insertAttempt(store, 'attempt-old', 'task-old', 'W-1', 100)
    const first = ledgerOver(store, {})
    first.register('s-1', 'attempt-1')
    first.register('s-old', 'attempt-old')
    let open = true
    const restarted = controller.createModelRequestLedger({ store: () => (open ? store : undefined), limits: () => ({}) })
    assert.equal((await restarted.preStep({ sessionId: 'foreign', turn: 1, step: 0 }, () => known(1))).kind, 'pass')
    open = false
    assert.equal((await restarted.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))).kind, 'reject',
      'the live attempt session was read back from the book')
    assert.equal((await restarted.preStep({ sessionId: 's-old', turn: 1, step: 0 }, () => known(1))).kind, 'pass',
      'a session of a settled attempt is not held against the host')
  } finally {
    store.close()
  }
})

test('a repeated step of a settled attempt is refused, not entered for free', async () => {
  const store = await openBook('settled-repeat')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, {})
    ledger.register('s-1', 'attempt-1')
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))).kind, 'enter')
    store.transaction(tx => tx.run("UPDATE attempt SET state = 'failed', settled_at = 5 WHERE attempt_id = 'attempt-1'"))
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(1))).kind, 'reject')
  } finally {
    store.close()
  }
})

test('a subagent is bound on first sight, so its own subagent stays guarded without the host session table', async () => {
  const store = await openBook('subagent-bound')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 100 })
    ledger.register('w', 'attempt-1')
    await ledger.preStep({ sessionId: 's1', turn: 1, step: 0, lineage: ['w'] }, () => known(60))
    // The grandchild knows only its parent, which the host no longer resolves.
    const refused = await ledger.preStep({ sessionId: 's2', turn: 1, step: 0, lineage: ['s1'] }, () => known(60))
    assert.equal(refused.decision.refusal.limit, 'maxTokensPerTask')
  } finally {
    store.close()
  }
})

test('two steps racing for the last of the budget: one enters, one is refused', async () => {
  const store = await openBook('race')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, { maxTokensPerTask: 100 })
    ledger.register('s-1', 'attempt-1')
    const slow = () => new Promise(resolve => setTimeout(() => resolve(known(60)), 20))
    const answers = await Promise.all([
      ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, slow),
      ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, slow),
    ])
    assert.deepEqual(answers.map(answer => answer.kind).sort(), ['enter', 'reject'])
    assert.equal(rows(store).length, 1)
  } finally {
    store.close()
  }
})

test('a throw in the host surface stays out of the host waterfall and emit', async () => {
  const store = await openBook('mount-throws')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = ledgerOver(store, {})
    ledger.register('s-1', 'attempt-1')
    const host = recordingHost()
    controller.mountModelRequestGuard(host, ledger, {
      estimate: () => known(1),
      sessionById: () => { throw new Error('the session table is gone') },
      warn: () => { throw new Error('the logger is gone') },
    })
    const entered = { kind: 'enter', messages: [] }
    const sub = { header: { id: 'sub', origin: 'subagent', parentSession: 's-1' } }
    assert.equal(await host.listeners.get('agent/pre-step')({ agent: { session: sub }, turn: 1, step: 0 }, async () => entered), entered,
      'the parent read before the walk failed still binds the subagent')
    assert.doesNotThrow(() => host.listeners.get('session/event')(null, { get type() { throw new Error('bad event') } }))
  } finally {
    store.close()
  }
})

test('a resumed run is bound to its attempt before adoption, and one that cannot be bound is not adopted', async () => {
  const saved = new Map()
  const checkpoints = { load: runId => saved.get(runId), save: (runId, checkpoint) => { saved.set(runId, structuredClone(checkpoint)) } }
  const host = new adapterTesting.FakeAgentHost()
  const runtime = new adapterTesting.FakeAgentRuntime({ host })
  const clock = new adapterTesting.FakeClock(0)
  const bound = []
  let refuse = false
  const sessions = {
    register(sessionId, attemptId) {
      if (refuse) throw new Error('the book is closed')
      bound.push([sessionId, attemptId])
    },
  }
  const first = controller.createAttemptRunPort({ runtime, clock, checkpoints, sessions })
  const pending = first.run(runRequest('attempt-resume'), meta())
  await new Promise(resolve => setImmediate(resolve))
  const [sessionId] = host.sessionIds
  host.settle(sessionId)
  await clock.advance(controller.ATTEMPT_RUN_POLL_MS)
  await pending
  const request = { runId: contracts.attemptRunId('attempt-resume'), attemptId: 'attempt-resume', sessionId, scope: { agentPreset: 'worker' } }
  const restarted = controller.createAttemptRunPort({ runtime, clock, checkpoints, sessions })
  assert.equal((await restarted.resume(request, meta())).value.outcome, 'completed')
  assert.deepEqual(bound, [[sessionId, 'attempt-resume'], [sessionId, 'attempt-resume']])
  refuse = true
  const unbound = await controller.createAttemptRunPort({ runtime, clock, checkpoints, sessions }).resume(request, meta())
  assert.equal(contracts.isAttemptRunStateUnknown(unbound.value), true)
  assert.match(unbound.value.reason, /could not be bound/)
})

// ---------------------------------------------------------------------------
// T05-C tails: monetary accounting, retry envelope, doctor, scoped projection
// ---------------------------------------------------------------------------

test('the row config validates modelRates and providerRetryEnvelope, refusing malformed values', () => {
  assert.equal(controller.modelRatesOf(undefined), undefined)
  const table = controller.modelRatesOf({ modelRates: RATES })
  assert.deepEqual(table, RATES)
  assert.ok(Object.isFrozen(table))
  for (const bad of [
    { modelRates: null },
    { modelRates: [] },
    { modelRates: { 'opencode-go/other': RATE } },
    { modelRates: { 'opencode-go/deepseek-v4.1-flash': { ...RATE, inputPerToken: -1 } } },
    { modelRates: { 'opencode-go/deepseek-v4.1-flash': { ...RATE, currency: 'USD' } } },
    { modelRates: { 'opencode-go/deepseek-v4.1-flash': { ...RATE, provider: '' } } },
  ]) {
    assert.throws(() => controller.modelRatesOf(bad), TypeError, JSON.stringify(bad))
  }
  assert.equal(controller.providerRetryEnvelopeOf(undefined), 0)
  assert.equal(controller.providerRetryEnvelopeOf({}), 0)
  assert.equal(controller.providerRetryEnvelopeOf({ providerRetryEnvelope: 0 }), 0)
  assert.equal(controller.providerRetryEnvelopeOf({ providerRetryEnvelope: 2 }), 2)
  for (const bad of [
    { providerRetryEnvelope: -1 },
    { providerRetryEnvelope: 1.5 },
    { providerRetryEnvelope: '2' },
    { providerRetryEnvelope: null },
  ]) {
    assert.throws(() => controller.providerRetryEnvelopeOf(bad), TypeError, JSON.stringify(bad))
  }
})

test('a priced route reserves an upper-bound cost, and the reported split replaces it at settle', async () => {
  const store = await openBook('priced')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, { maxCostPerTask: 1_000 }, { rates: RATES })
    ledger.register('s-1', 'attempt-1')

    // The step estimate carries no input/output split, so its cost is reserved at
    // the higher of the route's two published rates: 100 × 3 = 300. The price is
    // not invented — it is the conservative bound, replaced by the real split.
    assert.deepEqual(
      await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(100)),
      { kind: 'enter', repeated: false },
    )
    let [row] = chargeRows(store)
    assert.equal(row.reserved_cost, 300)
    assert.equal(row.route, 'opencode-go/deepseek-v4.1-flash')

    assert.equal(
      ledger.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    ;[row] = chargeRows(store)
    assert.equal(row.cost, 350, '100 × 2 + 50 × 3 from the reported split, not from the estimate')
    assert.equal(row.cost_unknown, 0)

    // The next step is decided on the recorded price: 350 used + 300 requested.
    assert.deepEqual(
      await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, () => known(100)),
      { kind: 'enter', repeated: false },
    )
    const over = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 2, route: ROUTE }, () => known(300))
    assert.equal(over.kind, 'reject')
    assert.equal(over.decision.refusal.limit, 'maxCostPerTask')
    assert.equal(over.decision.refusal.reason, 'limit-exceeded')
    assert.deepEqual(over.decision.refusal.used, known(650))
  } finally {
    store.close()
  }
})

test('a route without a rate is unknown cost, and a declared money limit refuses it as unverifiable', async () => {
  const store = await openBook('unpriced')
  try {
    insertAttempt(store, 'attempt-1')
    const unpriced = pricedLedgerOver(store, { maxCostPerTask: 100 })
    unpriced.register('s-1', 'attempt-1')
    const refused = await unpriced.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    assert.equal(refused.kind, 'reject')
    assert.equal(refused.decision.refusal.reason, 'limit-unverifiable')
    assert.equal(refused.decision.refusal.requested.kind, 'unknown', 'an unpriced step does not charge a made-up 0')
    assert.equal(rows(store).length, 0)

    // Without a limit the step runs; its settlement is cost-unknown and stays so.
    const open = pricedLedgerOver(store, {})
    assert.equal((await open.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))).kind, 'enter')
    assert.equal(
      open.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    const [row] = chargeRows(store)
    assert.equal(row.cost, null)
    assert.equal(row.cost_unknown, 1)

    // The unknown price poisons the cost total: even a priced next step is unverifiable.
    const priced = pricedLedgerOver(store, { maxCostPerTask: 1_000 }, { rates: RATES })
    const after = await priced.preStep({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, () => known(1))
    assert.equal(after.decision.refusal.reason, 'limit-unverifiable')
    assert.equal(after.decision.refusal.used.kind, 'unknown')
    assert.match(
      after.decision.refusal.used.reason,
      /no rate is configured for route "opencode-go\/deepseek-v4.1-flash"/,
    )
  } finally {
    store.close()
  }

  // A declared table that simply does not price this step's route is the same
  // unknown — not a zero, and not "no rate table at all".
  const tableStore = await openBook('unpriced-table')
  try {
    insertAttempt(tableStore, 'attempt-1')
    const table = { 'a/one': { provider: 'a', model: 'one', inputPerToken: 1, outputPerToken: 1, cacheReadPerToken: 0, cacheWritePerToken: 0 } }
    const limited = pricedLedgerOver(tableStore, { maxCostPerTask: 100 }, { rates: table })
    limited.register('s-1', 'attempt-1')
    const refused = await limited.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    assert.equal(refused.kind, 'reject')
    assert.equal(refused.decision.refusal.reason, 'limit-unverifiable')
    assert.equal(refused.decision.refusal.requested.kind, 'unknown', 'a route the table does not price charges no invented 0')
    assert.equal(rows(tableStore).length, 0)
    const open = pricedLedgerOver(tableStore, {}, { rates: table })
    assert.equal((await open.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))).kind, 'enter')
    assert.equal(
      open.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    const [row] = chargeRows(tableStore)
    assert.equal(row.cost, null, 'the row carries no price for a route the table does not cover')
    assert.equal(row.cost_unknown, 1)
  } finally {
    tableStore.close()
  }
})

test('a replayed usage report prices the row once, and a later call of the step adds to the priced total', async () => {
  const store = await openBook('repricing')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    const at = seq => ({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq })
    await ledger.preStep(at(undefined), () => known(100))
    assert.equal(ledger.settle(at(10), { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'settled')
    assert.equal(ledger.settle(at(10), { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'duplicate')
    let [row] = chargeRows(store)
    assert.equal(row.cost, 350, 'a replayed report is not priced twice')
    assert.equal(row.input_tokens, 100)
    assert.equal(ledger.settle(at(11), { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), 'settled')
    ;[row] = chargeRows(store)
    assert.equal(row.input_tokens, 110)
    assert.equal(row.cost, 370, '110 × 2 + 50 × 3: the priced total follows the stored totals')
  } finally {
    store.close()
  }
})

test('a later report is priced as its own delta: a rate change cannot reprice tokens already priced', async () => {
  const store = await openBook('reprice-delta')
  try {
    insertAttempt(store, 'attempt-1')
    const first = pricedLedgerOver(store, {}, { rates: RATES })
    first.register('s-1', 'attempt-1')
    await first.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(100))
    assert.equal(
      first.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq: 10 }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    assert.equal(chargeRows(store)[0].cost, 350)

    // The deployment changes its price for the same route before a second call of
    // the step reports. Only the second call's tokens may take the new rate.
    const dearer = { 'opencode-go/deepseek-v4.1-flash': { ...RATE, inputPerToken: 10, outputPerToken: 10, cacheReadPerToken: 0, cacheWritePerToken: 0 } }
    const second = pricedLedgerOver(store, {}, { rates: dearer })
    assert.equal(
      second.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq: 11 }, { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    const [row] = chargeRows(store)
    assert.equal(
      row.cost,
      450,
      'the recorded 350 plus 10 new input tokens × 10 = 450; a cumulative reprice would make it 1 600',
    )
  } finally {
    store.close()
  }
})

test('a settle route different from the admission route is priced on its own report and named on the row', async () => {
  const store = await openBook('reprice-route')
  try {
    insertAttempt(store, 'attempt-1')
    const routes = {
      'a/one': { provider: 'a', model: 'one', inputPerToken: 2, outputPerToken: 3, cacheReadPerToken: 0, cacheWritePerToken: 0 },
      'b/two': { provider: 'b', model: 'two', inputPerToken: 10, outputPerToken: 10, cacheReadPerToken: 0, cacheWritePerToken: 0 },
    }
    const admissionRoute = { provider: 'a', model: 'one' }
    const actualRoute = { provider: 'b', model: 'two' }
    const ledger = pricedLedgerOver(store, {}, { rates: routes })
    ledger.register('s-1', 'attempt-1')
    // The agent's options (the admission route) name a/one; the request actually ran
    // on b/two, as its durable `request/context` says.
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0, route: admissionRoute }, () => known(100))
    assert.equal(
      ledger.settle({ sessionId: 's-1', turn: 1, step: 0, route: actualRoute, seq: 10 }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    let [row] = chargeRows(store)
    assert.equal(row.cost, 1_500, 'the reported split is priced on the route the request ran on')
    assert.equal(row.route, 'b/two', 'and the row names the route its price used, not the admission route')

    // A later report after a restart must not reprice the recorded 1 500 on a/one.
    const restarted = pricedLedgerOver(store, {}, { rates: routes })
    assert.equal(
      restarted.settle({ sessionId: 's-1', turn: 1, step: 0, route: admissionRoute, seq: 11 }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    ;[row] = chargeRows(store)
    assert.equal(row.cost, 1_525, '1 500 + 5×2 + 5×3 = 1 525; a cumulative reprice would drop it to 375')
    assert.equal(row.route, 'a/one', 'the row names the route the latest priced report used')
  } finally {
    store.close()
  }
})

test('an unpriced settlement stays unknown when a later report could be priced: cost_unknown is sticky', async () => {
  const store = await openBook('cost-sticky')
  try {
    insertAttempt(store, 'attempt-1')
    const unpriced = pricedLedgerOver(store, {})
    unpriced.register('s-1', 'attempt-1')
    await unpriced.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    assert.equal(
      unpriced.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq: 10 }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    let [row] = chargeRows(store)
    assert.equal(row.cost, null)
    assert.equal(row.cost_unknown, 1)

    // The rate table now prices the route, and a later report carries new tokens: the
    // delta could be priced, but the row's earlier tokens cannot be — the flag is sticky.
    const priced = pricedLedgerOver(store, { maxCostPerTask: 1_000 }, { rates: RATES })
    assert.equal(
      priced.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq: 11 }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    ;[row] = chargeRows(store)
    assert.equal(row.cost_unknown, 1, 'a later priced report never heals an unpriced settlement')
    const refused = await priced.preStep({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, () => known(1))
    assert.equal(refused.decision.refusal.reason, 'limit-unverifiable')
    assert.equal(refused.decision.refusal.used.kind, 'unknown')
  } finally {
    store.close()
  }
})

test('a row settled before this book priced anything stays unknown when a later report is priced', async () => {
  const store = await openBook('legacy-row')
  try {
    insertAttempt(store, 'attempt-1')
    const first = pricedLedgerOver(store, {})
    first.register('s-1', 'attempt-1')
    await first.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    // The shape a row has when an earlier build settled it before the pricing
    // migration existed: tokens recorded, never a price, and the flag not yet set.
    store.transaction(tx => tx.run(
      `UPDATE model_request SET state = 'settled', input_tokens = 100, output_tokens = 50, reserved_tokens = 10,
         route = NULL, reserved_cost = NULL, retry_envelope = 0, cost = NULL, cost_unknown = 0, settled_at = 1
       WHERE request_key = 's-1:1:0'`,
    ))
    const priced = pricedLedgerOver(store, { maxCostPerTask: 1_000 }, { rates: RATES })
    assert.equal(
      priced.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq: 11 }, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    const [row] = chargeRows(store)
    assert.equal(row.cost_unknown, 1, 'the unpriced legacy tokens can never be priced after the fact')
    const refused = await priced.preStep({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, () => known(1))
    assert.equal(refused.decision.refusal.reason, 'limit-unverifiable')
    assert.equal(refused.decision.refusal.used.kind, 'unknown')
  } finally {
    store.close()
  }
})

test('a settle without an in-memory route falls back to the route recorded on the row', async () => {
  const store = await openBook('route-fallback')
  try {
    insertAttempt(store, 'attempt-1')
    const first = pricedLedgerOver(store, {}, { rates: RATES })
    first.register('s-1', 'attempt-1')
    await first.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(100))
    assert.equal(
      first.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE, seq: 10 }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    assert.equal(chargeRows(store)[0].cost, 350)

    // A restarted process has no `request/context` hint in memory; the route the
    // reservation recorded on the row is the fallback, so the delta is still priced.
    const restarted = pricedLedgerOver(store, {}, { rates: RATES })
    assert.equal(
      restarted.settle({ sessionId: 's-1', turn: 1, step: 0, seq: 11 }, { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    const [row] = chargeRows(store)
    assert.equal(row.cost, 370, '350 + 10 × 2 on the recorded route')
    assert.equal(row.cost_unknown, 0, 'a missing in-memory hint is not an unknown price')
    assert.equal(row.route, 'opencode-go/deepseek-v4.1-flash')
  } finally {
    store.close()
  }
})

test('a declared provider retry envelope reserves every call before the first provider call, and settle releases the rest', async () => {
  const store = await openBook('envelope')
  try {
    insertAttempt(store, 'attempt-1')
    const ledger = pricedLedgerOver(store, { maxTokensPerTask: 350 }, { retryEnvelope: 2 })
    ledger.register('s-1', 'attempt-1')
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(100))).kind, 'enter')
    const [row] = chargeRows(store)
    assert.equal(row.reserved_tokens, 100, 'the per-call estimate is kept')
    assert.equal(row.retry_envelope, 2, 'the row remembers the envelope it was admitted against')

    // While nothing is settled the whole envelope is charged: (1 + 2) × 100 = 300.
    const blocked = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(20))
    assert.deepEqual(blocked.decision.refusal.used, known(300))

    // The usage replaces the envelope; the one failed call stays charged at the estimate.
    assert.equal(
      ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 30, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    assert.equal(ledger.retried({ sessionId: 's-1', turn: 1, step: 0 }), 'retry-counted')
    assert.equal(
      (await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(20))).kind,
      'enter',
      'the unused envelope was released at settle',
    )
    assert.equal(
      (await ledger.preStep({ sessionId: 's-1', turn: 1, step: 2 }, () => known(46))).kind,
      'enter',
      '50 reported + 100 retried + 60 (step 1 envelope) + 138 (step 2 envelope) = 348',
    )
    const past = await ledger.preStep({ sessionId: 's-1', turn: 1, step: 3 }, () => known(1))
    assert.equal(past.kind, 'reject')
    assert.deepEqual(past.decision.refusal.used, known(348))
  } finally {
    store.close()
  }

  // A restart keeps the admitted envelope: the row, not this process, holds it.
  const restartedStore = await openBook('envelope-restart')
  try {
    insertAttempt(restartedStore, 'attempt-1')
    const first = pricedLedgerOver(restartedStore, { maxTokensPerTask: 350 }, { retryEnvelope: 2 })
    first.register('s-1', 'attempt-1')
    assert.equal((await first.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => known(100))).kind, 'enter')
    const restarted = pricedLedgerOver(restartedStore, { maxTokensPerTask: 350 }, { retryEnvelope: 2 })
    const refused = await restarted.preStep({ sessionId: 's-1', turn: 2, step: 0 }, () => known(60))
    assert.equal(refused.kind, 'reject')
    assert.deepEqual(refused.decision.refusal.used, known(300), 'the envelope is re-read from the book')
  } finally {
    restartedStore.close()
  }
})

test('the doctor reports the book, meter, usage, retries, sessions and rate coverage without writing', async () => {
  const store = await openBook('doctor')
  try {
    insertAttempt(store, 'attempt-1', 'task-1')
    insertAttempt(store, 'attempt-2', 'task-2')
    insertAttempt(store, 'attempt-3', 'task-3')
    const priced = pricedLedgerOver(store, {}, { rates: RATES, meterAvailable: () => true })
    priced.register('s-1', 'attempt-1')
    priced.register('s-2', 'attempt-2')
    await priced.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    priced.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
    priced.retried({ sessionId: 's-1', turn: 1, step: 0 })
    await priced.preStep({ sessionId: 's-2', turn: 1, step: 0 }, () => known(10))
    const unrated = pricedLedgerOver(store, {}, {})
    unrated.register('s-3', 'attempt-3')
    await unrated.preStep({ sessionId: 's-3', turn: 1, step: 0, route: ROUTE }, () => known(10))

    const reports = priced.diagnostics()
    assert.deepEqual(reports.map(report => report.check), [
      'model-request.book', 'model-request.meter', 'model-request.usage',
      'model-request.retries', 'model-request.sessions', 'model-request.rates', 'model-request.wall-time',
      'model-request.quota', 'model-request.provider-concurrency',
    ])
    for (const report of reports) {
      assert.equal(typeof report.check, 'string')
      assert.ok(['ok', 'warning', 'error'].includes(report.severity), report.check)
      assert.equal(typeof report.detail, 'string')
    }
    const by = () => new Map(priced.diagnostics().map(report => [report.check, report]))
    assert.equal(by().get('model-request.book').severity, 'ok')
    assert.match(by().get('model-request.book').detail, /requests: 3 \(settled: 1, reserved: 2\)/)
    assert.equal(by().get('model-request.meter').severity, 'ok')
    assert.match(by().get('model-request.meter').detail, /available/)
    assert.equal(by().get('model-request.usage').severity, 'warning')
    assert.match(by().get('model-request.usage').detail, /requests with an unknown token count: 1/)
    assert.equal(by().get('model-request.retries').severity, 'warning')
    assert.match(by().get('model-request.retries').detail, /retried provider calls charged at the step estimate: 1/)
    assert.equal(by().get('model-request.sessions').severity, 'ok')
    assert.match(by().get('model-request.sessions').detail, /tracked sessions: 3/)
    assert.equal(by().get('model-request.rates').severity, 'warning')
    assert.match(by().get('model-request.rates').detail, /rates configured: 1/)
    assert.match(by().get('model-request.rates').detail, /requests without a recorded route: 1/)

    // The same book, read without a rate table: the recorded route is not priced.
    const unratedReports = new Map(unrated.diagnostics().map(report => [report.check, report]))
    assert.equal(unratedReports.get('model-request.rates').severity, 'warning')
    assert.match(unratedReports.get('model-request.rates').detail, /rates configured: 0/)
    assert.match(unratedReports.get('model-request.rates').detail, /requests on an unpriced route: 2/)
    assert.equal(unratedReports.get('model-request.meter').severity, 'warning', 'an absent meter is reported, not assumed')

    // A doctor that wrote would be a second counter: the book is exactly as it was.
    assert.equal(rows(store).length, 3)
  } finally {
    store.close()
  }
})

test('the doctor reports an unavailable book as unknown, never as zero', async () => {
  const closedBook = controller.createModelRequestLedger({ store: () => undefined, limits: () => ({}), meterAvailable: () => false })
  const closedReports = new Map(closedBook.diagnostics().map(report => [report.check, report]))
  assert.equal(closedReports.get('model-request.book').severity, 'warning')
  assert.match(closedReports.get('model-request.book').detail, /unknown: the model-request book is closed/)
  assert.doesNotMatch(closedReports.get('model-request.book').detail, /\b0 request/)
  assert.equal(closedReports.get('model-request.meter').severity, 'warning')

  const store = await openBook('doctor-unreadable')
  store.close()
  const unreadable = controller.createModelRequestLedger({ store: () => store, limits: () => ({}), meterAvailable: () => true })
  const unreadableReports = new Map(unreadable.diagnostics().map(report => [report.check, report]))
  assert.equal(unreadableReports.get('model-request.book').severity, 'error')
  assert.match(unreadableReports.get('model-request.book').detail, /unknown: the model-request book could not be read/)
  assert.equal(unreadableReports.has('model-request.usage'), false, 'counts that could not be read are omitted, not reported as 0')
})

test('the doctor is reachable from the published controller service, not only from inside apply()', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const context = new Context()
  let service
  const fiber = context.plugin({
    name: 'model-request-doctor-harness',
    apply(ctx) {
      service = new controller.MyWorkControllerService(ctx, { diagnostics: false }, new adapterTesting.FakeClock(1_000))
    },
  })
  await fiber.await()
  try {
    const store = await openBook('doctor-service')
    try {
      insertAttempt(store, 'attempt-1')
      const ledger = pricedLedgerOver(store, {}, { rates: RATES, meterAvailable: () => true })
      ledger.register('s-1', 'attempt-1')
      await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
      service.attachModelRequestDiagnostics(() => ledger.diagnostics())
      assert.deepEqual(service.modelRequestDiagnostics(), ledger.diagnostics())
      assert.match(
        service.modelRequestDiagnostics().find(report => report.check === 'model-request.book').detail,
        /requests: 1/,
      )
      assert.equal(service.info().status, 'mounted', 'the lifecycle snapshot keeps working alongside the doctor')
    } finally {
      store.close()
    }
  } finally {
    await fiber.dispose()
  }
})

test('the mounted row attaches its own doctor to the published service, with an honest meter probe', async () => {
  assertScratchHome()
  const { Context } = await import('@deepseek-ai/cordis')
  const context = new Context()
  const fiber = context.plugin(controller, { diagnostics: false })
  await fiber.await()
  try {
    const service = context.get('myworkController')
    const reports = service.modelRequestDiagnostics()
    const by = () => new Map(service.modelRequestDiagnostics().map(report => [report.check, report]))
    assert.ok(reports.length > 0, 'apply attached the model-request book to the published controller service')
    assert.equal(by().get('model-request.book').severity, 'ok')
    assert.match(by().get('model-request.book').detail, /requests: 0/, 'an empty book is a measured zero, not an unknown')
    assert.equal(by().get('model-request.meter').severity, 'warning', 'a bare context provides no tokenMeter')
    assert.match(by().get('model-request.meter').detail, /token meter is unavailable/)
    // The platform may provide the meter after the row mounted: the doctor reads the
    // service on every request, so its fact follows the platform instead of mount time.
    await context.plugin({
      name: 'late-token-meter',
      apply(ctx) {
        ctx.provide('tokenMeter', { measure: () => ({ totalTokens: 0 }) })
      },
    })
    assert.equal(by().get('model-request.meter').severity, 'ok', 'the probe resolves the service on every reading')
    assert.match(by().get('model-request.meter').detail, /token meter is available/)
  } finally {
    await fiber.dispose()
  }
})

test('a settle projects the workspace-day ledger into the declared workspace, where budgetVerdict reads it', async () => {
  const store = await openBook('projection')
  try {
    insertAttempt(store, 'attempt-1')
    insertWorkspace(store, 'W-1', { workspaceDailyBudget: 1_000 })
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(100))
    assert.deepEqual(storedLedgers(store), [], 'a reservation alone is not projected: the plan projects after settle')

    ledger.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 })
    let [entry] = storedLedgers(store)
    assert.equal(storedLedgers(store).length, 1)
    assert.equal(entry.scope, 'workspace-day')
    assert.deepEqual(entry.consumption.tokens, known(150))
    assert.deepEqual(entry.consumption.cost, known(350))

    // The existing gate reads the projected ledger exactly as the scheduler source
    // does: with a measured cost charge the declared money ceiling is decided on
    // the projected spend.
    const [workspace] = controller.createTeamStateStore(store).workspaces()
    assert.deepEqual(workspace.ledgers, storedLedgers(store))
    const admitted = core.decideBudgetAdmission({
      limits: workspace.budget,
      ledgers: workspace.ledgers,
      request: { kind: 'model-call', cost: core.knownAmount(649) },
    })
    assert.equal(admitted.kind, 'admitted', '350 used + 649 requested stays under the declared 1 000')
    const refused = core.decideBudgetAdmission({
      limits: workspace.budget,
      ledgers: workspace.ledgers,
      request: { kind: 'model-call', cost: core.knownAmount(651) },
    })
    assert.equal(refused.kind, 'refused')
    assert.equal(refused.refusal.reason, 'limit-exceeded')
    assert.deepEqual(refused.refusal.used, known(350))

    // The *real* scheduler shape, by contrast, carries no measured cost charge
    // (`budgetVerdict` sends `attempt`/`review-loop` requests): a declared money
    // limit therefore still refuses `limit-unverifiable`. The projection makes the
    // spend visible to the gate; it does not let candidate work through on its own.
    const schedulerShape = core.decideBudgetAdmission({
      limits: workspace.budget,
      ledgers: workspace.ledgers,
      request: { kind: 'attempt' },
    })
    assert.equal(schedulerShape.kind, 'refused')
    assert.equal(schedulerShape.refusal.reason, 'limit-unverifiable')
    assert.deepEqual(schedulerShape.refusal.used, known(350), 'the spend is read, then the unmeasured charge refuses')

    // A retried call adds its estimate to the projection, derived again from the rows.
    ledger.retried({ sessionId: 's-1', turn: 1, step: 0 })
    ;[entry] = storedLedgers(store)
    assert.deepEqual(entry.consumption.tokens, known(250))
    assert.deepEqual(entry.consumption.cost, known(650))
  } finally {
    store.close()
  }
})

test('the projection is a pure derivation: a restart recomputes it from the rows instead of doubling it', async () => {
  const store = await openBook('projection-restart')
  try {
    insertAttempt(store, 'attempt-1')
    insertWorkspace(store, 'W-1')
    const first = pricedLedgerOver(store, {}, { rates: RATES })
    first.register('s-1', 'attempt-1')
    await first.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(100))
    first.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 })

    // A new process reads the same rows; nothing of the first process is in memory.
    const restarted = pricedLedgerOver(store, {}, { rates: RATES })
    await restarted.preStep({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, () => known(50))
    restarted.settle({ sessionId: 's-1', turn: 1, step: 1, route: ROUTE }, { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 })
    const [entry] = storedLedgers(store)
    assert.deepEqual(entry.consumption.tokens, known(170), '150 from the first row + 20 from the second, never the old projection')
    assert.deepEqual(entry.consumption.cost, known(400), '350 + 50')
  } finally {
    store.close()
  }
})

test('the projection replaces only its own workspace-day scope and never rewrites a row it cannot read', async () => {
  const store = await openBook('projection-merge')
  try {
    insertAttempt(store, 'attempt-1')
    const foreign = {
      scope: 'optimizer-day',
      consumption: { tokens: known(0), cost: known(2), attempts: 0, reviewLoops: 0, plannerCalls: 0, steps: 0 },
    }
    const stale = {
      scope: 'workspace-day',
      consumption: { tokens: known(9_999), cost: known(9_999), attempts: 0, reviewLoops: 0, plannerCalls: 0, steps: 0 },
    }
    insertWorkspace(store, 'W-1', {}, JSON.stringify([foreign, stale]))
    const ledger = pricedLedgerOver(store, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(100))
    ledger.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 })
    const ledgers = storedLedgers(store)
    assert.deepEqual(ledgers.map(entry => entry.scope).sort(), ['optimizer-day', 'workspace-day'])
    assert.deepEqual(ledgers.find(entry => entry.scope === 'optimizer-day'), foreign, 'another scope is not lost')
    assert.deepEqual(ledgers.find(entry => entry.scope === 'workspace-day').consumption.cost, known(350))
  } finally {
    store.close()
  }

  const unreadableStore = await openBook('projection-unreadable')
  try {
    insertAttempt(unreadableStore, 'attempt-1')
    insertWorkspace(unreadableStore, 'W-1', {}, 'not json at all')
    const ledger = pricedLedgerOver(unreadableStore, {}, { rates: RATES })
    ledger.register('s-1', 'attempt-1')
    await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, () => known(10))
    assert.equal(
      ledger.settle({ sessionId: 's-1', turn: 1, step: 0, route: ROUTE }, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      'settled',
    )
    const row = unreadableStore.read(reader => reader.get('SELECT ledgers FROM team_workspace WHERE workspace_id = ?', 'W-1'))
    assert.equal(row.ledgers, 'not json at all', 'the projection never rewrites a row it cannot read')
    assert.equal(chargeRows(unreadableStore)[0].state, 'settled', 'and the usage it could not project is still recorded')
  } finally {
    unreadableStore.close()
  }
})
