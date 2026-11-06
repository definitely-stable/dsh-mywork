/**
 * The production attempt-run port: one attempt, one run, no model call
 * (architecture §21, §22, §36, §39; step 6, slot W-RUN).
 *
 * What is under test is the mapping — not the worker pipeline (that is
 * `tests/worker-flow.test.mjs`) and not the platform runtime (that is
 * `packages/controller/src/dsh-session.ts`). The port is the seam between the two,
 * so the facts pinned here are the ones the worker's settlement depends on:
 *
 * - the run identifier is the request's own — `attemptRunId(attemptId)` — and the
 *   port never mints one, because §36 rejects a duplicate run and §39 makes the
 *   identifier the only handle a restarted process has;
 * - an outcome is produced only once the owner says the session is no longer
 *   running, or the caller's signal aborted: a turn that never ends stays pending,
 *   and no timer is allowed to turn that into a `completed`;
 * - a refusal from the runtime is `failed`/`cancelled` with the reason carried,
 *   never a thrown error and never a rejected promise.
 *
 * The runtime is a fake recording every call: a real one would be a model call,
 * and the step's acceptance forbids one. The clock is the SDK's deterministic
 * `FakeClock` behind a recorder, so "the port waits instead of spinning" and "the
 * cadence reaches the injected clock" are observable facts rather than timing luck.
 *
 * The tests read the built controller exactly as a consumer does, so a bundle that
 * forgot to publish the module fails here instead of passing on sources.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, contracts, evidence, meta, repoRoot, storage } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('attempt-run port tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** Longest delay the port may ask of the clock; a longer one would be a timeout wearing a poll's clothes. */
const LONGEST_HONEST_POLL_MS = 60_000

/**
 * Let every queued continuation settle.
 *
 * The port's loop is driven by the injected clock, so no real timer is pending at
 * any point; one macrotask turn is therefore enough to observe either a produced
 * outcome or a port that is waiting for the fake clock.
 */
async function flush() {
  await new Promise(resolve => setImmediate(resolve))
}

/**
 * A {@link import('@dsh-mywork/contracts').ClockPort} over the SDK's fake clock
 * that also records the delays the port asked for.
 * @param clock - the deterministic fake the recorder delegates to.
 */
function recordingClock(clock) {
  const sleeps = []
  return {
    sleeps,
    now: () => clock.now(),
    sleep(ms, signal) {
      sleeps.push(ms)
      return clock.sleep(ms, signal)
    },
  }
}

/** A worktree reference for one attempt, shaped where the contract declares it. */
function worktreeFixture(attemptId) {
  return {
    path: `C:/worktrees/${attemptId}`,
    branch: `mywork/T-1-${attemptId}`,
    baseSha: 'a'.repeat(40),
    headSha: 'a'.repeat(40),
  }
}

/**
 * An `AttemptRunRequest` whose `runId` is the deterministic one the attempt names.
 * @param attemptId - attempt the run belongs to.
 * @param overrides - fields to replace.
 */
function runRequest(attemptId = 'attempt-op-1', overrides = {}) {
  return {
    runId: contracts.attemptRunId(attemptId),
    attemptId,
    worktree: worktreeFixture(attemptId),
    frozen: { config: 2, role: 4 },
    scope: { agentPreset: 'worker' },
    prompt: 'Do the work of T-1.',
    ...overrides,
  }
}

/**
 * An `AttemptRunResumeRequest` naming the session an earlier process recorded.
 * @param attemptId - attempt being adopted.
 * @param overrides - fields to replace.
 */
function resumeRequest(attemptId = 'attempt-op-1', overrides = {}) {
  return {
    runId: contracts.attemptRunId(attemptId),
    attemptId,
    sessionId: 'session-fake-1',
    scope: { agentPreset: 'worker' },
    ...overrides,
  }
}

/**
 * A fake `AgentRuntimePort` that records everything and mints nothing.
 *
 * `runningPolls` is how many `status` reads still answer `running: true` before
 * the owner reports the session as settled, which is what makes "the turn ended"
 * an observed fact in these tests rather than an assumption. The refusing ports
 * (`onStart`, `onResume`, `onStatus`) throw the value they return, the way an
 * adapter raises a typed error. `stop` and `events` throw on purpose: the port
 * under test has no business calling either, and a test that let them pass
 * silently would not notice if it started to.
 * @param options - scripted behaviour of the fake owner.
 */
function fakeRuntime(options = {}) {
  const calls = []
  const starts = []
  const resumes = []
  const statuses = []
  const remaining = new Map()
  let minted = 0
  const refuseWith = (hook, ...args) => {
    if (hook === undefined) return undefined
    return hook(...args)
  }
  return {
    calls,
    starts,
    resumes,
    statuses,
    runtime: {
      async start(request, callOptions) {
        calls.push('start')
        starts.push({ request, signal: callOptions?.signal })
        const refusal = refuseWith(options.onStart, request)
        if (refusal !== undefined) throw refusal
        minted += 1
        remaining.set(request.runId, options.runningPolls ?? 0)
        return {
          runId: request.runId,
          sessionId: options.sessionId ?? `session-fake-${minted}`,
          // `null` scripts a runtime that reports no floor (T05-B).
          ...(options.turnFloor === null ? {} : { turnFloor: options.turnFloor ?? 0 }),
        }
      },
      async resume(request, callOptions) {
        calls.push('resume')
        resumes.push({ request, signal: callOptions?.signal })
        const refusal = refuseWith(options.onResume, request)
        if (refusal !== undefined) throw refusal
        remaining.set(request.runId, options.runningPolls ?? 0)
        return { runId: request.runId, sessionId: request.sessionId }
      },
      async status(handle, callOptions) {
        calls.push('status')
        statuses.push({ handle, signal: callOptions?.signal })
        const refusal = refuseWith(options.onStatus, handle)
        if (refusal !== undefined) throw refusal
        const left = remaining.get(handle.runId) ?? 0
        remaining.set(handle.runId, left - 1)
        // A settled session reports the turn its prompt opened as completed,
        // unless the test scripts another end; `null` scripts none at all.
        const end = options.turnEnd === undefined ? { turn: (options.turnFloor ?? 0) + 1, kind: 'completed' } : options.turnEnd
        return {
          runId: handle.runId,
          sessionId: handle.sessionId,
          running: left > 0,
          ...(left > 0 || end === null ? {} : { lastTurnEnd: end }),
        }
      },
      async stop() {
        calls.push('stop')
        throw new Error('the attempt-run port must not stop the owner')
      },
      async events() {
        calls.push('events')
        throw new Error('the attempt-run port must not read the session log')
      },
    },
  }
}

/** The whole harness of one test: the fake owner, the fake clock, and the port. */
function harness(options = {}) {
  const fake = fakeRuntime(options)
  const clock = new adapterTesting.FakeClock(1_000)
  const recorder = recordingClock(clock)
  return { fake, clock, recorder, port: controller.createAttemptRunPort({ runtime: fake.runtime, clock: recorder }) }
}

/** An error shaped like an adapter refusal: a message and a stable code. */
function refusal(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

test('the controller surface publishes the production attempt-run port (§21 wiring)', () => {
  assert.equal(
    typeof controller.createAttemptRunPort,
    'function',
    'packages/controller/src/index.ts must re-export createAttemptRunPort',
  )
})

test('a run identifier this deployment never read is refused, and no owner is touched', async () => {
  const { fake, port } = harness()
  const outcome = await port.status('mywork-attempt-nobody', meta())

  assert.equal(outcome.ok, false, 'an unknown run cannot be answered from a bare run id')
  assert.equal(outcome.error.code, 'SESSION_NOT_FOUND')
  assert.equal(outcome.meta.operationId, 'op-1', 'the operation identity travels with the refusal')
  assert.deepEqual(fake.calls, [], 'the port has no session identity to ask the owner about')
})

test('the port starts the run the request names and never mints a run id', async () => {
  const { fake, port } = harness({ runningPolls: 0 })
  const abort = new AbortController()
  const request = runRequest()
  const result = await port.run(request, meta(), { signal: abort.signal })

  assert.equal(result.ok, true, 'a settled turn is a successful call')
  assert.deepEqual(fake.calls, ['start', 'status'], 'nothing but the start and the status read is called')
  assert.deepEqual(
    fake.starts[0].request,
    {
      runId: 'mywork-attempt-attempt-op-1',
      workspacePath: request.worktree.path,
      prompt: request.prompt,
      scope: request.scope,
    },
    'the workspace is the attempt worktree, and the scope and prompt are the request\'s own',
  )
  assert.equal(fake.starts[0].request.runId, request.runId, 'the run id is the request\'s, not a fresh one')
  assert.equal(fake.starts[0].signal, abort.signal, 'the caller\'s cancellation reaches the owner')
  assert.deepEqual(result.value, {
    runId: request.runId,
    attemptId: request.attemptId,
    outcome: 'completed',
    sessionId: 'session-fake-1',
    artifactRefs: [],
  })
  assert.equal(Object.isFrozen(result.value), true, 'the outcome is a value, not a live record')
  assert.equal(Object.isFrozen(result.value.artifactRefs), true, 'the evidence list is frozen even when empty')
})

test('a turn is over only when the owner says the session is not running', async () => {
  const { fake, clock, recorder, port } = harness({ runningPolls: 2 })
  const request = runRequest()
  let settled
  const pending = port.run(request, meta()).then(result => {
    settled = result
    return result
  })

  await flush()
  assert.equal(settled, undefined, 'no outcome is produced while the owner still reports a running session')
  assert.equal(fake.calls.filter(call => call === 'status').length, 1, 'the first answer came from the owner')
  assert.equal(recorder.sleeps.length, 1, 'the port waits on the injected clock instead of spinning on status')

  await clock.advance(recorder.sleeps[0])
  await flush()
  assert.equal(settled, undefined, 'a second running answer still ends nothing')
  assert.equal(recorder.sleeps.length, 2, 'the port waits again rather than reading the owner in a busy loop')
  assert.equal(
    recorder.sleeps.every(ms => Number.isInteger(ms) && ms > 0 && ms <= LONGEST_HONEST_POLL_MS),
    true,
    `every wait is a bounded positive delay, found ${recorder.sleeps.join(', ')}`,
  )

  await clock.advance(recorder.sleeps[1])
  const result = await pending
  assert.equal(result.value.outcome, 'completed')
  assert.equal(result.value.sessionId, 'session-fake-1')
  assert.equal(fake.calls.filter(call => call === 'status').length, 3, 'the third read is the settled one')
})

test('a turn that never ends stays pending: no timer invents an outcome', async () => {
  const { fake, clock, recorder, port } = harness({ runningPolls: Number.MAX_SAFE_INTEGER })
  const abort = new AbortController()
  let settled
  const pending = port.run(runRequest(), meta(), { signal: abort.signal }).then(result => {
    settled = result
    return result
  })

  await flush()
  // Eleven reads and ten waits of the injected clock: a deadline, a retry budget,
  // or any other silent bound would have produced an outcome by now.
  for (let wait = 0; wait < 10; wait += 1) {
    assert.equal(settled, undefined, `the run settled after ${wait} waits, though the owner never stopped running`)
    assert.equal(recorder.sleeps.length, wait + 1, 'every read is followed by exactly one wait')
    assert.equal(fake.calls.filter(call => call === 'status').length, wait + 1, 'and every wait by exactly one read')
    await clock.advance(recorder.sleeps[wait])
  }
  await flush()
  assert.equal(settled, undefined, 'an endless turn is left pending, not rounded to an outcome')
  assert.equal(fake.calls.filter(call => call === 'status').length, 11)
  assert.equal(fake.calls.includes('stop'), false, 'the port never stops the owner on its own')

  // The caller's signal is the only thing that ends a turn that will not end.
  abort.abort()
  const result = await pending
  assert.equal(result.value.outcome, 'cancelled')
  assert.match(result.value.reason, /cancel/i)
  assert.equal(result.value.sessionId, 'session-fake-1', 'the pending session is still reported as the run\'s')
})

test('a signal that was already aborted is refused before the owner is touched', async () => {
  const { fake, port } = harness()
  const abort = new AbortController()
  abort.abort()
  const result = await port.run(runRequest(), meta(), { signal: abort.signal })

  assert.equal(result.ok, true, 'a cancelled call is an outcome, not a transportation failure')
  assert.equal(result.value.outcome, 'cancelled')
  assert.match(result.value.reason, /cancel/i)
  assert.deepEqual(fake.calls, [], 'an aborted caller never reaches the session owner')
  assert.equal('sessionId' in result.value, false, 'no session was opened, so none is claimed')
  assert.deepEqual(result.value.artifactRefs, [])
})

test('cancelling a running turn ends the run as cancelled and keeps the session it opened', async () => {
  const { fake, port } = harness({ runningPolls: 5 })
  const abort = new AbortController()
  const request = runRequest()
  const pending = port.run(request, meta(), { signal: abort.signal })

  await flush()
  assert.equal(fake.calls.filter(call => call === 'status').length, 1, 'the run was observed as running')
  abort.abort()
  const result = await pending

  assert.equal(result.value.outcome, 'cancelled')
  assert.match(result.value.reason, /cancel/i)
  assert.equal(result.value.sessionId, 'session-fake-1', 'the session that did run is still evidence')
  assert.equal(fake.calls.includes('stop'), false, 'the port reports the cancellation; it does not stop the owner')
})

test('a refused start is a failed outcome carrying the reason, never a thrown error', async () => {
  const { fake, port } = harness({ onStart: () => refusal('dsh-mywork: run "x" was already started', 'conflict') })
  const request = runRequest()
  const result = await port.run(request, meta())

  assert.equal(result.ok, true, 'the worker settles an attempt on an outcome, so the refusal is one')
  assert.deepEqual(result.value, {
    runId: request.runId,
    attemptId: request.attemptId,
    outcome: 'failed',
    artifactRefs: [],
    reason: 'dsh-mywork: run "x" was already started',
  })
  assert.deepEqual(fake.calls, ['start'], 'a refused start has no session to read back')
})

test('an owner that cancels the call is reported as cancelled, not failed', async () => {
  const { port } = harness({ onStart: () => refusal('dsh-mywork: the call was cancelled', 'cancelled') })
  const result = await port.run(runRequest(), meta())

  assert.equal(result.ok, true)
  assert.equal(result.value.outcome, 'cancelled', 'the owner\'s own cancellation vocabulary is preserved')
  assert.equal(result.value.reason, 'dsh-mywork: the call was cancelled')
})

test('a status read that fails leaves the end of the run unknown, with the session it opened', async () => {
  const { port } = harness({ onStatus: () => refusal('dsh-mywork: the roster cannot be read', 'unavailable') })
  const request = runRequest()
  const result = await port.run(request, meta())

  assert.equal(result.ok, true)
  // T05-B: an unreadable state is not `failed` — that would release a slot a
  // live turn may still use — and it is not `completed` either.
  assert.equal(result.value.outcome, undefined)
  assert.equal(result.value.report, 'state-unknown')
  assert.equal(contracts.isAttemptRunStateUnknown(result.value), true)
  assert.match(result.value.reason, /status could not be read: dsh-mywork: the roster cannot be read/)
  assert.equal(result.value.sessionId, 'session-fake-1', 'the session exists even though its state could not be read')
  assert.deepEqual(Object.keys(result.value).sort(), [...contracts.ATTEMPT_RUN_STATE_UNKNOWN_FIELDS].sort())
})

test('status answers with the owner\'s running flag and session identity', async () => {
  const { fake, clock, recorder, port } = harness({ runningPolls: 2 })
  const request = runRequest()
  const pending = port.run(request, meta())

  await flush()
  const running = await port.status(request.runId, meta())
  assert.equal(running.ok, true)
  assert.deepEqual(running.value, {
    runId: request.runId,
    running: true,
    sessionId: 'session-fake-1',
  })

  // The read above consumed one of the two running answers, so one wait is left.
  await clock.advance(recorder.sleeps[0])
  const settled = await pending
  const stopped = await port.status(request.runId, meta())
  assert.equal(settled.value.outcome, 'completed')
  assert.equal(stopped.value.running, false, 'a settled run reports false rather than becoming unknown')
  assert.equal(fake.calls.filter(call => call === 'stop').length, 0)
})

test('resume re-asserts the scope on the adopted session and observes its turn', async () => {
  const { fake, port } = harness({ runningPolls: 0 })
  const request = runRequest()
  await port.run(request, meta())
  const result = await port.resume(resumeRequest(), meta())

  assert.equal(result.ok, true)
  assert.deepEqual(fake.resumes[0].request, {
    runId: request.runId,
    sessionId: 'session-fake-1',
    workspacePath: request.worktree.path,
    scope: request.scope,
  }, 'the workspace of the run this process started is re-asserted, and the scope is re-applied')
  assert.deepEqual(result.value, {
    runId: request.runId,
    attemptId: request.attemptId,
    outcome: 'completed',
    sessionId: 'session-fake-1',
    artifactRefs: [],
  })
})

test('resume cannot re-assert a workspace this process never saw', async () => {
  const { fake, port } = harness()
  const result = await port.resume(resumeRequest(), meta())

  assert.equal(result.ok, false, 'an adoption without a workspace would be a different run')
  assert.equal(result.error.code, 'SESSION_NOT_FOUND')
  assert.match(result.error.message, /workspace/i)
  assert.deepEqual(fake.calls, [], 'the owner is never handed an invented workspace path')
})

test('a port without a runtime is refused instead of answering nothing', () => {
  assert.throws(() => controller.createAttemptRunPort({}), TypeError)
  assert.throws(() => controller.createAttemptRunPort({ runtime: {} }), TypeError)
})

test('a started run whose checkpoint cannot be saved is cancelled and never reported completed', async () => {
  const fake = fakeRuntime()
  let stopped = 0
  fake.runtime.stop = async () => { stopped += 1 }
  const port = controller.createAttemptRunPort({
    runtime: fake.runtime,
    checkpoints: { load: () => undefined, save: () => { throw new Error('checkpoint write refused') } },
  })
  const result = await port.run(runRequest(), meta())
  assert.equal(result.value.outcome, 'failed')
  assert.match(result.value.reason, /checkpoint write refused/)
  assert.equal(stopped, 1, 'a run without a durable handle must not continue untracked')
  const duplicate = await port.run(runRequest(), meta())
  assert.equal(duplicate.ok, false, 'a failed checkpoint does not authorize a second session')
  assert.equal(duplicate.error.code, 'TASK_CONFLICT')
  assert.equal(fake.starts.length, 1)
})

test('concurrent starts of one run call the owner only once', async () => {
  const fake = fakeRuntime()
  const start = fake.runtime.start
  let release
  const gate = new Promise(resolve => { release = resolve })
  fake.runtime.start = async (...args) => {
    const handle = await start(...args)
    await gate
    return handle
  }
  const port = controller.createAttemptRunPort({ runtime: fake.runtime })
  const first = port.run(runRequest(), meta())
  let second
  try {
    await flush()
    second = port.run(runRequest(), meta())
    await flush()
    assert.equal(fake.starts.length, 1)
    release()
    const result = await second
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'TASK_CONFLICT')
  } finally {
    release()
    await Promise.allSettled([first, second])
  }
})

test('pre-prompt recovery identity cannot confirm a stop or resume while start is still admitting', async () => {
  let release
  let entered
  const pendingStart = new Promise(resolve => { release = resolve })
  const bound = new Promise(resolve => { entered = resolve })
  let stops = 0
  let resumes = 0
  const runtime = {
    async start(request, options) {
      await options.beforePrompt({ sessionId: 'session-fake-1', turnFloor: 0 })
      entered()
      await pendingStart
      return { runId: request.runId, sessionId: 'session-fake-1', turnFloor: 0 }
    },
    async resume(request) { resumes += 1; return request },
    async stop() { stops += 1 },
    async status(handle) { return { ...handle, running: false, lastTurnEnd: { turn: 1, kind: 'completed' } } },
  }
  const port = controller.createAttemptRunPort({ runtime })
  const request = runRequest()
  const running = port.run(request, meta())
  try {
    await bound
    for (const answer of [
      await port.stop({ runId: request.runId, attemptId: request.attemptId }, meta()),
      await port.status(request.runId, meta()),
      await port.resume(resumeRequest(), meta()),
    ]) {
      assert.equal(answer.ok, false)
      assert.equal(answer.error.code, 'TASK_CONFLICT')
    }
    assert.equal(stops, 0)
    assert.equal(resumes, 0)
  } finally { release(); await running }
  assert.equal((await port.status(request.runId, meta())).ok, true, 'the guard ends when start admission ends')
})

test('a rebuilt port restores the exact started session from SQLite before status and resume', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-mywork-run-checkpoint-'))
  const path = join(directory, 'state.sqlite')
  let store = await storage.openStore({ path, migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const clock = new adapterTesting.FakeClock(1_000)
  const fake = fakeRuntime()
  let working = true
  let detached = false
  const floors = []
  const resume = fake.runtime.resume
  fake.runtime.resume = async (...args) => { detached = false; return resume(...args) }
  fake.runtime.status = async handle => {
    if (detached) throw refusal('completion cannot be read before adoption', 'unavailable')
    // The floor the start recorded must reach the status read through SQLite:
    // the adopted handle the owner returns carries none of its own (T05-B).
    floors.push(handle.turnFloor)
    return { runId: handle.runId, sessionId: handle.sessionId, running: working,
      ...(working ? {} : { lastTurnEnd: { turn: 1, kind: 'completed' } }) }
  }
  const checkpoints = () => controller.createAttemptRunCheckpointStore(() => store, clock)
  const request = runRequest()
  const abort = new AbortController()
  try {
    store.transaction(tx => tx.run(
      'INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch, lease_expires_at, operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      request.attemptId, 'T-1', 'W-1', 'Neo-1', 'running', 1, 1, 1, 90_000, 'op-1', 1_000,
    ))
    let first = controller.createAttemptRunPort({ runtime: fake.runtime, clock, checkpoints: checkpoints() })
    const pending = first.run(request, meta(), { signal: abort.signal })
    await flush()
    assert.equal(store.read(reader => reader.get("SELECT count(*) AS count FROM artifacts WHERE kind = 'checkpoint'")).count, 1)
    abort.abort()
    await pending
    first = undefined
    store.close()
    store = await storage.openStore({ path, migrations: controller.MYWORK_DATABASE_MIGRATIONS })
    detached = true
    const restored = controller.createAttemptRunPort({ runtime: fake.runtime, clock, checkpoints: checkpoints() })
    const status = await restored.status(request.runId, meta())
    assert.equal(status.ok, true, 'status must adopt the saved session before consulting a detached owner')
    assert.equal(status.value.running, true, 'restoration does not manufacture completion')
    assert.equal(status.value.sessionId, 'session-fake-1')
    assert.deepEqual(fake.resumes[0].request, {
      runId: request.runId, sessionId: 'session-fake-1', workspacePath: request.worktree.path, scope: request.scope,
    })
    const duplicate = await restored.run(request, meta())
    assert.equal(duplicate.ok, false)
    assert.equal(duplicate.error.code, 'TASK_CONFLICT')
    const wrongScope = await restored.resume(resumeRequest(undefined, { scope: { agentPreset: 'other' } }), meta())
    assert.equal(wrongScope.ok, false)
    assert.equal(wrongScope.error.code, 'TASK_CONFLICT')
    assert.equal(fake.resumes.length, 1, 'a scope contradiction never reaches the owner')
    working = false
    const completed = await restored.resume(resumeRequest(), meta())
    assert.equal(completed.value.outcome, 'completed')
    assert.equal(completed.value.sessionId, 'session-fake-1')
    assert.equal(floors.at(-1), 0, 'the resumed observation reads the floor the start saved')
    assert.equal(fake.starts.length, 1, 'restoration never starts a replacement session')
    assert.equal(fake.resumes[1].request.workspacePath, request.worktree.path)
    const unknown = await restored.status('missing-checkpoint', meta())
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'SESSION_NOT_FOUND')
    const badRun = 'invalid-checkpoint'
    store.transaction(tx => evidence.putArtifact(tx, {
      artifactId: evidence.evidenceIdentifier(`attempt-run-checkpoint:${badRun}`), kind: 'checkpoint',
      workspaceId: 'W-1', attemptId: request.attemptId, correlationId: 'checkpoint-test', contentType: 'application/json',
      bytes: new TextEncoder().encode(JSON.stringify({ schema: 'mywork.attempt-run-checkpoint/v1',
        handle: { runId: badRun, sessionId: 'session-fake-1' }, workspacePath: request.worktree.path,
        attemptId: request.attemptId, scope: { agentPreset: 'worker', permission: 'invalid-policy' } })),
    }, clock.now()))
    const corrupt = await restored.status(badRun, meta())
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(fake.resumes.length, 2, 'an invalid stored scope never reaches the owner')
  } finally {
    abort.abort()
    store.close()
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------------------
// T08-C: the bounded stop and the durable yield probe
// ---------------------------------------------------------------------------

/** Replace the fake owner's stop with a recorder, since the port now may stop it. */
function recordStops(fake) {
  const stops = []
  fake.runtime.stop = async (handle, callOptions) => {
    stops.push({ handle, signal: callOptions?.signal })
    fake.calls.push('stop')
  }
  return stops
}

/** Make the owner report a settled session with one readable end above the floor. */
function settledOwner(fake, end = { turn: 1, kind: 'completed' }) {
  fake.runtime.status = async handle => ({
    runId: handle.runId,
    sessionId: handle.sessionId,
    running: false,
    lastTurnEnd: end,
  })
}

test('T08-C: stop confirms a quiescent run under a cleanup signal of its own', async () => {
  const { fake, port } = harness({ runningPolls: 0 })
  const request = runRequest()
  await port.run(request, meta())
  const stops = recordStops(fake)
  settledOwner(fake)
  const caller = new AbortController()
  const answer = await port.stop({ runId: request.runId, attemptId: request.attemptId }, meta(), { signal: caller.signal })

  assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
  assert.equal(answer.value.report, 'stop')
  assert.equal(answer.value.runId, request.runId)
  assert.equal(answer.value.attemptId, request.attemptId)
  assert.equal(answer.value.state, 'confirmed')
  assert.equal(answer.value.sessionId, 'session-fake-1')
  assert.deepEqual(answer.value.confirmation, {
    turnFloor: 0,
    endTurn: 1,
    endKind: 'completed',
    observedAt: 1_000,
  })
  assert.equal('reason' in answer.value, false, 'a confirmed stop carries evidence, not a reason')
  assert.equal(stops.length, 1)
  assert.equal(stops[0].signal instanceof AbortSignal, true)
  assert.notEqual(stops[0].signal, caller.signal, 'the port creates its own cleanup controller and never reuses the run signal')
})

test('stop remains available while a successfully admitted run is being observed', async () => {
  const { fake, port, clock } = harness({ runningPolls: 1 })
  const request = runRequest()
  const running = port.run(request, meta())
  await flush()
  const stops = recordStops(fake)
  settledOwner(fake)
  try {
    const answer = await port.stop({ runId: request.runId, attemptId: request.attemptId }, meta())
    assert.equal(answer.ok, true)
    assert.equal(answer.value.state, 'confirmed')
    assert.equal(stops.length, 1)
  } finally {
    await clock.advance(controller.ATTEMPT_RUN_POLL_MS)
    await running
  }
})

test('T08-C: a stop nobody observes is unknown, and the unknown carries why', async () => {
  const { fake, clock, recorder, port } = harness({ runningPolls: 0 })
  const request = runRequest()
  await port.run(request, meta())
  recordStops(fake)
  fake.runtime.status = async handle => ({
    runId: handle.runId,
    sessionId: handle.sessionId,
    running: true,
  })
  let settled
  const pending = port.stop({ runId: request.runId, attemptId: request.attemptId, timeoutMs: 1 }, meta())
    .then(result => { settled = result; return result })
  await flush()
  for (let step = 0; step < 8 && settled === undefined; step += 1) {
    await clock.advance(recorder.sleeps.at(-1) ?? 250)
    await flush()
  }
  assert.notEqual(settled, undefined, 'the stop is bounded: it must answer instead of waiting for the turn')
  assert.equal(settled.ok, true)
  assert.equal(settled.value.state, 'unknown')
  assert.equal(settled.value.reason, 'stop-timeout')
  assert.equal('confirmation' in settled.value, false, 'no confirmation means no boundary')
  assert.equal(
    recorder.sleeps.slice(-1)[0] <= 300_000,
    true,
    'the poll cadence stays bounded by the largest documented stop bound',
  )
})

test('T08-C: an already-aborted stop guard touches no owner', async () => {
  const { fake, port } = harness({ runningPolls: 0 })
  const request = runRequest()
  await port.run(request, meta())
  const stops = recordStops(fake)
  const caller = new AbortController()
  caller.abort()
  const answer = await port.stop({ runId: request.runId, attemptId: request.attemptId }, meta(), { signal: caller.signal })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.state, 'unknown')
  assert.equal(answer.value.reason, 'cleanup-signal-aborted')
  assert.equal(stops.length, 0, 'an aborted caller is not turned into an owner stop')
})

test('T08-C: a vanished session answers unknown with session-gone, never confirmed', async () => {
  const { fake, port } = harness({ runningPolls: 0 })
  const request = runRequest()
  await port.run(request, meta())
  fake.runtime.stop = async () => { throw refusal('dsh-mywork: no such session', 'invalid-ref') }
  const answer = await port.stop({ runId: request.runId, attemptId: request.attemptId }, meta())
  assert.equal(answer.ok, true)
  assert.equal(answer.value.state, 'unknown')
  assert.equal(answer.value.reason, 'session-gone')
})

test('T08-C: a completed turn with a pending decision of the attempt is a yield, not an outcome', async () => {
  const fake = fakeRuntime({ runningPolls: 0 })
  const clock = new adapterTesting.FakeClock(1_000)
  const asked = []
  const port = controller.createAttemptRunPort({
    runtime: fake.runtime,
    clock,
    yields: {
      pendingForAttempt: async attemptId => {
        asked.push(attemptId)
        return attemptId === 'attempt-op-1' ? { decisionId: 'D-1', createdAt: 1_100 } : undefined
      },
    },
  })
  const request = runRequest()
  const result = await port.run(request, meta())

  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(contracts.isAttemptRunYielded(result.value), true)
  assert.equal(result.value.report, 'yielded')
  assert.equal(result.value.decisionId, 'D-1')
  assert.equal(result.value.sessionId, 'session-fake-1')
  assert.deepEqual(result.value.boundary, { turnFloor: 0, endTurn: 1, endKind: 'completed', observedAt: 1_000 })
  assert.deepEqual([...result.value.artifactRefs], [])
  assert.deepEqual(Object.keys(result.value).sort(), [...contracts.ATTEMPT_RUN_YIELDED_FIELDS].sort())
  assert.deepEqual(asked, ['attempt-op-1'], 'the probe is keyed by the attempt, as D-19 revised it')
  assert.equal(contracts.isAttemptRunStateUnknown(result.value), false)
})

test('T08-C: an end that is not a completed/blocked turn is never a yield', async () => {
  const makePort = turnEnd => {
    const fake = fakeRuntime({ runningPolls: 0, turnEnd })
    const clock = new adapterTesting.FakeClock(1_000)
    return controller.createAttemptRunPort({
      runtime: fake.runtime,
      clock,
      yields: { pendingForAttempt: async () => ({ decisionId: 'D-1', createdAt: 1_100 }) },
    })
  }
  const aborted = await makePort({ turn: 1, kind: 'aborted' }).run(runRequest(), meta())
  assert.equal(aborted.value.outcome, 'cancelled', 'an aborted observation is a cancellation, never a yield')
  const unknown = await makePort(null).run(runRequest(), meta())
  assert.equal(contracts.isAttemptRunStateUnknown(unknown.value), true, 'no end is unknown, never a yield')
})

test('T08-C: an unreadable decision record makes the end unknown, and no probe means no yield', async () => {
  const fake = fakeRuntime({ runningPolls: 0 })
  const clock = new adapterTesting.FakeClock(1_000)
  const throwing = controller.createAttemptRunPort({
    runtime: fake.runtime,
    clock,
    yields: { pendingForAttempt: async () => { throw new Error('the decision table is unreadable') } },
  })
  const unknown = await throwing.run(runRequest(), meta())
  assert.equal(unknown.ok, true)
  assert.equal(contracts.isAttemptRunStateUnknown(unknown.value), true, 'a store that cannot be read is not a no-decision answer')
  assert.match(unknown.value.reason, /decision record could not be read/)

  // A port composed without a probe never recognises a yield: the safe default.
  const fakeAgain = fakeRuntime({ runningPolls: 0 })
  const plain = controller.createAttemptRunPort({ runtime: fakeAgain.runtime, clock })
  const completed = await plain.run(runRequest(), meta())
  assert.equal(completed.value.outcome, 'completed')
  assert.equal(contracts.isAttemptRunYielded(completed.value), false)
})


// ---------------------------------------------------------------------------
// T08-C residual N-1: a rebuilt port whose session is dead must answer a stop
// observation (`session-gone`), never a bare failure — the engine's liveness gate
// (`provedDead`) is what decides whether that observation authorises a cancel.
// ---------------------------------------------------------------------------

test('T08-C: a rebuilt port whose session is dead answers session-gone to a stop, not a failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-mywork-stop-detached-'))
  const path = join(directory, 'state.sqlite')
  const clock = new adapterTesting.FakeClock(1_000)
  let store = await storage.openStore({ path, migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const request = runRequest('attempt-op-dead')
  try {
    // The attempt the checkpoint belongs to (the checkpoint store reads it while saving).
    store.transaction(tx => tx.run(
      'INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch, lease_expires_at, operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      request.attemptId, 'T-1', 'W-1', 'Neo-1', 'running', 1, 1, 1, 90_000, 'op-dead', 1_000,
    ))
    const checkpoints = () => controller.createAttemptRunCheckpointStore(() => store, clock)
    const first = controller.createAttemptRunPort({ runtime: fakeRuntime({ runningPolls: 0 }).runtime, clock, checkpoints: checkpoints() })
    const ran = await first.run(request, meta())
    assert.equal(ran.ok, true, ran.ok ? '' : ran.error.message)
    assert.equal(ran.value.outcome, 'completed')
    assert.equal(store.read(reader => reader.get("SELECT count(*) AS count FROM artifacts WHERE kind = 'checkpoint'")).count, 1)

    // The process is gone: a rebuilt port has an empty `known` set, so `place()`
    // must adopt the recorded session — and the dead owner refuses that adoption.
    store.close()
    store = await storage.openStore({ path, migrations: controller.MYWORK_DATABASE_MIGRATIONS })
    const dead = fakeRuntime({ onResume: () => refusal('dsh-mywork: the session is gone', 'invalid-ref') })
    const rebuilt = controller.createAttemptRunPort({ runtime: dead.runtime, clock, checkpoints: checkpoints() })
    const answer = await rebuilt.stop({ runId: request.runId, attemptId: request.attemptId }, meta())

    // The refusal to adopt is the session's verdict, not a transportation failure:
    // a `session-gone` observation is what the caller's liveness gate reads.
    assert.equal(answer.ok, true, answer.ok ? '' : `${answer.error.code}: ${answer.error.message}`)
    assert.equal(answer.value.report, 'stop')
    assert.equal(answer.value.state, 'unknown')
    assert.equal(answer.value.reason, 'session-gone')
    assert.equal(answer.value.sessionId, 'session-fake-1', 'the recorded session id travels, so liveness can be asked about it')
    assert.equal('confirmation' in answer.value, false)
    assert.deepEqual(dead.calls, ['resume'], 'the dead adoption is the only owner call: no stop is sent to a session nobody knows')
  } finally {
    try { store.close() } catch { /* already closed by the failure path */ }
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
