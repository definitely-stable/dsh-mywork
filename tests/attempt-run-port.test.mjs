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
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, contracts, meta, repoRoot } from './lib/fixtures.mjs'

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
        return { runId: request.runId, sessionId: options.sessionId ?? `session-fake-${minted}` }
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
        return { runId: handle.runId, sessionId: handle.sessionId, running: left > 0 }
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

test('a status read that fails ends the run as failed with the session it opened', async () => {
  const { port } = harness({ onStatus: () => refusal('dsh-mywork: the roster cannot be read', 'unavailable') })
  const request = runRequest()
  const result = await port.run(request, meta())

  assert.equal(result.ok, true)
  assert.equal(result.value.outcome, 'failed')
  assert.equal(result.value.reason, 'dsh-mywork: the roster cannot be read')
  assert.equal(result.value.sessionId, 'session-fake-1', 'the session exists even though its state could not be read')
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
