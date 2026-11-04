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
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, evidence, execution, lease, planner, repoRoot, storage } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) throw new Error('model-request tests: missing controller build; run "pnpm run build" first')
const controller = await import(pathToFileURL(controllerEntry).href)
const contracts = await import(pathToFileURL(join(repoRoot, 'packages', 'contracts', 'lib', 'index.js')).href)

const workRoot = join(repoRoot, '.tmp', 'model-request')

const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** A store with the request book, numbered by the allocator as the application does. */
async function openBook(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  let version
  try {
    version = controller.createMigrationAllocator(registry).allocate({ key: controller.MODEL_REQUEST_ALLOCATION_KEY })
  } finally {
    registry.close()
  }
  return storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([baseMigrations, [controller.createModelRequestMigration(version)]]),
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

const rows = store => store.read(reader => reader.all(
  'SELECT request_key, state, reserved_tokens, retried_calls, input_tokens, output_tokens, owner_session_id FROM model_request ORDER BY request_key',
))

test('the request book is an allocated migration, and the application lists it last', () => {
  assert.throws(() => controller.createModelRequestMigration(0), TypeError)
  const migration = controller.createModelRequestMigration(7)
  assert.equal(migration.name, controller.MODEL_REQUEST_SCHEMA_NAME)
  let next = controller.MYWORK_DATABASE_MIGRATIONS.at(-1).version
  const schema = controller.myworkDatabaseMigrations({ allocate: () => (next += 1) })
  assert.equal(schema.at(-1).name, 'model-request')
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

    assert.equal(ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 150, outputTokens: 50, cacheReadTokens: 100 }), 'settled')
    assert.equal(ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 900, outputTokens: 900 }), 'already-settled')
    assert.equal(ledger.settle({ sessionId: 's-1', turn: 9, step: 0 }, { inputTokens: 1, outputTokens: 1 }), 'not-guarded')
    assert.equal((await ledger.preStep({ sessionId: 's-1', turn: 1, step: 1 }, () => known(600))).kind, 'enter',
      'the reported 200 tokens replaced the 600 reserved')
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
    open.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 5, outputTokens: 5 })
    open.settle({ sessionId: 's-1', turn: 1, step: 1 }, undefined)
    assert.equal((await limited.preStep({ sessionId: 's-1', turn: 1, step: 2 }, () => known(1))).decision.refusal.reason,
      'limit-unverifiable')
    open.settle({ sessionId: 's-1', turn: 1, step: 1 }, { inputTokens: 5, outputTokens: 5 })
    assert.equal(rows(store)[1].state, 'settled', 'a settled row is not settled again')
    const fresh = await openBook('unknown-settled')
    try {
      insertAttempt(fresh, 'attempt-1')
      const ledger = ledgerOver(fresh, { maxTokensPerTask: 100 })
      ledger.register('s-1', 'attempt-1')
      await ledger.preStep({ sessionId: 's-1', turn: 1, step: 0 }, () => unknown)
      ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 40, outputTokens: 40 })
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
    ledger.settle({ sessionId: 's-1', turn: 1, step: 0 }, { inputTokens: 50, outputTokens: 50 })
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
    sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 0, usage: { inputTokens: 10, outputTokens: 10 } } })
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
