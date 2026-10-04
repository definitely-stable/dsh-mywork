/**
 * The gate composition inside the worker (architecture §19, §32; MW-023, E-17).
 *
 * What has to hold for the production wiring this step adds: the worker can ask a
 * *real* gate port — `createAttemptGatePort` over a per-workspace
 * `GatePolicySource`, with every log stored through `createArtifactGateSink` into
 * the real §32 Artifact Store — and the attempt it settles can be read back from
 * that evidence: `gate-result` records pinned to the attempt's exact head, with
 * `GATE_UNCONFIGURED` and `GATE_HEAD_MOVED` arriving as values the caller
 * observes instead of as a green run.
 *
 * Five tests, in this order:
 *
 * 1. a green policy stores every log as `gate-result` evidence, and the verdict
 *    references it by artifact id and hash — asserted in SQL against the store,
 *    not against a memory fake;
 * 2. a workspace with no policy is refused `GATE_UNCONFIGURED` before a process
 *    starts, and no verdict is stored at all;
 * 3. a head that moves between two gates is refused `GATE_HEAD_MOVED`, the second
 *    gate never runs, and the log of the first stays behind as the evidence of why;
 * 4. the verdicts the worker recorded admit the head they answered about and no
 *    other: a record about another head is not a pass;
 * 5. the sink itself restates one artifact for one log and refuses to be miswired.
 *
 * No model is called anywhere: the runtime port is a fake that answers with a
 * session id, and every gate is a Node process with an explicit executable and no
 * shell.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { adapterTesting, core, evidence, execution, gateRunner, lease, storage } from './lib/fixtures.mjs'

/** The Node binary running this suite: an executable path, never a shell word. */
const NODE = process.execPath

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-gates-worker-'

/** The workspace the policy is configured for, and the one the attempt belongs to. */
const WORKSPACE = 'W-1'

/** The head the admission pins: the base of the attempt's worktree. */
const HEAD_SHA = 'a'.repeat(40)

/** A head the worktree reports after it moved, and which no verdict may be about. */
const OTHER_SHA = 'b'.repeat(40)

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store a failing test left open keeps the file locked on Windows.
    }
  }
})

/** Operation identity for one call; the epoch is required by a settlement. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', controllerEpoch: 3, ...overrides })
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The bytes of a stored artifact, decoded as the UTF-8 text the gates wrote. */
function storedText(artifacts, row) {
  return new TextDecoder().decode(artifacts.get({ artifactId: row.artifact_id, hash: row.hash }).bytes)
}

/** Open a temporary controller database carrying every schema this pipeline writes through. */
async function openDatabase(clock) {
  return storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
    ],
    clock: { now: () => clock.now() },
  })
}

/** A deterministic `TaskGraphPort` the real claim saga runs on. */
function graphFixture() {
  const tasks = new Map()
  const calls = []
  const port = {
    capabilities: async () => ({
      adapterId: 'fake',
      contractVersion: 'taskgraph/v1',
      capabilities: {},
      source: 'declared',
    }),
    get: async id => {
      calls.push(`get:${id}`)
      const task = tasks.get(id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
      return Object.freeze({ ...task })
    },
    ready: async () => [],
    blocked: async () => [],
    claim: async command => {
      calls.push(`claim:${command.id}:${command.claimant}`)
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (task.assignee !== undefined && task.assignee !== command.claimant) {
        return Object.freeze({ won: false, holder: task.assignee })
      }
      task.assignee = command.claimant
      return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
    },
    transition: async command => {
      calls.push(`transition:${command.id}->${command.to}`)
      const task = tasks.get(command.id)
      if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
      if (!core.canTransitionTask(task.state, command.to)) {
        throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} → ${command.to}`)
      }
      task.state = command.to
      task.revision += 1
      return Object.freeze({ ...task })
    },
    dependencies: async () => [],
    mutatePlan: async () => ({ mode: 'atomic', created: {} }),
    doctor: async () => [],
  }
  return {
    calls,
    addTask(id, overrides = {}) {
      tasks.set(id, {
        id,
        workspaceId: WORKSPACE,
        title: id,
        description: 'Do the work of T-1.',
        state: 'ready',
        revision: 1,
        dependsOn: [],
        ...overrides,
      })
      return this
    },
    port,
  }
}

/**
 * A `WorktreePort` whose registration points at a directory that really exists.
 *
 * A gate is a process run inside the attempt's worktree, so the path has to be a
 * real one: a registered path that no directory backs would make every gate an
 * `error` with `GATE_TOOL_MISSING` and hide what this suite is about.
 */
function worktreeFixture(root) {
  const calls = []
  const registrations = new Map()
  const register = (request, attemptId) => {
    const path = join(root, 'worktrees', attemptId)
    mkdirSync(path, { recursive: true })
    const registration = Object.freeze({
      attemptId,
      workspaceId: request.workspaceId,
      taskId: request.taskId,
      path,
      branch: `mywork/${request.taskId}-${attemptId}`,
      // No `headSha`: the attempt stands on its base until it settles, which is
      // the head the gates must answer about.
      baseSha: request.baseSha,
    })
    registrations.set(attemptId, registration)
    return registration
  }
  return {
    calls,
    registrations,
    port: {
      prepare: async (request, callMeta) => {
        calls.push(`prepare:${request.attemptId}`)
        const existing = registrations.get(request.attemptId)
        if (existing !== undefined) {
          return core.fail(
            new core.MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: the worktree of "${request.attemptId}" is already registered`,
              { details: { refusal: 'WORKTREE_ALREADY_REGISTERED', attemptId: request.attemptId } },
            ),
            callMeta,
          )
        }
        return core.ok(register(request, request.attemptId), callMeta)
      },
      resolve: async (attemptId, callMeta) => {
        calls.push(`resolve:${attemptId}`)
        const registration = registrations.get(attemptId)
        if (registration === undefined) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" has no worktree`, {
              details: { refusal: 'WORKTREE_MISSING', attemptId },
            }),
            callMeta,
          )
        }
        return core.ok(registration, callMeta)
      },
      cleanup: async (attemptId, callMeta) => {
        calls.push(`cleanup:${attemptId}`)
        return core.ok(Object.freeze({ outcome: 'kept-orphan' }), callMeta)
      },
      list: async (workspaceId, callMeta) => {
        calls.push(`list:${workspaceId}`)
        return core.ok(Object.freeze([...registrations.values()]), callMeta)
      },
    },
  }
}

/** An `AttemptContextPort` fake: one deterministic snapshot per attempt. */
function contextFixture() {
  const requests = []
  return {
    requests,
    port: {
      materialize: async (request, callMeta) => {
        requests.push(request)
        return core.ok(
          Object.freeze({
            revision: 1,
            attemptId: request.attemptId,
            taskId: request.taskId,
            workspaceId: request.workspaceId,
            createdAt: 1_000,
            revisions: { task: 1, role: 4, blueprint: 17, workflow: 1 },
            skillRevisions: {},
            modelRoute: { provider: 'deepseek', model: 'flash' },
            modelRouteRole: 'primary',
            contextWindow: 128_000,
            toolSurface: ['shell'],
            budget: {},
            items: [],
            contentHashes: {},
            tokenEstimates: { prompt: 0, context: 0, total: 0 },
            dropped: [],
            provenance: [],
            fingerprint: `fp-${request.attemptId}`,
          }),
          callMeta,
        )
      },
    },
  }
}

/** An `AttemptRunPort` fake: one completed session per run, and a status answer. */
function runtimeFixture() {
  const requests = []
  const sessions = new Map()
  let sequence = 0
  return {
    requests,
    port: {
      run: async (request, callMeta) => {
        requests.push(request)
        sequence += 1
        const sessionId = `session-fake-${sequence}`
        sessions.set(request.runId, sessionId)
        return core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId,
            artifactRefs: [],
          }),
          callMeta,
        )
      },
      resume: async (request, callMeta) =>
        core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId: sessions.get(request.runId),
            artifactRefs: [],
          }),
          callMeta,
        ),
      status: async (runId, callMeta) => {
        const sessionId = sessions.get(runId)
        return core.ok(
          Object.freeze({ runId, running: false, ...(sessionId === undefined ? {} : { sessionId }) }),
          callMeta,
        )
      },
    },
  }
}

/** A gate spec that runs one Node script under a bound, with no shell anywhere. */
function nodeGate(id, script) {
  return { id, command: NODE, args: ['-e', script], timeoutMs: 15_000 }
}

/** A gate spec that proves it ran by leaving a file behind. */
function markerGate(id, marker) {
  return nodeGate(id, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)
}

/** The gate set of a green policy, in policy order. */
function greenPolicy(workspaceId = WORKSPACE) {
  return {
    workspaceId,
    gates: [nodeGate('unit', 'process.exit(0)'), nodeGate('lint', "process.stdout.write('lint ok\\n')")],
  }
}

/** The `kind = 'gate-result'` rows of the store, split by what they name. */
function gateResultRows(store) {
  const rows = store.transaction(tx =>
    tx.all(
      `SELECT artifact_id, hash, kind, attempt_id, correlation_id, content_type
         FROM artifacts WHERE kind = 'gate-result' ORDER BY artifact_id`,
    ),
  )
  return {
    all: rows,
    // A log names no attempt: only the sink stored it, and the sink is not told one.
    logs: rows.filter(row => row.attempt_id === null),
    // A verdict names the attempt whose gates produced it.
    verdicts: rows.filter(row => row.attempt_id !== null),
  }
}

/** The stored state of the one attempt of a fixture. */
function attemptRow(store) {
  return store.transaction(tx => tx.get('SELECT state, settled_at FROM attempt ORDER BY created_at LIMIT 1'))
}

/**
 * The pipeline under test: the real gate port over the real Artifact Store,
 * driven by the real worker over fakes for everything that is not a gate.
 */
async function pipeline(options = {}) {
  const clock = new adapterTesting.FakeClock(1_000)
  const store = await openDatabase(clock)
  const graph = graphFixture().addTask('T-1')
  const saga = execution.createClaimSaga({ store, graph: graph.port, clock })
  const worktrees = worktreeFixture(tempDir())
  const context = contextFixture()
  const runtime = runtimeFixture()
  // The real §32 Artifact Store, handed to the sink structurally: no evidence
  // dependency is added to the gate runner, and nothing here is a memory fake.
  const artifacts = evidence.createArtifactStore(store, { now: () => clock.now() })
  const policies = gateRunner.defineGatePolicySource(options.policies ?? [greenPolicy()])
  const sink = gateRunner.createArtifactGateSink(artifacts)
  const port = gateRunner.createAttemptGatePort({
    policies,
    clock,
    artifacts: sink,
    ...(options.readHead === undefined ? {} : { readHead: options.readHead }),
  })
  const requests = []
  const gates = {
    run: (request, callMeta) => {
      requests.push(request)
      return port.run(request, callMeta)
    },
  }
  const worker = execution.createWorker({
    store,
    saga,
    worktrees: worktrees.port,
    context: context.port,
    runtime: runtime.port,
    gates,
    evidence: artifacts,
    clock,
  })
  return { clock, store, worker, worktrees, context, runtime, artifacts, requests, port }
}

/** An admission for the fixture task, pinned to {@link HEAD_SHA}. */
function admission(overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: WORKSPACE,
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    baseSha: HEAD_SHA,
    scope: { agentPreset: 'worker' },
    frozen: { config: 2, role: 4, 'agent-blueprint': 17 },
    instructions: 'Do the work of T-1.',
    meta: meta(),
    ...overrides,
  }
}

test('a green policy stores every log as gate-result evidence the verdict references', async () => {
  const h = await pipeline()
  const report = unwrap(await h.worker.runAttempt(admission()))

  assert.equal(report.outcome, 'completed')
  assert.equal(report.attemptState, 'completed')

  // The head is the attempt's own pin, and the worktree it ran in is the one the
  // port registered: this layer has no git port and reads no head of its own.
  assert.equal(h.requests.length, 1)
  const asked = h.requests[0]
  assert.equal(asked.attemptId, report.attemptId)
  assert.equal(asked.taskId, 'T-1')
  assert.equal(asked.workspaceId, WORKSPACE)
  assert.equal(asked.headSha, HEAD_SHA)
  assert.equal(asked.cwd, h.worktrees.registrations.get(report.attemptId).path)

  const rows = gateResultRows(h.store)
  assert.equal(rows.logs.length, 2, 'one log artifact per gate')
  assert.equal(rows.verdicts.length, 2, 'one verdict artifact per gate')

  // The logs: `gate-result` kind, no attempt, and an identity derived from their
  // own bytes — the artifact a repeated run would restate rather than duplicate.
  const logsByGate = new Map()
  for (const row of rows.logs) {
    const text = storedText(h.artifacts, row)
    assert.equal(row.kind, 'gate-result')
    assert.equal(row.content_type, gateRunner.GATE_LOG_CONTENT_TYPE)
    assert.equal(row.artifact_id.startsWith(gateRunner.GATE_LOG_ARTIFACT_PREFIX), true)
    assert.equal(row.artifact_id.length, gateRunner.GATE_LOG_ARTIFACT_ID_LENGTH)
    assert.equal(
      row.artifact_id,
      gateRunner.gateLogArtifactId(gateRunner.sha256OfLog(text)),
      'the id is the digest of the bytes the store verified',
    )
    assert.match(text, /^gate (unit|lint)\n/, 'the log names the gate it came from')
    assert.match(text, new RegExp(`head ${HEAD_SHA}`), 'the log is pinned to the requested head')
    logsByGate.set(/^gate (\S+)/.exec(text)[1], row)
  }
  assert.deepEqual([...logsByGate.keys()].sort(), ['lint', 'unit'])

  // The verdicts: the worker's own records, named per attempt and gate, carrying
  // the reference of the log written before the verdict was returned.
  const verdictsByGate = new Map()
  for (const row of rows.verdicts) {
    assert.equal(row.kind, 'gate-result')
    assert.equal(row.attempt_id, report.attemptId)
    assert.equal(row.content_type, 'application/json')
    const result = JSON.parse(storedText(h.artifacts, row))
    assert.equal(result.verdict, 'pass')
    assert.equal(result.headSha, HEAD_SHA, 'a verdict belongs to the exact head it ran against')
    assert.equal(row.artifact_id, `gate-result-${report.attemptId}-${result.id}`)
    const log = logsByGate.get(result.id)
    assert.ok(log !== undefined, `gate "${result.id}" must have stored a log`)
    assert.equal(result.artifactRef.artifactId, log.artifact_id, 'the verdict references its own log')
    assert.equal(result.artifactRef.hash, log.hash, 'by the hash the store verified, not by a re-hash')
    verdictsByGate.set(result.id, row)
  }
  assert.deepEqual([...verdictsByGate.keys()].sort(), ['lint', 'unit'])

  // The evidence is readable the way review admission reads it, and it admits
  // this attempt for this head.
  const recorded = unwrap(execution.readGateResults(h.store, report.attemptId))
  assert.equal(recorded.length, 2)
  for (const result of recorded) assert.equal(result.headSha, HEAD_SHA)
  const admitted = unwrap(execution.assertGatesSatisfied(report.attemptId, HEAD_SHA, recorded))
  assert.equal(admitted.headSha, HEAD_SHA)
  // `readGateResults` orders by `created_at, artifact_id`, and this fixture's clock
  // is frozen, so the two records tie on time and their ids decide the order. What
  // admission owes is the set of gates it admitted for this head, not an order the
  // store does not own; the policy order is asserted above, in the port's own answer.
  assert.deepEqual(admitted.results.map(result => result.id).sort(), ['lint', 'unit'])

  // The attempt's report names the verdicts it produced, so a reviewer can reach
  // them from the settlement alone.
  const written = new Set(report.artifactRefs.map(ref => ref.artifactId))
  for (const row of rows.verdicts) assert.equal(written.has(row.artifact_id), true)
})

test('a workspace with no policy is refused GATE_UNCONFIGURED before a process starts', async () => {
  const marker = join(tempDir(), 'other-policy-ran.txt')
  // The only configured policy belongs to another workspace: the attempt's own
  // workspace has none, and a policy of somebody else's is not a default.
  const h = await pipeline({ policies: [{ workspaceId: 'W-OTHER', gates: [markerGate('other', marker)] }] })
  const refused = await h.worker.runAttempt(admission())

  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.equal(refused.error.details.refusal, 'REVIEW_GATES_MISSING')
  assert.equal(refused.error.details.gateRefusal, 'GATE_UNCONFIGURED')
  assert.equal(refused.error.details.headSha, HEAD_SHA)
  assert.equal(refused.error.details.attemptId, 'attempt-op-1')
  assert.match(refused.error.message, /no passing gate set/)

  assert.equal(existsSync(marker), false, 'no gate of another workspace may run')
  assert.deepEqual(gateResultRows(h.store).all, [], 'nothing was verified, so nothing is stored as a verdict')
  assert.equal(h.requests.length, 1, 'the port was asked, and answered with a value rather than a throw')

  const attempt = attemptRow(h.store)
  assert.equal(attempt.state, 'failed', 'an unverified attempt is not left live')
  assert.notEqual(attempt.settled_at, null)

  // Positive control: the same pipeline with the workspace's own policy completes,
  // so the refusal above is about the missing policy rather than about gates.
  const configured = await pipeline({ policies: [greenPolicy()] })
  const completed = unwrap(await configured.worker.runAttempt(admission()))
  assert.equal(completed.outcome, 'completed')
  assert.equal(gateResultRows(configured.store).logs.length, 2)
})

test('a head that moves between two gates is refused GATE_HEAD_MOVED, and the first log stays', async () => {
  const firstMarker = join(tempDir(), 'first-gate-ran.txt')
  const secondMarker = join(tempDir(), 'second-gate-ran.txt')
  let reads = 0
  // The checkout agrees with the pin before the first gate and has moved by the
  // second: the reader is the only thing that may refuse, and it never names the
  // head of an answer.
  const readHead = async () => {
    reads += 1
    return reads === 1 ? HEAD_SHA : OTHER_SHA
  }
  const h = await pipeline({
    policies: [{ workspaceId: WORKSPACE, gates: [markerGate('unit', firstMarker), markerGate('lint', secondMarker)] }],
    readHead,
  })
  const refused = await h.worker.runAttempt(admission())

  assert.equal(refused.ok, false)
  assert.equal(refused.error.details.gateRefusal, 'GATE_HEAD_MOVED')
  assert.equal(refused.error.details.headSha, HEAD_SHA, 'the refusal names the head that was asked about')
  assert.match(refused.error.message, /no passing gate set/)
  assert.equal(reads, 2, 'the head was read before the first gate and refused at the second')
  assert.equal(existsSync(firstMarker), true, 'the first gate really ran against the pinned head')
  assert.equal(existsSync(secondMarker), false, 'the moved head was refused before the second gate started')

  const rows = gateResultRows(h.store)
  assert.equal(rows.verdicts.length, 0, 'a refused run carries no verdict, so none is recorded')
  assert.equal(rows.logs.length, 1, 'the log of the gate that did run stays as the evidence of why')
  const [log] = rows.logs
  assert.equal(log.attempt_id, null, 'a log names no attempt: only a verdict does')
  assert.match(storedText(h.artifacts, log), new RegExp(`head ${HEAD_SHA}`))

  assert.equal(unwrap(execution.readGateResults(h.store, refused.error.details.attemptId)).length, 0)
  const attempt = attemptRow(h.store)
  assert.equal(attempt.state, 'failed')
  assert.notEqual(attempt.settled_at, null)
})

test('a verdict about another head is not a pass, and the same records admit their own head', async () => {
  const h = await pipeline()
  const report = unwrap(await h.worker.runAttempt(admission()))
  const recorded = unwrap(execution.readGateResults(h.store, report.attemptId))
  assert.equal(recorded.length, 2)

  // Positive control: for the head they answered about, the records admit the work.
  const admitted = execution.assertGatesSatisfied(report.attemptId, HEAD_SHA, recorded)
  assert.equal(admitted.ok, true)

  // The very same records about another head prove nothing about it: the last
  // result of each gate is about the pin, so each gate counts as missing here.
  const elsewhere = execution.assertGatesSatisfied(report.attemptId, OTHER_SHA, recorded)
  assert.equal(elsewhere.ok, false)
  assert.equal(elsewhere.error.code, 'TASK_CONFLICT')
  assert.equal(elsewhere.error.details.refusal, 'REVIEW_GATES_MISSING')
  assert.deepEqual(
    elsewhere.error.details.blocks.map(block => [block.id, block.reason]).sort(),
    [['lint', 'head-moved'], ['unit', 'head-moved']],
  )
})

test('the sink restates one artifact for one log and refuses to be miswired', async () => {
  const h = await pipeline()
  const sink = gateRunner.createArtifactGateSink(h.artifacts)
  const log = 'gate unit\nhead ' + HEAD_SHA + '\nverdict pass\n'
  const input = {
    workspaceId: WORKSPACE,
    gateId: 'unit',
    headSha: HEAD_SHA,
    verdict: 'pass',
    log,
    sha256: gateRunner.sha256OfLog(log),
    startedAt: 1_000,
    settledAt: 1_000,
  }

  const first = await sink.store(input)
  const second = await sink.store(input)
  assert.deepEqual(second, first, 'the same bytes are the same evidence, not a second artifact')
  assert.equal(first.artifactId, gateRunner.gateLogArtifactId(input.sha256))
  assert.equal(
    h.store.transaction(tx => tx.get('SELECT COUNT(*) AS n FROM artifacts WHERE artifact_id = ?', first.artifactId)).n,
    1,
  )
  assert.equal(new TextDecoder().decode(h.artifacts.get(first).bytes), log, 'the stored bytes are the log itself')

  // A miswired composition fails where it is wired, and a digest that is not one
  // is refused before it can become an artifact identity.
  for (const wire of [undefined, null, {}, { put: 'not-a-function' }]) {
    assert.throws(
      () => gateRunner.createArtifactGateSink(wire),
      error => gateRunner.isGateError(error) && error.code === 'invalid-spec',
      `a sink over ${JSON.stringify(wire)} must be refused where it is wired`,
    )
  }
  assert.throws(
    () => gateRunner.gateLogArtifactId('not-a-digest'),
    error => gateRunner.isGateError(error) && error.code === 'invalid-spec',
  )
  assert.equal(gateRunner.GATE_LOG_ARTIFACT_KIND, 'gate-result')
})
