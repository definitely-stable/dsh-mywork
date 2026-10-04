/**
 * Admission idempotency and supersede at the composition root: the same decision
 * twice, and a decision a moved revision makes new (§11 criteria 3 and 4,
 * design §7).
 *
 * The operation key is a function of the **decision** — task, expected revision,
 * agent — and never of the tick, so two ticks that derive the same admission
 * reach §9's saga under the same `operationId`. That is what makes idempotency
 * observable rather than promised: the second call is answered from the recorded
 * outcome (one `claim_intent` row, one `attempt` row, the graph claimed once)
 * instead of starting a second run. The mirror image is why `expectedRevision`
 * is in the key at all: when the graph moves the task on, the next decision mints
 * a *different* key, a new saga runs, and the attempt the previous saga left live
 * is moved to `stale` (`settled_at IS NOT NULL`) instead of holding the task's
 * lease slot next to the new one.
 *
 * The proof is raw SQL over the running controller's own store, read next to the
 * routing ring: both calls answer `ok`, so return values alone cannot tell one
 * saga from two — the rows can, and `app.admissionRouting.entries()`/`.stats()`
 * say what became of each decision. Three scenarios share one harness:
 *
 * - **sticky** — `transition` leaves the task ready at revision 1, so the next
 *   tick derives the very same decision and the same key;
 * - **moving** — the transition lands, and the graph moves the task on to a new
 *   ready revision, so the next decision is a different one and the live attempt
 *   of the first saga is superseded;
 * - **answered** — several ticks, one saga: the routing answers the repeat from
 *   its own record, which is what "no silent second run" means.
 *
 * The application is real (`createMyWorkApplication`) over a throwaway
 * `$DSH_HOME` under the scratch root, with a local `taskgraph` adapter whose
 * behaviour the scenario switches and a `model-catalog` adapter without which
 * every decision would defer as `route-unavailable` before reaching the saga.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

/** The scratch `$DSH_HOME` this suite pins before any bundle can read it. */
const scratchHome = scratchDshHome('admission-claim')
assertScratchHome()

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The adapter registry as built: the tick resolves its graph and catalog through it. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** Lease window every controller in this suite acquires, in milliseconds. */
const LEASE_MS = 3_000

/** Clock reading every scenario starts from; nothing here waits on real time. */
const NOW = 1_000

/** Task, workspace, and identity every scenario decides about. */
const TASK_ID = 'T-1'
const WORKSPACE_ID = 'W-1'
const AGENT_ID = 'Neo-1'

/** The key of the first decision, spelled out: `<task>:r<revision>:<agent>` (§7). */
const FIRST_KEY = 'scheduler-claim:T-1:r1:Neo-1'

/** The key of the decision the moved graph produces; the requeue lands at r3. */
const MOVED_KEY = 'scheduler-claim:T-1:r3:Neo-1'

/** The durable identity the scheduler projects a candidate from. */
const AGENT = Object.freeze({
  identity: Object.freeze({
    id: AGENT_ID,
    name: AGENT_ID,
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
  }),
  role: Object.freeze({
    id: 'backend-developer',
    contractRevision: 4,
    strategyRevision: 7,
    contract: Object.freeze({
      purpose: 'Implement backend changes',
      requiredCapabilities: ['workspace.read', 'shell'],
      workflowPermissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
      prohibitedActions: ['approve own work'],
      outputContract: 'A diff plus the commands that verify it',
      reviewContract: 'An independent reviewer sees the diff and the evidence',
    }),
    strategy: Object.freeze({
      researchApproach: ['read the failing test first'],
      strategyModules: ['small-diff'],
      modelPolicy: Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] }),
      skillPolicy: Object.freeze({ allowed: ['testing'], denied: [] }),
      learningPolicy: Object.freeze({ strategyEvolution: true, memoryPromotion: false }),
    }),
  }),
  blueprint: Object.freeze({
    id: 'backend-developer-default',
    revision: 17,
    roleId: 'backend-developer',
    modelPolicy: Object.freeze({ preferred: 'deepseek/flash', fallback: ['glm/air'], escalation: [] }),
    reasoning: 'high',
    preset: 'code',
    permissions: ['workspace.read', 'workspace.write', 'shell', 'tests', 'task.transition'],
    skills: [],
    pool: 'workers',
  }),
})

/** The one workspace the tick reads, with room in the worker pool. */
const WORKSPACE = Object.freeze({
  workspaceId: WORKSPACE_ID,
  enabled: true,
  root: repoRoot,
  harnessPolicy: 'workspace-write',
  pools: Object.freeze({
    workers: Object.freeze({ minActive: 0, maxActive: 6 }),
    reviewers: Object.freeze({ minActive: 0, maxActive: 2 }),
  }),
  roles: Object.freeze({}),
  limits: Object.freeze({ maxWorkers: 4, maxReviewers: 2 }),
  budget: Object.freeze({}),
  ledgers: Object.freeze([]),
})

/** Homes this suite created under the scratch root; removed by the teardown. */
const homes = []

/** Applications this suite started; a failing assertion must not leak a handle. */
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`admission-claim-idempotency: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of homes) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      process.stderr.write(`admission-claim-idempotency: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh `$DSH_HOME` per scenario, inside the scratch root the guard pinned. */
function scenarioHome(name) {
  const dir = mkdtempSync(join(scratchHome, `${name}-`))
  homes.push(dir)
  return dir
}

/**
 * The task graph of one scenario, over one mutable task.
 *
 * `sticky` answers `transition` with the task as it was — still `ready` at
 * revision 1 — which models a graph that accepted the projection without moving
 * the task, so the next tick decides the very same admission. `moving` applies
 * the transition and bumps the revision, so the graph holds `assigned` at r2
 * afterwards and the scenario itself decides when the task is ready again.
 * @param mode - `'sticky'` or `'moving'`.
 */
function taskGraphFixture(mode) {
  let task = {
    id: TASK_ID,
    workspaceId: WORKSPACE_ID,
    title: 'Task 1',
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
  }
  const claims = []
  const transitions = []
  return {
    /** Every `claim` the saga made, with the key and the revision it carried. */
    claims,
    /** Every `transition` the saga made, with the guard it carried. */
    transitions,
    /** What the graph holds right now. */
    task: () => ({ ...task }),
    /** The graph moves the task on: it is ready again at a new revision. */
    requeue(revision) {
      task = { ...task, state: 'ready', revision }
    },
    port: {
      capabilities: async () => ({}),
      ready: async () => (task.state === 'ready' ? [{ id: task.id }] : []),
      get: async () => ({ ...task }),
      claim: async command => {
        // The saga claims with `{ id, claimant, meta }`: the revision travels in
        // the operation identity, because the graph's own `claim` takes no
        // precondition and the guard is re-applied at the projection (ADR023).
        claims.push({
          id: command.id,
          claimant: command.claimant,
          expectedRevision: command.meta.expectedRevision,
          operationId: command.meta.operationId,
        })
        return { won: true }
      },
      transition: async command => {
        transitions.push({
          to: command.to,
          expectedRevision: command.expectedRevision,
          expectedAssignee: command.expectedAssignee,
          operationId: command.meta.operationId,
        })
        if (mode === 'sticky') return { ...task }
        task = { ...task, state: command.to, revision: task.revision + 1 }
        return { ...task }
      },
      blocked: async () => [],
      dependencies: async () => [],
      mutatePlan: async () => ({}),
      doctor: async () => [],
    },
  }
}

/**
 * The registry a tick needs, over the scenario's graph.
 *
 * The catalog registration is not decoration: without a provider the model
 * policy's route reads as unavailable and every decision is deferred before it
 * ever reaches the saga (`core/src/scheduler.ts:544-547`).
 */
function registryFor(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'admission-claim-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  registry.register({
    kind: 'model-catalog',
    id: 'admission-claim-catalog',
    contractVersion: adapterSdk.portContractVersion('model-catalog'),
    capabilities: {},
    create: () => ({
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [],
    }),
  })
  return registry
}

/** The four runtime projections a tick reads, all of them composed. */
function schedulerSources() {
  return {
    reviews: { read: () => [] },
    instances: { read: () => [] },
    agents: { read: () => [AGENT] },
    workspaces: { read: () => [WORKSPACE] },
  }
}

/** One application over one isolated home, tracked so the teardown can stop it. */
function appAt(home, graph, instanceId) {
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: new adapterTesting.FakeClock(NOW),
    leaseMs: LEASE_MS,
    instanceId,
    adapters: registryFor(graph),
    schedulerStateSources: schedulerSources(),
  })
  started.push(app)
  return app
}

/** The durable saga rows of one running application, as raw SQL sees them. */
function claimRows(app) {
  // The driver hands out null-prototype rows; they are copied so the evidence
  // prints as plain JSON and compares as a plain value.
  return app.store.read(reader => reader.all(
    'SELECT operation_id, state, task_id, claimant, base_revision FROM claim_intent ORDER BY operation_id',
  )).map(row => ({ ...row }))
}

/** The durable attempt rows of one running application, as raw SQL sees them. */
function attemptRows(app) {
  return app.store.read(reader => reader.all(
    'SELECT attempt_id, operation_id, task_id, state, settled_at, created_at, fence FROM attempt ORDER BY attempt_id',
  )).map(row => ({ ...row }))
}

/** The routing ring and its counters, as frozen values rather than accessors. */
function routing(app) {
  return { entries: app.admissionRouting.entries(), stats: { ...app.admissionRouting.stats() } }
}

/** Write the raw evidence of one scenario to stdout, so a failure is diagnosable. */
function report(name, app, graph) {
  const { entries, stats } = routing(app)
  process.stdout.write(
    `admission-claim-idempotency: ${name} `
    + `intents=${JSON.stringify(claimRows(app))} `
    + `attempts=${JSON.stringify(attemptRows(app))} `
    + `entries=${JSON.stringify(entries)} `
    + `stats=${JSON.stringify(stats)} `
    + `claims=${JSON.stringify(graph.claims)} `
    + `transitions=${JSON.stringify(graph.transitions)} `
    + `admissions=${app.admissions.length}\n`,
  )
}

test('an unchanged decision claims once: two ticks, one saga, one attempt', async () => {
  const graph = taskGraphFixture('sticky')
  const app = appAt(scenarioHome('sticky'), graph, 'admission-claim-sticky')
  await app.start()

  // The key is the decision, and the decision is what the design says it is:
  // the task the tick observed, the revision the graph answers, and the agent
  // the tick assigned — no tick counter, clock reading, or random value.
  assert.equal(
    controller.schedulerClaimOperationId({ taskId: TASK_ID, expectedRevision: 1, agentId: AGENT_ID }),
    FIRST_KEY,
    'the operation key is a deterministic function of the decision (design §7)',
  )

  const first = routing(app)
  assert.equal(first.entries.length, 1, 'the startup tick decided exactly one admission')
  assert.equal(first.entries[0].outcome, 'routed', 'and it reached §9')
  assert.equal(first.entries[0].kind, 'worker')
  assert.equal(first.entries[0].taskId, TASK_ID)
  assert.equal(first.entries[0].agentId, AGENT_ID)
  assert.equal(first.entries[0].operationId, FIRST_KEY, 'the routing minted the key the design names')
  assert.equal(first.entries[0].attemptId, `attempt-${FIRST_KEY}`, 'and the attempt is a function of it')
  assert.deepEqual(graph.claims, [{
    id: TASK_ID,
    claimant: AGENT_ID,
    expectedRevision: 1,
    operationId: FIRST_KEY,
  }], 'the saga claimed under the same key, guarded by the revision the graph answered')

  // The second tick reads the same state and derives the same decision: the task
  // never moved, so the admission is the same one, key included.
  const plan = await app.scheduler.kick({ source: 'reconcile' })
  assert.deepEqual(
    plan.admissions.map(admission => ({
      kind: admission.kind,
      taskId: admission.taskId,
      agentId: admission.agentId,
      workspaceId: admission.workspaceId,
    })),
    [{ kind: 'worker', taskId: TASK_ID, agentId: AGENT_ID, workspaceId: WORKSPACE_ID }],
    'the second tick derived the very same admission',
  )
  assert.deepEqual(plan.deferrals, [], 'nothing stayed behind on either tick')

  const second = routing(app)
  assert.equal(second.entries.length, 2, 'both decisions were recorded, so the repeat is visible')
  assert.equal(app.admissions.length, 2, 'and the decision journal holds both of them')
  assert.equal(second.entries[1].outcome, 'routed', 'the repeat was accepted as an outcome, not re-run')
  assert.equal(second.entries[1].operationId, first.entries[0].operationId, 'under the same operation key')
  assert.equal(second.entries[1].attemptId, first.entries[0].attemptId, 'the saga answered its recorded outcome')
  assert.equal(second.entries[1].fence, first.entries[0].fence, 'with the same fence, not a newly minted one')
  assert.equal(second.entries[1].kick.source, 'reconcile')
  assert.equal(first.entries[0].kick.source, 'startup')

  // The rows are the proof a second run would have left behind: one saga, one
  // attempt, one graph claim, one projection.
  assert.deepEqual(claimRows(app), [{
    operation_id: FIRST_KEY,
    state: 'completed',
    task_id: TASK_ID,
    claimant: AGENT_ID,
    base_revision: 1,
  }], 'exactly one claim_intent row for the one decision')
  const attempts = attemptRows(app)
  assert.equal(attempts.length, 1, 'exactly one attempt row')
  assert.equal(attempts[0].attempt_id, `attempt-${FIRST_KEY}`)
  assert.equal(attempts[0].operation_id, FIRST_KEY)
  assert.equal(attempts[0].state, 'leased', 'the attempt is live and nothing has settled it')
  assert.equal(attempts[0].settled_at, null, 'so it still holds the task lease slot')
  assert.equal(graph.claims.length, 1, 'the graph was claimed once for the one operation')
  assert.equal(graph.transitions.length, 1, 'and the projection ran once')

  assert.deepEqual(second.stats, {
    routed: 2,
    deferred: 0,
    refused: 0,
    unrouted: 0,
    heldByGate: 0,
    byCode: {},
    retained: 2,
    dropped: 0,
    capacity: 64,
  }, 'the ring counts two routed decisions and no refusal')

  report('sticky', app, graph)
  await app.stop()
})

test('a moved revision mints a new key and supersedes the live attempt', async () => {
  const graph = taskGraphFixture('moving')
  const app = appAt(scenarioHome('moving'), graph, 'admission-claim-moving')
  await app.start()

  const first = routing(app)
  assert.equal(first.entries.length, 1)
  assert.equal(first.entries[0].operationId, FIRST_KEY)

  // The first saga did move the task: the graph holds `assigned` at r2, and its
  // attempt is live — settled_at IS NULL, which is what holds the lease slot.
  assert.deepEqual(graph.task(), {
    id: TASK_ID,
    workspaceId: WORKSPACE_ID,
    title: 'Task 1',
    description: 'Do the work',
    state: 'assigned',
    revision: 2,
    dependsOn: [],
  }, 'the projection landed and bumped the revision')
  assert.deepEqual(graph.transitions, [{
    to: 'assigned',
    expectedRevision: 1,
    expectedAssignee: AGENT_ID,
    operationId: FIRST_KEY,
  }], 'the projection was guarded by the revision the claim was based on')

  const before = attemptRows(app)
  assert.equal(before.length, 1, 'the first saga left exactly one attempt')
  assert.equal(before[0].state, 'leased')
  assert.equal(before[0].settled_at, null, 'and it is live right now — the supersede has not happened yet')

  // The graph moves the task on again — this time back to ready at r3 (a
  // requeue the saga never performs itself). Nothing else could produce a
  // decision at another revision: the task is the decision's input, so while it
  // is `assigned` at r2 the tick has nothing to decide about it. The revision
  // that moved is exactly what §7 says opens a new attempt.
  graph.requeue(3)
  await app.scheduler.kick({ source: 'reconcile' })

  assert.equal(
    controller.schedulerClaimOperationId({ taskId: TASK_ID, expectedRevision: 3, agentId: AGENT_ID }),
    MOVED_KEY,
    'the moved revision is a different key by construction',
  )
  assert.notEqual(MOVED_KEY, FIRST_KEY)

  const after_ = routing(app)
  assert.equal(after_.entries.length, 2, 'the second decision was recorded as its own outcome')
  assert.equal(after_.entries[1].outcome, 'routed')
  assert.equal(after_.entries[1].operationId, MOVED_KEY, 'the second decision minted a new key')
  assert.equal(after_.entries[1].attemptId, `attempt-${MOVED_KEY}`, 'and a new attempt under it')
  assert.notEqual(after_.entries[1].operationId, after_.entries[0].operationId)

  assert.deepEqual(graph.claims, [
    { id: TASK_ID, claimant: AGENT_ID, expectedRevision: 1, operationId: FIRST_KEY },
    { id: TASK_ID, claimant: AGENT_ID, expectedRevision: 3, operationId: MOVED_KEY },
  ], 'two different operations reached the graph, each guarded by its own revision')

  const intents = claimRows(app)
  assert.deepEqual(intents, [
    { operation_id: FIRST_KEY, state: 'completed', task_id: TASK_ID, claimant: AGENT_ID, base_revision: 1 },
    { operation_id: MOVED_KEY, state: 'completed', task_id: TASK_ID, claimant: AGENT_ID, base_revision: 3 },
  ], 'two sagas, each completed, each remembering the revision it was based on')

  const attempts = attemptRows(app)
  assert.equal(attempts.length, 2, 'the second saga created its own attempt')
  assert.deepEqual(attempts.map(row => ({ attempt_id: row.attempt_id, state: row.state })), [
    { attempt_id: `attempt-${FIRST_KEY}`, state: 'stale' },
    { attempt_id: `attempt-${MOVED_KEY}`, state: 'leased' },
  ], 'the live attempt of the previous saga was superseded rather than left live')

  const superseded = attempts[0]
  assert.equal(typeof superseded.settled_at, 'number', 'a superseded attempt is settled, not merely renamed')
  assert.ok(superseded.settled_at >= superseded.created_at, 'and it was settled after it was created')
  assert.equal(attempts[1].settled_at, null, 'the new attempt holds the lease slot')
  assert.ok(
    attempts[1].fence > superseded.fence,
    'the new attempt holds a higher fence, so the superseded one can no longer settle (§17)',
  )
  assert.equal(
    attempts.filter(row => row.settled_at === null).length,
    1,
    'at most one live attempt per task is what the partial unique index enforces (§17)',
  )

  // The ring keeps the history as it happened: the first decision still names
  // the attempt it created, even though that attempt has since been superseded.
  assert.equal(after_.entries[0].attemptId, `attempt-${FIRST_KEY}`)
  assert.equal(after_.entries[0].fence, superseded.fence)

  assert.deepEqual(after_.stats, {
    routed: 2,
    deferred: 0,
    refused: 0,
    unrouted: 0,
    heldByGate: 0,
    byCode: {},
    retained: 2,
    dropped: 0,
    capacity: 64,
  }, 'two routed decisions: a repeat is not the only way to reach the saga twice')

  report('moving', app, graph)
  await app.stop()
})

test('the repeat is answered from the record, never by a second run', async () => {
  const graph = taskGraphFixture('sticky')
  const app = appAt(scenarioHome('answered'), graph, 'admission-claim-answered')
  await app.start()
  await app.scheduler.kick({ source: 'reconcile' })
  await app.scheduler.kick({ source: 'reconcile' })

  const { entries, stats } = routing(app)
  assert.equal(entries.length, 3, 'three decisions were derived and three outcomes recorded')
  assert.equal(app.admissions.length, 3, 'the decision journal recorded all three admissions')
  assert.deepEqual(
    [...new Set(entries.map(entry => entry.operationId))],
    [FIRST_KEY],
    'every decision was routed under the one key its inputs produce',
  )
  assert.deepEqual(
    [...new Set(entries.map(entry => entry.attemptId))],
    [`attempt-${FIRST_KEY}`],
    'and every one of them answers the same recorded attempt',
  )
  assert.ok(entries.every(entry => entry.outcome === 'routed'))

  // The decisions multiplied; the durable work did not. This is the "no silent
  // second run" of criterion 3 in one place: three ticks, one saga.
  assert.equal(claimRows(app).length, 1)
  assert.equal(attemptRows(app).length, 1)
  assert.equal(graph.claims.length, 1, 'the graph was claimed exactly once')
  assert.equal(graph.transitions.length, 1, 'and the task was projected exactly once')
  assert.deepEqual(stats, {
    routed: 3,
    deferred: 0,
    refused: 0,
    unrouted: 0,
    heldByGate: 0,
    byCode: {},
    retained: 3,
    dropped: 0,
    capacity: 64,
  })

  report('answered', app, graph)
  await app.stop()
})
