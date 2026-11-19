/**
 * P-25 + P-27 (M4/Tier2) — doctor-visible preflight report and the opt-in
 * read-only `sessionQuery` diagnostic.
 *
 * The tests use the built controller surface (`packages/controller/lib/index.js`):
 * - P-25: the E-03 preflight report gains stable class codes, and a pure mapping
 *   turns it into the canonical `DiagnosticReport` entries the doctor/CLI reads
 *   (tested host ready, admitted-but-untested => mandatory structured warning,
 *   missing required service => typed error, optional productTelemetry gap,
 *   "remove the report" source guard so the mutation is red).
 * - P-27: the `sessionQuery` probe is opt-in (flag off => not called at all),
 *   strictly read-only when on (only `listSessions`, zero mutating calls), and a
 *   typed refusal for absent/failing capability. A no-op probe mutation fails the
 *   behavioural assertions.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  HOST_REQUIRED_SERVICES,
  SESSION_QUERY_DIAGNOSTICS_CODES,
  SESSION_QUERY_DIAGNOSTICS_EVENT,
  TRANSIENT_HOST_SERVICES_PENDING,
  collectSessionQueryDiagnostics,
  createHostPreflight,
  hostPreflightDiagnostics,
  sessionQueryDiagnosticsDisabled,
} from '../packages/controller/lib/index.js'

const REPOSITORY = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function fakeContext (services = {}) {
  const logs = { info: [], warn: [], error: [] }
  const ctx = {
    get (name) { return services[name] },
    logger: { info (m) { logs.info.push(m) }, warn (m) { logs.warn.push(m) }, error (m) { logs.error.push(m) } },
    effect () { return () => {} },
    logs,
  }
  return ctx
}

function fullServices (overrides = {}) {
  return {
    sessionController: {
      create: async request => ({ sessionId: request.sessionId ?? 'session-p25' }),
      resolveAgent: async id => ({ agent: { id, session: { id }, status: 'idle' } }),
      list: async () => ({ items: [] }),
      selectModel: async () => ({ selected: { provider: 'p', model: 'm' } }),
      prompt: async () => ({ accepted: true }),
      cancel: () => ({ accepted: true }),
      follow: () => ({}),
    },
    sessionQuery: {
      observeSession: async id => ({ header: { id }, events: [] }),
      listSessions: async () => [],
    },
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

function anchorWith (version) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-p25-anchor-'))
  const path = join(directory, 'package.json')
  writeFileSync(path, JSON.stringify({ name: '@deepseek-ai/dsh-cli', version }))
  return path
}

/** One complete report literal; tests override only the field under scrutiny. */
function report (overrides = {}) {
  return {
    targetVersion: '0.2.2-rc.5',
    supportedRange: '^0.2.2-rc.5',
    testedVersions: ['0.2.2-rc.5'],
    hostVersion: '0.2.2-rc.5',
    versionClass: 'tested',
    services: [],
    missingRequired: [],
    sessionReader: 'observeSession',
    runtime: { registered: true },
    refused: false,
    classCodes: ['host-version-tested'],
    diagnostics: [],
    ...overrides,
  }
}

describe('P-25: doctor-visible preflight report with class codes', () => {
  it('a tested, ready host is an ok doctor entry per class code', () => {
    const entries = hostPreflightDiagnostics(report())
    const summary = entries.find(entry => entry.check === 'host.preflight')
    assert.ok(summary !== undefined)
    assert.equal(summary.severity, 'ok')
    assert.match(summary.detail, /tested/)
    assert.match(summary.detail, /refused=false/)
    const tested = entries.find(entry => entry.check === 'host.preflight.class:host-version-tested')
    assert.ok(tested !== undefined, 'every class code must be visible in the doctor surface')
    assert.equal(tested.severity, 'ok')
  })

  it('an admitted-but-untested host produces a mandatory structured warning (not only a log line)', () => {
    const entries = hostPreflightDiagnostics(report({
      hostVersion: '0.2.2-rc.6',
      versionClass: 'untested-in-range',
      classCodes: ['host-version-untested'],
      diagnostics: [{ code: 'host-version-untested', severity: 'warning', message: 'compat gate unproven' }],
    }))
    const untested = entries.find(entry => entry.check === 'host.preflight.class:host-version-untested')
    assert.ok(untested !== undefined)
    assert.equal(untested.severity, 'warning')
    assert.equal(entries.find(entry => entry.check === 'host.preflight').severity, 'warning')
  })

  it('a missing required service is a typed error visible in the doctor, with the refusal named', () => {
    const entries = hostPreflightDiagnostics(report({
      missingRequired: ['connection'],
      refused: true,
      refusalCode: 'missing-required-service:connection',
      classCodes: ['host-version-tested', 'host-service-missing:connection'],
    }))
    const missing = entries.find(entry => entry.check === 'host.preflight.class:host-service-missing:connection')
    assert.ok(missing !== undefined)
    assert.equal(missing.severity, 'error')
    const summary = entries.find(entry => entry.check === 'host.preflight')
    assert.equal(summary.severity, 'error')
    assert.match(summary.detail, /missing-required-service:connection/)
  })

  it('the optional productTelemetry gap is a doctor warning, not an omission', () => {
    const entries = hostPreflightDiagnostics(report({
      classCodes: ['host-version-tested', 'host-service-optional-missing:productTelemetry'],
      diagnostics: [{ code: 'host-service-optional-missing:productTelemetry', severity: 'warning', message: 'optional host service "productTelemetry" is not mounted' }],
    }))
    const optional = entries.find(entry => entry.check === 'host.preflight.class:host-service-optional-missing:productTelemetry')
    assert.ok(optional !== undefined)
    assert.equal(optional.severity, 'warning')
  })

  it('createHostPreflight computes the class codes from the live host shape', () => {
    const context = fakeContext({ ...fullServices(), profileContext: { installAnchor: anchorWith('0.2.2-rc.5') } })
    const live = createHostPreflight(context, { registered: true })
    assert.deepEqual([...live.classCodes], ['host-version-tested', 'host-service-optional-missing:productTelemetry'])
    const entries = hostPreflightDiagnostics(live)
    for (const code of live.classCodes) {
      assert.ok(entries.some(entry => entry.check === `host.preflight.class:${code}`), `missing doctor entry for ${code}`)
    }
  })

  it('source guard: removing the doctor mapping turns the preflight report unreadable (mutation control)', () => {
    const source = readFileSync(join(REPOSITORY, 'packages/controller/src/index.ts'), 'utf8')
    assert.match(source, /export function hostPreflightDiagnostics \(report: HostPreflightReport\): readonly DiagnosticReport\[\]/)
    assert.match(source, /hostPreflightDiagnostics\(\): readonly DiagnosticReport\[\]/, 'the service must expose the doctor view')
    assert.match(source, /return hostPreflightDiagnostics\(report\)/, 'the service method must call the mapping')
    assert.ok(HOST_REQUIRED_SERVICES.length > 0)
  })
})

describe('P-27: opt-in read-only sessionQuery diagnostic', () => {
  const readOnlyCodes = Object.freeze(Object.values(SESSION_QUERY_DIAGNOSTICS_CODES))

  it('the event name and the code vocabulary are stable', () => {
    assert.equal(SESSION_QUERY_DIAGNOSTICS_EVENT, 'mywork/session-query-diagnostics')
    assert.deepEqual([...readOnlyCodes].sort(), [
      'SESSION_QUERY_DIAGNOSTICS_DISABLED',
      'SESSION_QUERY_LISTING_UNAVAILABLE',
      'SESSION_QUERY_READ_FAILED',
      'SESSION_QUERY_READ_OK',
      'SESSION_QUERY_UNAVAILABLE',
    ])
  })

  it('flag off: the probe performs no service lookup at all and reports disabled', async () => {
    let lookups = 0
    const context = { get () { lookups += 1; throw new Error('flag-off must not touch the host context') } }
    const disabled = await collectSessionQueryDiagnostics(context, false)
    assert.equal(lookups, 0, 'a disabled diagnostic must not read any service')
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.status, 'disabled')
    assert.equal(disabled.code, SESSION_QUERY_DIAGNOSTICS_CODES.disabled)
    const attached = sessionQueryDiagnosticsDisabled(123)
    assert.equal(attached.status, 'disabled')
    assert.equal(attached.checkedAt, 123)
    assert.equal(attached.readOnly, true)
  })

  it('flag on + capability: calls only the read-only listing and reports its count', async () => {
    const calls = []
    const context = fakeContext({
      sessionQuery: {
        listSessions: async signal => { calls.push('listSessions'); assert.ok(signal instanceof AbortSignal); return [{}, {}, {}] },
        observeSession: async () => { calls.push('observeSession'); throw new Error('must not be called for a listing probe') },
        create: () => { calls.push('create'); throw new Error('writer reached') },
        append: () => { calls.push('append'); throw new Error('writer reached') },
      },
    })
    const probe = await collectSessionQueryDiagnostics(context, true)
    assert.deepEqual(calls, ['listSessions'], 'the probe must call the read-only listing exactly once')
    assert.equal(probe.status, 'ok')
    assert.equal(probe.code, SESSION_QUERY_DIAGNOSTICS_CODES.ok)
    assert.equal(probe.readOnly, true)
    assert.deepEqual({ ...probe.capabilities }, { listSessions: true, observeSession: true })
    assert.deepEqual({ ...probe.sessions }, { count: 3 })
  })

  it('flag on + absent capability: typed refusal with the stable code', async () => {
    const absent = await collectSessionQueryDiagnostics(fakeContext({}), true)
    assert.equal(absent.status, 'refused')
    assert.equal(absent.code, SESSION_QUERY_DIAGNOSTICS_CODES.unavailable)
    assert.match(String(absent.reason), /sessionQuery/)

    const observeOnly = await collectSessionQueryDiagnostics(fakeContext({ sessionQuery: { observeSession: async () => ({}) } }), true)
    assert.equal(observeOnly.status, 'ok')
    assert.equal(observeOnly.code, SESSION_QUERY_DIAGNOSTICS_CODES.listingUnavailable)
    assert.deepEqual({ ...observeOnly.capabilities }, { listSessions: false, observeSession: true })
  })

  it('a failing read is a typed refusal, never a fake success', async () => {
    const context = fakeContext({ sessionQuery: { listSessions: async () => { throw new Error('persistence offline') } } })
    const failed = await collectSessionQueryDiagnostics(context, true)
    assert.equal(failed.status, 'refused')
    assert.equal(failed.code, SESSION_QUERY_DIAGNOSTICS_CODES.readFailed)
    assert.match(String(failed.reason), /persistence offline/)
  })

  it('source guard: the probe body is read-only and reached from apply() behind the flag', () => {
    const sessionSource = readFileSync(join(REPOSITORY, 'packages/controller/src/dsh-session.ts'), 'utf8')
    const match = /export async function collectSessionQueryDiagnostics[\s\S]*?\n\}/.exec(sessionSource)
    assert.ok(match !== null, 'the probe function must exist')
    const body = match[0]
    assert.match(body, /listSessions\.call\(query, signal\)/, 'the probe must use the read-only listing')
    assert.doesNotMatch(body, /\.(create|append|delete|write|update|remove|mark|cancel)[A-Za-z]*\(/, 'no writer may appear in the probe')
    const indexSource = readFileSync(join(REPOSITORY, 'packages/controller/src/index.ts'), 'utf8')
    assert.match(indexSource, /config\?\.sessionQueryDiagnostics === true/, 'the flag must gate the probe')
    assert.match(indexSource, /attachSessionQueryDiagnostics\(report\)/)
    assert.match(indexSource, /SESSION_QUERY_DIAGNOSTICS_EVENT, report/)
  })
})
