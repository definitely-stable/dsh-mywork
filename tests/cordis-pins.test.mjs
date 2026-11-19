/**
 * P-12 Cordis pin enforcement: DSH 0.2.2-rc.5 ships Cordis 4.1.0 (campaign plan §3.1:
 * Cordis 4.0.5→4.1.0, loader 1.0.6→1.1.0, include 1.0.10→1.1.0). MyWork declares that
 * release in exactly two places — the root devDependency (the single installed
 * instance for the workspace) and the controller manifest (devDependency + peer).
 *
 * Before this file nothing asserted those declarations (W2 `sub-06-version-pins.md`
 * §3 recorded the same class for the DSH target: version literals with no gate),
 * so a silent revert to `^4.0.2`/`4.0.5` — which still installs fine and still
 * admits 4.1.0 through the range — stayed green. The mutation is only visible
 * when the peer range must START at the tested release rather than merely admit it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative) => JSON.parse(readFileSync(resolve(ROOT, relative), 'utf8'))

/** Cordis release the DSH 0.2.2-rc.5 platform ships (plan §3.1 BREAKS). */
const CORDIS_VERSION = '4.1.0'

/** The compatibility range a delivered bundle declares for that release. */
const CORDIS_PEER_RANGE = `^${CORDIS_VERSION}`

const root = read('package.json')
const controller = read('packages/controller/package.json')
const web = read('packages/web/package.json')

test('P-12 root and controller install the same exact Cordis release', () => {
  assert.equal(root.devDependencies?.['@deepseek-ai/cordis'], CORDIS_VERSION,
    `root devDependencies must pin @deepseek-ai/cordis ${CORDIS_VERSION} (the DSH 0.2.2 platform release)`)
  assert.equal(controller.devDependencies?.['@deepseek-ai/cordis'], CORDIS_VERSION,
    `controller devDependencies must pin @deepseek-ai/cordis ${CORDIS_VERSION}`)
})

test('P-12 the delivered controller peer range starts at the pinned Cordis release', () => {
  assert.equal(controller.peerDependencies?.['@deepseek-ai/cordis'], CORDIS_PEER_RANGE,
    `controller peer must be "${CORDIS_PEER_RANGE}"; an older range such as "^4.0.2" merely admits `
    + 'the release without claiming it as the tested one')
})

test('P-12 the web bundle does not declare a second Cordis instance', () => {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.equal(web[field]?.['@deepseek-ai/cordis'], undefined,
      `web: ${field} must not declare @deepseek-ai/cordis; the host owns the single Cordis instance `
      + '(boundaries allowlist, W5 F-15)')
  }
})
