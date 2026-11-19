/**
 * P-11 structural expectations: the canonical host seams of plan §6C must be
 * locatable in the pinned DSH 0.2.2-rc.5 checkout, and the MyWork mirror must be
 * classified against them. This test never boots a host: process-level evidence
 * lives in `scripts/verify-dsh-host-contract.mjs`; here we prove the seam
 * catalogue is complete and every expectation is non-vacuous.
 *
 * The checkout path comes from `--dsh-checkout`-style env `DSH_TARGET_CHECKOUT`,
 * defaulting to the campaign staging path (`C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`).
 * No live DSH profile is touched.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { SEAMS, resolveSeam } from '../scripts/verify-dsh-host-contract.mjs'

const CHECKOUT = resolve(process.env.DSH_TARGET_CHECKOUT ?? String.raw`C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`)
const REPOSITORY = resolve(import.meta.dirname, '..')

/** The canonical seam list from plan §6C, in plan order (14 entries; the slots+locale pair is one client seam). */
const CANONICAL = [
  'sessionController.inspect',
  'sessionController.resolveAgent',
  'sessionController.create',
  'sessionController.list',
  'sessionController.follow',
  'sessionController.prompt',
  'sessionController.cancel',
  'sessionController.selectModel',
  'agents.get',
  'commands.execute',
  'tokenMeter.measure',
  'llm.{listProviders,listModels,resolveModelInfo}',
  'tools.register',
  'webServer.register+connection.requestRejection',
  'productTelemetry (optional probe)',
  'client slots + locale',
  'Cordis core Service/ctx.effect/inject',
]

const checkoutAvailable = existsSync(join(CHECKOUT, 'package.json'))
const resolved = new Map()

function resolvedSeam (id) {
  if (!resolved.has(id)) {
    const seam = SEAMS.find(candidate => candidate.id === id)
    assert.ok(seam !== undefined, `seam catalogue is missing ${id}`)
    resolved.set(id, resolveSeam(CHECKOUT, REPOSITORY, seam))
  }
  return resolved.get(id)
}

describe('P-11 host-contract shape', () => {
  it('catalogue covers the canonical §6C seams without duplicates', () => {
    const ids = SEAMS.map(seam => seam.id)
    assert.equal(new Set(ids).size, ids.length, 'duplicate seam ids')
    for (const id of CANONICAL) assert.ok(ids.includes(id), `canonical seam not catalogued: ${id}`)
    assert.ok(CANONICAL.length >= 14, `expected at least 14 canonical entries, got ${CANONICAL.length}`)
    for (const seam of SEAMS) {
      assert.equal(typeof seam.target.pattern, 'string', `${seam.id} has no target pattern`)
      assert.ok(seam.target.pathspecs.length > 0, `${seam.id} has no target pathspec`)
      assert.ok(['present', 'changed', 'optional'].includes(seam.status), `${seam.id} has invalid status`)
    }
  })

  it('the pinned checkout is present for the source-level assertions', () => {
    assert.ok(checkoutAvailable, `target checkout not found: ${CHECKOUT} (set DSH_TARGET_CHECKOUT)`)
  })

  for (const id of CANONICAL) {
    it(`seam ${id} resolves against the target sources`, () => {
      assert.ok(checkoutAvailable, 'target checkout missing')
      const seam = resolvedSeam(id)
      const definition = SEAMS.find(candidate => candidate.id === id)
      if (seam.declared === 'changed') {
        assert.equal(seam.targetStatus, 'removed-as-declared',
          `${id}: expected the declared contract change to be visible (removed)`)
      } else if (seam.declared === 'optional') {
        assert.ok(['present', 'optional-absent'].includes(seam.targetStatus), `${id}: ${seam.targetStatus}`)
      } else {
        assert.equal(seam.targetStatus, 'present',
          `${id}: not found in ${definition?.target.pathspecs.join(',') ?? 'unknown pathspecs'}`)
      }
      for (const evidence of seam.target) {
        assert.match(evidence, /^(packages|vendor|apps)\/.+:\d+:/, `${id}: target evidence is not file:line: ${evidence}`)
      }
    })
  }

  it('sessionController.inspect was removed in 0.2.2 and the replacement reader exists', () => {
    assert.ok(checkoutAvailable, 'target checkout missing')
    const seam = resolvedSeam('sessionController.inspect')
    assert.equal(seam.targetStatus, 'removed-as-declared')
    assert.ok((seam.replacement ?? []).length > 0, 'expected ctx.sessionQuery.observeSession in the checkout')
  })

  it('the D-1 fix migrated the MyWork mirror off the removed inspect seam', () => {
    const seam = resolvedSeam('sessionController.inspect')
    assert.equal(seam.myworkStatus, 'missing',
      'after the P-13 fix no direct inspect call site may remain in dsh-session.ts')
    const source = readFileSync(join(REPOSITORY, 'packages/controller/src/dsh-session.ts'), 'utf8')
    assert.match(source, /readDshSession\(/, 'the reader helper must exist')
    assert.match(source, /sessionQuery\?\.observeSession/, 'the 0.2.2 fallback must exist')
  })

  it('web route mirror uses the 0.2.2 WebRoute shape (kind/path/handler)', () => {
    const source = readFileSync(join(REPOSITORY, 'packages/controller/src/web-routes.ts'), 'utf8')
    assert.match(source, /kind: 'exact'/, 'web route mirror must use kind:exact')
    assert.match(source, /handler: \(req: IncomingMessage, res: ServerResponse\)/, 'web route mirror must carry the handler pair')
    assert.doesNotMatch(source, /method: 'exact'/, 'the pre-0.2.2 `method` route field must not come back')
  })

  it('the MyWork client seam declares slots and locale exactly as the platform exposes them', () => {
    const source = readFileSync(join(REPOSITORY, 'packages/web/src/client/index.ts'), 'utf8')
    assert.match(source, /inject = \['slots', 'locale'\]/)
    assert.match(source, /slots\.inject\('sidebar\.panellist'/)
    assert.match(source, /slots\.inject\('main'/)
  })
})
