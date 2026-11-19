/**
 * Check the delivered manifests against the REAL admission implementation of the
 * pinned DSH source target.
 *
 * The verdicts are not a local semver reimplementation: `evaluatePluginCompatibility`
 * is imported from the checkout passed as `--dsh-checkout`, whose HEAD and
 * app-boot version are asserted first. A green run is therefore a statement
 * about that exact source commit (W2 sub-06: the old gate was a set of exact
 * strings that silently kept saying `0.2.1-rc.5` after the platform moved).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  ADMITTED_UNTESTED,
  RUNTIME_REFUSED,
  SUPPORTED_RANGE,
  TARGET_COMMIT,
  TARGET_TAG,
  TARGET_VERSION,
  TESTED_VERSIONS,
} from './dsh-target.mjs'

const [flag, checkout, ...extra] = process.argv.slice(2)
assert.equal(flag, '--dsh-checkout', 'usage: node scripts/verify-dsh-compatibility.mjs --dsh-checkout PATH')
assert.ok(checkout, 'an explicit source target is required (--dsh-checkout PATH)')
assert.equal(extra.length, 0, `unexpected trailing arguments: ${JSON.stringify(extra)}`)

const root = resolve(checkout)
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
assert.equal(git('rev-parse', 'HEAD'), TARGET_COMMIT,
  `--dsh-checkout must be the ${TARGET_TAG} source commit (${TARGET_COMMIT})`)
assert.equal(JSON.parse(readFileSync(resolve(root, 'packages/boot/app-boot/package.json'), 'utf8')).version,
  TARGET_VERSION, 'the checkout is not the target app-boot release')

const { evaluatePluginCompatibility, getDshRuntimeVersion } = await import(
  pathToFileURL(resolve(root, 'packages/boot/app-boot/src/plugin-compatibility.ts')).href)

// The imported admission code must report the target version for this checkout.
// Otherwise the SHA and the version claims disagree and every verdict below
// would be about a runtime this file does not name.
assert.equal(getDshRuntimeVersion(), TARGET_VERSION, 'app-boot reports a different runtime version')

const verdicts = []
for (const pkg of ['controller', 'web']) {
  const manifest = JSON.parse(readFileSync(new URL(`../packages/${pkg}/package.json`, import.meta.url)))
  assert.equal(manifest.engines?.dsh, SUPPORTED_RANGE,
    `${pkg}: engines.dsh must be ${SUPPORTED_RANGE} (D-02); subscribe the gate to the declared range`)

  // accepted-tested: the versions this repository has runtime evidence for.
  for (const version of TESTED_VERSIONS) {
    const refusal = evaluatePluginCompatibility(manifest, {}, version)
    assert.equal(refusal, undefined,
      `${pkg} must be accepted on tested ${version}; the real admission code refused: `
      + JSON.stringify(refusal?.requirements))
    verdicts.push(`${pkg}@${version}: accepted-tested`)
  }
  // refused: every historical target and the next minor line stays a negative
  // control (0.2.1-rc.5 is the old exact pin — it must not silently pass again).
  for (const version of RUNTIME_REFUSED) {
    const refusal = evaluatePluginCompatibility(manifest, {}, version)
    assert.notEqual(refusal, undefined,
      `${pkg} must REFUSE ${version} (negative control), but the real admission code accepted it`)
    assert.deepEqual(refusal.requirements, { 'engines.dsh': SUPPORTED_RANGE },
      `${pkg} on ${version}: refusal must name the declared range, got ${JSON.stringify(refusal.requirements)}`)
    verdicts.push(`${pkg}@${version}: refused`)
  }
  // accepted-untested: admitted by the range (includePrerelease) but with no
  // repository evidence. The list is a policy statement, not proof: any of
  // these requires a re-run of this gate before it can be claimed (R-2).
  for (const version of ADMITTED_UNTESTED) {
    const refusal = evaluatePluginCompatibility(manifest, {}, version)
    assert.equal(refusal, undefined,
      `${pkg}: ${version} is listed as admitted-untested, but the real admission code refuses it; `
      + 'ADMITTED_UNTESTED is stale (R-2)')
    verdicts.push(`${pkg}@${version}: accepted-untested (policy, not evidence)`)
  }
}

console.log(
  `DSH compatibility: PASS (${TARGET_VERSION} @ ${TARGET_COMMIT.slice(0, 10)}; `
  + `${verdicts.length} real admission verdicts across controller/web)`,
)
for (const verdict of verdicts) console.log(`  ${verdict}`)
