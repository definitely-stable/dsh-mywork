/**
 * Row-level composition of the attempt seams (plan 24 T05-A C4).
 *
 * The application never leaves `apply()`, so what a row composed is read where the
 * row itself states it: the arming's diagnostic line. A live row names the seams its
 * launch lacks (`missing-seams: …`) and does not arm; a row with every seam arms.
 * Two rows are mounted on a real Cordis context with the platform services faked:
 *
 * - `attemptRuntime: 'live'` alone composes the runtime and the per-request context
 *   port (C2), so the only seam it lacks is the isolation;
 * - with `isolation` as well (C1) nothing is missing, and the scheduler arms.
 *
 * Nothing here runs an attempt: no task graph is registered, so the armed scheduler
 * decides nothing, and the runtime proxy is never called.
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, contracts, repoRoot } from './lib/fixtures.mjs'
import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

// Before the bundle is imported: mounting opens SQLite state under `DSH_HOME`.
scratchDshHome('apply-attempt-seams')
assertScratchHome()

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)
const { Context } = await import('@deepseek-ai/cordis')

/**
 * Mount one controller row with the given configuration and return what it wrote
 * to stderr while activating.
 * @param config - the row configuration.
 */
async function mountRow(config) {
  const lines = []
  const write = process.stderr.write
  process.stderr.write = function capture(chunk, ...rest) {
    lines.push(String(chunk))
    return write.call(process.stderr, chunk, ...rest)
  }
  const ctx = new Context()
  let fiber
  try {
    await ctx.plugin({
      name: 'apply-attempt-seams:fixtures',
      apply(context) {
        context.provide(contracts.MYWORK_CLOCK_SERVICE, new adapterTesting.FakeClock(1_000))
        context.provide('llm', {
          listProviders: () => [{ id: 'opencode-go', name: 'OpenCode Go' }],
          listModels: async provider => [{ provider, id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
          resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, contextWindow: 128_000 }),
        })
        context.provide('agents', { get: () => undefined, list: () => [] })
      },
    })
    fiber = ctx.plugin(controller, { diagnostics: true, ...config })
    await fiber.await()
  } finally {
    process.stderr.write = write
  }
  return { lines: lines.join(''), service: ctx.get('myworkController'), dispose: () => fiber.dispose() }
}

test('the production row enforces its configured provider cap and exposes call-time completeness', async () => {
  const row = await mountRow({ providerConcurrency: { 'opencode-go': 2 } })
  try {
    const diagnostics = row.service.modelRequestDiagnostics()
    const provider = diagnostics.find(report => report.check === 'model-request.provider.opencode-go')
    assert.match(provider.detail, /configured: 2; enforced: true; active: 0; queued: 0; unknown: 0; peak: 0/)
    assert.equal(diagnostics.find(report => report.check === 'model-request.wall-time').severity, 'ok')
  } finally { await row.dispose() }
})

test('a live row lacks only the isolation: the context port is composed per request', async () => {
  assertScratchHome()
  const row = await mountRow({ attemptRuntime: 'live' })
  try {
    assert.match(row.lines, /scheduler not armed \(missing-seams\): isolation\n/, 'the row names the one seam it lacks')
    assert.doesNotMatch(row.lines, /missing-seams\): [^\n]*context/, 'the context seam is no longer missing')
    assert.match(row.lines, /review path not composed \(missing-seams\): evidence, isolation\n/, 'no checkout, no evidence door')
  } finally {
    await row.dispose()
  }
})

test('a live row with isolation composes every seam and arms', async () => {
  assertScratchHome()
  const repository = join(scratchRoot, 'apply-attempt-seams-repo')
  mkdirSync(repository, { recursive: true })
  const row = await mountRow({ attemptRuntime: 'live', isolation: { repository } })
  try {
    assert.doesNotMatch(row.lines, /missing-seams/, 'nothing is missing from the launch')
    assert.match(row.lines, /scheduler armed at /)
    assert.match(row.lines, /review path composed\n/, 'the checkout brings the evidence door with it')
  } finally {
    await row.dispose()
  }
})
