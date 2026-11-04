/**
 * T05-B: how a run's end is known.
 *
 * A session that stopped running is not a completed run. The DSH adapter reads
 * the last `turn/end` of the session log and the turn floor before the prompt;
 * the attempt-run port accepts only a turn end above the floor of its own run
 * and turns everything it cannot classify into `state-unknown`, which the worker
 * never settles.
 */

import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const load = path => import(pathToFileURL(join(repoRoot, path)).href)
const contracts = await load('packages/contracts/lib/index.js')
const controller = await load('packages/controller/lib/index.js')
const adapterSdk = await load('packages/adapter-sdk/lib/index.js')
const adapterTesting = await load('packages/adapter-sdk/lib/testing.js')

/** One `turn/end` event the way DSH records it. */
const turnEnd = (turn, reason) => ({ type: 'turn/end', data: { turn, reason } })
const turnStart = turn => ({ type: 'turn/start', data: { turn } })

const meta = () => ({ operationId: 'op-turn-end', correlationId: 'turn-end' })

function runRequest(attemptId = 'attempt-turn-1') {
  return {
    runId: contracts.attemptRunId(attemptId),
    attemptId,
    worktree: { attemptId, path: '/w/attempt', branch: 'mywork/attempt', baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40) },
    frozen: {},
    scope: { agentPreset: 'worker' },
    prompt: 'work',
  }
}

test('the turn end vocabulary is closed and ordered', () => {
  assert.deepEqual([...contracts.AGENT_TURN_END_KINDS], [
    'completed', 'max-tokens', 'aborted', 'error', 'blocked', 'interrupted', 'forked', 'unknown',
  ])
  assert.equal(contracts.isAgentTurnEndKind('completed'), true)
  assert.equal(contracts.isAgentTurnEndKind('plugin-stop'), false)
  assert.equal(contracts.ATTEMPT_RUN_STATE_UNKNOWN, 'state-unknown')
  assert.deepEqual([...contracts.ATTEMPT_RUN_STATE_UNKNOWN_FIELDS], [
    'runId', 'attemptId', 'report', 'sessionId', 'artifactRefs', 'reason',
  ])
  // The three outcomes keep their closed shape: the unknown end is a separate variant.
  assert.equal(contracts.ATTEMPT_RUN_OUTCOME_FIELDS.includes('report'), false)
})

test('the turn floor is the highest turn the log opened or ended', () => {
  assert.equal(controller.sessionTurnFloor([]), 0)
  assert.equal(controller.sessionTurnFloor([turnStart(1), turnEnd(1, { kind: 'completed' }), turnStart(2)]), 2,
    'an open turn belongs to whoever opened it, so it is under the floor')
  assert.equal(controller.sessionTurnFloor([turnEnd(4, { kind: 'completed' }), turnStart(3)]), 4)
  assert.equal(controller.sessionTurnFloor([
    { type: 'turn/start', data: { turn: -1 } },
    { type: 'turn/start', data: { turn: 1.5 } },
    { type: 'turn/start', data: { turn: '9' } },
    { type: 'step/start', data: { turn: 7 } },
    { type: 'turn/start' },
  ]), 0, 'malformed turns and other event types do not move the floor')
})

test('the last turn end maps every DSH reason, and only codes leave the log', () => {
  const end = reason => controller.lastTurnEndOf([turnEnd(3, reason)])
  assert.deepEqual(end({ kind: 'completed' }), { turn: 3, kind: 'completed' })
  assert.deepEqual(end({ kind: 'max-tokens' }), { turn: 3, kind: 'max-tokens' })
  assert.deepEqual(end({ kind: 'blocked' }), { turn: 3, kind: 'blocked' })
  assert.deepEqual(end({ kind: 'interrupted' }), { turn: 3, kind: 'interrupted' })
  assert.deepEqual(end({ kind: 'forked' }), { turn: 3, kind: 'forked' })
  assert.deepEqual(end({ kind: 'aborted', reason: { kind: 'user' } }), { turn: 3, kind: 'aborted', detail: 'user' })
  const failed = end({ kind: 'error', error: { code: 'RATE_LIMIT', message: 'secret prompt text sk_live_abcdefghijklmnop' } })
  assert.deepEqual(failed, { turn: 3, kind: 'error', detail: 'RATE_LIMIT' }, 'the failure message never travels')
  assert.deepEqual(end({ kind: 'plugin-stop' }), { turn: 3, kind: 'unknown', detail: 'plugin-stop' },
    'a reason a plugin merged in is unknown, never completed')
  assert.deepEqual(end({ kind: 'unknown' }), { turn: 3, kind: 'unknown', detail: 'unknown' })
  assert.deepEqual(end(undefined), { turn: 3, kind: 'unknown', detail: 'missing-reason' })
  assert.deepEqual(end({ kind: 42 }), { turn: 3, kind: 'unknown', detail: 'missing-reason' })
  const long = end({ kind: 'error', error: { code: `${'X'.repeat(100)} with spaces\n` } })
  assert.equal(long.detail.length, contracts.AGENT_TURN_END_DETAIL_MAX_LENGTH)
  assert.match(long.detail, /^[A-Za-z0-9._:/-]+$/)
  assert.equal(controller.lastTurnEndOf([turnStart(1)]), undefined, 'no end is not an end')
  assert.deepEqual(
    controller.lastTurnEndOf([turnEnd(2, { kind: 'error', error: { code: 'E' } }), turnEnd(1, { kind: 'completed' })]),
    { turn: 2, kind: 'error', detail: 'E' },
    'the highest turn wins, not the last line',
  )
})

/** A DSH session controller over one scripted log, enough for start and status. */
function fakeDsh(options = {}) {
  const log = [...(options.log ?? [])]
  const state = { running: false, inspects: 0, prompts: 0, inspectFails: false }
  const controllerApi = {
    async inspect(sessionId) {
      state.inspects += 1
      if (state.inspectFails) throw Object.assign(new Error('the log cannot be read'), { code: 'session/unavailable' })
      return { meta: { id: sessionId, cwd: '/w' }, events: [...log] }
    },
    async resolveAgent(sessionId) { return { agent: { session: { id: sessionId } } } },
    async create() { return { sessionId: 'session-dsh-1' } },
    async list() { return { items: [{ sessionId: 'session-dsh-1', running: state.running }] } },
    async selectModel() { return { selected: undefined } },
    async prompt() {
      state.prompts += 1
      state.floorAtPrompt = state.inspects
      state.running = true
      return { accepted: true }
    },
    async cancel() { state.running = false; return { accepted: true } },
    follow() { throw new Error('not read here') },
  }
  const agents = { get: () => ({ session: { id: 'session-dsh-1' }, status: state.running ? 'running' : 'idle', inbox: { hasPending: false } }) }
  return { api: { controller: controllerApi, agents, commands: { execute: async () => undefined } }, log, state }
}

test('the DSH runtime reads the floor before the prompt and the end only once the session stopped', async () => {
  const host = fakeDsh({ log: [turnStart(4), turnEnd(4, { kind: 'completed' })] })
  const runtime = new controller.DshAgentRuntime(host.api)
  const handle = await runtime.start({ runId: 'run-floor', workspacePath: '/w', prompt: 'work' })
  assert.equal(handle.turnFloor, 4, 'the earlier turn of the session is under the floor')
  assert.equal(host.state.floorAtPrompt, 1, 'the log was read before the prompt was admitted')

  const inspectsBefore = host.state.inspects
  const running = await runtime.status(handle)
  assert.equal(running.running, true)
  assert.equal('lastTurnEnd' in running, false, 'a running session reports no end')
  assert.equal(host.state.inspects, inspectsBefore, 'a running session is not read for an end')

  host.log.push(turnStart(5), turnEnd(5, { kind: 'error', error: { code: 'RATE_LIMIT', message: 'm' } }))
  host.state.running = false
  const stopped = await runtime.status(handle)
  assert.deepEqual(stopped.lastTurnEnd, { turn: 5, kind: 'error', detail: 'RATE_LIMIT' })

  host.state.inspectFails = true
  const unread = await runtime.status(handle)
  assert.equal(unread.running, false)
  assert.equal('lastTurnEnd' in unread, false, 'an unreadable log is unobserved, not completed')
})

test('a start whose floor cannot be read admits no prompt', async () => {
  const host = fakeDsh()
  host.state.inspectFails = true
  const runtime = new controller.DshAgentRuntime(host.api)
  await assert.rejects(runtime.start({ runId: 'run-no-floor', workspacePath: '/w', prompt: 'work' }),
    error => error instanceof adapterSdk.AdapterError)
  assert.equal(host.state.prompts, 0, 'without a floor no turn end could be bound to the run, so nothing runs')
})

/** The port over the SDK fake, settled with one scripted end. */
async function runEndingWith(kind, detail) {
  const host = new adapterTesting.FakeAgentHost()
  const clock = new adapterTesting.FakeClock(1_000)
  const port = controller.createAttemptRunPort({ runtime: new adapterTesting.FakeAgentRuntime({ host }), clock })
  const pending = port.run(runRequest(), meta())
  await new Promise(resolve => setImmediate(resolve))
  host.settle(host.sessionIds[0], kind, detail)
  await clock.advance(controller.ATTEMPT_RUN_POLL_MS)
  const result = await pending
  assert.equal(result.ok, true)
  return result.value
}

test('each turn end kind becomes the outcome T05-B assigns it', async () => {
  assert.equal((await runEndingWith('completed')).outcome, 'completed')
  for (const kind of ['max-tokens', 'error', 'blocked']) {
    const answer = await runEndingWith(kind, 'CODE')
    assert.equal(answer.outcome, 'failed', kind)
    assert.match(answer.reason, new RegExp(`turn 1 ended as "${kind}" \\(CODE\\)`))
  }
  const aborted = await runEndingWith('aborted', 'user')
  assert.equal(aborted.outcome, 'cancelled')
  for (const kind of ['interrupted', 'forked', 'unknown']) {
    const answer = await runEndingWith(kind)
    assert.equal(contracts.isAttemptRunStateUnknown(answer), true, kind)
    assert.equal(answer.outcome, undefined)
    assert.match(answer.reason, /does not say what the turn did/)
  }
})

/** A runtime whose start and status answers the test writes. */
function scriptedRuntime(handleExtra, end) {
  return {
    async start(request) { return { runId: request.runId, sessionId: 'session-1', ...handleExtra } },
    async resume(request) { return { runId: request.runId, sessionId: request.sessionId } },
    async status(handle) {
      return { runId: handle.runId, sessionId: handle.sessionId, running: false, ...(end === undefined ? {} : { lastTurnEnd: end }) }
    },
    async stop() {},
    async events() { return { events: [], cursor: 0, hasMore: false } },
  }
}

test('a stopped session without an end of this run is state-unknown, never completed', async () => {
  const cases = [
    ['no floor', {}, { turn: 1, kind: 'completed' }, /records no turn floor/],
    ['no end', { turnFloor: 0 }, undefined, /reported no turn end/],
    ['an old end', { turnFloor: 3 }, { turn: 3, kind: 'completed' }, /is not above the run's floor/],
    ['a malformed end', { turnFloor: 0 }, { turn: 1.5, kind: 'completed' }, /malformed turn end/],
    ['an unnamed kind', { turnFloor: 0 }, { turn: 1, kind: 'done' }, /malformed turn end/],
    ['a message as detail', { turnFloor: 0 }, { turn: 1, kind: 'error', detail: 'sk_live_123 leaked here' }, /not a short code/],
    ['an overlong detail', { turnFloor: 0 }, { turn: 1, kind: 'error', detail: 'x'.repeat(65) }, /not a short code/],
    ['an ambiguous end', { turnFloor: 0 }, { turn: 1, kind: 'completed' }, /more than one turn was opened/, true],
  ]
  for (const [name, handleExtra, end, pattern, ambiguous] of cases) {
    const runtime = scriptedRuntime(handleExtra, end)
    if (ambiguous) {
      const status = runtime.status
      runtime.status = async handle => ({ ...(await status(handle)), turnEndAmbiguous: true })
    }
    const port = controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0) })
    const result = await port.run(runRequest(), meta())
    assert.equal(result.ok, true, name)
    assert.equal(contracts.isAttemptRunStateUnknown(result.value), true, name)
    assert.match(result.value.reason, pattern, name)
    assert.equal(result.value.sessionId, 'session-1', name)
  }
})

test('a caller abort during the status read is cancelled; an owner refusal is unknown', async () => {
  const abort = new AbortController()
  const refusing = {
    ...scriptedRuntime({ turnFloor: 0 }),
    async status() {
      abort.abort()
      throw Object.assign(new Error('cancelled read'), { code: 'cancelled' })
    },
  }
  const port = controller.createAttemptRunPort({ runtime: refusing, clock: new adapterTesting.FakeClock(0) })
  const cancelled = await port.run(runRequest(), meta(), { signal: abort.signal })
  assert.equal(cancelled.value.outcome, 'cancelled')

  const ownerCancelled = {
    ...scriptedRuntime({ turnFloor: 0 }),
    async status() { throw Object.assign(new Error('the owner cancelled the read'), { code: 'cancelled' }) },
  }
  const second = controller.createAttemptRunPort({ runtime: ownerCancelled, clock: new adapterTesting.FakeClock(0) })
  const unknown = await second.run(runRequest(), meta())
  assert.equal(contracts.isAttemptRunStateUnknown(unknown.value), true,
    'a refused read says nothing about how the turn ended')
})

test('a clock that cannot pace the observation leaves the end unknown', async () => {
  const runtime = {
    ...scriptedRuntime({ turnFloor: 0 }),
    async status(handle) { return { runId: handle.runId, sessionId: handle.sessionId, running: true } },
  }
  const clock = { now: () => 0, sleep: async () => { throw new Error('the timer is gone') } }
  const port = controller.createAttemptRunPort({ runtime, clock })
  const result = await port.run(runRequest(), meta())
  assert.equal(contracts.isAttemptRunStateUnknown(result.value), true)
  assert.match(result.value.reason, /could not be paced: the timer is gone/)
})

test('a resume binds the end to the floor its start recorded, not to the adoption', async () => {
  const saved = new Map()
  const checkpoints = {
    load: runId => saved.get(runId),
    save: (runId, checkpoint) => { saved.set(runId, structuredClone(checkpoint)) },
  }
  let end = { turn: 3, kind: 'completed' }
  let running = true
  const runtime = {
    async start(request) { return { runId: request.runId, sessionId: 'session-1', turnFloor: 2 } },
    // The adoption answers a floor of its own; the run's floor is the start's.
    async resume(request) { return { runId: request.runId, sessionId: request.sessionId, turnFloor: 99 } },
    async status(handle) {
      return { runId: handle.runId, sessionId: handle.sessionId, running, ...(running ? {} : { lastTurnEnd: end }) }
    },
    async stop() {},
    async events() { return { events: [], cursor: 0, hasMore: false } },
  }
  const abort = new AbortController()
  const first = controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
  const pending = first.run(runRequest(), meta(), { signal: abort.signal })
  await new Promise(resolve => setImmediate(resolve))
  abort.abort()
  await pending
  assert.equal(saved.get(runRequest().runId).handle.turnFloor, 2, 'the checkpoint carries the floor')

  running = false
  const restarted = controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
  const resumeRequest = { runId: runRequest().runId, attemptId: runRequest().attemptId, sessionId: 'session-1', scope: { agentPreset: 'worker' } }
  const completed = await restarted.resume(resumeRequest, meta())
  assert.equal(completed.value.outcome, 'completed', 'turn 3 is above the start floor of 2')

  end = { turn: 2, kind: 'completed' }
  const stale = await controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
    .resume(resumeRequest, meta())
  assert.equal(contracts.isAttemptRunStateUnknown(stale.value), true, 'turn 2 is the session\'s, not this run\'s')

  // A checkpoint written before floors existed cannot bind any end.
  const legacy = structuredClone(saved.get(runRequest().runId))
  delete legacy.handle.turnFloor
  saved.set(runRequest().runId, legacy)
  end = { turn: 3, kind: 'completed' }
  const old = await controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
    .resume(resumeRequest, meta())
  assert.equal(contracts.isAttemptRunStateUnknown(old.value), true)
  assert.match(old.value.reason, /records no turn floor/)
})

test('the SDK fake and the conformance kit speak the turn end', async () => {
  const host = new adapterTesting.FakeAgentHost()
  const runtime = new adapterTesting.FakeAgentRuntime({ host })
  const handle = await runtime.start({ runId: 'sdk-turn', workspacePath: '/w', prompt: 'work' })
  assert.equal(handle.turnFloor, 0)
  assert.equal('lastTurnEnd' in (await runtime.status(handle)), false)
  await runtime.stop(handle)
  assert.deepEqual((await runtime.status(handle)).lastTurnEnd, { turn: 1, kind: 'aborted' })
  // Adoption opens no turn, like the platform: the stopped run stays stopped
  // and still reports the end its stop recorded.
  const adopted = await runtime.resume({ runId: 'sdk-turn', sessionId: handle.sessionId, workspacePath: '/w' })
  assert.deepEqual(await runtime.status(adopted), {
    runId: 'sdk-turn', sessionId: handle.sessionId, running: false, lastTurnEnd: { turn: 1, kind: 'aborted' },
  })
  // A second prompt runs again: the turn that ended before is not reported
  // while it does, and once it ends too the run's end is ambiguous.
  host.admit(handle.sessionId)
  const live = await runtime.status(handle)
  assert.equal(live.running, true)
  assert.equal('lastTurnEnd' in live, false, 'a running session reports no end, not even an old one')
  host.settle(handle.sessionId)
  assert.equal((await runtime.status(handle)).turnEndAmbiguous, true, 'two turns above the floor')
  assert.equal('turnEndAmbiguous' in (await runtime.status(adopted)), false, 'a handle without a floor binds no turn')

  // A runtime that reports an end on a running session, or one at the floor,
  // fails the kit's `turn end` check.
  const lying = {
    start: (request, options) => runtime.start(request, options),
    resume: (request, options) => runtime.resume(request, options),
    stop: (h, options) => runtime.stop(h, options),
    events: (h, cursor, options) => runtime.events(h, cursor, options),
    status: async h => ({ ...(await runtime.status(h)), lastTurnEnd: { turn: h.turnFloor ?? 0, kind: 'completed' } }),
  }
  const report = await adapterSdk.runConformance({
    kind: 'agent-runtime',
    checks: adapterSdk.agentRuntimeChecks({ runtime: lying, runIdPrefix: 'lying' }),
    clock: new adapterTesting.FakeClock(0),
  })
  const turn = report.results.find(result => result.name === 'turn end')
  assert.equal(turn.status, 'failed', JSON.stringify(turn))
})

test('the end of a run is the first turn above its floor, and a second turn makes it ambiguous', async () => {
  const own = [turnStart(3), turnEnd(3, { kind: 'completed' })]
  assert.deepEqual(controller.runTurnEndOf(own, 2), { end: { turn: 3, kind: 'completed' }, ambiguous: false })
  // A later prompt from another surface ends in error: the run's own end is not overwritten by it,
  // and the answer is ambiguous because nothing says which turn the run's prompt opened.
  const later = [...own, turnStart(4), turnEnd(4, { kind: 'error', error: { code: 'E', message: 'm' } })]
  assert.deepEqual(controller.runTurnEndOf(later, 2), { end: { turn: 3, kind: 'completed' }, ambiguous: true })
  assert.deepEqual(controller.runTurnEndOf([...own, turnStart(4)], 2).ambiguous, true, 'an opened later turn counts too')
  assert.deepEqual(controller.runTurnEndOf([turnStart(2), turnEnd(2, { kind: 'completed' })], 2), { ambiguous: false })

  const host = fakeDsh({ log: [turnStart(2), turnEnd(2, { kind: 'completed' })] })
  const runtime = new controller.DshAgentRuntime(host.api)
  const handle = await runtime.start({ runId: 'run-two-turns', workspacePath: '/w', prompt: 'work' })
  host.log.push(...later)
  host.state.running = false
  const status = await runtime.status(handle)
  assert.deepEqual(status.lastTurnEnd, { turn: 3, kind: 'completed' })
  assert.equal(status.turnEndAmbiguous, true)
})

test('the floor is read before the scope is applied, and the session is bound before either', async () => {
  const host = fakeDsh()
  const order = []
  const inspect = host.api.controller.inspect
  host.api.controller.inspect = async (...args) => { order.push('inspect'); return inspect(...args) }
  const selectModel = host.api.controller.selectModel
  host.api.controller.selectModel = async (...args) => { order.push('scope'); return selectModel(...args) }
  const prompt = host.api.controller.prompt
  host.api.controller.prompt = async (...args) => { order.push('prompt'); return prompt(...args) }
  const runtime = new controller.DshAgentRuntime(host.api)
  await runtime.start(
    { runId: 'run-order', workspacePath: '/w', prompt: 'work', scope: { agentPreset: 'worker', model: { provider: 'p', model: 'm' } } },
    { beforePrompt: () => { order.push('bind') } },
  ).catch(() => {})
  assert.deepEqual(order.slice(0, 2), ['inspect', 'bind'], 'a turn the scope opens is above the floor and already guarded')
})

test('an adoption the owner could not answer leaves the end unknown; an unknown session fails', async () => {
  const saved = new Map()
  const checkpoints = {
    load: runId => saved.get(runId),
    save: (runId, checkpoint) => { saved.set(runId, structuredClone(checkpoint)) },
  }
  let resumeError
  const runtime = {
    ...scriptedRuntime({ turnFloor: 0 }, { turn: 1, kind: 'completed' }),
    async resume() { throw resumeError },
  }
  const first = controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
  await first.run(runRequest(), meta())
  const request = { runId: contracts.attemptRunId('attempt-turn-1'), attemptId: 'attempt-turn-1', sessionId: 'session-1', scope: { agentPreset: 'worker' } }

  resumeError = new adapterSdk.AdapterError('unavailable', 'the roster could not be read')
  const unreadable = await controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
    .resume(request, meta())
  assert.equal(contracts.isAttemptRunStateUnknown(unreadable.value), true, 'the live turn may still hold the slot')
  assert.match(unreadable.value.reason, /could not be adopted/)

  resumeError = new adapterSdk.AdapterError('invalid-ref', 'no such session')
  const gone = await controller.createAttemptRunPort({ runtime, clock: new adapterTesting.FakeClock(0), checkpoints })
    .resume(request, meta())
  assert.equal(gone.value.outcome, 'failed', 'a session the owner does not know runs nothing')
})
