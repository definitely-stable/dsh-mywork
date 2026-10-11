/**
 * Step 5 · W-LIFE — recovery and stall detection at the real composition root.
 *
 * What this suite pins is not "the module works" but "the deployed application
 * repairs and notices": every claim below is made against a **real**
 * `createMyWorkApplication` over a throwaway `$DSH_HOME`, its own SQLite file, an
 * injected `FakeClock`, and a mounted `taskgraph` adapter — and it is checked
 * against the database with a raw `SELECT`, against the graph's own record of the
 * transition, or against the frozen counter surface, never against the report the
 * pass returned about itself.
 *
 * Five faces of the seam, each with the control that keeps it from being vacuous:
 *
 * - **the reaper** (§49, activation): a finished saga that still holds a live
 *   attempt with a lapsed lease is settled, the task's slot is freed, and the task
 *   is escalated with the catalogue reason — while a second activation finds
 *   nothing left and a deployment that cannot answer liveness touches nothing;
 * - **the detector** (§50, the safety tick): a live attempt that went silent past
 *   the configured window is escalated with its own catalogue reason, exactly
 *   once, and a second tick over the same silence answers `already`;
 * - **containment**: a graph that cannot be read and a journal that cannot be
 *   read are both counted, and neither stops the timer.
 *
 * The detector is *not* given a timer of its own here and is not tested as if it
 * had one: it lives on the scheduler's safety tick, so the suite drives that tick
 * (`clock.advance(INTERVAL_MS)`) and reads the composition's counters. Where the
 * detector is not armed — a deployment without a liveness resolver — the suite
 * says so instead of asserting on a pass that never ran.
 *
 * `tests/lib/tmp-home.mjs` pins `DSH_HOME` inside the repository's `.tmp/`: the
 * live profile is never addressed, not even to look at it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

scratchDshHome('recovery-composition')
assertScratchHome()

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The adapter SDK: the registry a mounted `taskgraph` needs. */
const adapterSdk = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/index.js')).href)

/** The deterministic fakes of `@dsh-mywork/adapter-sdk/testing`. */
const adapterTesting = await import(pathToFileURL(join(repoRoot, 'packages/adapter-sdk/lib/testing.js')).href)

/** `@dsh-mywork/core`: operation identity, built the way the domain builds it. */
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

/**
 * `@dsh-mywork/execution`: the §49 pass factory.
 *
 * Used by `R-84`'s composition test to read the pass report one layer below the
 * activation, over the very saga and store the activation used — the entries
 * themselves never leave that layer (`app.ts:1423-1427`).
 */
const execution = await import(pathToFileURL(join(repoRoot, 'packages/execution/lib/index.js')).href)

/** `@dsh-mywork/contracts`: the closed reason catalogue the escalations must use. */
const contracts = await import(pathToFileURL(join(repoRoot, 'packages/contracts/lib/index.js')).href)

/** Period of the scheduler's safety tick, in milliseconds (§16.2). */
const INTERVAL_MS = 60_000

/** Reading the injected clock starts at; nothing here waits on wall time. */
const START_MS = 1_000

/** Controller lease of every application in this suite: long enough to outlive a tick. */
const LEASE_MS = 300_000

/** The task, workspace, and agent every scenario works on. */
const TASK_ID = 'T-life-1'
const WORKSPACE_ID = 'W-life-1'
const AGENT_ID = 'Neo-life'

/** The attempt lease the victim scenario writes, and the advance that lapses it. */
const CLAIM_LEASE_MS = 5_000

/** A lease that stays current for the whole detector scenario. */
const LONG_LEASE_MS = 10 * 60_000

/** The §50 window the detector scenarios configure, in milliseconds. */
const STALL_AFTER_MS = 1_000

/** Temporary homes and applications this suite created, released at the end. */
const homes = []
const started = []

after(async () => {
  for (const app of started) {
    try {
      await app.stop()
    } catch (error) {
      process.stderr.write(`recovery-composition: could not stop an application: ${error.message}\n`)
    }
  }
  for (const dir of homes) {
    // Refuse anything this suite did not create: the removal below is recursive,
    // and the only directory it may ever address is one of its own temp homes.
    assert.ok(dir.startsWith(join(scratchRoot, 'recovery-composition-')), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      process.stderr.write(`recovery-composition: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh home inside the scratch root the guard pinned. */
function tempHome(name) {
  const dir = mkdtempSync(join(scratchRoot, `recovery-composition-${name}-`))
  homes.push(dir)
  return dir
}

/** An application over one isolated home, tracked so the teardown can stop it. */
function appAt(home, clock, options = {}) {
  const app = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS, ...options })
  started.push(app)
  return app
}

/** Let every pending microtask and timer callback of the runtime run. */
async function drain() {
  for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve))
}

/** Wait for a state the runtime reaches asynchronously, past every queued tick. */
async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (predicate()) return
    await drain()
  }
  throw new Error(`recovery-composition: ${what} never happened`)
}

/**
 * The task graph of one scenario, over one mutable task.
 *
 * `ready()` answers with nothing on purpose: a tick that decided an admission
 * would route a claim of its own, and this suite is about the recovery and the
 * detector, not about the admission path. {@link taskGraph} also carries a
 * switch that makes every later `get` fail, which is how "a graph that cannot
 * answer" is injected at the one call the escalator makes before it writes.
 * @param options - `getThrows` starts the graph with every `get` failing.
 */
function taskGraph(options = {}) {
  let task = {
    id: TASK_ID,
    workspaceId: WORKSPACE_ID,
    title: 'Task 1',
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
  }
  /** Whether `get` answers at all; flipped between two phases of a scenario. */
  let unreadable = options.getThrows === true
  const claims = []
  const transitions = []
  return {
    /** Every `claim` the saga made. */
    claims,
    /** Every `transition` anyone made, with the reason the escalation carried. */
    transitions,
    /** What the graph holds right now. */
    task: () => ({ ...task }),
    /**
     * Make every later `get` fail.
     *
     * The claim path reads the task too (`attemptAndComplete`), so a graph that
     * is unreadable from the start cannot be claimed at all — the outage has to
     * begin where the scenario says it does.
     * @param next - whether the graph answers `get`.
     */
    failReads(next = true) {
      unreadable = next
    },
    port: {
      capabilities: async () => ({}),
      ready: async () => [],
      get: async id => {
        if (unreadable) throw new Error(`the life fixture cannot read task "${String(id)}"`)
        if (id !== task.id) throw new Error(`the life fixture has no task "${String(id)}"`)
        return { ...task }
      },
      claim: async command => {
        claims.push({ id: command.id, claimant: command.claimant, operationId: command.meta.operationId })
        return { won: true }
      },
      transition: async command => {
        transitions.push({
          id: command.id,
          to: command.to,
          expectedRevision: command.expectedRevision,
          reason: command.meta.reason,
          attemptId: command.meta.attemptId,
          detail: command.meta.detail,
        })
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

/** The registry a mounted `taskgraph` needs. */
function registryFor(graph) {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register({
    kind: 'taskgraph',
    id: 'recovery-composition-fixture',
    contractVersion: adapterSdk.portContractVersion('taskgraph'),
    capabilities: {},
    create: () => graph.port,
  })
  return registry
}

/**
 * The platform liveness roster of one scenario.
 *
 * It is a real port, not a stub: the reaper asks it whether the agent of a
 * lapsed attempt still exists, and an empty roster is the "the agent is gone"
 * answer that makes the attempt reclaimable.
 * @param live - sessions the platform lists as live.
 */
function livenessPort(live) {
  return {
    isLive: sessionId => live.includes(sessionId),
    liveSessions: () => [...live],
  }
}

/** The `needs-attention` transitions of one graph, which is what an escalation writes. */
function escalations(graph) {
  return graph.transitions.filter(transition => transition.to === 'needs-attention')
}

/** The durable attempt rows of one application, as raw SQL sees them. */
function attemptRows(app) {
  return app.store
    .read(reader => reader.all(
      'SELECT attempt_id, task_id, state, settled_at, lease_expires_at, controller_epoch FROM attempt ORDER BY attempt_id',
    ))
    .map(row => ({ ...row }))
}

/** How many attempts of the task still hold the task's slot (`attempt_task_live_lease`). */
function liveAttemptsOfTask(app) {
  const row = app.store.read(reader => reader.get(
    'SELECT count(*) AS live FROM attempt WHERE task_id = ? AND settled_at IS NULL',
    TASK_ID,
  ))
  return Number(row.live)
}

/**
 * Claim the fixture task through the real saga of a running application.
 *
 * The operation identity carries the epoch this controller really holds, so the
 * attempt records the epoch a later activation has to present to settle it.
 */
async function claimOnce(app, options = {}) {
  const result = await app.saga.claim({
    taskId: TASK_ID,
    workspaceId: WORKSPACE_ID,
    claimant: AGENT_ID,
    agentId: AGENT_ID,
    expectedRevision: 1,
    leaseMs: options.leaseMs ?? CLAIM_LEASE_MS,
    meta: core.defineOperationMeta({
      operationId: options.operationId ?? 'op-life-1',
      correlationId: 'corr-life-1',
      controllerEpoch: app.lease.info().epoch,
    }),
  })
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/**
 * The state a controller that died mid-lease leaves behind: a **finished** saga
 * whose attempt is still live, and a clock past the lease it wrote.
 *
 * The first controller is stopped cleanly, which is the realistic shape — the
 * lease row of the *controller* is released, while the lease of the *attempt* is
 * a durable stamp nobody renews — and it also keeps the two apart in the report:
 * `leases` counts the attempt, not a stale controller row.
 */
async function homeWithLapsedLease(clock, graph, name) {
  const home = tempHome(name)
  const setup = appAt(home, clock, {
    instanceId: `life-setup-${name}`,
    adapters: registryFor(graph),
    attemptLeaseMs: CLAIM_LEASE_MS,
  })
  await setup.start()
  await claimOnce(setup)
  const rows = attemptRows(setup)
  assert.equal(rows.length, 1, 'the fixture claim created exactly one attempt')
  assert.equal(rows[0].settled_at, null, 'and the attempt is live when the first controller goes away')
  await setup.stop()
  await clock.advance(CLAIM_LEASE_MS + 1)
  return home
}

/** Capture everything written to stderr while `body` runs, and hand back the lines. */
async function captureStderr(body) {
  const lines = []
  const original = process.stderr.write
  process.stderr.write = chunk => {
    lines.push(String(chunk))
    return true
  }
  try {
    await body()
  } finally {
    process.stderr.write = original
  }
  return lines
}

test('activation settles the lapsed lease of a finished saga, frees the slot and escalates the task', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraph()
  const home = await homeWithLapsedLease(clock, graph, 'reaper')

  const app = appAt(home, clock, {
    instanceId: 'life-reaper',
    adapters: registryFor(graph),
    // The agent of the lapsed attempt is gone: the pass may reclaim it.
    agentLiveness: livenessPort([]),
  })
  await app.start()

  // §11.11: the report the lifecycle publishes carries exactly the two fields the
  // hook may return — the entries and the attention list stayed inside.
  const report = { ...app.lease.reconcileReport }
  assert.deepEqual(Object.keys(report).sort(), ['leases', 'operations'], 'the report is exactly {operations, leases}')
  assert.equal(report.leases, 1, 'the activation took one attempt away')
  assert.equal(report.operations, 0, 'no saga was still open: the claim had already completed')

  // §11.1: the durable half, read with raw SQL rather than from the pass's report.
  const rows = attemptRows(app)
  assert.equal(rows.length, 1, '§11.3: no second attempt was created')
  assert.notEqual(rows[0].settled_at, null, '§11.1: settled_at is written')
  assert.equal(rows[0].state, 'timed-out', 'a lapsed authority window is a timeout, not a failure of the work')
  assert.equal(liveAttemptsOfTask(app), 0, '§11.1: the partial unique index over live attempts is free again')

  // §11.2: the escalation, read from the graph's own record of the transition.
  const moved = escalations(graph)
  assert.equal(moved.length, 1, 'exactly one escalation was written')
  assert.equal(graph.task().state, 'needs-attention')
  assert.equal(moved[0].reason, 'lease-lost-without-successor', 'the reaper names its own catalogue reason')
  assert.ok(
    contracts.NEEDS_ATTENTION_REASONS.includes(moved[0].reason),
    'and the reason is a value of the closed catalogue, not a literal invented at the call site',
  )
  assert.equal(typeof moved[0].expectedRevision, 'number', 'the transition carried the revision it observed')
  assert.match(moved[0].detail, /lapsed at \d+/)

  process.stdout.write(
    `recovery-composition: reaper report=${JSON.stringify(report)} `
    + `attempt=${JSON.stringify(rows[0])} escalation=${JSON.stringify(moved[0])}\n`,
  )

  await app.stop()
})

test('a second activation of the same state settles nothing and does not move the graph', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraph()
  const home = await homeWithLapsedLease(clock, graph, 'idempotent')

  const app = appAt(home, clock, {
    instanceId: 'life-twice',
    adapters: registryFor(graph),
    agentLiveness: livenessPort([]),
  })
  await app.start()
  const first = { ...app.lease.reconcileReport }
  const settledAt = attemptRows(app)[0].settled_at
  const moved = escalations(graph).length
  await app.stop()

  // The same deployment, activated again over the state the first activation
  // left: nothing is left to repair, and "nothing" has to be visible as two
  // zeroes rather than as a second effect.
  await app.start()
  const second = { ...app.lease.reconcileReport }

  assert.equal(first.leases, 1, 'the first activation did the work')
  assert.deepEqual(second, { operations: 0, leases: 0 }, '§11.5: the second activation found nothing to settle')
  assert.equal(attemptRows(app)[0].settled_at, settledAt, 'the settlement stamp is not rewritten')
  assert.equal(liveAttemptsOfTask(app), 0)
  assert.equal(escalations(graph).length, moved, '§11.5: the graph does not move a second time')
  assert.equal(graph.task().state, 'needs-attention')

  process.stdout.write(
    `recovery-composition: idempotent first=${JSON.stringify(first)} second=${JSON.stringify(second)} `
    + `settledAt=${String(settledAt)}\n`,
  )

  await app.stop()
})

test('a deployment that cannot answer liveness leaves the attempt and the task exactly as they are', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraph()
  const home = await homeWithLapsedLease(clock, graph, 'unknown-liveness')

  // No `agentLiveness`: "unknown is not dead". The pass must report the attempt
  // as skipped rather than choose between revoking a live worker and leaving a
  // dead one — and the composition must not paper the gap over with a port that
  // would answer "gone" for every id it does not know.
  const app = appAt(home, clock, {
    instanceId: 'life-unknown',
    adapters: registryFor(graph),
  })
  await app.start()

  assert.equal(attemptRows(app)[0].settled_at, null, '§11.4: the attempt is untouched')
  assert.equal(liveAttemptsOfTask(app), 1, 'and it still holds the task slot')
  assert.deepEqual(escalations(graph), [], 'no escalation was written')
  assert.equal(graph.task().state, 'assigned', 'the task is where the claim left it')
  assert.deepEqual({ ...app.lease.reconcileReport }, { operations: 0, leases: 0 })

  // The control that keeps the line above from being evidence of nothing: the
  // detector is not armed here either, so this application ran no periodic pass
  // at all — the "nothing happened" is the reaper's decision, not a timer's.
  assert.equal(app.schedulerArming.snapshot().armed, false, 'an incomplete observation is not armed')
  assert.equal(app.stallDetection.runs, 0, 'so no detection pass ran')

  process.stdout.write(
    `recovery-composition: unknown-liveness armed=${String(app.schedulerArming.snapshot().armed)} `
    + `runs=${String(app.stallDetection.runs)} task=${graph.task().state}\n`,
  )

  await app.stop()
})

test('the safety tick raises a silent attempt once and answers `already` on the next one', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraph()
  const home = tempHome('stall')
  const app = appAt(home, clock, {
    instanceId: 'life-stall',
    adapters: registryFor(graph),
    // The agent is alive: the reaper has no business with this attempt, so what
    // happens below is the detector's own doing.
    agentLiveness: livenessPort([AGENT_ID]),
    attemptLeaseMs: LONG_LEASE_MS,
    stallAfterMs: STALL_AFTER_MS,
    diagnostics: true,
  })

  const lines = await captureStderr(async () => {
    await app.start()
    assert.equal(app.schedulerArming.snapshot().armed, true, 'the fixture deployment arms the safety timer')

    // The startup tick is a safety tick: it ran the pass and found nothing,
    // because the attempt below did not exist yet.
    const startup = { ...app.stallDetection }
    assert.ok(startup.runs >= 1, 'the pass ran at startup')
    assert.equal(startup.findings, 0, 'and found nothing to escalate')

    await claimOnce(app, { leaseMs: LONG_LEASE_MS })
    assert.equal(attemptRows(app)[0].settled_at, null, 'the attempt is live')
    const revision = graph.task().revision

    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.stallDetection.findings === 1, 'the detection pass of the next safety tick')

    const after = { ...app.stallDetection }
    assert.equal(after.findings, 1, 'the silent attempt was found')
    assert.equal(after.escalated, 1, 'and escalated')
    assert.equal(after.already, 0)
    assert.equal(after.refused, 0)
    assert.equal(after.unavailable, 0)
    assert.equal(after.failures, 0, 'nothing threw')
    assert.equal(after.lastError, undefined)

    const moved = escalations(graph)
    assert.equal(moved.length, 1, 'exactly one transition was written')
    assert.equal(graph.task().state, 'needs-attention')
    assert.equal(moved[0].reason, 'attempt-stalled', 'the detector names its own catalogue reason')
    assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes(moved[0].reason))
    assert.equal(moved[0].expectedRevision, revision, 'the transition carried the revision it had just read')
    assert.match(moved[0].detail, /produced no activity for \d+ ms/)

    // §11.3: noticing is neither restarting nor revoking.
    assert.equal(attemptRows(app).length, 1, 'no second attempt was created')
    assert.equal(attemptRows(app)[0].settled_at, null, 'and the live attempt was not revoked')
    assert.equal(graph.claims.length, 1, 'the graph was not asked to claim again')

    // The next tick sees the very same silence — and the task's own state is the
    // dedup, so the escalator reads it and answers `already` instead of writing a
    // second transition.
    await clock.advance(INTERVAL_MS)
    await waitFor(() => app.stallDetection.already === 1, 'the second detection pass')

    assert.equal(app.stallDetection.findings, 2, 'the second pass found the same silence')
    assert.equal(app.stallDetection.escalated, 1, '§11.9: but wrote nothing new')
    assert.equal(escalations(graph).length, 1, 'and the graph still holds exactly one move')

    process.stdout.write(
      `recovery-composition: stall counters=${JSON.stringify({ ...app.stallDetection })}\n`,
    )
    // Stopped inside the capture so the shutdown's own diagnostic line is not
    // mistaken for a line of the pass under test.
    await app.stop()
  })

  // §11.15: the diagnostic line belongs to the transition, not to the tick. The
  // two ticks above produced one line between them, and the line is a family of
  // its own — neither the startup reconcile's nor the arming's.
  const stallLines = lines.filter(line => line.startsWith('dsh-mywork: stall '))
  assert.equal(stallLines.length, 1, 'one line for the one transition, and none for the tick that changed nothing')
  assert.match(stallLines[0], /^dsh-mywork: stall escalated 1 task\(s\) to needs-attention: T-life-1\n$/)
  assert.equal(
    lines.some(line => /^dsh-mywork: reconciled /.test(line)),
    true,
    'the reconcile line is still written by the step that owns it',
  )

  process.stdout.write(
    `recovery-composition: stall lines=${JSON.stringify(stallLines)}\n`,
  )
})

test('a graph that cannot be read keeps the tick alive and counts `unavailable`, not `failures`', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraph()
  const home = tempHome('unavailable')
  const app = appAt(home, clock, {
    instanceId: 'life-unavailable',
    adapters: registryFor(graph),
    agentLiveness: livenessPort([AGENT_ID]),
    attemptLeaseMs: LONG_LEASE_MS,
    stallAfterMs: STALL_AFTER_MS,
  })
  await app.start()
  await claimOnce(app, { leaseMs: LONG_LEASE_MS })

  // The graph stops answering between the claim and the tick: the finding is
  // still raised — the detector reads the saga and the journal, not the graph —
  // and the escalation is what cannot be placed.
  graph.failReads()

  const before = { ...app.stallDetection }
  await clock.advance(INTERVAL_MS)
  await waitFor(() => app.stallDetection.unavailable === 1, 'the escalation attempt against an unreadable graph')

  const after = { ...app.stallDetection }
  assert.equal(after.findings, before.findings + 1, 'the finding was raised: the escalation is what could not be placed')
  assert.equal(after.unavailable, 1, 'the graph could not be resolved at all')
  assert.equal(after.escalated, 0)
  assert.equal(after.refused, 0)
  assert.equal(after.failures, 0, 'a graph that cannot answer is a deployment fact, not a failure of the pass')
  assert.equal(after.lastError, undefined)
  assert.equal(escalations(graph).length, 0, 'nothing was written to the graph')

  const running = app.scheduler.snapshot()
  assert.equal(running.running, true, 'the timer is alive')
  assert.equal(running.consecutiveFailures, 0, 'and the tick that could not escalate still settled')

  process.stdout.write(
    `recovery-composition: unavailable counters=${JSON.stringify(after)} `
    + `ticks=${String(running.ticks)} consecutiveFailures=${String(running.consecutiveFailures)}\n`,
  )

  await app.stop()
})

test('a journal that cannot be read is counted as a failure instead of stopping the tick', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = taskGraph()
  const home = tempHome('failure')
  const app = appAt(home, clock, {
    instanceId: 'life-failure',
    adapters: registryFor(graph),
    agentLiveness: livenessPort([AGENT_ID]),
    attemptLeaseMs: LONG_LEASE_MS,
    stallAfterMs: STALL_AFTER_MS,
  })
  await app.start()
  await claimOnce(app, { leaseMs: LONG_LEASE_MS })

  // The one thing the pass cannot survive reading: the table its activity query
  // names. This is the composition's own guard — the escalator never throws, so
  // an unexpected throw can only come from here.
  app.store.transaction(tx => tx.exec('DROP TABLE audit_events'))

  await clock.advance(INTERVAL_MS)
  await waitFor(() => app.stallDetection.failures === 1, 'the failed pass')

  const after = { ...app.stallDetection }
  assert.equal(after.failures, 1)
  assert.match(after.lastError, /audit_events/, 'the operator gets the reason, not a silent zero')
  assert.equal(after.escalated, 0)
  assert.equal(after.unavailable, 0, 'a store that cannot be read is not a graph that is not mounted')

  const running = app.scheduler.snapshot()
  assert.equal(running.running, true, 'the timer is alive after a failed pass')
  assert.equal(running.consecutiveFailures, 0, 'and the tick itself settled: the failure stayed inside the pass')

  process.stdout.write(
    `recovery-composition: failure counters=${JSON.stringify(after)} running=${String(running.running)}\n`,
  )

  await app.stop()
})

test('stallAfterMs is validated at composition and the snapshot exists before start()', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const home = tempHome('option')

  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1000']) {
    assert.throws(
      () => controller.createMyWorkApplication({ dshHome: home, clock, stallAfterMs: bad }),
      error => error.code === 'invalid-input',
      `stallAfterMs=${String(bad)} must be refused at composition`,
    )
  }

  // A zeroed snapshot, not `undefined`: "nothing ran here" is an answer, and the
  // absent `lastError` is how "nothing threw" is spelled with an optional field.
  const app = appAt(home, clock, { instanceId: 'life-option' })
  assert.deepEqual(
    { ...app.stallDetection },
    { runs: 0, findings: 0, escalated: 0, already: 0, refused: 0, unavailable: 0, failures: 0 },
    'a composed but idle application reports zeroed counters',
  )
  assert.equal(app.stallDetection.lastError, undefined)

  process.stdout.write(`recovery-composition: option snapshot=${JSON.stringify({ ...app.stallDetection })}\n`)
})

/** The head the positive witness carries: a full 40-character lowercase object name. */
const WITNESS_HEAD = 'b'.repeat(40)

/** The base commit every binding this suite writes was cut from; a full 40-hex SHA. */
const BINDING_BASE_SHA = 'a'.repeat(40)

/** The second settled attempt of the "another attempt's report" control. */
const FOREIGN_ATTEMPT_ID = 'attempt-op-life-foreign'

/** The durable bindings of one application, as raw SQL sees them. */
function bindingRows(app) {
  return app.store
    .read(reader => reader.all(
      'SELECT attempt_id, path, base_sha, head_sha, settled_at FROM attempt_worktree ORDER BY attempt_id',
    ))
    .map(row => ({ ...row }))
}

/**
 * The body of one `worker-report`, in the shape the worker writes it
 * (`packages/execution/src/worker.ts:607-619`).
 *
 * The reader of the composition looks at exactly one path in it —
 * `worktree.headShaRead` — and the rest is the report's own shape, restated so the
 * fixture is a report rather than a bag with one field in it.
 * @param attemptId - the attempt the report belongs to.
 * @param worktree - the reference the worker recorded, plus the head it read.
 * @param headShaRead - the value the witness carries; the negative controls put a
 *   39-character, an uppercase, or no usable value here.
 */
function reportBody(attemptId, worktree, headShaRead) {
  return {
    schema: 'mywork.worker-report/v1',
    attemptId,
    taskId: TASK_ID,
    runId: `mywork-attempt-${attemptId}`,
    outcome: 'completed',
    settledAs: 'completed',
    worktree: { ...worktree, headShaRead },
  }
}

/**
 * A home holding the `R-80` window: an attempt that already settled, a binding
 * written for it, and the head the worker read never written.
 *
 * The state is raw SQL because no single API call produces it: the settlement and
 * the head write are two transactions of two modules with an `await` between them
 * (`worker.ts`, `settle`), and a process that stopped in that gap leaves exactly
 * this. The witness is a **real** artifact of the composition's own evidence store
 * (`app.evidence.artifacts`), so the reader's `getArtifact` path runs rather than
 * being simulated.
 * @param clock - the injected clock.
 * @param graph - the graph the setup claim runs against.
 * @param name - scenario name, for the home and the instance ids.
 * @param witness - `{ kind, headShaRead }` the report carries, or `undefined` for
 *   a binding with no artifact at all.
 * @param options - `foreignAttempt: true` also writes a second settled attempt and
 *   binding, which holds no report of its own.
 * @returns the home, the attempt, its settlement stamp, and the binding path.
 */
async function homeWithUnwrittenHead(clock, graph, name, witness, options = {}) {
  const home = tempHome(name)
  const setup = appAt(home, clock, { instanceId: `head-setup-${name}`, adapters: registryFor(graph) })
  await setup.start()
  const claimed = await claimOnce(setup)
  const attemptId = claimed.attemptId
  const settledAt = clock.now()
  const bindingPath = join(home, 'worktrees', `mywork-${TASK_ID}-${attemptId}`)
  setup.store.transaction(tx => {
    // §19: the row is written after the checkout exists and before any work is
    // handed to a worker. `head_sha` and `settled_at` stay NULL — that is the window.
    tx.run(
      `INSERT INTO attempt_worktree (attempt_id, path, branch, base_sha, head_sha, created_at, settled_at)
       VALUES (?, ?, ?, ?, NULL, ?, NULL)`,
      attemptId,
      bindingPath,
      `mywork/${TASK_ID}-${attemptId}`,
      BINDING_BASE_SHA,
      settledAt,
    )
    // The settlement landed; the head write did not.
    tx.run(
      'UPDATE attempt SET state = ?, settled_at = ? WHERE attempt_id = ?',
      'completed',
      settledAt,
      attemptId,
    )
    if (options.foreignAttempt === true) {
      // A second attempt of the same task, settled the same way and equally
      // headless. It has no report, so the only way it could be "healed" is by
      // reading the other attempt's artifact.
      tx.run(
        `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence,
                              controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
         VALUES (?, ?, ?, ?, 'completed', 1, 1, ?, ?, ?, ?, ?)`,
        FOREIGN_ATTEMPT_ID,
        TASK_ID,
        WORKSPACE_ID,
        AGENT_ID,
        setup.lease.info().epoch,
        settledAt,
        `op-${name}-foreign`,
        settledAt,
        settledAt,
      )
      tx.run(
        `INSERT INTO attempt_worktree (attempt_id, path, branch, base_sha, head_sha, created_at, settled_at)
         VALUES (?, ?, ?, ?, NULL, ?, NULL)`,
        FOREIGN_ATTEMPT_ID,
        join(home, 'worktrees', `mywork-${TASK_ID}-${FOREIGN_ATTEMPT_ID}`),
        `mywork/${TASK_ID}-${FOREIGN_ATTEMPT_ID}`,
        BINDING_BASE_SHA,
        settledAt,
      )
    }
  })
  if (witness !== undefined) {
    // One tick later than every artifact the claim wrote: the saga records its own
    // steps as `kind: 'worker-report'` rows **for the same attempt**
    // (`service.ts:525-540`), and the reader takes the latest by `created_at`. With
    // the frozen clock the two would tie, and the row it picked would be whichever
    // the database happened to return first — a test that passed for a reason it
    // does not name.
    await clock.advance(1)
    setup.evidence.artifacts.put({
      artifactId: `${attemptId}-report`,
      kind: witness.kind,
      workspaceId: WORKSPACE_ID,
      correlationId: 'corr-life-head',
      contentType: 'application/json',
      bytes: new TextEncoder().encode(
        JSON.stringify(reportBody(attemptId, { path: bindingPath, branch: `mywork/${TASK_ID}-${attemptId}`, baseSha: BINDING_BASE_SHA }, witness.headShaRead)),
      ),
      taskId: TASK_ID,
      attemptId,
    })
  }
  await setup.stop()
  return { home, attemptId, settledAt, bindingPath }
}

/**
 * Activate a deployment over one home and read what its pass repaired.
 *
 * `app.headRepair` is the composition's own publication of the `R-80` step
 * (`app.ts:1869-1871`, filled at `:2174-2178`), and the bindings are read with raw
 * SQL before the application is stopped — the two sources the claim needs.
 * @param home - the home to activate over.
 * @param graph - the graph the deployment is mounted with.
 * @param clock - the injected clock.
 * @param name - scenario name, for the instance id.
 */
async function activationOver(home, graph, clock, name) {
  const app = appAt(home, clock, { instanceId: `head-${name}`, adapters: registryFor(graph) })
  await app.start()
  const repair = { ...app.headRepair }
  const bindings = bindingRows(app)
  await app.stop()
  return { repair, bindings }
}

test('activation restores the head a worker-report witness read, and only a valid witness does it', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)

  // ---- The positive control: a 40-character lowercase name under `worktree`. ----
  const positive = await homeWithUnwrittenHead(clock, taskGraph(), 'restored', {
    kind: 'worker-report',
    headShaRead: WITNESS_HEAD,
  })
  // The pass runs with a **later** reading than the settlement, so the stamp it
  // writes can be told from its own clock.
  await clock.advance(INTERVAL_MS)
  const healed = await activationOver(positive.home, taskGraph(), clock, 'restored')
  assert.deepEqual(
    healed.repair,
    { headsHealed: 1, headsUnwitnessed: 0 },
    'the witness was read and the binding finished',
  )
  assert.equal(healed.bindings.length, 1, 'the fixture wrote exactly one binding')
  assert.equal(healed.bindings[0].head_sha, WITNESS_HEAD, 'the head the report carries is the head that was written')
  assert.equal(
    healed.bindings[0].settled_at,
    positive.settledAt,
    "the binding is stamped with the attempt's settlement, not with the pass's later clock",
  )

  // ---- The negative controls: each must be counted and must write nothing. ----
  //
  // The wrong-kind case carries a **valid** head on purpose: without it, dropping
  // the `kind` filter would be invisible to this suite.
  const negatives = [
    ['39-hex', { kind: 'worker-report', headShaRead: 'b'.repeat(39) }],
    ['uppercase', { kind: 'worker-report', headShaRead: 'B'.repeat(40) }],
    ['wrong-kind', { kind: 'context-snapshot', headShaRead: WITNESS_HEAD }],
  ]
  for (const [label, witness] of negatives) {
    const scenario = await homeWithUnwrittenHead(clock, taskGraph(), label, witness)
    const result = await activationOver(scenario.home, taskGraph(), clock, label)
    assert.deepEqual(
      result.repair,
      { headsHealed: 0, headsUnwitnessed: 1 },
      `${label}: the witness is not usable, so the binding must stay unwritten`,
    )
    assert.equal(result.bindings[0].head_sha, null, `${label}: no head was written`)
    assert.equal(result.bindings[0].settled_at, null, `${label}: and the binding is still unsettled`)
  }

  // ---- The other half of the filter: another attempt's report is not a witness. ----
  const foreign = await homeWithUnwrittenHead(
    clock,
    taskGraph(),
    'foreign',
    { kind: 'worker-report', headShaRead: WITNESS_HEAD },
    { foreignAttempt: true },
  )
  const both = await activationOver(foreign.home, taskGraph(), clock, 'foreign')
  assert.deepEqual(
    both.repair,
    { headsHealed: 1, headsUnwitnessed: 1 },
    'exactly one of the two bindings had a witness of its own',
  )
  const byAttempt = new Map(both.bindings.map(row => [row.attempt_id, row]))
  assert.equal(byAttempt.get(foreign.attemptId).head_sha, WITNESS_HEAD, 'the attempt with a report was healed')
  assert.equal(
    byAttempt.get(FOREIGN_ATTEMPT_ID).head_sha,
    null,
    "another attempt's report is not this binding's witness",
  )

  process.stdout.write(
    `recovery-composition: head-repair positive=${JSON.stringify(healed.repair)} `
      + `negatives=${JSON.stringify(negatives.map(([label]) => label))} foreign=${JSON.stringify(both.repair)}\n`,
  )
})

// ---------------------------------------------------------------------------
// Step 10 follow-up (W-RECOVER-2, `R-84`): one poisoned intent must not fail
// the activation — acceptance criterion 2 at the composition level
// ---------------------------------------------------------------------------
//
// `tests/recovery-isolation.test.mjs` proves the isolation at the **pass** level
// with a fake saga. The criterion is formulated one level up — "one deliberately
// poisoned intent + two healthy ones ⇒ the activation succeeds, the report holds
// one `refused`, the healthy ones are processed" — and that level is what the
// three tests below hold to: a real `createMyWorkApplication`, a real SQLite
// store, the real evidence validator, and a poison reachable from durable state.

/** Tasks the three seeded sagas claim; the third is the poisoned one. */
const POISON_TASKS = Object.freeze(['T-life-a', 'T-life-b', 'T-life-poison'])

/** The task whose saga carries the poison. */
const POISON_TASK = 'T-life-poison'

/**
 * The poison: a shape-valid correlation id one character past the store's limit.
 *
 * `claim_intent.correlation_id` is `TEXT NOT NULL` with no CHECK
 * (`packages/execution/src/schema.ts:90`), so the durable row accepts it. The
 * evidence validator does not: `validateAuditEntry` reads the field with
 * `readId` (`packages/evidence/src/metadata.ts:106-113`, limit 64 at `:40`), so
 * the first `record(...)` this saga reaches throws `EvidenceError
 * code=invalid-input`. Length is the *only* thing wrong with the value — the
 * shape passes `ID_PATTERN` — which is what makes "65 characters", and not "a
 * malformed value", the named cause.
 */
const POISON_CORRELATION = 'corr-'.repeat(13)

/**
 * A task graph with several tasks, whose `claim` really holds the task.
 *
 * `assignee` is the load-bearing part: `reconcileClaim` decides `complete` from
 * "the graph says the claimant holds it **and** an attempt exists"
 * (`packages/core/src/claim.ts:60-61`). A fixture that answered `won` without
 * recording the holder would send every recovery down the revoke branch
 * instead, and the suite would be measuring a path the poison never reaches.
 * @param ids - tasks the graph serves.
 * @param options - `stopFirstTransitionFor` makes the first transition of each
 *   named task fail once: §9's crash window, built by a real outage rather than
 *   by editing a state column.
 */
function multiTaskGraph(ids, options = {}) {
  const tasks = new Map(ids.map(id => [id, {
    id,
    workspaceId: WORKSPACE_ID,
    title: id,
    description: 'Do the work',
    state: 'ready',
    revision: 1,
    dependsOn: [],
  }]))
  const transitions = []
  const stopping = new Set(options.stopFirstTransitionFor ?? [])
  const held = id => {
    const task = tasks.get(id)
    if (task === undefined) throw new Error(`the multi-task fixture has no task "${String(id)}"`)
    return task
  }
  return {
    tasks,
    transitions,
    port: {
      capabilities: async () => ({}),
      ready: async () => [],
      get: async id => ({ ...held(id) }),
      claim: async command => {
        const task = held(command.id)
        // The holder the graph records, which is what the recovery reads back.
        tasks.set(command.id, { ...task, assignee: command.claimant })
        return { won: true }
      },
      transition: async command => {
        // Consumed once per task: the claim stops here, and the recovery's own
        // retry — the one the poison is supposed to interrupt — goes through.
        if (stopping.delete(command.id)) {
          throw new core.MyWorkError('ADAPTER_UNAVAILABLE', `the board is unreachable for "${command.id}", once`)
        }
        const task = held(command.id)
        const moved = { ...task, state: command.to, revision: task.revision + 1 }
        tasks.set(command.id, moved)
        transitions.push({ id: command.id, to: command.to })
        return { ...moved }
      },
      blocked: async () => [],
      dependencies: async () => [],
      mutatePlan: async () => ({}),
      doctor: async () => [],
    },
  }
}

/** The durable sagas of one application, as raw SQL sees them. */
function intentRows(app) {
  return app.store
    .read(reader => reader.all(
      'SELECT operation_id, correlation_id, state FROM claim_intent ORDER BY operation_id',
    ))
    .map(row => ({ ...row }))
}

/** How many attempts of one application still hold their lease. */
function liveAttemptCount(app) {
  const row = app.store.read(reader => reader.get('SELECT count(*) AS live FROM attempt WHERE settled_at IS NULL'))
  return Number(row.live)
}

/** The `claim.recovered` audit rows of one operation: the recovery's own receipt. */
function recoveredAuditRows(app, operationId) {
  return app.store
    .read(reader => reader.all(
      "SELECT audit_id FROM audit_events WHERE type = 'claim.recovered' AND audit_id LIKE ? ORDER BY audit_id",
      `${operationId}-recovered-complete-%`,
    ))
    .map(row => ({ ...row }))
}

/** The pass's stable `kind:action:why` triple. */
function entryTag(entry) {
  return `${entry.kind}:${entry.action}:${entry.why}`
}

/**
 * Leave one open saga per task through the **real** §9 path, then the poison.
 *
 * Each claim is stopped by a graph outage at the projection — the window
 * `tests/recovery-scenarios.test.mjs` (b) builds — so everything below is
 * production-made durable state: an open intent, an attempt that exists, and a
 * task the graph says the agent holds. The only hand-written fact is the poison
 * itself, which no production path can write (the claim-side identity check and
 * the budget both refuse an over-long correlation id up front).
 * @param clock - the injected clock; never advanced, so no lease lapses and the
 *   recovery branch is the only one that can act.
 * @param graph - the graph both applications are mounted with.
 * @param name - scenario name, for the temporary home and the instance id.
 * @param options - `poison` installs the over-long correlation id on the third.
 * @returns the home, and the state the activation will inherit.
 */
async function homeWithOpenSagas(clock, graph, name, options = {}) {
  const home = tempHome(name)
  const setup = appAt(home, clock, {
    instanceId: `w2-setup-${name}`,
    adapters: registryFor(graph),
    attemptLeaseMs: CLAIM_LEASE_MS,
  })
  await setup.start()
  for (const taskId of POISON_TASKS) {
    const claimed = await setup.saga.claim({
      taskId,
      workspaceId: WORKSPACE_ID,
      claimant: AGENT_ID,
      agentId: AGENT_ID,
      expectedRevision: 1,
      leaseMs: CLAIM_LEASE_MS,
      meta: Object.freeze({
        operationId: `op-${taskId}`,
        correlationId: 'corr-life-1',
        controllerEpoch: setup.lease.info().epoch,
      }),
    })
    assert.equal(claimed.ok, true, claimed.ok ? '' : `${claimed.error.code}: ${claimed.error.message}`)
    assert.equal(claimed.value.state, 'attempted', `${taskId}: the outage must stop the claim at the projection`)
  }
  if (options.poison === true) {
    setup.store.transaction(tx => tx.run(
      'UPDATE claim_intent SET correlation_id = ? WHERE operation_id = ?',
      POISON_CORRELATION,
      `op-${POISON_TASK}`,
    ))
  }
  const before = Object.freeze({
    intents: intentRows(setup),
    liveAttempts: liveAttemptCount(setup),
  })
  await setup.stop()
  return { home, before }
}

test('an activation survives one poisoned intent and still settles the healthy ones', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = multiTaskGraph(POISON_TASKS, { stopFirstTransitionFor: POISON_TASKS })
  const { home, before } = await homeWithOpenSagas(clock, graph, 'poisoned', { poison: true })

  // What the activation inherits, read before it runs: three sagas that owe
  // work, three live attempts — so no lease step can decide any of them — and
  // exactly one correlation id the evidence store will refuse.
  assert.deepEqual(
    before.intents.map(row => row.state),
    ['attempted', 'attempted', 'attempted'],
    'three sagas are open, and all three are past §9 step 3',
  )
  assert.equal(before.liveAttempts, 3, 'each saga holds a live attempt, inside its lease window')
  const poisonedRow = before.intents.find(row => row.operation_id === `op-${POISON_TASK}`)
  assert.equal(poisonedRow.correlation_id, POISON_CORRELATION, 'the poison is durable before the activation')
  assert.equal(POISON_CORRELATION.length, 65, 'and it is exactly one character past the evidence limit')
  assert.equal(poisonedRow.correlation_id.length, 65)
  for (const taskId of ['T-life-a', 'T-life-b']) {
    assert.equal(
      before.intents.find(row => row.operation_id === `op-${taskId}`).correlation_id,
      'corr-life-1',
      `${taskId}: the healthy sagas carry an ordinary correlation id, so the poison is the only difference`,
    )
  }

  const app = appAt(home, clock, { instanceId: 'w2-poisoned', adapters: registryFor(graph) })

  // (a) The criterion: this resolves. Before the narrow catch, the refusal of the
  // third saga propagated out of the pass, out of the activation hook and out of
  // `app.start()` — and the intent stayed open, so every later activation repeated
  // it exactly.
  await app.start()

  // (c) Two sagas were really settled — not zero, which would prove nothing.
  const report = { ...app.lease.reconcileReport }
  assert.deepEqual(report, { operations: 2, leases: 0 }, 'two sagas settled, one refused, nothing revoked')

  const after = new Map(intentRows(app).map(row => [row.operation_id, row]))
  for (const taskId of ['T-life-a', 'T-life-b']) {
    assert.equal(after.get(`op-${taskId}`).state, 'recovered', `${taskId}: the healthy saga was finished by the activation`)
    assert.equal(recoveredAuditRows(app, `op-${taskId}`).length, 1, `${taskId}: and its recovery was recorded`)
  }

  // (d) The poisoned saga is still open, with its row exactly as the poison left
  // it: nothing repaired it silently, and nothing half-wrote it either.
  const poisoned = after.get(`op-${POISON_TASK}`)
  assert.equal(poisoned.state, 'attempted', 'the poisoned saga is still open')
  assert.ok(contracts.CLAIM_INTENT_OPEN_STATES.includes(poisoned.state), 'and still an open state by contract')
  assert.equal(poisoned.correlation_id, POISON_CORRELATION, 'its row is untouched')
  assert.deepEqual(recoveredAuditRows(app, `op-${POISON_TASK}`), [], 'no recovery of it was recorded')

  // (b) The refusal, by name. The entries never leave the reconciliation layer —
  // the activation publishes `operations`, not the report (`app.ts:1423-1427`) —
  // so the code is read one layer down, over the very saga and store the
  // activation just used: the same `recover` call, the same evidence validator,
  // and the same intent the activation could not settle. `operations === 2` above
  // is what makes this "exactly one refusal": three were open, two were settled
  // and recorded, so the one left is the one that was refused.
  //
  // Since step 11 the refusal is **also** an `attention` record, and the
  // activation escalates it to `needs-attention` (defect `R-89`, closed there;
  // its own test is `tests/recovery-escalation.test.mjs`). This suite pins the
  // refusal and the isolation, deliberately **not** the escalation — the
  // composition-level escalation is named as a coverage gap in
  // `evidence/runtime-composition-idfamily-slice.md` rather than asserted here.
  const pass = await execution
    .createReconciler({ saga: app.saga, clock, decidedBy: 'w-recover-2' })
    .reconcile()
  const claims = pass.entries.filter(entry => entry.kind === 'claim')
  assert.deepEqual(
    claims.map(entryTag),
    ['claim:refused:invalid-input'],
    'exactly one refusal, and it carries the code the evidence store threw',
  )
  assert.equal(claims[0].operationId, `op-${POISON_TASK}`)
  assert.equal(claims[0].taskId, POISON_TASK)
  assert.deepEqual(
    pass.entries.filter(entry => entry.kind === 'attempt').map(entryTag),
    ['attempt:skipped:lease-live', 'attempt:skipped:lease-live', 'attempt:skipped:lease-live'],
    'the three live attempts were seen and left alone: the refusal revoked nothing',
  )
  assert.equal(pass.operations, 0, 'the healthy sagas are terminal, so a second pass has nothing to settle')
  assert.equal(
    new Map(intentRows(app).map(row => [row.operation_id, row.state])).get(`op-${POISON_TASK}`),
    'attempted',
    'and the refused pass wrote nothing: the intent is exactly where it was',
  )

  // The state is permanent — the poisoned intent is open by design and will be
  // met again — so the property that matters is that every later activation also
  // completes. This second `start()` is the one that could never finish before.
  await app.stop()
  const again = appAt(home, clock, { instanceId: 'w2-poisoned-again', adapters: registryFor(graph) })
  await again.start()
  const repeat = { ...again.lease.reconcileReport }
  assert.deepEqual(
    repeat,
    { operations: 0, leases: 0 },
    'the repeat activation settles nothing and still completes',
  )
  assert.equal(
    new Map(intentRows(again).map(row => [row.operation_id, row.state])).get(`op-${POISON_TASK}`),
    'attempted',
    'the poison is still refused, and still does not stop the controller from coming up',
  )
  await again.stop()

  process.stdout.write(
    `recovery-composition: poison report=${JSON.stringify(report)} `
      + `poisoned=${JSON.stringify(poisoned)} pass=${JSON.stringify(claims.map(entryTag))} `
      + `repeat=${JSON.stringify(repeat)}\n`,
  )
})

test('the same activation over the three sagas with no poison settles all three (control)', async () => {
  const clock = new adapterTesting.FakeClock(START_MS)
  const graph = multiTaskGraph(POISON_TASKS, { stopFirstTransitionFor: POISON_TASKS })
  const { home, before } = await homeWithOpenSagas(clock, graph, 'healthy', { poison: false })

  // Identical seeding, identical outage, identical clock — the single difference
  // is the correlation id. So `operations === 2` above is the poison and not the
  // shape of the fixture.
  assert.equal(before.liveAttempts, 3)
  assert.deepEqual(
    before.intents.map(row => row.state),
    ['attempted', 'attempted', 'attempted'],
  )
  assert.ok(before.intents.every(row => row.correlation_id === 'corr-life-1'), 'every saga is healthy here')

  const app = appAt(home, clock, { instanceId: 'w2-healthy', adapters: registryFor(graph) })
  await app.start()
  assert.deepEqual(
    { ...app.lease.reconcileReport },
    { operations: 3, leases: 0 },
    'without the poison all three sagas are settled by the same activation',
  )
  const states = new Map(intentRows(app).map(row => [row.operation_id, row.state]))
  for (const taskId of POISON_TASKS) {
    assert.equal(states.get(`op-${taskId}`), 'recovered', `${taskId}: finished and recorded`)
    assert.equal(recoveredAuditRows(app, `op-${taskId}`).length, 1, `${taskId}: one recovery receipt`)
  }
  const pass = await execution
    .createReconciler({ saga: app.saga, clock, decidedBy: 'w-recover-2' })
    .reconcile()
  // The second pass finds nothing open, and the population it draws from is
  // asserted rather than assumed: the loop above already pinned all three intents
  // to `recovered` with their own receipt, so a claim entry here could only come
  // from an intent that is still open — which is exactly what must not exist. The
  // states are printed with the failure so a red names the population it saw
  // instead of comparing against an empty literal (review finding F2).
  const claimEntries = pass.entries.filter(entry => entry.kind === 'claim')
  assert.equal(
    claimEntries.length,
    0,
    `nothing is left open, so the same pass refuses nothing (states: ${[...states.entries()]
      .map(([operationId, state]) => `${operationId}=${state}`)
      .join(', ')})`,
  )
  assert.equal(pass.operations, 0)
  await app.stop()
})
