/** Check delivered manifests against the compatibility implementation of the pinned DSH source target. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [flag, checkout] = process.argv.slice(2)
assert.equal(flag, '--dsh-checkout', 'usage: node scripts/verify-dsh-compatibility.mjs --dsh-checkout PATH')
assert.ok(checkout, 'an explicit source target is required')
const root = resolve(checkout)
assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  'b830ec950faba0a46dda564be3e2d854afed94f1')
const { evaluatePluginCompatibility } = await import(pathToFileURL(resolve(root, 'packages/boot/app-boot/src/plugin-compatibility.ts')).href)
for (const pkg of ['controller', 'web']) {
  const manifest = JSON.parse(readFileSync(new URL(`../packages/${pkg}/package.json`, import.meta.url)))
  for (const version of ['0.2.0-rc.2', '0.2.1-rc.4', '0.2.1-rc.5', '0.2.1', '0.2.2-alpha.2', '0.3.0']) {
    const refused = evaluatePluginCompatibility(manifest, {}, version)
    assert.equal(refused === undefined, version === '0.2.1-rc.5', `${pkg} on ${version}`)
    if (refused) assert.deepEqual(refused.requirements, { 'engines.dsh': '0.2.1-rc.5' })
  }
}
console.log('DSH compatibility: PASS (pinned target implementation, 12 verdicts)')
