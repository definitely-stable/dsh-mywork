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
  classifyHostVersion,
  createHostPreflight,
  emitHostPreflight,
  mountDshRuntime,
  readDshSession,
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
        events: [{ type: 'turn/start', seq: 7, data: { turn: 1 } }],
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
    assert.deepEqual(read.events, [{ type: 'turn/start', seq: 7, data: { turn: 1 } }])
    assert.equal(observed.disposed, 1, 'the observation lease must be disposed')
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
