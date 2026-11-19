import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { SUPPORTED_RANGE } from '../scripts/dsh-target.mjs'

test('both delivered MyWork bundles declare the supported DSH range (D-02)', () => {
  for (const pkg of ['controller', 'web']) {
    const manifest = JSON.parse(readFileSync(new URL(`../packages/${pkg}/package.json`, import.meta.url)))
    assert.equal(manifest.engines?.dsh, SUPPORTED_RANGE, pkg)
    assert.equal(manifest.peerDependencies['@deepseek-ai/dsh'], SUPPORTED_RANGE, pkg)
    assert.equal(manifest.dsh?.engines, undefined, 'nested dsh.engines is ignored by the Host')
  }
})
