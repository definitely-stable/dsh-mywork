import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

const manifest = pkg => JSON.parse(readFileSync(new URL(`../${pkg}/package.json`, import.meta.url)))
// S5-03: Node 24.22.1 is the pinned production runtime; Node 22.19.0 links
// SQLite 3.50.4 without the WAL-reset fix and is no longer an accepted floor.
const nodeRange = '^24.22.1'

test('the development workspace and delivered bundles share the supported Node floor', () => {
  for (const pkg of ['.', 'packages/controller', 'packages/web']) {
    assert.equal(manifest(pkg).engines.node, nodeRange, pkg)
  }
})

test('only the delivered bundles declare the exact tested DSH release', () => {
  for (const pkg of readdirSync(new URL('../packages/', import.meta.url))) {
    const value = manifest(`packages/${pkg}`)
    if (['controller', 'web'].includes(pkg)) {
      assert.equal(value.engines.dsh, '0.2.1-rc.5')
      assert.equal(value.peerDependencies['@deepseek-ai/dsh'], value.engines.dsh)
    } else {
      assert.equal(value.peerDependencies?.['@deepseek-ai/dsh'], undefined)
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      assert.equal(value[field]?.['@deepseek-ai/dsh'], undefined, `${pkg}: ${field} must not install a second Harness`)
    }
  }
})
