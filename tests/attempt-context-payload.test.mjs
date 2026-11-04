/**
 * The frozen context reaches the model, and a resume shows it the same context
 * (architecture §21.1, §21.7, §35, §39; S5-13).
 *
 * §21.7 calls the context snapshot the audit record of what the model was shown.
 * Two things make that true, and this suite pins both on the worker's real path:
 *
 * - **What is frozen is what is shown, and what is shown is logged.** The prompt
 *   handed to `runtime.run` carries the rendering of the stored snapshot — the
 *   selected items and nothing that was dropped — and the attempt's `worker-report`
 *   records the SHA-256 of that exact prompt next to the snapshot's reference.
 * - **A resume reads the artifact, never the fabric.** An attempt whose session
 *   never started is resumed from the bytes stored under its snapshot identity:
 *   the context port is not called, so a provider that answers differently today,
 *   a fabric that evicted the attempt's pin, or a process that is new cannot change
 *   what the model is shown. A snapshot that is missing, tampered with, or
 *   unreadable is a refusal before any session — never a fall-back.
 *
 * The rendering is bounded: a mandatory body too large to show is refused, not
 * shortened.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

// The controller bundle reads `DSH_HOME` when it mounts, so the scratch home is
// established before it is imported — never the live profile.
scratchDshHome('attempt-context-payload')
assertScratchHome()

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const { adapterTesting, contracts, core, evidence, execution, lease, storage } = await import(
  pathToFileURL(join(repoRoot, 'tests', 'lib', 'fixtures.mjs')).href
)

const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-context-payload-'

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
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** The body a selected, mandatory item carries in the first answer of the fabric. */
const SENTINEL = 'SENTINEL-frozen-7f3a91'
/** The body the same provider answers with later; it must never reach a resumed session. */
const LATER = 'SENTINEL-later-c40d22'
/** A data body that is selected too. */
const DATA_SENTINEL = 'SENTINEL-data-5be810'
/** The uri of a candidate the fabric dropped; nothing of it may reach a prompt. */
const DROPPED = 'memory:SENTINEL-dropped-91ac07'

/** Operation identity of one call; `expectedRevision` is the task revision the real port records. */
function meta(overrides = {}) {
  return core.defineOperationMeta({
    operationId: 'op-1',
    correlationId: 'corr-1',
    controllerEpoch: 3,
    expectedRevision: 1,
    ...overrides,
  })
}

/** SHA-256 of a text's UTF-8 bytes, as lowercase hex. */
function sha256(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

/** Open a controller database carrying every schema the worker writes through. */
async function openWorkerDatabase(clock, path) {
  return storage.openStore({
    path,
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...execution.CLAIM_SAGA_MIGRATIONS,
      execution.createAttemptWorktreeMigration(7),
    ],
    clock: { now: () => clock.now() },
  })
}

/** A task graph holding one ready task. */
function fakeGraph() {
  const tasks = new Map([
    ['T-1', { id: 'T-1', workspaceId: 'W-1', title: 'T-1', description: '', state: 'ready', revision: 1, dependsOn: [] }],
  ])
  return {
    capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
    get: async id => Object.freeze({ ...tasks.get(id) }),
    ready: async () => [],
    blocked: async () => [],
    claim: async command => {
      const task = tasks.get(command.id)
      task.assignee = command.claimant
      return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
    },
    transition: async command => {
      const task = tasks.get(command.id)
      task.state = command.to
      task.revision += 1
      return Object.freeze({ ...task })
    },
    dependencies: async () => [],
    mutatePlan: async () => ({ mode: 'atomic', created: {} }),
    doctor: async () => [],
  }
}

/** A worktree port whose registrations outlive the worker objects that asked for them. */
function fakeWorktrees(root) {
  const registrations = new Map()
  return {
    registrations,
    port: {
      prepare: async (request, callMeta) => {
        const registration = Object.freeze({
          attemptId: request.attemptId,
          workspaceId: request.workspaceId,
          taskId: request.taskId,
          path: join(root, 'worktrees', request.attemptId),
          branch: `mywork/${request.taskId}-${request.attemptId}`,
          baseSha: request.baseSha,
        })
        registrations.set(request.attemptId, registration)
        return core.ok(registration, callMeta)
      },
      resolve: async (attemptId, callMeta) => {
        const registration = registrations.get(attemptId)
        if (registration === undefined) {
          return core.fail(
            new core.MyWorkError('TASK_CONFLICT', `no worktree for "${attemptId}"`, {
              details: { refusal: 'WORKTREE_MISSING', attemptId },
            }),
            callMeta,
          )
        }
        return core.ok(registration, callMeta)
      },
      cleanup: async (attemptId, callMeta) => core.ok(Object.freeze({ outcome: 'kept-orphan' }), callMeta),
      list: async (workspaceId, callMeta) => core.ok(Object.freeze([...registrations.values()]), callMeta),
    },
  }
}

/** One selected snapshot item. */
function snapshotItem(overrides) {
  return {
    source: 'canon',
    level: 'L1',
    mandatory: false,
    rank: 0,
    tokens: 10,
    downgraded: false,
    provenance: [],
    ...overrides,
  }
}

/**
 * A snapshot holding a mandatory instruction, a selected data body, a body-less
 * reference, and one dropped candidate.
 * @param request - the attempt the snapshot is frozen for.
 * @param body - the mandatory item's body.
 */
function snapshotFor(request, body) {
  return {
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
    items: [
      snapshotItem({
        uri: 'task:T-1:contract',
        kind: 'task-contract',
        placement: 'instruction',
        mandatory: true,
        contentHash: 'h-contract',
        content: { mediaType: 'text/markdown', text: body },
      }),
      snapshotItem({
        uri: 'memory:note-1',
        kind: 'memory',
        placement: 'data',
        rank: 1,
        content: { mediaType: 'text/plain', text: DATA_SENTINEL },
      }),
      snapshotItem({ uri: 'skill:alpha', kind: 'skill', level: 'L0', placement: 'data', rank: 2, contentHash: 'h-alpha' }),
    ],
    contentHashes: { 'task:T-1:contract': 'h-contract', 'skill:alpha': 'h-alpha' },
    tokenEstimates: { mandatory: 10, workspaceCanon: 0, memory: 10, dependencies: 0, general: 10, total: 30, workingReserve: 0, safetyReserve: 0 },
    dropped: [{ uri: DROPPED, source: 'memory', kind: 'memory', reason: 'budget', estimatedTokens: 999 }],
    provenance: [],
    fingerprint: `fp-${request.attemptId}`,
  }
}

/** A context port whose answer the test changes, counting every call. */
function fakeContext() {
  const state = { body: SENTINEL, calls: 0 }
  return {
    state,
    port: {
      materialize: async (request, callMeta) => {
        state.calls += 1
        return core.ok(Object.freeze(snapshotFor(request, state.body)), callMeta)
      },
    },
  }
}

/**
 * An attempt runtime capturing every prompt it is handed. Sessions live in a map
 * the caller owns, so two runtime objects over one map are one session owner seen
 * from two processes. `hang` keeps a run open forever: the process that started
 * it is treated as dead before the session registered.
 */
function fakeRuntime(sessions, options = {}) {
  const prompts = []
  const resumes = []
  return {
    prompts,
    resumes,
    port: {
      run: async (request, callMeta) => {
        prompts.push(request.prompt)
        if (options.hang === true) return new Promise(() => {})
        const sessionId = `session-${sessions.size + 1}`
        sessions.set(request.runId, sessionId)
        return core.ok(
          Object.freeze({ runId: request.runId, attemptId: request.attemptId, outcome: 'completed', sessionId, artifactRefs: [] }),
          callMeta,
        )
      },
      resume: async (request, callMeta) => {
        resumes.push(request)
        return core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            outcome: 'completed',
            sessionId: request.sessionId,
            artifactRefs: [],
          }),
          callMeta,
        )
      },
      status: async (runId, callMeta) => {
        const sessionId = sessions.get(runId)
        return core.ok(
          Object.freeze({ runId, running: sessionId !== undefined, ...(sessionId === undefined ? {} : { sessionId }) }),
          callMeta,
        )
      },
    },
  }
}

/** A worker over one database; every port but the store is the caller's. */
function workerOver(store, clock, ports) {
  const artifacts = ports.artifacts ?? evidence.createArtifactStore(store, { now: () => clock.now() })
  const saga = execution.createClaimSaga({ store, graph: ports.graph, clock })
  return {
    artifacts,
    saga,
    worker: execution.createWorker({
      store,
      saga,
      worktrees: ports.worktrees.port,
      context: ports.context.port,
      runtime: ports.runtime.port,
      evidence: artifacts,
      clock,
    }),
  }
}

/** One database, one task, and the ports a first process runs with. */
async function fixture(options = {}) {
  const root = tempDir()
  const path = join(root, 'controller.sqlite')
  const clock = new adapterTesting.FakeClock(1_000)
  const store = await openWorkerDatabase(clock, path)
  const sessions = new Map()
  const ports = {
    graph: fakeGraph(),
    worktrees: fakeWorktrees(root),
    context: options.context ?? fakeContext(),
    runtime: fakeRuntime(sessions, options.runtime),
  }
  return { root, path, clock, store, sessions, ports, ...workerOver(store, clock, ports) }
}

/** An admission for the fixture task. */
function admission(overrides = {}) {
  return {
    taskId: 'T-1',
    workspaceId: 'W-1',
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 5_000,
    baseSha: 'a'.repeat(40),
    scope: { agentPreset: 'worker' },
    frozen: { config: 2, role: 4, 'agent-blueprint': 17 },
    instructions: 'Do the work of T-1.',
    meta: meta(),
    ...overrides,
  }
}

/** The resume request of the fixture attempt, with the attempt prompt a recovery derives. */
function resumeRequest(attemptId, registration) {
  return {
    attemptId,
    scope: admission().scope,
    frozen: admission().frozen,
    prompt: execution.buildAttemptPrompt(
      { taskId: 'T-1', attemptId, instructions: admission().instructions },
      registration,
    ),
    meta: meta({ operationId: 'op-recover', correlationId: 'corr-recover' }),
  }
}

/** Unwrap a successful result. */
function unwrap(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** Wait until a predicate holds, without sleeping on a fixed delay. */
async function waitFor(predicate, what, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

/** The JSON body of one stored artifact, read by its identity. */
function storedBody(artifacts, artifactId) {
  const artifact = artifacts.find(artifactId)
  assert.ok(artifact !== undefined, `artifact "${artifactId}" must be stored`)
  return JSON.parse(new TextDecoder().decode(artifact.bytes))
}

/** The state of one attempt row. */
function attemptState(store, attemptId) {
  return store.transaction(tx => tx.get('SELECT state FROM attempt WHERE attempt_id = ?', attemptId)).state
}

/**
 * Start an attempt whose process dies after the snapshot is stored and before
 * its session registers: the run hangs inside `runtime.run`, so the attempt is
 * live, its snapshot is on record, and no session exists.
 */
async function startAndDie(f, overrides = {}) {
  // The returned promise is abandoned: the process that awaited it is gone.
  void f.worker.runAttempt(admission(overrides))
  await waitFor(() => f.ports.runtime.prompts.length === 1, 'the first process to reach runtime.run')
  const attemptId = 'attempt-op-1'
  assert.equal(f.ports.context.state.calls, 1)
  assert.equal(f.sessions.size, 0, 'the dead process registered no session')
  return { attemptId, registration: f.ports.worktrees.registrations.get(attemptId), prompt: f.ports.runtime.prompts[0] }
}

// ---------------------------------------------------------------------------
// The frozen context reaches the model, and what it reached is logged
// ---------------------------------------------------------------------------

test('the session prompt carries the selected context of the snapshot and nothing that was dropped', async () => {
  const f = await fixture()
  try {
    const report = unwrap(await f.worker.runAttempt(admission()))
    assert.equal(f.ports.runtime.prompts.length, 1)
    const prompt = f.ports.runtime.prompts[0]

    assert.ok(prompt.includes(SENTINEL), 'the mandatory body reaches the model')
    assert.ok(prompt.includes(DATA_SENTINEL), 'a selected data body reaches the model')
    assert.ok(prompt.includes('skill:alpha'), 'a body-less item is named by its uri')
    assert.equal(prompt.includes('SENTINEL-dropped'), false, 'a dropped candidate never reaches the model')
    // The attempt prompt comes first, unchanged, and the context follows it.
    const attemptPrompt = execution.buildAttemptPrompt(
      { taskId: 'T-1', attemptId: report.attemptId, instructions: admission().instructions },
      report.worktree,
    )
    assert.ok(prompt.startsWith(`${attemptPrompt}\n\n${execution.CONTEXT_PAYLOAD_HEADER}`))
    assert.ok(prompt.indexOf(SENTINEL) < prompt.indexOf(DATA_SENTINEL), 'instruction sections precede data sections')
  } finally {
    f.store.close()
  }
})

test('the worker report records the hash of the exact prompt and the snapshot it was rendered from', async () => {
  const f = await fixture()
  try {
    const report = unwrap(await f.worker.runAttempt(admission()))
    const prompt = f.ports.runtime.prompts[0]
    const body = storedBody(f.artifacts, execution.workerReportArtifactId(report.attemptId))
    const snapshotArtifact = f.artifacts.find(execution.contextSnapshotArtifactId(report.attemptId))
    const stored = JSON.parse(new TextDecoder().decode(snapshotArtifact.bytes))
    const rendered = execution.renderContextSnapshot(stored)

    assert.equal(body.contextPayload.promptSha256, sha256(prompt), 'model-visible prompt <=> logged hash')
    assert.equal(body.contextPayload.promptBytes, Buffer.byteLength(prompt, 'utf8'))
    assert.equal(body.contextPayload.contextSha256, sha256(rendered.text))
    assert.equal(body.contextPayload.contextBytes, rendered.bytes)
    assert.deepEqual(body.contextPayload.snapshot, snapshotArtifact.ref)
    assert.deepEqual(report.artifactRefs[0], snapshotArtifact.ref)
    // The context block is the rendering of the stored bytes, joined in one place.
    const attemptPrompt = execution.buildAttemptPrompt(
      { taskId: 'T-1', attemptId: report.attemptId, instructions: admission().instructions },
      report.worktree,
    )
    assert.equal(prompt, execution.composeAttemptPrompt(attemptPrompt, rendered))
  } finally {
    f.store.close()
  }
})

test('the rendering is deterministic, and an empty snapshot leaves the attempt prompt as it was', () => {
  const request = { attemptId: 'attempt-x', taskId: 'T-1', workspaceId: 'W-1' }
  const first = execution.renderContextSnapshot(snapshotFor(request, SENTINEL))
  const second = execution.renderContextSnapshot(JSON.parse(JSON.stringify(snapshotFor(request, SENTINEL))))
  assert.deepEqual(first, second)
  assert.equal(first.sha256, sha256(first.text))
  const empty = execution.renderContextSnapshot({ ...snapshotFor(request, SENTINEL), items: [] })
  assert.equal(empty.text, '')
  assert.equal(execution.composeAttemptPrompt('the attempt prompt', empty), 'the attempt prompt')
})

test('a mandatory body too large to show is refused before any session, never shortened', async () => {
  const f = await fixture()
  f.ports.context.state.body = `${SENTINEL}\n${'x'.repeat(execution.CONTEXT_PAYLOAD_MAX_BYTES)}`
  try {
    const refused = await f.worker.runAttempt(admission())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTEXT_BUDGET_EXCEEDED')
    assert.equal(refused.error.details.reason, 'context-payload-too-large')
    assert.deepEqual(refused.error.details.mandatory, ['task:T-1:contract'])
    assert.ok(refused.error.details.bytes > execution.CONTEXT_PAYLOAD_MAX_BYTES)
    assert.equal(f.ports.runtime.prompts.length, 0, 'no session was started')
    assert.equal(attemptState(f.store, 'attempt-op-1'), 'failed')
    // The snapshot is still the attempt's evidence; no prompt was handed, so none is recorded.
    const body = storedBody(f.artifacts, execution.workerReportArtifactId('attempt-op-1'))
    assert.equal(body.contextPayload, undefined)
    assert.deepEqual(body.artifactRefs.map(ref => ref.artifactId), [execution.contextSnapshotArtifactId('attempt-op-1')])
  } finally {
    f.store.close()
  }
})

// ---------------------------------------------------------------------------
// A resume reads the artifact, never the fabric
// ---------------------------------------------------------------------------

test('a resumed attempt whose session never started is shown its original context, not the fabric’s answer today', async () => {
  const f = await fixture({ runtime: { hang: true } })
  try {
    const dead = await startAndDie(f)
    assert.ok(dead.prompt.includes(SENTINEL))
    // The provider moves on before the restart.
    f.ports.context.state.body = LATER

    const runtimeB = fakeRuntime(f.sessions)
    const b = workerOver(f.store, f.clock, { ...f.ports, runtime: runtimeB, artifacts: f.artifacts })
    const report = unwrap(await b.worker.resumeAttempt(resumeRequest(dead.attemptId, dead.registration)))

    assert.equal(f.ports.context.state.calls, 1, 'the resume did not ask the fabric again')
    assert.equal(runtimeB.prompts.length, 1)
    const prompt = runtimeB.prompts[0]
    assert.ok(prompt.includes(SENTINEL), 'the original frozen body reaches the resumed session')
    assert.equal(prompt.includes(LATER), false, 'the fabric’s later answer never reaches it')
    assert.equal(prompt, dead.prompt, 'the resumed session is handed the text the first process handed')
    assert.equal(report.attemptState, 'completed')
    const body = storedBody(f.artifacts, execution.workerReportArtifactId(dead.attemptId))
    assert.equal(body.contextPayload.promptSha256, sha256(prompt))
  } finally {
    f.store.close()
  }
})

test('a resume whose run status cannot be read leaves the attempt live, unsettled and unreported', async () => {
  const f = await fixture({ runtime: { hang: true } })
  try {
    const dead = await startAndDie(f)
    const runtimeB = fakeRuntime(f.sessions)
    runtimeB.port.status = async (runId, callMeta) =>
      core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'the roster could not be read'), callMeta)
    const b = workerOver(f.store, f.clock, { ...f.ports, runtime: runtimeB, artifacts: f.artifacts })
    const refused = await b.worker.resumeAttempt(resumeRequest(dead.attemptId, dead.registration))

    assert.equal(refused.ok, false)
    assert.equal(refused.error.details.reason, execution.ATTEMPT_END_UNKNOWN,
      'an owner that could not answer has not said the run is gone')
    assert.notEqual(attemptState(f.store, dead.attemptId), 'failed')
    assert.equal(f.store.transaction(tx => tx.get('SELECT settled_at FROM attempt WHERE attempt_id = ?', dead.attemptId)).settled_at, null)
    assert.equal(runtimeB.prompts.length + runtimeB.resumes.length, 0, 'nothing was started or adopted')
    assert.throws(() => storedBody(f.artifacts, execution.workerReportArtifactId(dead.attemptId)))
  } finally {
    f.store.close()
  }
})

test('the resume holds after seventy other materializations evicted the fabric’s pin', async () => {
  // The deployment's own port: it pins one decision per attempt, for at most
  // CONTEXT_DECISION_PIN_LIMIT attempts, and an evicted attempt re-reads its
  // providers — which now answer differently.
  const answer = { text: SENTINEL }
  const provider = {
    provider: 'canon',
    port: {
      capabilities: async () => ({ levels: ['L0', 'L1', 'L2'], onDemandMaterialization: false, classes: [], scopeKinds: ['workspace'] }),
      discover: async () => [{
        uri: 'task:T-1:contract',
        source: 'canon',
        kind: 'task-contract',
        level: 'L1',
        estimatedTokens: 120,
        revision: 'r1',
        contentHash: 'h1',
        scopes: [{ kind: 'workspace', id: 'W-1' }],
        provenance: [{ source: 'canon', uri: 'task:T-1:contract' }],
        content: { mediaType: 'text/plain', text: answer.text },
      }],
      materialize: async () => {
        throw new Error('no on-demand body')
      },
    },
  }
  const resolved = core.resolveWorkspaceConfig(
    {
      workspaceId: 'W-1',
      mode: 'inherit',
      layers: [{ layer: 'workflow', revision: 4_242_001, values: { workflowId: 'wf-1' } }],
      revisions: core.createConfigRevisionRegistry(),
    },
    meta(),
  )
  assert.equal(resolved.ok, true)
  let calls = 0
  const real = controller.createAttemptContextPort({
    route: { route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, role: 'preferred', contextWindow: 128_000, evaluations: [] },
    clock: new adapterTesting.FakeClock(1_000),
    providers: [provider],
    workspaceConfig: resolved.value,
  })
  const context = {
    state: {},
    port: {
      materialize: async (request, callMeta, options) => {
        calls += 1
        return real.materialize(request, callMeta, options)
      },
    },
  }
  const f = await fixture({ context, runtime: { hang: true } })
  try {
    void f.worker.runAttempt(admission())
    await waitFor(() => f.ports.runtime.prompts.length === 1, 'the first process to reach runtime.run')
    const original = f.ports.runtime.prompts[0]
    assert.ok(original.includes(SENTINEL), 'the first prompt carries the provider’s first answer')

    answer.text = LATER
    for (let index = 0; index < 70; index += 1) {
      const other = await real.materialize(
        { attemptId: `attempt-other-${index}`, taskId: 'T-1', workspaceId: 'W-1', worktreePath: join(tmpdir(), 'unused-worktree'), frozen: admission().frozen },
        meta({ operationId: `op-other-${index}` }),
      )
      assert.equal(other.ok, true)
    }
    assert.ok(70 > controller.CONTEXT_DECISION_PIN_LIMIT, 'the attempt’s pin is evicted')
    // Proof the eviction matters: asked now, the fabric answers with the later body.
    const today = await real.materialize(
      { attemptId: 'attempt-op-1', taskId: 'T-1', workspaceId: 'W-1', worktreePath: join(tmpdir(), 'unused-worktree'), frozen: admission().frozen },
      meta(),
    )
    assert.equal(today.ok, true)
    assert.ok(JSON.stringify(today.value).includes(LATER))

    const runtimeB = fakeRuntime(f.sessions)
    const b = workerOver(f.store, f.clock, { ...f.ports, runtime: runtimeB, artifacts: f.artifacts })
    const registration = f.ports.worktrees.registrations.get('attempt-op-1')
    unwrap(await b.worker.resumeAttempt(resumeRequest('attempt-op-1', registration)))

    assert.equal(calls, 1, 'the resume did not ask the fabric again')
    assert.equal(runtimeB.prompts[0], original)
    assert.equal(runtimeB.prompts[0].includes(LATER), false)
  } finally {
    f.store.close()
  }
})

test('the resume holds across a cold restart that reopens the store', async () => {
  const f = await fixture({ runtime: { hang: true } })
  const dead = await startAndDie(f)
  f.store.close()

  // A new process: the database file is all that is carried over, and its
  // context port would answer differently if it were asked.
  const clock = new adapterTesting.FakeClock(5_000)
  const store = await openWorkerDatabase(clock, f.path)
  try {
    const context = fakeContext()
    context.state.body = LATER
    const sessions = new Map()
    const runtime = fakeRuntime(sessions)
    const b = workerOver(store, clock, { graph: fakeGraph(), worktrees: f.ports.worktrees, context, runtime })
    const report = unwrap(await b.worker.resumeAttempt(resumeRequest(dead.attemptId, dead.registration)))

    assert.equal(context.state.calls, 0, 'the new process never asked its fabric')
    assert.equal(runtime.prompts.length, 1)
    assert.ok(runtime.prompts[0].includes(SENTINEL))
    assert.equal(runtime.prompts[0].includes(LATER), false)
    assert.equal(runtime.prompts[0], dead.prompt)
    assert.equal(report.attemptState, 'completed')
  } finally {
    store.close()
  }
})

test('an adopted live session is not prompted again, and its report names the context alone', async () => {
  const f = await fixture({ runtime: { hang: true } })
  try {
    const dead = await startAndDie(f)
    f.sessions.set(contracts.attemptRunId(dead.attemptId), 'session-before-restart')
    const runtimeB = fakeRuntime(f.sessions)
    const b = workerOver(f.store, f.clock, { ...f.ports, runtime: runtimeB, artifacts: f.artifacts })
    unwrap(await b.worker.resumeAttempt(resumeRequest(dead.attemptId, dead.registration)))

    assert.equal(runtimeB.prompts.length, 0)
    assert.equal(runtimeB.resumes.length, 1)
    assert.equal(f.ports.context.state.calls, 1)
    const body = storedBody(f.artifacts, execution.workerReportArtifactId(dead.attemptId))
    const rendered = execution.renderContextSnapshot(
      storedBody(f.artifacts, execution.contextSnapshotArtifactId(dead.attemptId)),
    )
    assert.equal(body.contextPayload.contextSha256, rendered.sha256)
    assert.equal(body.contextPayload.promptSha256, undefined, 'this process handed no prompt')
  } finally {
    f.store.close()
  }
})

// ---------------------------------------------------------------------------
// A snapshot that cannot be trusted is a refusal, never a fall-back
// ---------------------------------------------------------------------------

/** Resume an attempt whose stored snapshot was replaced by `corrupt`, and return the refusal. */
async function resumeAfter(corrupt) {
  const f = await fixture({ runtime: { hang: true } })
  try {
    const dead = await startAndDie(f)
    const runtimeB = fakeRuntime(f.sessions)
    const artifacts = corrupt(f, dead.attemptId) ?? f.artifacts
    const b = workerOver(f.store, f.clock, { ...f.ports, runtime: runtimeB, artifacts })
    const refused = await b.worker.resumeAttempt(resumeRequest(dead.attemptId, dead.registration))
    assert.equal(refused.ok, false)
    assert.equal(runtimeB.prompts.length, 0, 'no session was started')
    assert.equal(runtimeB.resumes.length, 0, 'no session was adopted')
    assert.equal(f.ports.context.state.calls, 1, 'the fabric was not asked for a replacement')
    assert.equal(attemptState(f.store, dead.attemptId), 'failed')
    return refused.error
  } finally {
    f.store.close()
  }
}

test('a resume whose snapshot is missing is refused', async () => {
  const error = await resumeAfter(f => {
    // A store that holds no snapshot under the attempt's identity.
    return { put: request => f.artifacts.put(request), get: ref => f.artifacts.get(ref), find: () => undefined }
  })
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.equal(error.details.reason, 'context-snapshot-missing')
})

test('a resume whose stored snapshot bytes were changed under their hash is refused', async () => {
  const error = await resumeAfter((f, attemptId) => {
    f.store.transaction(tx => {
      tx.exec('DROP TRIGGER artifacts_no_update')
      tx.run(
        'UPDATE artifacts SET bytes = ? WHERE artifact_id = ?',
        new TextEncoder().encode(JSON.stringify(snapshotFor({ attemptId, taskId: 'T-1', workspaceId: 'W-1' }, LATER))),
        execution.contextSnapshotArtifactId(attemptId),
      )
    })
    return undefined
  })
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.equal(error.details.reason, 'context-snapshot-tampered')
})

test('a store that answers with bytes its hash does not cover is refused by the worker itself', async () => {
  const error = await resumeAfter(f => ({
    put: request => f.artifacts.put(request),
    get: ref => f.artifacts.get(ref),
    find: artifactId => {
      const real = f.artifacts.find(artifactId)
      return { ...real, bytes: new TextEncoder().encode(new TextDecoder().decode(real.bytes).replace(SENTINEL, LATER)) }
    },
  }))
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.equal(error.details.reason, 'context-snapshot-tampered')
})

test('a resume whose stored snapshot is not JSON is refused', async () => {
  const error = await resumeAfter(f => ({
    put: request => f.artifacts.put(request),
    get: ref => f.artifacts.get(ref),
    find: artifactId => {
      const real = f.artifacts.find(artifactId)
      const bytes = new TextEncoder().encode('{"items": [')
      return { ...real, ref: { ...real.ref, hash: createHash('sha256').update(bytes).digest('hex') }, bytes }
    },
  }))
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.equal(error.details.reason, 'context-snapshot-unreadable')
})

/**
 * An artifact store whose `find` answers the real snapshot rewritten by `change`:
 * its body through `change.body`, its description through `change.metadata`. The
 * hash is recomputed, so only the identity checks can refuse it.
 */
function rewrittenSnapshot(f, change) {
  return {
    put: request => f.artifacts.put(request),
    get: ref => f.artifacts.get(ref),
    find: artifactId => {
      const real = f.artifacts.find(artifactId)
      const body = JSON.parse(new TextDecoder().decode(real.bytes))
      const bytes = new TextEncoder().encode(JSON.stringify(change.body === undefined ? body : change.body(body)))
      return {
        ref: { ...real.ref, hash: createHash('sha256').update(bytes).digest('hex') },
        metadata: { ...real.metadata, ...(change.metadata ?? {}) },
        bytes,
      }
    },
  }
}

test('a stored snapshot of another attempt, workspace or task is refused before any session', async () => {
  const cases = [
    ['kind', { metadata: { kind: 'worker-report' } }],
    ['attemptId', { metadata: { attemptId: 'attempt-other' } }],
    ['workspaceId', { metadata: { workspaceId: 'W-2' } }],
    ['taskId', { metadata: { taskId: 'T-2' } }],
    ['attemptId', { body: body => ({ ...body, attemptId: 'attempt-other' }) }],
    ['workspaceId', { body: body => ({ ...body, workspaceId: 'W-2' }) }],
    ['taskId', { body: body => ({ ...body, taskId: 'T-2' }) }],
  ]
  for (const [field, change] of cases) {
    const error = await resumeAfter(f => rewrittenSnapshot(f, change))
    assert.equal(error.code, 'CONTRACT_MISMATCH', field)
    assert.equal(error.details.reason, 'context-snapshot-mismatch', field)
    assert.equal(error.details.field, field)
  }
})

test('a first run whose fabric answers another workspace’s or task’s snapshot stores nothing and starts no session', async () => {
  for (const [field, foreign] of [['workspaceId', { workspaceId: 'W-2' }], ['taskId', { taskId: 'T-2' }]]) {
    const state = { calls: 0 }
    const context = {
      state,
      port: {
        materialize: async (request, callMeta) => {
          state.calls += 1
          return core.ok(Object.freeze({ ...snapshotFor(request, SENTINEL), ...foreign }), callMeta)
        },
      },
    }
    const f = await fixture({ context })
    try {
      const refused = await f.worker.runAttempt(admission())
      assert.equal(refused.ok, false)
      assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
      assert.equal(refused.error.details.reason, 'context-snapshot-mismatch')
      assert.equal(refused.error.details.field, field)
      assert.equal(f.ports.runtime.prompts.length, 0, 'no session was started')
      assert.equal(f.artifacts.find(execution.contextSnapshotArtifactId('attempt-op-1')), undefined, 'nothing was stored')
      assert.equal(attemptState(f.store, 'attempt-op-1'), 'failed')
    } finally {
      f.store.close()
    }
  }
})

test('a store that cannot answer during a resume is an outage, not tampered evidence', async () => {
  // A real store of this build, closed: its read raises the storage layer's own error.
  const clock = new adapterTesting.FakeClock(1_000)
  const closed = await openWorkerDatabase(clock, join(tempDir(), 'closed.sqlite'))
  const closedArtifacts = evidence.createArtifactStore(closed, { now: () => clock.now() })
  closed.close()
  const error = await resumeAfter(f => ({
    put: request => f.artifacts.put(request),
    get: ref => f.artifacts.get(ref),
    find: artifactId => closedArtifacts.find(artifactId),
  }))
  assert.equal(error.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(error.details.reason, 'context-snapshot-store-unavailable')
  assert.match(error.message, /StorageError/)
})

test('the byte bound counts UTF-8 bytes, not characters, and admits exactly its limit', async () => {
  const limit = execution.CONTEXT_PAYLOAD_MAX_BYTES
  const request = { attemptId: 'attempt-op-1', taskId: 'T-1', workspaceId: 'W-1' }
  // The rendering grows by exactly the UTF-8 length of the mandatory body.
  const overhead = execution.renderContextSnapshot(snapshotFor(request, 'a')).bytes - 1
  const room = limit - overhead
  const exact = `${'€'.repeat(Math.floor(room / 3))}${'a'.repeat(room % 3)}`
  const atLimit = execution.renderContextSnapshot(snapshotFor(request, exact))
  assert.equal(atLimit.bytes, limit, 'the exact boundary is admitted')
  assert.ok(atLimit.text.length < limit)
  assert.throws(
    () => execution.renderContextSnapshot(snapshotFor(request, `${exact}a`)),
    error => error.code === 'CONTEXT_BUDGET_EXCEEDED' && error.details.bytes === limit + 1,
  )

  // On the worker's path: fewer characters than the bound, more bytes.
  const f = await fixture()
  f.ports.context.state.body = '€'.repeat(Math.ceil(limit / 2))
  try {
    assert.ok(f.ports.context.state.body.length < limit)
    const refused = await f.worker.runAttempt(admission())
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'CONTEXT_BUDGET_EXCEEDED')
    assert.equal(refused.error.details.reason, 'context-payload-too-large')
    assert.equal(f.ports.runtime.prompts.length, 0, 'no session was started')
  } finally {
    f.store.close()
  }
})

test('a continuation through the production launch adopts the frozen snapshot instead of asking the fabric', async () => {
  const f = await fixture({ runtime: { hang: true } })
  try {
    // The launch claims under the attempt's own agent, so the first process did too.
    const dead = await startAndDie(f, { claimant: 'Neo-1' })
    // The provider moves on; asking it again would freeze another context.
    f.ports.context.state.body = LATER
    // The binding the §9 saga records in a deployment; the launch refuses an attempt without one.
    f.store.transaction(tx => execution.insertAttemptWorktree(tx, {
      attemptId: dead.attemptId,
      path: dead.registration.path,
      branch: dead.registration.branch,
      baseSha: dead.registration.baseSha,
      createdAt: f.clock.now(),
    }))
    const runtimeB = fakeRuntime(f.sessions)
    const b = workerOver(f.store, f.clock, { ...f.ports, runtime: runtimeB, artifacts: f.artifacts })
    const launch = controller.createAttemptLaunch({
      worker: () => b.worker,
      store: () => f.store,
      graph: f.ports.graph,
      agents: async () => [{
        identity: { id: 'Neo-1' },
        role: { id: 'worker', contractRevision: 4, strategyRevision: 4 },
        blueprint: { id: 'BP-1', revision: 17, preset: 'worker', roleId: 'worker' },
      }],
      admitting: () => true,
      bindings: () => undefined,
      leaseMs: 5_000,
      clock: f.clock,
    })
    const record = await launch.resume({ attemptId: dead.attemptId })

    assert.equal(record.outcome, 'launched', `${record.code}: ${record.reason}`)
    assert.equal(attemptState(f.store, dead.attemptId), 'completed')
    assert.equal(f.ports.context.state.calls, 1, 'the fabric was not asked again')
    assert.equal(runtimeB.prompts.length, 1)
    assert.ok(runtimeB.prompts[0].includes(SENTINEL), 'the frozen body reaches the session')
    assert.equal(runtimeB.prompts[0].includes(LATER), false, 'the fabric’s later answer never does')
    const body = storedBody(f.artifacts, execution.workerReportArtifactId(dead.attemptId))
    assert.deepEqual(body.contextPayload.snapshot, f.artifacts.find(execution.contextSnapshotArtifactId(dead.attemptId)).ref)
  } finally {
    f.store.close()
  }
})
