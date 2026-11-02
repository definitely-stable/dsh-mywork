import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('both delivered MyWork bundles explicitly require the tested DSH release', () => {
  for (const pkg of ['controller', 'web']) {
    const manifest = JSON.parse(readFileSync(new URL(`../packages/${pkg}/package.json`, import.meta.url)))
    assert.equal(manifest.engines?.dsh, '0.2.1-rc.5', pkg)
    assert.equal(manifest.peerDependencies['@deepseek-ai/dsh'], '0.2.1-rc.5', pkg)
    assert.equal(manifest.dsh?.engines, undefined, 'nested dsh.engines is ignored by the Host')
  }
})
