/**
 * P-13 preflight / loud degradation tests (E-03) + D-1 host-contract fix.
 *
 * Two kinds of assertions live here on purpose:
 *   - behaviour through the built package surface (controller `lib/index.js`,
 *     web host face `lib/index.js`) — version classes, the typed runtime
 *     refusal, the 0.2.2 session-reader fallback, the structured diagnostics
 *     event, the board fail-state map and the boot self-check;
 *   - a source-level guard that no call site still reaches for the removed
 *     `sessionController.inspect` directly (the 0.2.2 break the fix exists for).
 *
 * Negative controls: the "no fallback" case is the mount test with a 0.2.2
 * controller and no `sessionQuery` (must be a typed refusal, not a silent skip),
 * and the mutation recorded in the evidence report removes the fallback from the
 * built adapter and expects these tests to go red.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  DSH_SESSION_QUERY_SERVICE,
  HOST_PREFLIGHT_EVENT,
  HOST_REQUIRED_SERVICES,
  HOST_SUPPORTED_RANGE,
  HOST_TARGET_VERSION,
  HOST_TESTED_VERSIONS,
  TRANSIENT_HOST_SERVICES_PENDING,
  classifyHostVersion,
  createHostPreflight,
  emitHostPreflight,
  mountDshRuntime,
  mountDshRuntimeWhenHostReady,
  readDshSession,
  sessionById,
} from '../packages/controller/lib/index.js'
import {
  BOARD_FAIL_STATES,
  classifyBoardProbe,
  createBoardBootSelfCheck,
} from '../packages/web/lib/index.js'
import { SUPPORTED_RANGE, TARGET_VERSION, TESTED_VERSIONS } from '../scripts/dsh-target.mjs'

const REPOSITORY = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

/** A host context double: service table, logger recorder, event recorder. */
function fakeContext (services = {}) {
  const logs = { info: [], warn: [], error: [] }
  const events = []
  const ctx = {
    get (name) { return services[name] },
    logger: {
      info (message) { logs.info.push(message) },
      warn (message) { logs.warn.push(message) },
      error (message) { logs.error.push(message) },
    },
    emit (event, payload) { events.push({ event, payload }) },
    effect () { return () => {} },
    logs,
    events,
  }
  return ctx
}

/** An adapter registry double that records every registration. */
function fakeAdapters () {
  const registrations = []
  return {
    registrations,
    register (registration) {
      registrations.push(registration)
      return { unregister () {} }
    },
  }
}

/** A 0.2.2-shape session controller: every method the binding calls, no `inspect`. */
function controller022 () {
  return {
    create: async request => ({ sessionId: request.sessionId ?? 'session-p13', agentPreset: request.agentPreset }),
    resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, id: sessionId, status: 'idle' } }),
    list: async () => ({ items: [{ sessionId: 'session-p13' }] }),
    selectModel: async () => ({ selected: { provider: 'p', model: 'm' } }),
    prompt: async () => ({ accepted: true }),
    cancel: () => ({ accepted: true }),
    follow: () => ({}),
  }
}

/** The 0.2.2 non-activating reader, recording whether its lease was disposed. */
function sessionQuery022 (observed) {
  return {
    async observeSession (sessionId, options) {
      assert.equal(options?.projectionMode, 'none', 'the reader must not compute projections for adoption')
      return {
        header: { id: sessionId, cwd: '/workspace' },
        inheritedEventCount: 0,
        events: [{ type: 'turn/start', seq: 7, time: 1_700_000_000_000, data: { turn: 1 } }],
        [Symbol.dispose] () { observed.disposed += 1 },
      }
    },
  }
}

/** Write one installation-anchor manifest and return its path (host-version probe). */
function anchorWith (version) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-p13-anchor-'))
  const path = join(directory, 'package.json')
  writeFileSync(path, JSON.stringify({ name: '@deepseek-ai/dsh-cli', version }))
  return path
}

function fullServices (overrides = {}) {
  return {
    sessionController: controller022(),
    sessionQuery: sessionQuery022({ disposed: 0 }),
    agents: { get: () => undefined },
    commands: { execute: async () => undefined },
    webServer: { register: () => () => {} },
    connection: { requestRejection: () => undefined },
    tokenMeter: { measure: () => ({}) },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    tools: { register: () => () => {} },
    ...overrides,
  }
}

describe('P-13 E-03 host version classification', () => {
  it('classifies the tested target, admitted-untested, refused and unknown versions', () => {
    assert.equal(classifyHostVersion('0.2.2-rc.5'), 'tested')
    assert.equal(classifyHostVersion('0.2.2-rc.6'), 'untested-in-range')
    assert.equal(classifyHostVersion('0.2.3-rc.1'), 'untested-in-range')
    assert.equal(classifyHostVersion('0.2.2'), 'untested-in-range')
    assert.equal(classifyHostVersion('0.2.2-alpha.2'), 'unsupported')
    assert.equal(classifyHostVersion('0.2.1-rc.5'), 'unsupported')
    assert.equal(classifyHostVersion('0.3.0'), 'unsupported')
    assert.equal(classifyHostVersion('1.2.3'), 'unsupported')
    assert.equal(classifyHostVersion(undefined), 'unknown')
    assert.equal(classifyHostVersion('not-a-version'), 'unknown')
  })

  it('tested versions come from the single target source, not a literal copy', () => {
    assert.ok(HOST_TESTED_VERSIONS.includes('0.2.2-rc.5'), 'the target must be in TESTED_VERSIONS')
  })

  it('derives its target facts from its own manifest in the single-source chain', () => {
    // scripts/dsh-target.mjs -> manifests (held by tests/dsh-target.test.mjs)
    // -> controller derivation (held here). The controller cannot import repo
    // scripts (infrastructure boundary), so this equality is what keeps the
    // derivation from drifting into a second source of truth.
    assert.equal(HOST_SUPPORTED_RANGE, SUPPORTED_RANGE, 'engines.dsh must equal the single-source range')
    assert.equal(HOST_TARGET_VERSION, TARGET_VERSION, 'the stripped range must equal the target version')
    assert.deepEqual([...HOST_TESTED_VERSIONS], [...TESTED_VERSIONS], 'derived tested set must equal TESTED_VERSIONS')
  })
})

describe('D-1 session reader: prefer inspect, fall back to sessionQuery.observeSession', () => {
  it('uses the controller inspect when the host still answers it', async () => {
    let called = 0
    const api = {
      controller: {
        ...controller022(),
        inspect: async (sessionId, signal) => {
          called += 1
          assert.equal(sessionId, 'session-legacy')
          assert.ok(signal instanceof AbortSignal)
          return { meta: { id: sessionId }, events: [] }
        },
      },
    }
    const read = await readDshSession(api, 'session-legacy', new AbortController().signal)
    assert.equal(called, 1)
    assert.equal(read.meta.id, 'session-legacy')
  })

  it('falls back to sessionQuery.observeSession on 0.2.2 and materializes + disposes the lease', async () => {
    const observed = { disposed: 0 }
    const api = { controller: controller022(), sessionQuery: sessionQuery022(observed) }
    const read = await readDshSession(api, 'session-2022', new AbortController().signal)
    assert.deepEqual(read.meta, { id: 'session-2022', cwd: '/workspace' })
    assert.deepEqual(read.events, [{ type: 'turn/start', seq: 7, time: 1_700_000_000_000, data: { turn: 1 } }])
    assert.equal(observed.disposed, 1, 'the observation lease must be disposed')
  })

  it('preserves event.time through the 0.2.2 fallback and tolerates its absence (V-M1 NIT 3.7)', async () => {
    const api = {
      controller: controller022(),
      sessionQuery: {
        observeSession: async sessionId => ({
          header: { id: sessionId },
          events: [{ type: 'turn/start', time: 42 }],
        }),
      },
    }
    const read = await readDshSession(api, 'session-time')
    assert.equal(read.events[0].time, 42, 'a platform event time must survive the materialization')

    const noTime = {
      controller: controller022(),
      sessionQuery: { observeSession: async sessionId => ({ header: { id: sessionId }, events: [{ type: 'turn/end' }] }) },
    }
    const withoutTime = await readDshSession(noTime, 'session-no-time')
    assert.deepEqual(withoutTime.events, [{ type: 'turn/end' }], 'an absent time must not be invented')
  })

  it('refuses with runtime-unavailable when the host answers neither reader', async () => {
    await assert.rejects(
      readDshSession({ controller: controller022() }, 'session-x'),
      error => /answers neither/.test(error.message)
        && (error.name === 'DshSessionRefusal' || error.code === 'ADAPTER_UNAVAILABLE' || error.refusalCode === 'ADAPTER_UNAVAILABLE'),
    )
  })
})

describe('D-1 mount: 0.2.2 registers the adapters; no reader is a typed refusal', () => {
  it('registers both adapters on a 0.2.2-shape host (no inspect, observeSession present)', () => {
    const ctx = fakeContext(fullServices())
    const adapters = fakeAdapters()
    const mount = mountDshRuntime(ctx, adapters)
    assert.deepEqual(mount, { registered: true })
    assert.equal(adapters.registrations.length, 2, 'session + agent-runtime adapters')
  })

  it('registers on a 0.2.1-shape host (inspect present, no sessionQuery)', () => {
    const controller = { ...controller022(), inspect: async id => ({ meta: { id }, events: [] }) }
    const ctx = fakeContext(fullServices({ sessionController: controller, sessionQuery: undefined }))
    const adapters = fakeAdapters()
    assert.deepEqual(mountDshRuntime(ctx, adapters), { registered: true })
  })

  it('negative control: 0.2.2 controller without the replacement reader is a typed refusal, not a silent skip', () => {
    const ctx = fakeContext(fullServices({ sessionQuery: undefined }))
    const mount = mountDshRuntime(ctx, fakeAdapters())
    assert.equal(mount.registered, false)
    assert.equal(mount.refusal.code, 'session-reader-missing')
    assert.equal(mount.refusal.contractChange, true)
    assert.match(mount.refusal.reason, /0c23ad233d/)
  })

  it('absent session controller is a typed refusal', () => {
    const ctx = fakeContext(fullServices({ sessionController: undefined }))
    const mount = mountDshRuntime(ctx, fakeAdapters())
    assert.equal(mount.registered, false)
    assert.equal(mount.refusal.code, 'session-service-missing')
  })
})

describe('P-13 preflight report: structured, loud, fail-closed', () => {
  it('reports a tested host as ready and shares the target evidence', () => {
    const ctx = fakeContext({ ...fullServices(), profileContext: { installAnchor: anchorWith('0.2.2-rc.5') } })
    const report = createHostPreflight(ctx, { registered: true })
    assert.equal(report.refused, false)
    assert.equal(report.versionClass, 'tested')
    assert.equal(report.hostVersion, '0.2.2-rc.5')
    assert.equal(report.sessionReader, 'observeSession')
    assert.equal(report.targetVersion, '0.2.2-rc.5')
    // The declared required set is pinned literally here: a loop over the same
    // export would silently shrink with it and could never fail (V-M1 MINOR 3.2).
    assert.deepEqual([...HOST_REQUIRED_SERVICES], ['sessionController', 'agents', 'commands', 'webServer', 'connection'])
    for (const service of HOST_REQUIRED_SERVICES) {
      assert.equal(report.services.find(entry => entry.service === service)?.status, 'present')
    }
  })

  it('in-range-but-untested host emits a mandatory structured diagnostic (not console.warn only)', () => {
    const ctx = fakeContext({ ...fullServices(), profileContext: { installAnchor: anchorWith('0.2.2-rc.6') } })
    const report = createHostPreflight(ctx, { registered: true })
    assert.equal(report.versionClass, 'untested-in-range')
    assert.equal(report.refused, false)
    assert.ok(report.diagnostics.some(diagnostic => diagnostic.code === 'host-version-untested'))
  })

  it('unsupported host is fail-closed with a typed refusal code', () => {
    const ctx = fakeContext({ ...fullServices(), profileContext: { installAnchor: anchorWith('0.3.0') } })
    const report = createHostPreflight(ctx, { registered: true })
    assert.equal(report.versionClass, 'unsupported')
    assert.equal(report.refused, true)
    assert.equal(report.refusalCode, 'host-version-unsupported')
  })

  it('missing required service is fail-closed and named', () => {
    const ctx = fakeContext({ ...fullServices({ connection: undefined }), profileContext: { installAnchor: anchorWith('0.2.2-rc.5') } })
    const report = createHostPreflight(ctx, { registered: true })
    assert.deepEqual(report.missingRequired, ['connection'])
    assert.equal(report.refused, true)
    assert.match(String(report.refusalCode), /missing-required-service:connection/)
  })

  it('a missing sessionController alone is named in the refusal code (V-M1 MINOR 3.2)', () => {
    const ctx = fakeContext({ ...fullServices({ sessionController: undefined }), profileContext: { installAnchor: anchorWith('0.2.2-rc.5') } })
    const mount = mountDshRuntime(ctx, fakeAdapters())
    const report = createHostPreflight(ctx, mount)
    assert.deepEqual(report.missingRequired, ['sessionController'])
    assert.equal(report.refused, true)
    assert.equal(report.refusalCode, 'missing-required-service:sessionController')
    assert.ok(report.diagnostics.some(diagnostic => diagnostic.code === 'runtime-refusal:session-service-missing'))
  })

  it('folds the runtime-mount refusal into the preflight (D-1 fail-closed)', () => {
    const ctx = fakeContext(fullServices({ sessionQuery: undefined }))
    const mount = mountDshRuntime(ctx, fakeAdapters())
    const report = createHostPreflight(ctx, mount)
    assert.equal(report.sessionReader, 'missing')
    assert.equal(report.refused, true)
    assert.equal(report.refusalCode, 'session-reader-missing')
    assert.ok(report.diagnostics.some(diagnostic => diagnostic.code === 'runtime-refusal:session-reader-missing'))
  })

  it('publishes the report as one structured event and logs the refusal loudly', () => {
    const ctx = fakeContext({ ...fullServices(), profileContext: { installAnchor: anchorWith('0.3.0') } })
    const report = createHostPreflight(ctx, { registered: true })
    emitHostPreflight(ctx, report)
    assert.equal(ctx.events.length, 1)
    assert.equal(ctx.events[0].event, HOST_PREFLIGHT_EVENT)
    assert.equal(ctx.events[0].payload, report)
    assert.equal(ctx.logs.error.length, 1)
    assert.match(ctx.logs.error[0], /host preflight REFUSED/)
  })
})

describe('P-13 web fail-state contract and boot self-check', () => {
  it('the fail-state map is the documented set', () => {
    assert.deepEqual([...BOARD_FAIL_STATES], ['notMounted', 'degraded', 'unauthorized', 'forbidden', 'locked', 'timeout'])
  })

  it('classifies probe outcomes into the fail-state vocabulary', () => {
    assert.equal(classifyBoardProbe({ status: 200 }), undefined, 'a MyWork envelope answer is the only success')
    assert.equal(classifyBoardProbe({ status: 401 }), 'unauthorized')
    assert.equal(classifyBoardProbe({ status: 403 }), 'forbidden')
    assert.equal(classifyBoardProbe({ status: 423 }), 'locked')
    assert.equal(classifyBoardProbe({ status: 503 }), 'degraded')
    assert.equal(classifyBoardProbe({ error: new Error('offline') }), 'degraded')
    assert.equal(classifyBoardProbe({ timedOut: true }), 'timeout')
    assert.equal(classifyBoardProbe({ notMounted: true }), 'notMounted')
  })

  it('reports the fail state instead of leaving the panel silently empty (negative control)', async () => {
    const reported = []
    const failing = createBoardBootSelfCheck(async () => ({ status: 401 }), state => reported.push(state))
    failing.start()
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(reported, ['unauthorized'])
    assert.equal(failing.state(), 'unauthorized')
    failing.stop()
  })

  it('a throwing probe is a fail state, never a silent success', async () => {
    const reported = []
    const throwing = createBoardBootSelfCheck(async () => { throw new Error('no host') }, state => reported.push(state))
    throwing.start()
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(reported, ['degraded'])
    throwing.stop()
  })

  it('times a hung probe out into the timeout state', async () => {
    const reported = []
    const hung = createBoardBootSelfCheck(() => new Promise(() => {}), state => reported.push(state), { timeoutMs: 10 })
    hung.start()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(reported, ['timeout'])
    hung.stop()
  })

  it('a stopped self-check reports nothing', async () => {
    const reported = []
    const stopped = createBoardBootSelfCheck(async () => ({ status: 403 }), state => reported.push(state))
    stopped.start()
    stopped.stop()
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(reported, [])
  })
})

/**
 * F-17-1: on 0.2.2 the web-app provides sessionController/webserver/connection
 * from `web-startup` only AFTER the launcher commits appReady, while profile rows
 * mount before that commit. The runtime mount must wait through `ctx.inject`
 * instead of a one-shot resolve (P-17 staging evidence: adapters were never
 * registered and the E-03 preflight refused the live host).
 */
describe('F-17-1: runtime mount waits for the required host services (appReady ordering)', () => {
  it('honest transient report: services not mounted yet is a refusal, never fake success', () => {
    const report = createHostPreflight(fakeContext({}), { registered: false, refusal: TRANSIENT_HOST_SERVICES_PENDING })
    assert.equal(report.refused, true, 'the mount-time state must stay an honest refusal')
    assert.match(String(report.refusalCode), /^missing-required-service:/, 'the refusal names the services that are not there yet')
    assert.ok(report.missingRequired.includes('sessionController'))
    assert.ok(report.diagnostics.some(diagnostic => diagnostic.code === 'runtime-refusal:session-service-missing'))
  })

  it('defers the mount until inject fires, then registers both adapters and recomputes a non-refused report', () => {
    const pending = []
    const rootCtx = {
      ...fakeContext({}),
      inject (dependencies, callback) {
        pending.push({ dependencies, callback })
        return () => {}
      },
    }
    const adapters = fakeAdapters()
    const mounts = []
    mountDshRuntimeWhenHostReady(rootCtx, adapters, mount => mounts.push(mount))
    assert.equal(pending.length, 1, 'the runtime mount must wait through ctx.inject')
    assert.deepEqual([...pending[0].dependencies], ['sessionController', 'agents', 'commands', 'webServer', 'connection'])
    assert.equal(adapters.registrations.length, 0, 'nothing may register before the host services exist')
    assert.equal(mounts.length, 0, 'no final report may be produced before the host services exist')
    pending[0].callback(fakeContext(fullServices()))
    assert.equal(mounts.length, 1, 'the injected callback must produce the final mount')
    assert.equal(adapters.registrations.length, 2, 'session + agent-runtime adapters')
    assert.deepEqual(mounts[0].runtime, { registered: true })
    assert.equal(mounts[0].preflight.refused, false, 'the recomputed report must not be refused')
    assert.equal(mounts[0].preflight.services.find(entry => entry.service === 'sessionController')?.status, 'present')
    assert.equal(mounts[0].preflight.sessionReader, 'observeSession')
  })

  it('source guard: the one-shot mount at apply time is gone', () => {
    const source = readFileSync(join(REPOSITORY, 'packages/controller/src/index.ts'), 'utf8')
    assert.match(source, /mountDshRuntimeWhenHostReady\(ctx, adapters/)
    assert.doesNotMatch(source, /const runtimeMount = mountDshRuntime\(ctx, adapters\)/)
  })
})

/**
 * F-20-1: Cordis 4.1.0 rejects a raw `ctx.<service>` read without a declared
 * inject, even through optional chaining. The model-request guard's session
 * lookup must go through the supported `ctx.get` accessor; this was the first
 * request of every MyWork attempt failing on 0.2.2 (P-20 rehearsal).
 */
describe('F-20-1: session lookup uses the inject-free ctx.get accessor', () => {
  it('resolves a live Session through ctx.get without any inject declaration', () => {
    const session = { id: 'session-f20-1' }
    const ctx = { get: name => (name === 'sessions' ? { get: id => (id === session.id ? session : undefined) } : undefined) }
    assert.equal(sessionById(ctx, 'session-f20-1'), session)
    assert.equal(sessionById(ctx, 'session-other'), undefined)
  })

  it('a host without the sessions service resolves to undefined instead of throwing', () => {
    const ctx = { get: () => undefined }
    assert.equal(sessionById(ctx, 'session-f20-1'), undefined)
    const throwing = { get: () => { throw new Error('getter must not be called for an absent service') } }
    assert.throws(() => sessionById(throwing, 'x'), /absent service/)
    const partial = { get: () => ({}) }
    assert.equal(sessionById(partial, 'x'), undefined, 'a service without get() is not a lookup failure')
  })

  it('source guard: the controller keeps no raw ctx.sessions read', () => {
    const source = readFileSync(join(REPOSITORY, 'packages/controller/src/index.ts'), 'utf8')
    assert.doesNotMatch(source, /readonly sessions\?:/, 'the raw ctx.sessions cast must not come back')
    assert.doesNotMatch(source, /\)\.sessions\?\.get\?\./, 'the raw ctx.sessions read must not come back')
    assert.match(source, /ctx\.get\('sessions'\)/, 'the inject-free accessor must be used')
  })
})

describe('D-1 source guard: no call site reaches the removed inspect directly', () => {
  const source = readFileSync(join(REPOSITORY, 'packages/controller/src/dsh-session.ts'), 'utf8')

  it('every read goes through readDshSession', () => {
    assert.equal((source.match(/readDshSession\(/g) ?? []).length >= 6, true, 'the helper and its call sites')
    assert.doesNotMatch(source, /\.controller\.inspect\(/, 'no direct inspect call may remain')
  })

  it('the mount reports a typed refusal instead of a boolean', () => {
    assert.match(source, /DshRuntimeMount/)
    assert.match(source, /session-reader-missing/)
  })
})

/**
 * V-M1 MAJOR 3.1: the boot self-check must be pinned at its MOUNT site.
 *
 * The pure `createBoardBootSelfCheck` tests above prove the mapping; this guard
 * proves the client plugin actually creates and starts it inside `apply()` — the
 * mutation that V-M1 ran (`selfCheck.start()` -> `void selfCheck`) kept the suite
 * green before this block existed. The client half is built as a classic
 * `__ModuleLoader__` script, so a source-level guard over the mount path is the
 * honest way to pin the wiring here (and `start()` behaviour is covered above).
 */
describe('E-03 boot self-check is wired into the client plugin mount (V-M1 MAJOR 3.1)', () => {
  const clientSource = readFileSync(join(REPOSITORY, 'packages/web/src/client/index.ts'), 'utf8')

  function functionBody (name) {
    const match = new RegExp(`(?:export )?(?:async )?function ${name} ?\\([\\s\\S]*?\\n\\}`).exec(clientSource)
    assert.ok(match !== null, `expected ${name} in the client plugin source`)
    return match[0]
  }

  it('apply() creates the capability probe, starts it and owns it with ctx.effect', () => {
    const applyBody = functionBody('apply')
    assert.match(applyBody, /createBoardBootSelfCheck\(probeBoardSnapshot/, 'the probe must be created in apply()')
    assert.match(applyBody, /selfCheck\.start\(\)/, 'the probe must be started; a discarded handle must fail this guard')
    assert.match(applyBody, /selfCheck\.stop\(\)/, 'the probe must be stopped with the plugin fiber')
    assert.doesNotMatch(applyBody, /void selfCheck/, 'the V-M1 mutation must be rejected')
  })

  it('the probe requests the MyWork snapshot route and the reporter names the fail state', () => {
    const probeBody = functionBody('probeBoardSnapshot')
    assert.match(probeBody, /\/api\/mywork\/v1\/board\/snapshot/)
    assert.match(probeBody, /AbortSignal\.timeout/)
    const applyBody = functionBody('apply')
    assert.match(applyBody, /console\.error/, 'a fail state must be reported, not swallowed')
    assert.match(applyBody, /board boot self-check/, 'the reported line must name the self-check')
  })
})
