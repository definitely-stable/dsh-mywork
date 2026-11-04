/**
 * T05-D1: the autonomous reviewer.
 *
 * What is pinned here:
 *
 * - a review run is a durable row per review: a second admission starts nothing;
 * - the verdict is structured, closed, and recorded only from the session the run
 *   bound, only while the run is under way, and only once;
 * - the runner claims through the queue with the declared reviewer's grant, runs a
 *   read-only session in the attempt's checkout, and rules through the review path;
 * - no verdict, an escalation, an unreadable or oversized package, and a scope that
 *   is not read-only end in `failed` and no ruling;
 * - a restart fails an unbound run, adopts a bound one, and rules a recorded verdict.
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

/** A store with the review-run book and the worktree table, numbered by the allocator. */
async function openBook(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const registry = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  let numbers
  try {
    const allocator = controller.createMigrationAllocator(registry)
    numbers = ['attempt-worktree', controller.MODEL_REQUEST_ALLOCATION_KEY, controller.MODEL_REQUEST_EVENTS_ALLOCATION_KEY, controller.REVIEW_RUN_ALLOCATION_KEY]
      .map(key => allocator.allocate({ key }))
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
        controller.createReviewRunMigration(numbers[3]),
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
function fakeQueue({ permission = 'read-only', state = 'queued', claim = 'ok' } = {}) {
  const calls = []
  let current = { reviewId: 'R-1', taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', state, revision: 1, workerAgentId: 'worker-1' }
  return {
    calls,
    reviewOf: id => (id === 'R-1' ? current : undefined),
    claimReview(command) {
      calls.push(['claim', command])
      if (claim !== 'ok') return { ok: false, error: { code: claim, message: 'refused by the queue' } }
      current = { ...current, state: 'claimed', revision: 2, reviewerId: command.actor.grant.agentId }
      return { ok: true, value: { claim: current } }
    },
    scopeOf: () => ({
      permission,
      evidence: { reviewed: { headSha: HEAD, diffHash: 'd'.repeat(64) }, diff: ref('diff'), workerReport: ref('report'), gates: [ref('gate')] },
    }),
  }
}

/** A review path that answers every ruling, recording it. */
function fakeLaunch(answer = { ok: true, value: { reason: 'ruled' } }) {
  const rulings = []
  return { rulings, rule: async request => { rulings.push(request); return answer } }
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
      await sessions.register('S-1', request.attemptId)
      await behave?.('S-1')
      return { ok: true, value: { runId: request.runId, attemptId: request.attemptId, outcome, sessionId: 'S-1', artifactRefs: [] }, meta }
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
    controllerEpoch: () => 3,
    leaseMs: 60_000,
    clock: new adapterTesting.FakeClock(20),
  })
  return { runner, book, registered }
}

const approve = { verdict: 'approve', summary: 'The change does what the task asks.' }

test('the review-run book is an allocated migration, and the application lists it last', () => {
  assert.throws(() => controller.createReviewRunMigration(0), TypeError)
  assert.equal(controller.createReviewRunMigration(4).name, controller.REVIEW_RUN_SCHEMA_NAME)
  let next = controller.MYWORK_DATABASE_MIGRATIONS.at(-1).version
  const schema = controller.myworkDatabaseMigrations({ allocate: () => (next += 1) })
  assert.equal(schema.at(-1).name, 'review-run')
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
    assert.equal(ruling.expectedRevision, 2)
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

test('no verdict, an escalation, or a refused ruling ends in failed, and the review is left where it is', async () => {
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
      const made = runnerOver(store, { queue: fakeQueue(), launch, runs: runs.port })
      book = made.book
      const record = await made.runner.admit(ADMISSION)
      assert.equal(record.outcome, 'failed', name)
      assert.equal(record.code, code, name)
      assert.equal(launch.rulings.length, name === 'stale' ? 1 : 0, name)
      assert.equal(book.read('R-1').state, 'failed', name)
      assert.equal(made.runner.stats().failed, 1)
    } finally {
      store.close()
    }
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

test('a restart fails an unbound run, adopts a bound one, and rules a recorded verdict without a session', async () => {
  const store = await openBook('reconcile')
  try {
    insertAttempt(store)
    const book = controller.createReviewRunBook(() => store, new adapterTesting.FakeClock(1))
    const start = id => ({ reviewId: id, taskId: 'task-1', attemptId: 'attempt-1', workspaceId: 'W-1', reviewerId: 'reviewer-1', blueprintId: 'bp-review', preset: 'reviewer' })
    book.begin(start('R-unbound'))
    book.begin(start('R-bound'))
    book.bind('R-bound', 'S-bound')
    book.begin(start('R-1'))
    book.bind('R-1', 'S-1')
    book.record('S-1', approve)
    const launch = fakeLaunch()
    const queue = { ...fakeQueue(), reviewOf: id => ({ reviewId: id, state: 'reviewing', revision: 4 }) }
    const runs = fakeRuns(null, sessionId => book.record(sessionId, approve))
    const made = runnerOver(store, { book, queue, launch, runs: runs.port })
    const records = await made.runner.reconcile()
    const by = Object.fromEntries(records.map(record => [record.reviewId, record]))
    assert.equal(by['R-unbound'].code, 'RUN_INTERRUPTED')
    assert.equal(by['R-bound'].outcome, 'ruled')
    assert.equal(by['R-1'].outcome, 'ruled')
    assert.deepEqual(runs.calls.map(([kind, request]) => [kind, request.sessionId]), [['resume', 'S-bound']], 'only the bound session is adopted, none is started')
    assert.deepEqual(runs.calls[0][1].scope, { agentPreset: 'reviewer', permission: 'read-only' })
    assert.deepEqual(launch.rulings.map(ruling => ruling.reviewId).sort(), ['R-1', 'R-bound'])
    assert.deepEqual(book.pending(), [])
    assert.deepEqual(await made.runner.reconcile(), [], 'a second pass finds nothing')
  } finally {
    store.close()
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
      `INSERT INTO model_request (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id, turn, step, state, reserved_tokens, reserved_at)
       VALUES ('W:1:0', 'W', 'W', 'attempt-1', 'task-1', 'W-1', 1, 0, 'reserved', 900, 0)`,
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
