/**
 * Prompt delivery over the DSH runtime (E-52, MW-015): which mode MyWork chooses
 * from the observed turn state, the refusal it makes when that state cannot be
 * observed at all, the delivery identity the platform's own idempotency rests on,
 * and what a cancelled admission round-trip does — and does not — undo.
 *
 * Everything here runs without a model, a provider, an API key, or the live host:
 * the three DSH services are scripted stand-ins that record exactly what the
 * binding asked of them, so a mode the binding guesses, a delivery it makes twice,
 * or a message it takes back would be a failing assertion rather than a quiet
 * effect.
 *
 * The turn state is the live agent's own `status` and never the session roster,
 * whose single `running` boolean cannot tell "no turn is open" from "no live agent
 * serves this session" (DSH `api/session-controller/src/list.ts:114`,
 * `:146-153`).
 */

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root; every artifact below is addressed from here. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// The controller bundle is imported below, so its state directory is pinned
// first, exactly as every suite that can reach the controller does.
scratchDshHome('runtime-delivery')

/** Built entry points this suite exercises. */
const entries = {
  adapterSdk: 'packages/adapter-sdk/lib/index.js',
  controller: 'packages/controller/lib/index.js',
}

const missing = Object.values(entries).filter(relative => !existsSync(join(repoRoot, relative)))
if (missing.length > 0) {
  throw new Error(
    `runtime-delivery tests: missing build output: ${missing.join(', ')}; run "pnpm run build" first (or use "pnpm run check")`,
  )
}

const [adapterSdk, controller] = await Promise.all(
  Object.values(entries).map(relative => import(pathToFileURL(join(repoRoot, relative)).href)),
)

/** The scope a delivery is made under, when the scope itself is not the subject. */
const SCOPE = Object.freeze({
  agentPreset: 'mywork-worker',
  model: Object.freeze({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
  permission: 'workspace-write',
})

/**
 * The scope that pins the route alone.
 *
 * The permission pin asks the agent registry for the live agent as well
 * (`DshAgentRuntime#pinPermission`), so a test that counts those lookups states a
 * route-only scope and can then say exactly which lookup it is counting.
 */
const ROUTE_ONLY_SCOPE = Object.freeze({
  model: Object.freeze({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
})

/**
 * The cause a refused delivery names.
 *
 * It is `DSH_TURN_STATE_UNKNOWN` in `controller/src/dsh-session.ts` and
 * deliberately **not** a §42 code or a fifth `SessionRefusalReason`: both
 * vocabularies are closed, so the cause travels in `details.reason` of the
 * existing `runtime-unavailable` refusal (`→ ADAPTER_UNAVAILABLE`). The literal is
 * written out here on purpose: the test pins the delivered value, not the
 * constant that produced it.
 */
const TURN_STATE_UNKNOWN = 'TURN_STATE_UNKNOWN'

/** Whether a thrown value is an adapter error with the expected transport code. */
function adapterErrorWith(code) {
  return error => adapterSdk.isAdapterError(error) && error.code === code
}

/**
 * A refusal of a delivery whose turn state could not be established.
 * @param stage - `before-delivery` for an unobservable status, `at-delivery` for
 *   a steer the platform refused because the turn had closed in the meantime.
 */
function turnStateRefusal(stage) {
  return error => {
    assert.equal(adapterSdk.isAdapterError(error), true, `not an adapter error: ${String(error)}`)
    assert.equal(error.code, 'unavailable', 'the transport code is the one the binding already used')
    assert.equal(error.reason, 'runtime-unavailable', 'the cause is the existing session reason')
    assert.equal(error.refusalCode, 'ADAPTER_UNAVAILABLE', 'no §42 code may be allocated for this')
    assert.equal(error.details?.reason, TURN_STATE_UNKNOWN, 'the cause is named in the details')
    assert.equal(error.details?.stage, stage, 'the stage says whether anything was delivered')
    return true
  }
}

/**
 * Scripted stand-in for the three DSH services, with the turn state under test
 * control.
 *
 * `agentStatus` is the deployment's own answer for the live agent that serves a
 * session — the status the binding has to read. It may be a constant, a function
 * of the session id, or explicitly `undefined` (a registry whose agents never
 * declare the field, which leaves the turn state unobservable). The roster is
 * derived from the same status, as the platform derives it (`list.ts:114`), and a
 * session no live agent serves reports `running: false` (`:146-153`).
 *
 * A session is created with that status and an admitted prompt is what opens the
 * turn (`commands.ts:364-365`); `openTurnOnScope` models the deployment's driver
 * opening one of its own between creation and delivery. Every call is recorded,
 * including the ones the binding must not make.
 * @param options - the deployment's script.
 */
function deliveryFake(options = {}) {
  const calls = []
  const sessions = new Map()
  const deliveries = []
  const delivered = new Map()
  const declaresStatus = Object.hasOwn(options, 'agentStatus')
  let minted = 0
  let seq = 0

  /** Append one durable event and answer with it. */
  function emit(sessionId, type, data) {
    const session = sessions.get(sessionId)
    if (session === undefined) throw dshFailure('session/not-found', `session "${sessionId}" not found`)
    seq += 1
    const event = { type, seq, time: seq, ...(data === undefined ? {} : { data }) }
    session.events.push(event)
    return event
  }

  function record(method, args) {
    calls.push({ method, ...args })
  }

  /** The turn status this deployment's live agent reports for one session. */
  function statusOf(sessionId) {
    if (!declaresStatus) return 'idle'
    return typeof options.agentStatus === 'function' ? options.agentStatus(sessionId) : options.agentStatus
  }

  /**
   * The controller's own `list` and `prompt` dereference the signal they are
   * given (`signal.throwIfAborted()`), so an in-process caller that omits it gets
   * a TypeError instead of a session. The stand-in refuses the same way.
   */
  function requireSignal(signal, what) {
    if (!(signal instanceof AbortSignal)) {
      throw new TypeError(`Cannot read properties of ${String(signal)} (reading 'throwIfAborted') in ${what}`)
    }
    signal.throwIfAborted()
    return signal
  }

  /** Hold an admission round-trip until the caller gives up on it. */
  async function heldUntilAborted(signal) {
    await new Promise(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', resolve, { once: true })
    })
    throw dshFailure('gateway/cancelled', 'the admission round-trip was cancelled')
  }

  const agentRegistry = {
    get(sessionId) {
      record('agents.get', { sessionId })
      if (options.noLiveAgent === true) return undefined
      const session = sessions.get(sessionId)
      if (session === undefined) return undefined
      return {
        session: { id: sessionId },
        // This fake admits directly into the driver and has no pending inbox input.
        inbox: { hasPending: false },
        // A registry whose agents never declare the field answers with the field
        // absent, not with an invented "idle".
        ...(session.status === undefined ? {} : { status: session.status }),
      }
    },
  }

  const commandRuntime = {
    async execute(agent, line) {
      record('commands.execute', { sessionId: agent.session.id, line })
      const match = /^\/permission (?<preset>\S+)$/.exec(line)
      if (match === null) return { result: { kind: 'error', text: `unknown command ${line}` } }
      const session = sessions.get(agent.session.id)
      if (session === undefined) return { result: { kind: 'error', text: 'no session' } }
      emit(agent.session.id, 'permission/preset')
      return { result: { kind: 'success', text: `preset ${match.groups.preset}` } }
    },
  }

  const sessionController = {
    async inspect(sessionId) {
      record('session.inspect', { sessionId })
      const unreadable = options.inspectFails === true
        || (typeof options.inspectFails === 'function' && options.inspectFails())
      if (unreadable) throw dshFailure('gateway/internal', 'the session log is unreadable')
      const saved = sessions.get(sessionId)
      if (saved === undefined) throw dshFailure('session/not-found', 'missing session')
      return { meta: { id: sessionId, cwd: saved.cwd, agentPreset: saved.preset }, events: saved.events }
    },
    async resolveAgent(sessionId) {
      const agent = agentRegistry.get(sessionId)
      return agent === undefined ? { error: dshFailure('session/not-found', 'missing session') } : { agent }
    },
    async create(request) {
      record('session.create', {
        cwd: request.cwd,
        sessionId: request.sessionId,
        agentPreset: request.agentPreset,
      })
      const sessionId = request.sessionId ?? `session-dsh-${(minted += 1)}`
      const existing = sessions.get(sessionId)
      if (existing !== undefined) {
        return { sessionId, ...(existing.preset === undefined ? {} : { agentPreset: existing.preset }) }
      }
      sessions.set(sessionId, {
        cwd: request.cwd,
        preset: request.agentPreset,
        // Creation gives the session a live agent whose turn is *not* open: only
        // an admitted prompt opens one (`commands.ts:364-365`).
        status: statusOf(sessionId),
        events: [],
      })
      return { sessionId, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
    },

    async list(_request, signal) {
      record('session.list', {})
      requireSignal(signal, 'session/list')
      return {
        items: [...sessions].map(([sessionId, session]) => ({
          sessionId,
          running: options.noLiveAgent !== true && session.status === 'running',
        })),
      }
    },

    async selectModel(request) {
      record('session.selectModel', {
        sessionId: request.sessionId,
        provider: request.provider,
        model: request.model,
      })
      if (options.openTurnOnScope === true) {
        // A driver of the deployment's own opens a turn while the scope is being
        // pinned: the observation has to be made at delivery time, not cached at
        // creation time.
        sessions.get(request.sessionId).status = 'running'
      }
      return { selected: { provider: request.provider, model: request.model } }
    },

    async prompt(request, signal) {
      const text = request.content.map(part => part.text).join('')
      record('session.prompt', {
        sessionId: request.sessionId,
        requestId: request.requestId,
        mode: request.mode,
        text,
      })
      requireSignal(signal, 'session/prompt')
      if (options.promptFails !== undefined) throw options.promptFails
      // The platform answers an identity it already admitted with `accepted` and
      // no second delivery (`commands.ts:330`, `:602-612`). MyWork never
      // re-implements that; it only has to keep the identity stable.
      const key = `${request.sessionId}\u0000${request.requestId}`
      if (delivered.has(key)) return { accepted: true }
      if (options.refuseSteer === true && request.mode === 'steer') {
        throw dshFailure('session/steer-unavailable', `session "${request.sessionId}" has no turn left to steer`)
      }
      if (options.holdBeforeDelivery === true) await heldUntilAborted(signal)
      const delivery = {
        sessionId: request.sessionId,
        requestId: request.requestId,
        mode: request.mode,
        text,
      }
      deliveries.push(delivery)
      delivered.set(key, delivery)
      sessions.get(request.sessionId).status = 'running'
      // The platform records the admitted message with the identity it was given;
      // `observe` reads exactly that durable echo (`commands.ts:330-335`).
      emit(request.sessionId, 'user/message', { source: { kind: 'user', rpcId: request.requestId } })
      emit(request.sessionId, 'turn/start')
      if (options.holdAfterDelivery === true) await heldUntilAborted(signal)
      return { accepted: true }
    },

    async cancel(request) {
      record('session.cancel', { sessionId: request.sessionId })
      const session = sessions.get(request.sessionId)
      if (session === undefined) throw dshFailure('session/not-found', `session "${request.sessionId}" not found`)
      session.status = 'idle'
      return { accepted: true }
    },

    follow(request, signal) {
      record('session.follow', { sessionId: request.address.sessionId })
      const session = sessions.get(request.address.sessionId)
      if (session === undefined) {
        throw dshFailure('session/not-found', `session "${request.address.sessionId}" not found`)
      }
      const records = session.events.map(event => ({ type: 'event', event }))
      return (async function* follow() {
        yield {
          type: 'snapshot',
          header: { id: request.address.sessionId },
          cursor: session.events.length,
          records,
          hasMore: false,
        }
        // The real stream keeps yielding; a read that closes after the opening
        // frame must release it instead of holding the subscription.
        await new Promise(resolve => {
          signal.addEventListener('abort', resolve, { once: true })
        })
      })()
    },
  }

  return {
    api: { controller: sessionController, agents: agentRegistry, commands: commandRuntime },
    calls,
    sessions,
    deliveries,
    /** Calls of one method, in order. */
    of: method => calls.filter(call => call.method === method),
    /** Every prompt the binding sent, as `[mode, text]`, in order. */
    modes: () => calls.filter(call => call.method === 'session.prompt').map(call => [call.mode, call.text]),
  }
}

/** A DSH-style failure: a code the binding maps, and a message. */
function dshFailure(code, message) {
  return Object.assign(new Error(message), { code })
}

/**
 * Wait until a call the test just started has reached the platform.
 *
 * A delivery that is cancelled mid-flight has to be cancelled *while* the round
 * trip is open, so the test cannot await the call it aborts. Nothing here depends
 * on timing beyond "the call arrived": the wait is bounded and the failure names
 * what never happened.
 */
async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`runtime-delivery tests: timed out waiting for ${what}`)
}

test('(а) the observed turn state is the live agent\'s own status, read at delivery time', async () => {
  assertScratchHome()
  // The deployment's driver opens a turn while the scope is being pinned — after
  // the session was created, before the prompt is delivered. A status cached at
  // creation would queue here; the observed one steers.
  const dsh = deliveryFake({ openTurnOnScope: true })
  const runtime = new controller.DshAgentRuntime(dsh.api)

  const handle = await runtime.start({
    runId: 'run-observed',
    workspacePath: '/w',
    prompt: 'join the open turn',
    scope: ROUTE_ONLY_SCOPE,
  })

  assert.deepEqual(
    dsh.modes(),
    [['steer', 'join the open turn']],
    'the mode follows the status observed at delivery time',
  )
  assert.equal(dsh.of('agents.get').length, 1, 'the delivery is what asks for the live agent')
  assert.equal(
    dsh.of('session.list').length,
    0,
    'the roster is never the source: its `false` cannot tell an idle agent from an absent one',
  )
  assert.equal(handle.sessionId, 'session-dsh-1')
})

test('(б) a prompt is steered into an open turn', async () => {
  assertScratchHome()
  const dsh = deliveryFake({ agentStatus: 'running' })
  const runtime = new controller.DshAgentRuntime(dsh.api)

  const handle = await runtime.start({
    runId: 'run-steer',
    workspacePath: '/w',
    prompt: 'take this turn',
    scope: SCOPE,
  })

  assert.deepEqual(dsh.modes(), [['steer', 'take this turn']], 'a running driver is steered, not queued behind')
  assert.deepEqual(dsh.deliveries.map(delivery => delivery.mode), ['steer'])
  assert.equal((await runtime.status(handle)).running, true, 'the deployment agrees the turn is open')
})

test('(в) a closed turn, and a session no live agent serves, are queued', async () => {
  assertScratchHome()
  const idle = deliveryFake({ agentStatus: 'idle' })
  await new controller.DshAgentRuntime(idle.api).start({
    runId: 'run-queue',
    workspacePath: '/w',
    prompt: 'wait for the turn',
    scope: SCOPE,
  })
  assert.deepEqual(
    idle.modes(),
    [['queue', 'wait for the turn']],
    'an idle driver is queued: followup adds a turn without interrupting one',
  )

  // No live agent at all: there is no driver, so there is no open turn, and the
  // queued delivery is what admits the first one. That is the conservative choice
  // between the two, and it is the one the adapter names. No scope travels with
  // this delivery: pinning a permission needs a live agent at all, which is a
  // different refusal for a different reason.
  const absent = deliveryFake({ noLiveAgent: true })
  await new controller.DshAgentRuntime(absent.api).start({
    runId: 'run-no-agent',
    workspacePath: '/w',
    prompt: 'start the work',
  })
  assert.deepEqual(absent.modes(), [['queue', 'start the work']])
  assert.deepEqual(absent.deliveries.map(delivery => delivery.mode), ['queue'])
})

test('(г) a turn state that cannot be observed is refused before delivery, never queued silently', async () => {
  assertScratchHome()

  // A value outside the union: an unknown platform answer is not "idle".
  const strange = deliveryFake({ agentStatus: 'paused' })
  await assert.rejects(
    new controller.DshAgentRuntime(strange.api).start({
      runId: 'run-strange',
      workspacePath: '/w',
      prompt: 'never delivered',
      scope: SCOPE,
    }),
    turnStateRefusal('before-delivery'),
  )
  assert.equal(strange.of('session.prompt').length, 0, 'nothing may be delivered on an unobservable turn state')
  assert.equal(strange.deliveries.length, 0)

  // The field itself is absent: a registry that never declares the turn state
  // leaves it unobservable, and "unknown" is not "idle".
  const silent = deliveryFake({ agentStatus: undefined })
  await assert.rejects(
    new controller.DshAgentRuntime(silent.api).start({
      runId: 'run-silent',
      workspacePath: '/w',
      prompt: 'never delivered either',
      scope: SCOPE,
    }),
    turnStateRefusal('before-delivery'),
  )
  assert.equal(silent.of('session.prompt').length, 0)

  // The race the observation can lose: the turn was open when it was read and the
  // platform refuses the steer because it has closed. The refusal is typed and
  // names the platform's own cause — it is never replayed as a queued delivery.
  const raced = deliveryFake({ agentStatus: 'running', refuseSteer: true })
  await assert.rejects(
    new controller.DshAgentRuntime(raced.api).start({
      runId: 'run-raced',
      workspacePath: '/w',
      prompt: 'steered too late',
      scope: SCOPE,
    }),
    error => {
      assert.equal(turnStateRefusal('at-delivery')(error), true)
      assert.equal(error.details?.dshCode, 'session/steer-unavailable', 'the platform cause is named')
      assert.match(error.message, /steer-unavailable/, 'and it is named in the message too')
      return true
    },
  )
  assert.equal(raced.of('session.prompt').length, 1, 'one steer was attempted, and no queue followed it')
  assert.equal(raced.deliveries.length, 0)
})

test('(д) a repeated delivery carries the identity the platform already admitted', async () => {
  assertScratchHome()
  const dsh = deliveryFake()
  const runtime = new controller.DshAgentRuntime(dsh.api)
  const run = { runId: 'run-1', workspacePath: '/w', prompt: 'deliver once', scope: SCOPE }

  const first = await runtime.start(run)
  const identity = dsh.of('session.prompt')[0].requestId
  assert.equal(
    identity,
    `${controller.DSH_REQUEST_ID_PREFIX}run-1`,
    'the delivery identity is derived from the run, not minted per call',
  )
  assert.equal(dsh.deliveries.length, 1)

  // The adapter keeps no ledger of its own: a second attempt at the same run
  // reaches the platform under the identity it already admitted, and a different
  // run is a different delivery.
  await runtime.start(run)
  await runtime.start({ ...run, runId: 'run-2' })
  assert.equal(
    dsh.of('session.prompt').length,
    3,
    'every attempt is asked: the idempotency is the platform\'s, never a ledger of the adapter\'s',
  )
  assert.deepEqual(
    dsh.deliveries.map(delivery => delivery.requestId),
    [identity, identity, `${controller.DSH_REQUEST_ID_PREFIX}run-2`],
    'a repeat of the same run carries the identity the platform already admitted',
  )

  // And the platform's own answer to an identity it already admitted: `accepted`,
  // with no second delivery (`commands.ts:330`, `:602-612`). MyWork does not
  // re-implement that rule; keeping the identity is what makes it reachable.
  const repeated = await dsh.api.controller.prompt(
    {
      requestId: identity,
      sessionId: first.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: run.prompt }],
    },
    AbortSignal.timeout(1000),
  )
  assert.deepEqual(repeated, { accepted: true })
  assert.equal(dsh.of('session.prompt').length, 4, 'the repeat was asked, and it is the platform that answers it')
  assert.deepEqual(
    dsh.deliveries.map(delivery => delivery.requestId),
    [identity, identity, `${controller.DSH_REQUEST_ID_PREFIX}run-2`],
    'a repeated identity on the same agent is not a second delivery',
  )
})

test('(е) a cancelled admission round-trip delivers nothing, damages nothing, and retracts nothing', async () => {
  assertScratchHome()

  // Cancelled before admission: the message never lands, and the session is left
  // exactly as it was — still adoptable, still readable, with no turn opened.
  const held = deliveryFake({ holdBeforeDelivery: true })
  const runtime = new controller.DshAgentRuntime(held.api)
  const abandoned = new AbortController()
  const stopped = runtime.start(
    { runId: 'run-stopped', workspacePath: '/w', prompt: 'never admitted' },
    { signal: abandoned.signal },
  )
  await waitFor(() => held.of('session.prompt').length === 1, 'the cancelled delivery to reach the platform')
  abandoned.abort()
  await assert.rejects(stopped, adapterErrorWith('cancelled'))

  const sessionId = [...held.sessions.keys()][0]
  assert.deepEqual(held.modes(), [['queue', 'never admitted']], 'the binding asked once, in the mode it observed')
  assert.equal(held.deliveries.length, 0, 'a cancelled admission delivers nothing')
  assert.equal(held.of('session.cancel').length, 0, 'cancelling the round-trip must not cancel the session work')
  assert.equal((await runtime.status({ runId: 'run-stopped', sessionId })).running, false, 'no turn was left open')

  const adopted = await runtime.resume({ runId: 'run-stopped', sessionId, workspacePath: '/w' })
  assert.equal(adopted.sessionId, sessionId, 'the session survives the abandoned round-trip and is adoptable again')
  const after = await runtime.events(adopted)
  assert.deepEqual(
    after.events.filter(event => event.type === 'turn/start'),
    [],
    'the un-admitted message left no turn behind',
  )

  // Cancelled after admission: the round-trip is gone, the delivered message is
  // not. Nothing in the surface can take it back — that is the absence this test
  // checks, not a promise.
  const posted = deliveryFake({ holdAfterDelivery: true })
  const postedRuntime = new controller.DshAgentRuntime(posted.api)
  const afterAdmission = new AbortController()
  const delivering = postedRuntime.start(
    { runId: 'run-posted', workspacePath: '/w', prompt: 'already in the log' },
    { signal: afterAdmission.signal },
  )
  await waitFor(() => posted.deliveries.length === 1, 'the delivery to be admitted')
  afterAdmission.abort()
  await assert.rejects(delivering, adapterErrorWith('cancelled'))

  const postedSession = [...posted.sessions.keys()][0]
  assert.equal(posted.of('session.cancel').length, 0, 'a cancelled round-trip cancels no work')
  const log = await postedRuntime.events({ runId: 'run-posted', sessionId: postedSession })
  assert.deepEqual(
    log.events.map(event => event.type),
    ['user/message', 'turn/start'],
    'the admitted message stays in the durable log: an abort reaches the round-trip, not the record',
  )

  const retracting = /recall|retract|unsend|revoke|withdraw|undo/i
  for (const [name, surface] of [
    ['agent-runtime', postedRuntime],
    ['session', postedRuntime.sessions],
    ['session controller', posted.api.controller],
  ]) {
    const methods = new Set([
      ...Object.getOwnPropertyNames(surface),
      ...Object.getOwnPropertyNames(Object.getPrototypeOf(surface)),
    ])
    assert.deepEqual(
      [...methods].filter(method => retracting.test(method)),
      [],
      `the ${name} surface must offer no way to retract a delivered message`,
    )
  }
  assert.equal(
    typeof posted.api.controller.cancel,
    'function',
    'what does exist cancels the turn; it does not take the message back',
  )
})

test('(ж) deliver observes the turn state, keeps the caller identity, and never queues a disproven steer', async () => {
  assertScratchHome()
  const dsh = deliveryFake({ agentStatus: 'running' })
  const runtime = new controller.DshAgentRuntime(dsh.api)
  const handle = await runtime.start({ runId: 'run-deliver', workspacePath: '/w', prompt: 'attempt prompt', scope: ROUTE_ONLY_SCOPE })

  // The continuation identity is the caller's, and it is not the attempt's own.
  const requestId = `${controller.ANSWER_DELIVERY_REQUEST_PREFIX}${'a'.repeat(32)}`
  const ack = await runtime.deliver(handle, 'the human answered', { requestId })
  assert.deepEqual(ack, { mode: 'steer', accepted: true })
  assert.deepEqual(dsh.modes().at(-1), ['steer', 'the human answered'])
  assert.equal(dsh.deliveries.length, 2)
  assert.notEqual(dsh.deliveries[0].requestId, requestId, 'the continuation must not reuse the attempt prompt identity')
  // A retry under the same identity is answered by the platform without a second delivery.
  const repeated = await runtime.deliver(handle, 'the human answered', { requestId })
  assert.deepEqual(repeated, { mode: 'steer', accepted: true })
  assert.equal(dsh.of('session.prompt').length, 3, 'the repeat is asked; the platform answers it')
  assert.equal(dsh.deliveries.length, 2, 'an identity the platform already admitted is not a second delivery')

  // An idle driver queues the continuation as the next turn.
  const idle = deliveryFake({ agentStatus: 'idle' })
  const idleRuntime = new controller.DshAgentRuntime(idle.api)
  const idleHandle = await idleRuntime.start({ runId: 'run-deliver-idle', workspacePath: '/w', prompt: 'attempt', scope: ROUTE_ONLY_SCOPE })
  // The start's own prompt opened the turn; the driver is quiet again when the
  // continuation arrives.
  idle.sessions.get(idleHandle.sessionId).status = 'idle'
  assert.deepEqual(await idleRuntime.deliver(idleHandle, 'queued answer', { requestId: `${requestId}-q` }), { mode: 'queue', accepted: true })

  // A session no live agent serves has no open turn either: queued, conservatively.
  const absent = deliveryFake({ noLiveAgent: true })
  const absentRuntime = new controller.DshAgentRuntime(absent.api)
  const absentHandle = await absentRuntime.start({ runId: 'run-deliver-absent', workspacePath: '/w', prompt: 'attempt' })
  assert.deepEqual(await absentRuntime.deliver(absentHandle, 'queued answer', { requestId: `${requestId}-a` }), { mode: 'queue', accepted: true })

  // A turn state that became unreadable after the start is refused before delivery.
  const shifting = deliveryFake({ agentStatus: 'idle' })
  const shiftingRuntime = new controller.DshAgentRuntime(shifting.api)
  const shiftingHandle = await shiftingRuntime.start({ runId: 'run-deliver-shifting', workspacePath: '/w', prompt: 'attempt' })
  shifting.sessions.get(shiftingHandle.sessionId).status = 'paused'
  const promptsBefore = shifting.of('session.prompt').length
  await assert.rejects(
    shiftingRuntime.deliver(shiftingHandle, 'never delivered', { requestId: `${requestId}-s` }),
    turnStateRefusal('before-delivery'),
  )
  assert.equal(shifting.of('session.prompt').length, promptsBefore, 'nothing is delivered on an unobservable turn state')

  // The race: the turn closes between the observation and the steer. The refusal is
  // typed `at-delivery` and the steer is never replayed as a queue.
  let raceStatus = 'idle'
  const raced = deliveryFake({ agentStatus: () => raceStatus, refuseSteer: true })
  const racedRuntime = new controller.DshAgentRuntime(raced.api)
  const racedHandle = await racedRuntime.start({ runId: 'run-deliver-raced', workspacePath: '/w', prompt: 'attempt' })
  raceStatus = 'running'
  raced.sessions.get(racedHandle.sessionId).status = 'running'
  await assert.rejects(
    racedRuntime.deliver(racedHandle, 'steered too late', { requestId: `${requestId}-r` }),
    error => {
      assert.equal(turnStateRefusal('at-delivery')(error), true)
      assert.equal(error.details?.dshCode, 'session/steer-unavailable')
      return true
    },
  )
  assert.equal(raced.modes().filter(([, text]) => text === 'steered too late').length, 1, 'one steer was attempted')

  // Caller cancellation and an absent identity are refused before the owner is touched.
  const cancelledCalls = dsh.of('session.prompt').length
  await assert.rejects(
    runtime.deliver(handle, 'cancelled', { requestId: `${requestId}-c`, signal: AbortSignal.abort() }),
    adapterErrorWith('cancelled'),
  )
  await assert.rejects(runtime.deliver(handle, 'no identity', { requestId: '' }), adapterErrorWith('invalid-ref'))
  assert.equal(dsh.of('session.prompt').length, cancelledCalls, 'neither refusal reached the platform')
})

test('(з) observe reads the durable log for one identity without prompting or activating the session', async () => {
  assertScratchHome()
  let unreadable = false
  const dsh = deliveryFake({ agentStatus: 'idle', inspectFails: () => unreadable })
  const runtime = new controller.DshAgentRuntime(dsh.api)
  const handle = await runtime.start({ runId: 'run-observe', workspacePath: '/w', prompt: 'attempt prompt' })
  const attemptIdentity = `${controller.DSH_REQUEST_ID_PREFIX}run-observe`
  const answerIdentity = `${controller.ANSWER_DELIVERY_REQUEST_PREFIX}${'b'.repeat(32)}`

  // Before any continuation: the log is readable, the identity is provably absent,
  // and the attempt's own prompt identity is visible.
  const before = await runtime.observe(handle, { requestId: answerIdentity })
  assert.equal(before.readable, true)
  assert.equal(before.requestSeen, false)
  assert.equal(typeof before.lastSeq, 'number')
  assert.equal((await runtime.observe(handle, { requestId: attemptIdentity })).requestSeen, true)
  assert.equal((await runtime.observe(handle)).requestSeen, undefined, 'no identity asked, none reported')

  // Delivering makes the identity visible, and observing it never prompts.
  await runtime.deliver(handle, 'the human answered', { requestId: answerIdentity })
  const prompts = dsh.of('session.prompt').length
  const after = await runtime.observe(handle, { requestId: answerIdentity })
  assert.equal(after.requestSeen, true)
  assert.equal(after.lastSeq >= before.lastSeq, true)
  assert.equal(dsh.of('session.prompt').length, prompts, 'a read must not admit anything')

  // An unknown session and an unreadable log answer "cannot tell", never a throw.
  const absent = await runtime.observe({ runId: 'run-gone', sessionId: 'session-gone' })
  assert.deepEqual(absent, { readable: false })
  unreadable = true
  assert.deepEqual(await runtime.observe(handle, { requestId: answerIdentity }), { readable: false })
  unreadable = false
  await assert.rejects(runtime.observe(handle, { signal: AbortSignal.abort() }), adapterErrorWith('cancelled'))
})
