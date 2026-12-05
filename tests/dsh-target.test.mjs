/**
 * P-01 enforcement: the target is declared once (`scripts/dsh-target.mjs`) and
 * every surface that must agree with it is checked here.
 *
 * RED-first by design: this file is the executable specification for P-02
 * (manifests), P-04 (CI) and P-06 (README). Before those slices land, the
 * failure is evidence that the check has teeth; after them it must be green.
 * Do not weaken an assertion to make a red run pass — fix the surface it points at.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ADMITTED_UNTESTED,
  BASELINE_COMMIT,
  BASELINE_VERSION,
  CLI_PIN,
  NODE_VERSION,
  RUNTIME_REFUSED,
  SUPPORTED_RANGE,
  TARGET_COMMIT,
  TARGET_TAG,
  TARGET_VERSION,
  TESTED_VERSIONS,
} from '../scripts/dsh-target.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(read(rel))
const BUNDLES = ['controller', 'web']

test('Windows target launcher returns the exit code of either CLI entry', { skip: process.platform !== 'win32' }, t => {
  const checkout = mkdtempSync(join(tmpdir(), 'mywork-dsh-launcher-'))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  for (const directory of ['apps/cli/src', 'apps/cli/lib', 'node_modules/tsx']) {
    mkdirSync(join(checkout, directory), { recursive: true })
  }
  writeFileSync(join(checkout, 'package.json'), '{"type":"module"}')
  writeFileSync(join(checkout, 'node_modules/.modules.yaml'), '')
  writeFileSync(join(checkout, 'node_modules/tsx/package.json'), '{"exports":{"./esm":"./esm.mjs"}}')
  writeFileSync(join(checkout, 'node_modules/tsx/esm.mjs'), '')
  for (const entry of ['apps/cli/src/bin.ts', 'apps/cli/lib/bin.js']) {
    writeFileSync(join(checkout, entry), 'process.exitCode = Number(process.argv[2])\n')
  }
  const launcher = join(ROOT, '.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/start-target.cmd')
  for (const mode of ['source', 'built']) {
    const env = {
      ...process.env,
      DSH_HOME: join(checkout, 'scratch-home'),
      DSH_CHECKOUT: checkout,
      DSH_TARGET_NODE: process.execPath,
      DSH_TARGET_SKIP_HEAD_CHECK: '1',
      DSH_TARGET_CLI_MODE: mode,
    }
    for (const exitCode of [0, 7]) {
      const result = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${launcher}" ${exitCode}"`], {
        env, windowsVerbatimArguments: true, encoding: 'utf8', timeout: 10_000,
      })
      assert.ifError(result.error)
      assert.equal(result.status, exitCode, `${mode} CLI: ${result.stderr}`)
    }
  }
})

test('P-01 target constants are one coherent statement', () => {
  assert.equal(TARGET_VERSION, '0.2.2-rc.5')
  assert.equal(TARGET_TAG, 'dsh-v0.2.2-rc.5')
  assert.match(TARGET_COMMIT, /^[0-9a-f]{40}$/, 'target commit must be a full 40-hex SHA')
  assert.ok(TARGET_COMMIT.startsWith('9c2670d3'), 'target commit is the 0.2.2-rc.5 tag commit')
  assert.equal(SUPPORTED_RANGE, `^${TARGET_VERSION}`, 'the admitted range is derived from the target')
  assert.ok(TESTED_VERSIONS.length > 0, 'TESTED_VERSIONS must never be empty')
  assert.ok(TESTED_VERSIONS.includes(TARGET_VERSION), 'the target itself is the tested version')
  assert.ok(!TESTED_VERSIONS.some((version) => version !== TARGET_VERSION),
    'a tested set without renewed evidence is still just the target')
  assert.ok(!ADMITTED_UNTESTED.some((version) => TESTED_VERSIONS.includes(version)),
    'admitted-untested and tested sets must not overlap')
  assert.ok(RUNTIME_REFUSED.includes(BASELINE_VERSION),
    'the retired exact pin stays a negative control instead of being forgotten')
  assert.ok(RUNTIME_REFUSED.includes('0.3.0'), 'the next minor line must be refused')
  assert.ok(!RUNTIME_REFUSED.includes(TARGET_VERSION), 'the target cannot be refused')
  assert.equal(NODE_VERSION, '24.22.1', 'D-06: acceptance runs on the pinned Node patch')
  assert.equal(CLI_PIN, `@deepseek-ai/dsh@${TARGET_VERSION}`,
    'exact CLI pin is derived from the target (D-02: exact only for CI/staging)')
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/)
})

test('P-01 both delivered bundles declare the supported range (D-02)', () => {
  for (const pkg of BUNDLES) {
    const manifest = readJson(`packages/${pkg}/package.json`)
    assert.equal(manifest.engines?.dsh, SUPPORTED_RANGE, `${pkg}: engines.dsh`)
    assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh'], SUPPORTED_RANGE,
      `${pkg}: peer @deepseek-ai/dsh`)
    assert.equal(manifest.dsh?.engines, undefined,
      `${pkg}: nested dsh.engines is ignored by the Host`)
  }
})

test('P-01 CI installs the exact target CLI and carries no stale DSH pin (P-04)', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.ok(ci.includes(CLI_PIN), `CI must install ${CLI_PIN}`)
  const pins = [...ci.matchAll(/@deepseek-ai\/dsh@([0-9A-Za-z.-]+)/g)].map((match) => match[1])
  assert.ok(pins.length > 0, 'CI must pin the DSH CLI explicitly, not float it')
  for (const version of pins) {
    assert.equal(version, TARGET_VERSION, `stale DSH CLI pin in CI: ${version}`)
  }
})

test('P-01 README names the target and the range, not the retired single-version claim (P-06)', () => {
  const readme = read('README.md')
  assert.ok(readme.includes(TARGET_VERSION), `README must name ${TARGET_VERSION}`)
  assert.ok(readme.includes(SUPPORTED_RANGE), `README must state the supported range ${SUPPORTED_RANGE}`)
  assert.ok(!readme.includes('единственная целевая'),
    'README must not claim a single target version while live/staging/target differ')
})
