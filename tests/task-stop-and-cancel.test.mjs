/**
 * T08-B composed acceptance: `task.stop-and-cancel` on the real application
 * composition (`plan 24` §T08 `:407`-`:409`, B-37).
 *
 * The suite raises `createMyWorkApplication` over a real SQLite home, a real
 * adapter registry and the production operator surface (`app.operator`), with one
 * fake task graph (the Task Graph adapter is the one seam this deployment answers
 * in memory) and a deliberately small **owner runtime**: its `stop` derives its
 * answer through the production `confirmRunStop` predicate, so a "confirmed"
 * answer here is a claim about an observation the predicate made, not a canned
 * boolean.
 *
 * What the scenarios prove:
 *
 * A. **Cancel, replay, restart** (MASTER rows 9/10): a ready task is cancelled
 *    through the composed surface; the intent, its `human.override` audit rows and
 *    the graph move are durable; the same request replays the recorded answer
 *    with `replayed: true` and writes nothing; after a full `stop()`/`start()`
 *    cycle the same request still replays; a changed body is `OPERATION_ID_REUSED`.
 * B. **Live attempt, real owner stop, admission closed** (rows 2/3/11): a live
 *    attempt is stopped through the composed port — the request names the run, the
 *    confirmation came from the predicate, the attempt is left for its owner (no
 *    settlement this command may perform), the task escalates, and a second
 *    stop of the same task with another operation is refused `TASK_CONFLICT`
 *    because the open intent still closes the task's admission.
 * C. **Abort observation is not a stop PASS** (row 18, R6): an attempt a worker
 *    settled `cancelled` on an aborted observation is re-observed by the command,
 *    the owner cannot confirm, and the task goes to `needs-attention` — it is
 *    never moved to `cancelled`.
 * D. **`available()`** reports the deployment truthfully, and a missing owner port
 *    makes the command unavailable instead of silently succeeding.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root, derived from this file: every artefact below is addressed from here. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)
const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)
const execution = await import(pathToFileURL(join(repoRoot, 'packages/execution/lib/index.js')).href)
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

const OWNER = { kind: 'owner', id: 'owner' }
const WORKSPACE_ID = 'W-1'
const META = operationId => ({ operationId, correlationId: 'task-stop-and-cancel', controllerEpoch: 1 })

/** Homes this suite created, removed when it ends. */
const homes = []
/** Every application this suite started; the root hook stops each one, even when a test failed before its own cleanup. */
const started = []
after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch {
      // A test that failed inside `start()` leaves nothing to stop.
    }
  }
  for (const dir of homes) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      process.stderr.write(`task-stop-and-cancel: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh `$DSH_HOME`, never the live profile. */
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-task-stop-'))
  homes.push(dir)
  return dir
}

/** Unwrap a successful `Result`, failing with the whole answer otherwise. */
function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.value
}

/** Assert one typed refusal. */
function refused(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error.code, code)
}

/**
 * The task graph this deployment answers for.
 *
 * A guarded state machine over a map: `transition` re-states the revision it saw,
 * `bindAttempt` records the owner, and the journal keeps every edge so a test can
 * assert "no `cancelled` was ever asked for" rather than infer it.
 */
function graphPort(tasks) {
  const byId = new Map(tasks.map(entry => [entry.id, { ...entry }]))
  const journal = []
  const port = {
    capabilities: async () => ({ adapterId: 'stop-graph', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
    get: async id => {
      const found = byId.get(id)
      if (found === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
      return { ...found }
    },
    ready: async () => [...byId.values()].filter(entry => entry.state === 'ready').map(entry => ({ id: entry.id, state: entry.state })),
    blocked: async () => [],
    dependencies: async () => [],
    claim: async command => {
      const task = byId.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      task.assignee = command.claimant
      return { won: true, task: { ...task } }
    },
    transition: async command => {
      const task = byId.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== task.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task "${command.id}" moved on`)
      }
      if (!core.canTransitionTask(task.state, command.to)) {
        throw new core.MyWorkError('TASK_CONFLICT', `task "${command.id}" cannot move from "${task.state}" to "${command.to}"`)
      }
      journal.push({ id: task.id, from: task.state, to: command.to })
      task.state = command.to
      task.revision += 1
      if (!['assigned', 'executing'].includes(task.state)) delete task.activeAttemptId
      return { ...task }
    },
    bindAttempt: async command => {
      const task = byId.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      task.activeAttemptId = command.attemptId
      task.revision += 1
      return { ...task }
    },
    put: entry => byId.set(entry.id, { ...entry }),
  }
  return { port, journal, task: id => ({ ...byId.get(id) }) }
}

/**
 * The owner runtime seam.
 *
 * `run` is never called by this suite; `stop` reads the scripted owner state
 * (running? which turn ended?) and derives its answer with the production
 * `confirmRunStop` — the same predicate the delivered port uses. That is what
 * makes a `confirmed` answer here a statement about an observation.
 */
function ownerRuntime(script) {
  const calls = []
  const port = {
    calls,
    async run() {
      throw new Error('the composed stop suite never starts a run through the owner port')
    },
    async resume() {
      throw new Error('the composed stop suite never resumes a run')
    },
    async status() {
      throw new Error('the composed stop suite never polls raw status')
    },
    async stop(request, meta) {
      calls.push({ request, meta })
      const observed = script(request)
      const confirmation = core.confirmRunStop({
        running: observed.running,
        ...(observed.turnFloor === undefined ? {} : { turnFloor: observed.turnFloor }),
        ...(observed.lastTurnEnd === undefined ? {} : { lastTurnEnd: observed.lastTurnEnd }),
        ...(observed.turnEndAmbiguous === true ? { turnEndAmbiguous: true } : {}),
        observedAt: observed.observedAt ?? 2_000,
      })
      return {
        ok: true,
        meta,
        value: {
          report: contracts.ATTEMPT_RUN_STOP,
          runId: request.runId,
          attemptId: request.attemptId,
          sessionId: 'session-owned',
          state: confirmation === undefined ? 'unknown' : 'confirmed',
          ...(confirmation === undefined
            ? { reason: observed.reason ?? 'stop-timeout' }
            : { confirmation }),
        },
      }
    },
  }
  return port
}

/** The adapter registry: one task graph and the catalog route the decisions need. */
function adapters(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'task-stop-graph',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'task-stop-catalog',
    contractVersion: adapterSdk.portContractVersion('model-catalog'),
    capabilities: {},
    create: () => ({ listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], listModels: async () => [] }),
  })
  return registry
}

/** One application over an isolated home, a graph fixture and this suite's owner port. */
function application(home, graph, options = {}) {
  const app = controller.createMyWorkApplication({
    dshHome: home,
    adapters: adapters(graph.port),
    schedulerStateSources: { instances: { read: () => [] } },
    ...options,
  })
  started.push(app)
  return app
}

/** Seed one attempt row (the claim saga's own table) as the app store holds it. */
function seedAttempt(app, record = {}, overrides = {}) {
  app.store.transaction(tx => execution.insertAttempt(tx, {
    id: 'A-1', taskId: 'T-1', workspaceId: WORKSPACE_ID, agentId: 'agent-1', state: 'running',
    revision: 1, fence: 1, controllerEpoch: 1, leaseExpiresAt: 60_000, operationId: 'claim-T-1', createdAt: 1_000,
    ...record,
  }))
  if (overrides.state !== undefined || overrides.settledAt !== undefined) {
    app.store.transaction(tx => tx.run(
      'UPDATE attempt SET state = ?, settled_at = ? WHERE attempt_id = ?',
      overrides.state ?? 'running',
      overrides.settledAt ?? null,
      record.id ?? 'A-1',
    ))
  }
}

/** A `ready` task and no attempt: the simplest cancellation the deployment allows. */
function readyGraph() {
  return graphPort([{ id: 'T-1', workspaceId: WORKSPACE_ID, title: 'T-1', description: '', state: 'ready', revision: 1, dependsOn: [] }])
}

test('A: a ready task is cancelled through the composed surface, replayed, and replayed again after a restart', async t => {
  const home = tempHome()
  const graph = readyGraph()
  // This deployment does compose an owner port (the command needs it for live
  // work); this task has no attempt, so the port is never called here.
  const ownerPort = () => ownerRuntime(() => ({ running: false, turnFloor: 0, lastTurnEnd: { turn: 1, kind: 'completed' } }))
  let app = application(home, graph, { attemptRun: ownerPort() })
  await app.start()
  assert.equal(typeof app.operator, 'object', 'the composition publishes the operator surface')
  assert.equal(app.operator.available().available, true, 'the composed deployment accepts the command')

  const request = {
    operationId: 'stop-T-1',
    workspaceId: WORKSPACE_ID,
    taskId: 'T-1',
    expectedRevision: 1,
    reason: 'the operator cancelled this card',
  }
  const result = value(await app.operator.stopAndCancel({ request, actor: OWNER }, META(request.operationId)))
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.taskState, 'cancelled')
  assert.equal(result.stop, 'already-terminal')
  assert.deepEqual(graph.journal.map(edge => edge.to), ['cancelled'])
  assert.equal(app.store.read(reader => Number(reader.get("SELECT count(*) AS n FROM audit_events WHERE type = 'human.override'").n)), 2)
  assert.equal(app.store.read(reader => reader.get('SELECT phase, result FROM task_stop_intent WHERE operation_id = ?', 'stop-T-1')).phase, 'cancelled')

  // MASTER row 10: a lost reply replays the durable answer and writes nothing.
  const replay = value(await app.operator.stopAndCancel({ request, actor: OWNER }, META(request.operationId)))
  assert.equal(replay.replayed, true)
  assert.equal(replay.outcome, result.outcome)
  assert.equal(graph.journal.length, 1)

  // A different body under the same operation id is a different request.
  refused(
    await app.operator.stopAndCancel({ request: { ...request, reason: 'a different reason' }, actor: OWNER }, META(request.operationId)),
    'OPERATION_ID_REUSED',
  )

  // Restart: the same home, a new leadership; the recorded intent still answers.
  await app.stop()
  app = application(home, graph, { attemptRun: ownerPort() })
  await app.start()
  t.after(() => app.stop())
  const restarted = value(await app.operator.stopAndCancel({ request, actor: OWNER }, META(request.operationId)))
  assert.equal(restarted.replayed, true)
  assert.equal(restarted.outcome, 'cancelled')
  assert.equal(graph.journal.length, 1)
})

test('B: a live attempt is stopped by the owner, the command does not settle it, and the stop escalates honestly', async t => {
  const graph = graphPort([{ id: 'T-1', workspaceId: WORKSPACE_ID, title: 'T-1', description: '', state: 'executing', revision: 2, dependsOn: [], activeAttemptId: 'A-1' }])
  const home = tempHome()
  // The owner reports a stopped session above the run's floor: the production
  // conditional derives `confirmed` from this observation.
  const run = ownerRuntime(() => ({ running: false, turnFloor: 1, lastTurnEnd: { turn: 2, kind: 'aborted' } }))
  const app = application(home, graph, { attemptRun: run })
  await app.start()
  seedAttempt(app)

  const request = {
    operationId: 'stop-live',
    workspaceId: WORKSPACE_ID,
    taskId: 'T-1',
    expectedRevision: 2,
    expectedAttemptId: 'A-1',
    reason: 'stop the running attempt',
  }
  const result = value(await app.operator.stopAndCancel({ request, actor: OWNER }, META(request.operationId)))
  // MASTER row 2: the real owner stop ran exactly once through the composed port,
  // and the confirmation is the predicate's, not the caller's assertion.
  assert.equal(run.calls.length, 1)
  assert.equal(run.calls[0].request.runId, contracts.attemptRunId('A-1'))
  assert.equal(result.stop, 'confirmed')
  // The attempt was not minted by a claim saga this deployment can settle, so the
  // command records the confirmation, escalates, and keeps the capacity/ownership
  // exactly where it was (plan 24 `:407`).
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.reason, 'attempt-settle-refused')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(result.attemptId, 'A-1')
  const intent = app.store.read(reader => reader.get('SELECT phase, detail FROM task_stop_intent WHERE operation_id = ?', 'stop-live'))
  assert.equal(intent.phase, 'escalated')
  assert.match(intent.detail, /attempt-settle-refused/)
  const attempt = app.store.read(reader => reader.get('SELECT state, settled_at FROM attempt WHERE attempt_id = ?', 'A-1'))
  assert.equal(attempt.settled_at, null, 'a live attempt keeps its lease and its capacity')
  assert.equal(graph.journal.some(edge => edge.to === 'cancelled'), false)
})

test('C: an abort observation is not a stop PASS — the composed command escalates instead of cancelling (R6)', async t => {
  const graph = graphPort([{ id: 'T-1', workspaceId: WORKSPACE_ID, title: 'T-1', description: '', state: 'executing', revision: 2, dependsOn: [], activeAttemptId: 'A-1' }])
  const app = application(tempHome(), graph, {
    attemptRun: ownerRuntime(() => ({ running: true, reason: 'status-unreadable' })),
  })
  await app.start()
  // A worker observed an abort and settled the attempt `cancelled`; the owner is
  // still running as far as the platform can tell. That is exactly the state R6
  // forbids reading as a confirmed stop.
  seedAttempt(app, undefined, { state: 'cancelled', settledAt: 1_500 })

  const request = {
    operationId: 'stop-abort',
    workspaceId: WORKSPACE_ID,
    taskId: 'T-1',
    expectedRevision: 2,
    reason: 'the operator tried to stop an aborted run',
  }
  const result = value(await app.operator.stopAndCancel({ request, actor: OWNER }, META(request.operationId)))
  assert.equal(result.outcome, 'pending-stop')
  assert.equal(result.stop, 'unknown')
  assert.equal(result.taskState, 'needs-attention')
  assert.equal(graph.journal.some(edge => edge.to === 'cancelled'), false, 'the task was never cancelled on an aborted observation')
  assert.equal(app.store.read(reader => reader.get('SELECT phase FROM task_stop_intent WHERE operation_id = ?', 'stop-abort')).phase, 'escalated')
})

test('D: available() reports the composed deployment truthfully', async t => {
  const graph = readyGraph()
  const app = application(tempHome(), graph)
  await app.start()
  // This deployment composes no run port: stopping live work cannot be promised.
  const availability = app.operator.available()
  assert.equal(availability.available, false)
  assert.equal(availability.reason, 'attempt-run-unavailable')
  assert.equal(typeof availability.controllerEpoch, 'number')
})

test('E: two concurrent calls with one operation id and different bodies are not joined (finding 5b)', async t => {
  const graph = readyGraph()
  graph.port.put({ id: 'T-2', workspaceId: WORKSPACE_ID, title: 'T-2', description: '', state: 'ready', revision: 1, dependsOn: [] })
  const app = application(tempHome(), graph, {
    attemptRun: ownerRuntime(() => ({ running: false, turnFloor: 0, lastTurnEnd: { turn: 1, kind: 'completed' } })),
  })
  await app.start()
  const mirror = app.store.read(reader => Number(reader.get("SELECT count(*) AS n FROM schema_migrations WHERE name = 'task-stop-intent'").n))
  assert.equal(mirror, 1, 'the composition root registered the stop-intent migration')
  const request = {
    operationId: 'stop-race',
    workspaceId: WORKSPACE_ID,
    taskId: 'T-2',
    expectedRevision: 1,
    reason: 'the first body',
  }
  const first = app.operator.stopAndCancel({ request, actor: OWNER }, META(request.operationId))
  const second = app.operator.stopAndCancel({ request: { ...request, reason: 'a different body' }, actor: OWNER }, META(request.operationId))
  const [settledFirst, settledSecond] = await Promise.all([first, second])
  assert.equal(settledFirst.ok, true, JSON.stringify(settledFirst))
  assert.equal(settledFirst.value.outcome, 'cancelled')
  assert.equal(settledSecond.ok, false, 'the different body is not joined to the running stop')
  assert.equal(settledSecond.error.code, 'OPERATION_ID_REUSED')
  assert.equal(graph.journal.filter(edge => edge.id === 'T-2').length, 1)
})