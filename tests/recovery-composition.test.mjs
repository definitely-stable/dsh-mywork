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
