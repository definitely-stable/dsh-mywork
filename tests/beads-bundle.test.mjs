/**
 * The beads adapter's publication shape: the taskgraph row a live profile mounts
 * must actually be receivable.
 *
 * The 2026-11-19 live cutover shipped only the controller and web tarballs, so
 * the live board answered `unavailable` — a profile could reference the beads
 * row with no publication channel behind it (review lesson F-1). These tests
 * pin the shape that makes the channel real: the patch ships in the same
 * tarball that carries `./plugin`, and both stay inside the `files` allowlist
 * `pnpm pack` honours (tests/publish-manifest.test.mjs checks that generically;
 * these check the beads package's own row).
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

/** Repository root, derived here so the suite does not need a built workspace. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Directory of the beads adapter bundle package. */
const beadsDir = join(repoRoot, 'packages', 'beads-adapter')

/** The beads adapter manifest, exactly what `pnpm pack` reads. */
const manifest = JSON.parse(readFileSync(join(beadsDir, 'package.json'), 'utf8'))

test('the bundle patch inserts the taskgraph row and no memory row', () => {
  const patchPath = join(beadsDir, 'cordis.patch.yml')
  assert.ok(existsSync(patchPath), `the bundle patch must exist at ${patchPath}`)
  const patch = readFileSync(patchPath, 'utf8')
  assert.ok(patch.includes('- id: mywork-beads-taskgraph'), 'the patch must insert the taskgraph row')
  assert.ok(
    patch.includes("name: '@dsh-mywork/beads-adapter/plugin'"),
    "the row must name the package export '@dsh-mywork/beads-adapter/plugin'",
  )
  assert.equal(
    patch.includes("name: '@dsh-mywork/beads-adapter/memory-plugin'"),
    false,
    'the memory row stays opt-in; the bundle patch must not insert it',
  )
})

test('the beads manifest ships the patch and declares its own bundle', () => {
  assert.ok(Array.isArray(manifest.files), 'the manifest must declare a files allowlist')
  for (const entry of ['lib', 'cordis.patch.yml']) {
    assert.ok(manifest.files.includes(entry), `files must include ${entry}, got ${JSON.stringify(manifest.files)}`)
  }
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'the beads package is its own bundle')
})

test('the packed lib carries the module the row loads', () => {
  const plugin = join(beadsDir, 'lib', 'plugin.js')
  assert.ok(existsSync(plugin), `the row loads ./plugin, so ${plugin} must exist for the tarball to mount anything`)
})

test('the exported row name matches the package export', () => {
  assert.ok(
    manifest.exports !== undefined && './plugin' in manifest.exports,
    `exports must carry "./plugin", got ${JSON.stringify(manifest.exports)}`,
  )
})
