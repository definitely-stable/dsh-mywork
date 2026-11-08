/**
 * T05-D1/T05-D2b: the autonomous reviewer.
 *
 * What is pinned here:
 *
 * - a review run is a durable row per review: a second admission starts nothing;
 * - the verdict is structured, closed, and recorded only from the session the run
 *   bound, only while the run is under way, and only once;
 * - the runner claims through the queue with the declared reviewer's grant, runs a
 *   read-only session in the attempt's checkout, and rules through the review path;
 * - no verdict, an unreadable or oversized package, and a scope that is not read-only
 *   end in `failed` and no ruling;
 * - T05-D2b: the reviewer's own `escalate` verdict is ruled through the review path
 *   and raised through the escalation carrier (with its §28 gate); a crash between
 *   the ruling and the carrier is healed by the carrier alone; a terminal failure is
 *   escalated by the sweep with `review-failed`; a refused carrier keeps the verdict
 *   for the next pass. Without a carrier both keep the pre-D2b behaviour
 *   (`ESCALATION_HELD`, `failed`);
 * - the review is walked to `reviewing` before its session starts, and a checkout
 *   that moved past the reviewed head starts none;
 * - a restart restarts a run that never bound its session (the model was never
 *   prompted), adopts a bound one, and rules a recorded verdict; an admission hold
 *   defers only the restart;
 * - a ruling refused on a cause that can pass keeps its verdict for the next pass,
 *   and a run that failed before its session on such a cause is started again;
 * - a rejection carries the workspace's declared review-loop budget.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, evidence, execution, lease, planner, repoRoot, storage } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) throw new Error('review-run tests: missing controller build; run "pnpm run build" first')
const controller = await import(pathToFileURL(controllerEntry).href)

const workRoot = join(repoRoot, '.tmp', 'review-run')

const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** A store with the review-run book, its escalation acknowledgement, and the worktree table. */
async function openBook(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  let numbers
  try {
    const allocator = controller.createMigrationAllocator(registry)
    numbers = [
      'attempt-worktree',
      controller.MODEL_REQUEST_ALLOCATION_KEY,
      controller.MODEL_REQUEST_EVENTS_ALLOCATION_KEY,
      controller.MODEL_REQUEST_PRICING_ALLOCATION_KEY,
      controller.REVIEW_RUN_ALLOCATION_KEY,
      controller.REVIEW_RUN_ESCALATION_ALLOCATION_KEY,
      controller.MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY,
      controller.MODEL_REQUEST_CALL_ALLOCATION_KEY,
    ].map(key => allocator.allocate({ key }))
  } finally {
    registry.close()
  }
  return storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([
      baseMigrations,
      [
        execution.createAttemptWorktreeMigration(numbers[0]),
        controller.createModelRequestMigration(numbers[1]),
        controller.createModelRequestEventsMigration(numbers[2]),
        controller.createModelRequestPricingMigration(numbers[3]),
        controller.createReviewRunMigration(numbers[4]),
        controller.createReviewRunEscalationMigration(numbers[5]),
        controller.createModelRequestAccountingMigration(numbers[6]),
        controller.createModelRequestCallMigration(numbers[7]),
      ],
    ]),
  })
}

/** The settled attempt under review, with its checkout. */
function insertAttempt(store, attemptId = 'attempt-1') {
  store.transaction(tx => {
    tx.run(
      `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
         lease_expires_at, operation_id, created_at, settled_at) VALUES (?, 'task-1', 'W-1', 'worker-1', 'completed', 1, 1, 1, 9999999, 'op', 0, 5)`,
      attemptId,
    )
    execution.insertAttemptWorktree(tx, { attemptId, path: join(workRoot, 'checkout'), branch: 'mywork/a1', baseSha: 'b'.repeat(40), createdAt: 1 })
  })
}

const HEAD = 'c'.repeat(40)
const ref = id => Object.freeze({ artifactId: id, hash: 'f'.repeat(64) })
const BYTES = new Map([
  ['diff', new TextEncoder().encode('--- a/x\n+++ b/x\n+fixed\n')],
  ['report', new TextEncoder().encode('{"summary":"fixed x"}')],
  ['gate', new TextEncoder().encode('{"verdict":"pass"}')],
])

/** A queue with one queued review, recording what it was asked. */
function fakeQueue({ permission = 'read-only', state = 'queued', claim = 'ok', reviewerId } = {}) {
  const calls = []
  let current = {
    reviewId: 'R-1', taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', state, revision: 1, workerAgentId: 'worker-1',
    ...(reviewerId === undefined ? {} : { reviewerId }),
  }
  return {
    calls,
    reviewOf: id => (id === 'R-1' ? current : undefined),
    claimReview(command) {
      calls.push(['claim', command])
      if (claim !== 'ok') return { ok: false, error: { code: claim, message: 'refused by the queue' } }
      current = { ...current, state: 'claimed', revision: 2, reviewerId: command.actor.grant.agentId }
      return { ok: true, value: { claim: current } }
    },
    beginReviewing(command) {
      calls.push(['begin', command])
      current = { ...current, state: 'reviewing', revision: current.revision + 1 }
      return { ok: true, value: { claim: current } }
    },
    scopeOf: () => ({
      permission,
      evidence: { reviewed: { headSha: HEAD, diffHash: 'd'.repeat(64) }, diff: ref('diff'), workerReport: ref('report'), gates: [ref('gate')] },
    }),
    evidenceOf: () => ({
      reviewed: { headSha: HEAD, diffHash: 'd'.repeat(64) },
    }),
    escalateUnresolvedReview(command) {
      calls.push(['escalateUnresolved', command])
      if (command.expectedReviewerId !== undefined && current.reviewerId !== command.expectedReviewerId) {
        return { ok: false, error: { code: 'TASK_CONFLICT', message: 'the review is not this failed run`s' } }
      }
      current = { ...current, state: 'escalated', revision: current.revision + 1 }
      return {
        ok: true,
        value: {
          claim: current,
          attention: { taskId: current.taskId, reason: command.reason, detail: command.detail, requestedAt: 30 },
        },
      }
    },
  }
}

/** A review path that answers every ruling, recording it. */
function fakeLaunch(answer = { ok: true, value: { reason: 'ruled' } }) {
  const rulings = []
  return { rulings, rule: async request => { rulings.push(request); return answer } }
}

/**
 * The escalation carrier double: records every raise and answers with a marker.
 * `answer` is mutable so a test can refuse once and succeed on the next pass.
 */
function fakeCarrier(answer) {
  const calls = []
  const state = {
    answer: answer ?? {
      ok: true,
      value: { attentionId: `review-attention-${'a'.repeat(32)}`, decisionId: `review-gate-${'b'.repeat(32)}` },
    },
  }
  return {
    calls,
    set answer(value) {
      state.answer = value
    },
    async raise(facts, meta) {
      calls.push([facts, meta])
      return state.answer
    },
  }
}

/**
 * Run ports that bind the session, let `behave` play the reviewer, and answer
 * with `outcome`.
 */
function fakeRuns(book, behave, outcome = 'completed') {
  const calls = []
  const port = sessions => ({
    async run(request, meta) {
      calls.push(['run', request])
      // One session per run: R-1 runs in S-1, R-x in S-x.
      const sessionId = `S-${request.runId.slice('review-run:R-'.length)}`
      await sessions.register(sessionId, request.attemptId)
      await behave?.(sessionId)
      return { ok: true, value: { runId: request.runId, attemptId: request.attemptId, outcome, sessionId, artifactRefs: [] }, meta }
    },
    async resume(request, meta) {
      calls.push(['resume', request])
      await behave?.(request.sessionId)
      return { ok: true, value: { runId: request.runId, attemptId: request.attemptId, outcome, sessionId: request.sessionId, artifactRefs: [] }, meta }
    },
  })
  return { calls, port }
}

const ADMISSION = Object.freeze({
  kind: 'review', reviewId: 'R-1', taskId: 'task-1', workspaceId: 'W-1', agentId: 'reviewer-1', blueprintId: 'bp-review',
  roleId: 'reviewer', pool: 'review', rank: {}, budgetScopes: [],
})

function runnerOver(store, overrides = {}) {
  const book = overrides.book ?? controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(10))
  const registered = []
  const runner = controller.createReviewRunner({
    store: () => store,
    queue: () => overrides.queue,
    launch: () => overrides.launch,
    ...(overrides.escalation === undefined ? {} : { escalation: overrides.escalation }),
    book,
    runs: overrides.runs,
    requests: { registerReview: (sessionId, runId) => registered.push([sessionId, runId]) },
    reviewer: overrides.reviewer ?? ((agentId, blueprintId) =>
      (agentId === 'reviewer-1' && blueprintId === 'bp-review' ? { permissions: ['workspace.read', 'git.read'], preset: 'reviewer' } : undefined)),
    artifact: overrides.artifact ?? (r => {
      const bytes = BYTES.get(r.artifactId)
      if (bytes === undefined) throw new Error(`no artifact ${r.artifactId}`)
      return bytes
    }),
    task: async () => ({ title: 'Fix x', description: 'Make x right.' }),
    ...(overrides.budget === undefined ? {} : { budget: overrides.budget }),
    ...(overrides.readHead === undefined ? {} : { readHead: overrides.readHead }),
    controllerEpoch: () => 3,
    leaseMs: 60_000,
    clock: new adapterTesting.FakeClock(20),
  })
  return { runner, book, registered }
}

const approve = { verdict: 'approve', summary: 'The change does what the task asks.' }

test('the review-run book is an allocated migration, and the application lists it before its escalation acknowledgement', () => {
  assert.throws(() => controller.createReviewRunMigration(0), TypeError)
  assert.equal(controller.createReviewRunMigration(4).name, controller.REVIEW_RUN_SCHEMA_NAME)
  let next = controller.MYWORK_DATABASE_MIGRATIONS.at(-1).version
  const schema = controller.myworkDatabaseMigrations({ allocate: () => (next += 1) })
  const names = schema.map(migration => migration.name)
  // Until the composition root registers the acknowledgement migration the book is
  // the last allocated one; once it does, the acknowledgement follows it. Both states
  // keep the invariant this pin is about: the book is in the allocated list and its
  // ALTER is ordered after the table it changes.
  const bookIndex = names.indexOf(controller.REVIEW_RUN_SCHEMA_NAME)
  assert.notEqual(bookIndex, -1, 'the book is an allocated migration')
  const acknowledgementIndex = names.indexOf(controller.REVIEW_RUN_ESCALATION_SCHEMA_NAME)
  assert.ok(
    acknowledgementIndex === -1 || acknowledgementIndex > bookIndex,
    'the escalation acknowledgement is allocated after the book it alters',
  )
})

test('T05-D2b fix: the escalation acknowledgement is an allocated ALTER TABLE migration, not a rebuild', async () => {
  assert.throws(() => controller.createReviewRunEscalationMigration(0), TypeError)
  assert.equal(
    controller.createReviewRunEscalationMigration(6).name,
    controller.REVIEW_RUN_ESCALATION_SCHEMA_NAME,
  )
  const store = await openBook('escalation-migration')
  try {
    const columns = store.read(reader => reader.all('PRAGMA table_info(review_run)')).map(row => row.name)
    assert.ok(columns.includes('escalated_at'), 'the durable acknowledgement column exists')
    assert.ok(columns.includes('escalation_attempted_at'), 'the fair-rotation column exists')
    const applied = store.read(reader => reader.all('SELECT version, name FROM schema_migrations'))
    const bookVersion = applied.find(row => row.name === controller.REVIEW_RUN_SCHEMA_NAME)
    const escalationVersion = applied.find(row => row.name === controller.REVIEW_RUN_ESCALATION_SCHEMA_NAME)
    assert.ok(bookVersion !== undefined && escalationVersion !== undefined, 'both migrations are on disk')
    assert.ok(Number(escalationVersion.version) > Number(bookVersion.version), 'the ALTER follows the CREATE')
    const row = store.read(reader => reader.get('SELECT escalated_at, escalation_attempted_at FROM review_run LIMIT 1'))
    assert.equal(row, undefined, 'a fresh book has no rows to acknowledge')
  } finally {
    store.close()
  }
})

test('T05-D2b fix: the book acknowledges escalation durably and rotates failed attempts', async () => {
  const store = await openBook('acknowledgement')
  try {
    const clock = new adapterTesting.FakeClock(1)
    const book = controller.createReviewRunBook(() => store, clock)
    const start = id => ({ reviewId: id, taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', reviewerId: 'reviewer-1', blueprintId: 'bp-review', preset: 'reviewer' })
    book.begin(start('R-1'))
    book.settle('R-1', 'failed', 'NO_VERDICT', 'silent')
    book.begin(start('R-2'))
    book.settle('R-2', 'failed', 'NO_VERDICT', 'silent')
    assert.deepEqual(book.failedPendingEscalation(16).map(row => row.reviewId), ['R-1', 'R-2'])

    // A failed attempt moves the row behind the untouched one but keeps it pending.
    assert.equal(book.markEscalationAttempt('R-1', clock.now()), true)
    assert.deepEqual(book.failedPendingEscalation(16).map(row => row.reviewId), ['R-2', 'R-1'])
    assert.equal(book.markEscalationAttempt('R-1', clock.now()), true, 'an attempt is not terminal')

    // Acknowledgement is a compare-and-set: the first writer retires the row.
    assert.equal(book.markEscalated('R-1', clock.now()), true)
    assert.equal(book.markEscalated('R-1', clock.now()), false)
    assert.deepEqual(book.failedPendingEscalation(16).map(row => row.reviewId), ['R-2'])
    assert.equal(book.markEscalationAttempt('R-1', clock.now()), false, 'a retired row takes no attempt marker')
    assert.deepEqual(book.retryable(), [], 'the acknowledgement columns change no retry classification')
  } finally {
    store.close()
  }
})

test('a verdict is a closed shape: bounded text, and a gate on an escalation only', () => {
  const parse = controller.parseReviewVerdict
  assert.equal(parse(approve).ok, true)
  assert.deepEqual(parse({ ...approve, findings: ['  a  '] }).verdict.findings, ['a'])
  assert.equal(parse({ ...approve, extra: 1 }).ok, false)
  assert.equal(parse({ verdict: 'allow', summary: 'x' }).ok, false)
  assert.equal(parse({ verdict: 'approve', summary: '   ' }).ok, false)
  assert.equal(parse({ verdict: 'approve', summary: 'x'.repeat(2_001) }).ok, false)
  assert.equal(parse({ ...approve, findings: Array(51).fill('f') }).ok, false)
  assert.equal(parse({ ...approve, findings: [''] }).ok, false)
  assert.equal(parse({ ...approve, gate: 'release' }).ok, false, 'a gate belongs to an escalation')
  assert.equal(parse({ verdict: 'escalate', summary: 'x' }).ok, false, 'an escalation names its gate')
  assert.equal(parse({ verdict: 'escalate', summary: 'x', gate: 'nope' }).ok, false)
  assert.equal(parse({ verdict: 'escalate', summary: 'x', gate: 'schema-migration' }).verdict.gate, 'schema-migration')
  assert.equal(parse(null).ok, false)
  assert.equal(parse([]).ok, false)
})

test('the book opens one run per review, binds one session, and takes the first verdict of that session only', async () => {
  const store = await openBook('book')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    const start = { reviewId: 'R-1', taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', reviewerId: 'reviewer-1', blueprintId: 'bp', preset: 'reviewer' }
    assert.equal(book.begin(start), 'started')
    assert.equal(book.begin(start), 'exists')
    assert.equal(book.record('S-1', approve).ok, false, 'no session is bound yet')
    book.bind('R-1', 'S-1')
    book.bind('R-1', 'S-1')
    assert.throws(() => book.bind('R-1', 'S-2'), /cannot take session/)
    assert.equal(book.record('S-2', approve).ok, false, 'another session')
    assert.equal(book.record('S-1', { verdict: 'approve' }).ok, false, 'an invalid verdict is not recorded')
    assert.equal(book.read('R-1').state, 'running')
    assert.equal(book.record('S-1', approve).ok, true)
    const second = book.record('S-1', { verdict: 'reject', summary: 'changed my mind' })
    assert.equal(second.ok, false, 'the first verdict wins')
    assert.equal(book.read('R-1').verdict.verdict, 'approve')
    book.settle('R-1', 'ruled', undefined, 'done')
    book.settle('R-1', 'failed', 'X', 'late')
    assert.equal(book.read('R-1').state, 'ruled', 'a settled run is not moved again')
    assert.deepEqual(book.pending(), [])
  } finally {
    store.close()
  }
})

test('the verdict tool accepts only the bound session, and ends its turn', async () => {
  const store = await openBook('tool')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store)
    book.begin({ reviewId: 'R-1', taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', reviewerId: 'r', blueprintId: 'bp', preset: 'p' })
    book.bind('R-1', 'S-1')
    const registered = []
    assert.equal(controller.mountReviewVerdictTool({ tools: { register: definition => registered.push(definition) } }, () => book), true)
    assert.equal(controller.mountReviewVerdictTool({}, () => book), false, 'a host without a tool registry is told no')
    const [tool] = registered
    assert.equal(tool.name, controller.REVIEW_VERDICT_TOOL)
    const call = id => {
      const exec = { agent: { session: { header: { id } } }, concluded: 0, concludeTurn() { exec.concluded += 1 } }
      return exec
    }
    await assert.rejects(tool.execute(approve, call('S-other')), /does not run a MyWork review/)
    await assert.rejects(tool.execute(approve, {}), /no agent session/)
    const exec = call('S-1')
    const value = await tool.execute(approve, exec)
    assert.deepEqual(value, { recorded: true, reviewId: 'R-1', message: 'Verdict "approve" recorded.' })
    assert.equal(exec.concluded, 1)
    await assert.rejects(tool.execute(approve, call('S-1')), /takes no verdict/)
    await assert.rejects(controller.createReviewVerdictTool(() => undefined).execute(approve, call('S-1')), /not open/)
  } finally {
    store.close()
  }
})

test('an approval: claimed with the declared grant, run read-only in the checkout, ruled through the review path', async () => {
  const store = await openBook('approve')
  try {
    insertAttempt(store)
    const queue = fakeQueue()
    const launch = fakeLaunch()
    let book
    const runs = fakeRuns(null, sessionId => book.record(sessionId, approve))
    const made = runnerOver(store, { queue, launch, runs: runs.port })
    book = made.book
    const record = await made.runner.admit(ADMISSION)
    assert.equal(record.outcome, 'ruled', record.reason)
    assert.equal(record.verdict, 'approve')
    const [[, claim]] = queue.calls
    assert.deepEqual(claim.actor, { kind: 'agent', grant: { agentId: 'reviewer-1', permissions: ['workspace.read', 'git.read'] } })
    assert.deepEqual(queue.calls.map(([kind]) => kind), ['claim', 'begin'], 'the review is under way before its session starts')
    const [[, run]] = runs.calls
    assert.equal(run.runId, 'review-run:R-1')
    assert.deepEqual(run.scope, { agentPreset: 'reviewer', permission: 'read-only' })
    assert.equal(run.worktree.path, join(workRoot, 'checkout'))
    assert.match(run.prompt, /\+fixed/)
    assert.match(run.prompt, /mywork_review_verdict/)
    assert.match(run.prompt, /Fix x/)
    assert.deepEqual(made.registered, [['S-1', 'review-run:R-1']], 'the reviewer session is charged in the request book')
    const [ruling] = launch.rulings
    assert.equal(ruling.verdict, 'approve')
    assert.equal(ruling.expectedRevision, 3)
    assert.deepEqual(ruling.worktree, { worktreeId: 'attempt-1', cwd: join(workRoot, 'checkout'), baseSha: 'b'.repeat(40) })
    assert.deepEqual(ruling.actor, claim.actor)
    assert.equal(book.read('R-1').state, 'ruled')
    // A second admission of the same review starts nothing.
    const again = await made.runner.admit(ADMISSION)
    assert.equal(again.outcome, 'refused', 'the review is no longer queued')
    assert.equal(runs.calls.length, 1)
  } finally {
    store.close()
  }
})

test('a rejection carries its findings, the epoch, and the lease into the review path', async () => {
  const store = await openBook('reject')
  try {
    insertAttempt(store)
    const launch = fakeLaunch()
    let book
    const runs = fakeRuns(null, sessionId => book.record(sessionId, { verdict: 'reject', summary: 'x is still wrong', findings: ['line 3'] }))
    const made = runnerOver(store, { queue: fakeQueue(), launch, runs: runs.port })
    book = made.book
    assert.equal((await made.runner.admit(ADMISSION)).outcome, 'ruled')
    const [ruling] = launch.rulings
    assert.equal(ruling.verdict, 'reject')
    assert.equal(ruling.findings.summary, 'x is still wrong\n- line 3')
    assert.equal(ruling.controllerEpoch, 3)
    assert.equal(ruling.leaseMs, 60_000)
  } finally {
    store.close()
  }
})

test('no verdict, an escalation, or a refused ruling ends in failed, and the review is left in reviewing', async () => {
  for (const [name, behave, launchAnswer, code] of [
    ['silent', undefined, undefined, 'NO_VERDICT'],
    ['escalate', (book, id) => book.record(id, { verdict: 'escalate', summary: 'needs a human', gate: 'schema-migration' }), undefined, 'ESCALATION_HELD'],
    ['stale', (book, id) => book.record(id, approve), { ok: false, error: { code: 'STALE_APPROVAL', message: 'moved' } }, 'STALE_APPROVAL'],
  ]) {
    const store = await openBook(`fail-${name}`)
    try {
      insertAttempt(store)
      const launch = fakeLaunch(launchAnswer)
      let book
      const runs = fakeRuns(null, behave === undefined ? undefined : id => behave(book, id), 'failed')
      const queue = fakeQueue()
      const made = runnerOver(store, { queue, launch, runs: runs.port })
      book = made.book
      const record = await made.runner.admit(ADMISSION)
      assert.equal(record.outcome, 'failed', name)
      assert.equal(queue.reviewOf('R-1').state, 'reviewing', name)
      assert.equal(record.code, code, name)
      assert.equal(launch.rulings.length, name === 'stale' ? 1 : 0, name)
      assert.equal(book.read('R-1').state, 'failed', name)
      assert.equal(made.runner.stats().failed, 1)
    } finally {
      store.close()
    }
  }
})

test('T05-D2b: an escalate verdict is ruled through the review path and raised through the carrier', async () => {
  const store = await openBook('escalate-carrier')
  try {
    insertAttempt(store)
    const launch = fakeLaunch()
    const queue = fakeQueue()
    const carrier = fakeCarrier()
    let book
    const runs = fakeRuns(null, sessionId => book.record(sessionId, {
      verdict: 'escalate', summary: 'the migration is unsafe', findings: ['line 3'], gate: 'schema-migration',
    }))
    const made = runnerOver(store, { queue, launch, runs: runs.port, escalation: carrier })
    book = made.book
    const record = await made.runner.admit(ADMISSION)
    assert.equal(record.outcome, 'escalated', record.reason)
    assert.equal(record.verdict, 'escalate')
    assert.equal(record.escalation, 'raised')

    const [ruling] = launch.rulings
    assert.equal(ruling.verdict, 'escalate')
    assert.equal(ruling.gate, 'schema-migration')
    assert.equal(ruling.attentionReason, 'review-escalated')
    assert.match(ruling.detail, /migration is unsafe/)
    assert.deepEqual(ruling.actor, { kind: 'agent', grant: { agentId: 'reviewer-1', permissions: ['workspace.read', 'git.read'] } })

    assert.equal(carrier.calls.length, 1)
    const [facts, meta] = carrier.calls[0]
    assert.equal(facts.reviewId, 'R-1')
    assert.equal(facts.taskId, 'task-1')
    assert.equal(facts.attemptId, 'attempt-1')
    assert.equal(facts.workspaceId, 'W-1')
    assert.equal(facts.reason, 'review-escalated')
    assert.equal(facts.gate, 'schema-migration')
    assert.equal(facts.headSha, HEAD, 'the decision is bound to the reviewed head')
    assert.equal(meta.operationId, 'review-run:R-1:escalate-attention')
    assert.equal(book.read('R-1').state, 'ruled')
    assert.equal(made.runner.stats().escalated, 1)

    // The settled verdict is not ruled again.
    assert.deepEqual(await made.runner.reconcile(), [])
    assert.equal(carrier.calls.length, 1)
  } finally {
    store.close()
  }
})

test('T05-D2b: an escalation a previous pass ruled is healed by the carrier alone, without ruling the review again', async () => {
  const store = await openBook('escalate-heal')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    book.begin(startOf('R-1'))
    book.bind('R-1', 'S-1')
    assert.equal(book.record('S-1', { verdict: 'escalate', summary: 'needs a person', gate: 'schema-migration' }).ok, true)
    const launch = { rule: async () => { throw new Error('the crash-heal pass must not rule the review again') } }
    const carrier = fakeCarrier()
    const queue = {
      ...fakeQueue(),
      reviewOf: () => ({
        reviewId: 'R-1', taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1',
        state: 'escalated', revision: 5, reviewerId: 'reviewer-1', headSha: HEAD,
      }),
    }
    const made = runnerOver(store, { book, queue, launch, runs: fakeRuns(null).port, escalation: carrier })
    const [record] = await made.runner.reconcile()
    assert.equal(record.outcome, 'escalated', record.reason)
    assert.equal(record.escalation, 'raised')
    assert.equal(carrier.calls.length, 1)
    assert.equal(carrier.calls[0][0].reason, 'review-escalated')
    assert.equal(book.read('R-1').state, 'ruled')
  } finally {
    store.close()
  }
})

test('T05-D2b: a refused carrier keeps the escalate verdict, and the next pass raises it', async () => {
  const store = await openBook('escalate-refused')
  try {
    insertAttempt(store)
    const launch = fakeLaunch()
    const queue = fakeQueue()
    const carrier = fakeCarrier({ ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'the store is busy' } })
    let book
    const runs = fakeRuns(null, sessionId => book.record(sessionId, { verdict: 'escalate', summary: 'needs a person', gate: 'schema-migration' }))
    const made = runnerOver(store, { queue, launch, runs: runs.port, escalation: carrier })
    book = made.book
    const first = await made.runner.admit(ADMISSION)
    assert.equal(first.outcome, 'refused')
    assert.equal(first.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(first.escalation, 'deferred')
    assert.equal(book.read('R-1').state, 'verdict', 'the verdict is kept for the next pass')
    assert.equal(made.runner.stats().escalationDeferred, 1)

    carrier.answer = { ok: true, value: { attentionId: `review-attention-${'a'.repeat(32)}` } }
    const [second] = await made.runner.reconcile()
    assert.equal(second.outcome, 'escalated', second.reason)
    assert.equal(second.escalation, 'raised')
    assert.equal(book.read('R-1').state, 'ruled')
    // The fake queue never moves the claim, so a second pass replays the ruling to it;
    // what the durable runner guarantees here is that the verdict survived the refusal
    // and the carrier ran on the next pass. The crash-heal edge where a moved claim
    // skips the ruling is pinned against a real claim in
    // `tests/review-escalation.test.mjs`.
    assert.equal(launch.rulings.length, 2, 'the surviving verdict is the point, not the fake queue')
  } finally {
    store.close()
  }
})

test('T05-D2b: a terminal failure is escalated by the sweep with the run’s reviewer and reason review-failed', async () => {
  const store = await openBook('failure-carrier')
  try {
    insertAttempt(store)
    const queue = fakeQueue()
    const carrier = fakeCarrier({ ok: true, value: { attentionId: `review-attention-${'a'.repeat(32)}` } })
    const runs = fakeRuns(null, undefined, 'failed')
    const made = runnerOver(store, { queue, launch: fakeLaunch(), runs: runs.port, escalation: carrier })
    const record = await made.runner.admit(ADMISSION)
    assert.equal(record.outcome, 'failed')
    assert.equal(record.code, 'NO_VERDICT')

    const escalated = queue.calls.filter(([kind]) => kind === 'escalateUnresolved')
    assert.equal(escalated.length, 1)
    assert.equal(escalated[0][1].reason, 'review-failed')
    assert.equal(escalated[0][1].expectedReviewerId, 'reviewer-1')
    assert.match(escalated[0][1].detail, /without a verdict/)
    assert.equal(queue.reviewOf('R-1').state, 'escalated')
    assert.equal(carrier.calls.length, 1)
    assert.equal(carrier.calls[0][0].reason, 'review-failed')
    assert.equal(carrier.calls[0][0].gate, undefined, 'a failure names no gate')
    assert.equal(carrier.calls[0][0].code, 'NO_VERDICT')
    const swept = made.runner.entries().filter(entry => entry.outcome === 'escalated')
    assert.equal(swept.length, 1)
    assert.equal(swept[0].escalation, 'raised')
  } finally {
    store.close()
  }
})

test('T05-D2b: a failed run whose review another reviewer holds is skipped, never escalated by force', async () => {
  const store = await openBook('failure-foreign')
  try {
    insertAttempt(store)
    // The run failed before it could claim the review (another reviewer holds it): the
    // failed row a crash leaves behind, with the claim untouched.
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    book.begin(startOf('R-1'))
    book.settle('R-1', 'failed', 'TASK_CONFLICT', 'the review is held by reviewer-2')
    const queue = fakeQueue({ state: 'reviewing', reviewerId: 'reviewer-2' })
    const carrier = fakeCarrier()
    const made = runnerOver(store, { book, queue, launch: fakeLaunch(), runs: fakeRuns(null).port, escalation: carrier })
    const records = await made.runner.reconcile()
    assert.equal(records.length, 1)
    assert.equal(records[0].escalation, 'skipped', records[0].reason)
    assert.equal(records[0].code, 'TASK_CONFLICT')
    assert.equal(carrier.calls.length, 0, 'a review this run does not own is not escalated')
  } finally {
    store.close()
  }
})

test('nothing is claimed for an undeclared reviewer or one without a preset, and a non-review admission is not taken', async () => {
  const store = await openBook('undeclared')
  try {
    insertAttempt(store)
    const queue = fakeQueue()
    const runs = fakeRuns(null)
    for (const reviewer of [() => undefined, () => ({ permissions: ['workspace.read'] })]) {
      const made = runnerOver(store, { queue, launch: fakeLaunch(), runs: runs.port, reviewer })
      assert.equal((await made.runner.admit(ADMISSION)).outcome, 'refused')
      assert.equal(made.book.read('R-1'), undefined)
    }
    assert.equal(queue.calls.length, 0)
    const made = runnerOver(store, { queue, launch: fakeLaunch(), runs: runs.port })
    assert.equal(await made.runner.admit({ ...ADMISSION, kind: 'worker' }), undefined)
  } finally {
    store.close()
  }
})

test('a package that cannot be read whole, or a scope that is not read-only, starts no session', async () => {
  const cases = [
    ['unreadable', {}, r => { if (r.artifactId === 'gate') throw new Error('gone'); return BYTES.get(r.artifactId) }, 'EVIDENCE_UNREADABLE'],
    ['large', {}, r => (r.artifactId === 'diff' ? new Uint8Array(64 * 1024 + 1) : BYTES.get(r.artifactId)), 'EVIDENCE_TOO_LARGE'],
    ['binary', {}, r => (r.artifactId === 'diff' ? new Uint8Array([0xff, 0xfe]) : BYTES.get(r.artifactId)), 'EVIDENCE_UNREADABLE'],
    ['writable', { permission: 'workspace-write' }, undefined, 'SECURITY_DENIED'],
  ]
  for (const [name, queueOptions, artifact, code] of cases) {
    const store = await openBook(`evidence-${name}`)
    try {
      insertAttempt(store)
      const runs = fakeRuns(null)
      const made = runnerOver(store, { queue: fakeQueue(queueOptions), launch: fakeLaunch(), runs: runs.port, ...(artifact ? { artifact } : {}) })
      const record = await made.runner.admit(ADMISSION)
      assert.equal(record.code, code, name)
      assert.equal(runs.calls.length, 0, name)
    } finally {
      store.close()
    }
  }
})

const startOf = id => ({ reviewId: id, taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', reviewerId: 'reviewer-1', blueprintId: 'bp-review', preset: 'reviewer' })

test('a restart restarts an unbound run, adopts a bound one, and rules a recorded verdict without a session', async () => {
  const store = await openBook('reconcile')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    book.begin(startOf('R-unbound'))
    book.begin(startOf('R-bound'))
    book.bind('R-bound', 'S-bound')
    book.begin(startOf('R-1'))
    book.bind('R-1', 'S-1')
    book.record('S-1', approve)
    const launch = fakeLaunch()
    const queue = { ...fakeQueue(), reviewOf: id => ({ reviewId: id, taskId: 'task-1', attemptId: 'attempt-1', state: 'reviewing', revision: 4, reviewerId: 'reviewer-1' }) }
    const runs = fakeRuns(null, sessionId => book.record(sessionId, approve))
    const made = runnerOver(store, { book, queue, launch, runs: runs.port })
    // Under an admission hold the unbound run waits; the rest is finished.
    const held = await made.runner.reconcile({ admitting: false })
    assert.deepEqual(held.map(record => record.reviewId).sort(), ['R-1', 'R-bound'])
    assert.equal(book.read('R-unbound').state, 'starting')
    const records = await made.runner.reconcile()
    const by = Object.fromEntries(records.map(record => [record.reviewId, record]))
    assert.equal(by['R-unbound'].outcome, 'ruled', 'the run that never prompted the model is started again')
    assert.deepEqual(runs.calls.map(([kind, request]) => [kind, request.sessionId ?? request.runId]), [['resume', 'S-bound'], ['run', 'review-run:R-unbound']])
    assert.deepEqual(runs.calls[0][1].scope, { agentPreset: 'reviewer', permission: 'read-only' })
    assert.deepEqual(launch.rulings.map(ruling => ruling.reviewId).sort(), ['R-1', 'R-bound', 'R-unbound'])
    assert.deepEqual(book.pending(), [])
    assert.deepEqual(await made.runner.reconcile(), [], 'a second pass finds nothing')
  } finally {
    store.close()
  }
})

test('a run claimed before a crash is begun and started again by its own reviewer only', async () => {
  for (const [name, reviewerId, expected] of [['own', 'reviewer-1', 'ruled'], ['other', 'reviewer-2', 'failed']]) {
    const store = await openBook(`claimed-${name}`)
    try {
      insertAttempt(store)
      const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
      book.begin(startOf('R-1'))
      const queue = fakeQueue({ state: 'claimed', reviewerId })
      const runs = fakeRuns(null, sessionId => book.record(sessionId, approve))
      const made = runnerOver(store, { book, queue, launch: fakeLaunch(), runs: runs.port })
      const [record] = await made.runner.reconcile()
      assert.equal(record.outcome, expected, name)
      assert.equal(queue.calls.some(([kind]) => kind === 'claim'), false, 'a held review is not claimed a second time')
      assert.equal(runs.calls.length, name === 'own' ? 1 : 0, name)
      if (name === 'other') assert.equal(record.code, 'TASK_CONFLICT')
    } finally {
      store.close()
    }
  }
})

test('a ruling refused on a passing cause keeps the verdict, and the next pass rules it', async () => {
  const store = await openBook('held')
  try {
    insertAttempt(store)
    let answer = { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'the graph is busy' } }
    const rulings = []
    const launch = { rulings, rule: async request => { rulings.push(request); return answer } }
    let book
    const runs = fakeRuns(null, sessionId => book.record(sessionId, approve))
    const made = runnerOver(store, { queue: fakeQueue(), launch, runs: runs.port })
    book = made.book
    const first = await made.runner.admit(ADMISSION)
    assert.equal(first.outcome, 'refused')
    assert.equal(first.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(book.read('R-1').state, 'verdict', 'the verdict is not discarded')
    answer = { ok: true, value: { reason: 'ruled' } }
    const [second] = await made.runner.reconcile()
    assert.equal(second.outcome, 'ruled')
    assert.equal(book.read('R-1').state, 'ruled')
    assert.equal(rulings.length, 2)
    assert.equal(runs.calls.length, 1, 'no second session')
  } finally {
    store.close()
  }
})

test('a run that failed before its session on a passing cause is started again; one on a lasting cause is not', async () => {
  const store = await openBook('reopen')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    // The first run port never binds a session: the model was never prompted.
    let bind = false
    const calls = []
    const port = sessions => ({
      async run(request, meta) {
        calls.push(request.runId)
        if (!bind) return { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'no runtime' }, meta }
        await sessions.register('S-1', request.attemptId)
        book.record('S-1', approve)
        return { ok: true, value: { runId: request.runId, attemptId: request.attemptId, outcome: 'completed', sessionId: 'S-1', artifactRefs: [] }, meta }
      },
      async resume() { throw new Error('nothing to adopt') },
    })
    const made = runnerOver(store, { book, queue: fakeQueue(), launch: fakeLaunch(), runs: port })
    const first = await made.runner.admit(ADMISSION)
    assert.equal(first.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(book.read('R-1').state, 'failed')
    assert.deepEqual(book.retryable().map(row => row.reviewId), ['R-1'])
    bind = true
    const [second] = await made.runner.reconcile()
    assert.equal(second.outcome, 'ruled', second.reason)
    assert.deepEqual(calls, ['review-run:R-1', 'review-run:R-1'])
    // A lasting cause is not reopened, by admission or by a pass.
    book.begin(startOf('R-2'))
    book.settle('R-2', 'failed', 'SECURITY_DENIED', 'writable scope')
    assert.equal(book.begin(startOf('R-2')), 'exists')
    assert.equal(book.reopen('R-2'), false)
    // A bound run that failed is over too.
    book.begin(startOf('R-3'))
    book.bind('R-3', 'S-3')
    book.settle('R-3', 'failed', 'ADAPTER_UNAVAILABLE', 'session died')
    assert.equal(book.begin(startOf('R-3')), 'exists')
    assert.deepEqual(book.retryable(), [])
  } finally {
    store.close()
  }
})

test('a settle is conditioned on the state it read, so a stale failure cannot overwrite a verdict', async () => {
  const store = await openBook('cas')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    book.begin(startOf('R-1'))
    book.bind('R-1', 'S-1')
    book.record('S-1', approve)
    assert.equal(book.settle('R-1', 'failed', 'RUN_INTERRUPTED', 'stale', 'starting'), false)
    assert.equal(book.read('R-1').state, 'verdict')
    assert.equal(book.settle('R-1', 'ruled', undefined, 'ok', 'verdict'), true)
  } finally {
    store.close()
  }
})

test('a rejection carries the declared review loops, and a moved checkout starts no session', async () => {
  const store = await openBook('budget')
  try {
    insertAttempt(store)
    const launch = fakeLaunch()
    let book
    const runs = fakeRuns(null, sessionId => book.record(sessionId, { verdict: 'reject', summary: 'still wrong' }))
    const asked = []
    const made = runnerOver(store, {
      queue: fakeQueue(), launch, runs: runs.port,
      budget: workspaceId => { asked.push(workspaceId); return { maxReviewLoops: 1 } },
      readHead: async () => HEAD,
    })
    book = made.book
    assert.equal((await made.runner.admit(ADMISSION)).outcome, 'ruled')
    assert.deepEqual(launch.rulings[0].budget, { maxReviewLoops: 1 })
    assert.deepEqual(asked, ['W-1'])
  } finally {
    store.close()
  }
  const moved = await openBook('moved')
  try {
    insertAttempt(moved)
    const runs = fakeRuns(null)
    const made = runnerOver(moved, { queue: fakeQueue(), launch: fakeLaunch(), runs: runs.port, readHead: async () => 'e'.repeat(40) })
    const record = await made.runner.admit(ADMISSION)
    assert.equal(record.code, 'TASK_CONFLICT')
    assert.match(record.reason, /not on the reviewed head/)
    assert.equal(runs.calls.length, 0)
  } finally {
    moved.close()
  }
})

test('a reviewer session is charged to the reviewed task, counts its own steps, and stops with its run', async () => {
  const store = await openBook('requests')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store)
    book.begin({ reviewId: 'R-1', taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', reviewerId: 'r', blueprintId: 'bp', preset: 'p' })
    const ledger = controller.createModelRequestLedger({ store: () => store, limits: () => ({ maxTokensPerTask: 1_000, maxSteps: 2 }) })
    assert.throws(() => ledger.registerReview('S-1', 'attempt-1'), TypeError, 'only a review run id')
    assert.throws(() => ledger.registerReview('S-1', 'review-run:R-none'), /no review run/)
    book.bind('R-1', 'S-1')
    ledger.registerReview('S-1', 'review-run:R-1')
    ledger.registerReview('S-1', 'review-run:R-1')
    const known = value => () => ({ kind: 'known', value })
    // The worker of the reviewed attempt already spent 900 tokens of the task.
    store.transaction(tx => tx.run(
      `INSERT INTO model_session (session_id, attempt_id, task_id, workspace_id, registered_at) VALUES ('W', 'attempt-1', 'task-1', 'W-1', 0)`,
    ))
    store.transaction(tx => tx.run(
      `INSERT INTO model_request (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id, turn, step, state, reserved_tokens, reserved_at, charge_semantics)
       VALUES ('W:1:0', 'W', 'W', 'attempt-1', 'task-1', 'W-1', 1, 0, 'reserved', 900, 0, 1)`,
    ))
    assert.equal((await ledger.preStep({ sessionId: 'S-1', turn: 1, step: 0 }, known(50))).kind, 'enter')
    const over = await ledger.preStep({ sessionId: 'S-1', turn: 1, step: 1 }, known(100))
    assert.equal(over.kind, 'reject', 'the reviewer cannot outrun the task budget the worker left')
    assert.equal(over.decision.refusal.limit, 'maxTokensPerTask')
    assert.equal((await ledger.preStep({ sessionId: 'S-1', turn: 1, step: 2 }, known(10))).kind, 'enter',
      'the step ceiling counts the review run, not the worker attempt')
    assert.equal((await ledger.preStep({ sessionId: 'S-1', turn: 1, step: 3 }, known(1))).decision.refusal.limit, 'maxSteps')
    book.record('S-1', approve)
    const after = await ledger.preStep({ sessionId: 'S-1', turn: 2, step: 0 }, known(1))
    assert.equal(after.kind, 'reject')
    assert.match(after.reason, /"verdict"/, 'once the verdict is in, the session asks the model no more')
    const restarted = controller.createModelRequestLedger({ store: () => store, limits: () => ({}) })
    book.settle('R-1', 'ruled', undefined, 'done')
    assert.equal((await restarted.preStep({ sessionId: 'S-1', turn: 3, step: 0 }, known(1))).kind, 'reject')
  } finally {
    store.close()
  }
})
