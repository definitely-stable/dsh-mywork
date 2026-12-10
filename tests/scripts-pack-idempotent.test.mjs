/**
 * `packController` has to survive being run twice in a row.
 *
 * `pnpm pack` writes a version-deterministic file name and silently overwrites
 * an existing tarball, so the original "diff the set of names before and after"
 * check saw zero new files on a re-run and threw
 * `pack: expected exactly one new tarball … found []`. These tests exercise the
 * real packer, because the defect lived in the interaction with `pnpm pack`
 * rather than in a pure function.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { packBeads, packController, tarballName } from '../scripts/pack.mjs'

/** Repository root, derived here so the suite does not need a built workspace. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Directory of the controller bundle package. */
const controllerDir = join(repoRoot, 'packages', 'controller')

/** Directory of the beads adapter bundle package. */
const beadsDir = join(repoRoot, 'packages', 'beads-adapter')

/**
 * The controller manifest, the single source of the packed version: deriving the
 * leftover's name from it (rather than restating a version literal) is what keeps
 * this test able to fail when the package version moves (P-02, E-01).
 */
const controllerManifest = JSON.parse(readFileSync(join(controllerDir, 'package.json'), 'utf8'))

/**
 * The beads adapter manifest, the single source of the packed version: deriving
 * the leftover's name from it (rather than restating a version literal) is what
 * keeps this test able to fail when the package version moves (P-02, E-01).
 */
const beadsManifest = JSON.parse(readFileSync(join(beadsDir, 'package.json'), 'utf8'))

test('packController returns an existing non-empty tarball on two consecutive runs', () => {
  const first = packController()
  assert.ok(existsSync(first), `first run must produce a tarball, got ${first}`)
  assert.ok(statSync(first).size > 0, 'first run must not produce an empty tarball')

  const second = packController()
  assert.ok(existsSync(second), `second run must produce a tarball, got ${second}`)
  assert.ok(statSync(second).size > 0, 'second run must not produce an empty tarball')
  assert.equal(second, first, 'both runs pack the same deterministic path')
})

test('packBeads returns an existing non-empty tarball on two consecutive runs', () => {
  const first = packBeads()
  assert.ok(existsSync(first), `first run must produce a tarball, got ${first}`)
  assert.ok(statSync(first).size > 0, 'first run must not produce an empty tarball')

  const second = packBeads()
  assert.ok(existsSync(second), `second run must produce a tarball, got ${second}`)
  assert.ok(statSync(second).size > 0, 'second run must not produce an empty tarball')
  assert.equal(second, first, 'both runs pack the same deterministic path')
})

test('a leftover same-named tarball in the package directory does not break a run', () => {
  // This is exactly the state a crashed or manual `pnpm pack` leaves behind:
  // the version-derived name the packer itself will write, already occupied.
  const leftover = join(controllerDir, tarballName(controllerManifest))
  writeFileSync(leftover, '', 'utf8')
  assert.ok(existsSync(leftover), 'precondition: the same-named tarball exists')

  const produced = packController()
  assert.equal(basename(produced), basename(leftover), 'the packer writes the version-derived name it cleaned up')
  assert.equal(existsSync(leftover), false, 'the stale leftover is removed before packing')
  assert.ok(existsSync(produced), 'the run must still produce its tarball')
  assert.ok(statSync(produced).size > 0, 'the produced tarball must not be empty')
})

test('packBeads removes a leftover same-named tarball before packing', () => {
  // This is exactly the state a crashed or manual `pnpm pack` leaves behind:
  // the version-derived name the packer itself will write, already occupied.
  const leftover = join(beadsDir, tarballName(beadsManifest))
  writeFileSync(leftover, '', 'utf8')
  assert.ok(existsSync(leftover), 'precondition: the same-named tarball exists')

  const produced = packBeads()
  assert.equal(basename(produced), basename(leftover), 'the packer writes the version-derived name it cleaned up')
  assert.equal(existsSync(leftover), false, 'the stale leftover is removed before packing')
  assert.ok(existsSync(produced), 'the run must still produce its tarball')
  assert.ok(statSync(produced).size > 0, 'the produced tarball must not be empty')
})
