/**
 * The plan-citation gate must keep biting in the mode CI can actually run (R-52),
 * and it must be anchored to the single target module (E-01).
 *
 * The gate's input corpus lives in `.work/plan-v0.3`, which a checkout may or
 * may not carry: it is tracked since 2026-10-03, but a copy of the repository
 * without it is still a legal input. A scope that reports green while checking
 * nothing is exactly the failure the CI wiring was meant to remove, so every
 * scope has to bite. Each case here runs the real script from a throwaway
 * repository root, so the assertions are about behaviour (exit codes, reported
 * scope, reported target source) rather than about the script's text:
 *
 *   - corpus absent → `scope=repository-only`, still a real check of README.md;
 *   - a stale citation in that README → exit 1, so the CI half is not decorative;
 *   - an explicitly requested corpus that is missing → exit 2, still fail-closed;
 *   - corpus present → `scope=full`, positive controls bite when the delta
 *     document stops naming the runtime;
 *   - the retired `0.2.1-rc.5` target is a finding wherever an active document
 *     states it without a historical marker, and excused where it is marked;
 *   - a `--dsh-checkout` overrides the repository target and is labelled as the
 *     target source; without one the run says explicitly that its positive
 *     controls are repository-scoped, never silently self-referential.
 *
 * The gate imports its target from `scripts/dsh-target.mjs`; the fixture writes
 * its own synthetic copy of that module, so these assertions cannot drift with
 * the plan's real platform pin (the values stay deliberately synthetic).
 *
 * Everything is written under one temporary prefix this suite creates and
 * removes; the repository, the live profile and `$DSH_HOME` are not involved.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after } from 'node:test'

import { runCaptured } from '../scripts/lib/process.mjs'

/** Temporary repositories created by this suite, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-plancite-'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const gateSource = join(repoRoot, 'scripts', 'check-plan-citations.mjs')

/** The superseded peer range the gate exists to keep out of the surface. */
const SUPERSEDED_RANGE = '>=0.1.7-rc.2 <0.2.0'

/**
 * The range that replaced the one above on 2026-10-03 and was itself retired by
 * D-02 of campaign 29 (V-M0 §3.2): the gate must treat it like the older form.
 */
const RETIRED_RANGE = '>=0.1.7-rc.2 <0.3.0-0'

/** Synthetic target values: deliberately unlike the repository's own pin. */
const FIXTURE_TARGET_VERSION = '0.0.0-test'
const FIXTURE_TARGET_COMMIT = 'a'.repeat(40)
const FIXTURE_BASELINE_VERSION = '0.0.0-old'
const FIXTURE_BASELINE_COMMIT = 'b'.repeat(40)
const FIXTURE_DELTA = '02-PLATFORM-DELTA-test.md'

after(() => {
  for (const dir of tempDirs) {
    // Refuse anything this suite did not create, then delete best-effort.
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Git with fixture-local identity, so a temporary checkout needs no user config.
 * @param {string[]} args - git arguments after the identity options.
 * @param {string} cwd - working directory.
 * @returns {string} trimmed stdout.
 */
function git(args, cwd) {
  return execFileSync(
    'git',
    ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', ...args],
    { cwd, encoding: 'utf8' },
  ).trim()
}

/**
 * Create a minimal source checkout: a repository root whose HEAD and manifest
 * version are what the gate must read when `--dsh-checkout` is given.
 * @param {string} root - the fixture repository root.
 * @returns {{ path: string, version: string, commit: string }} the checkout facts.
 */
function createCheckout(root) {
  const path = join(root, 'checkout')
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'package.json'), '{\n  "name": "fixture-dsh",\n  "version": "9.9.9-checkout"\n}\n')
  git(['init', '-q'], path)
  git(['add', '-A'], path)
  git(['commit', '-q', '-m', 'fixture checkout'], path)
  return { path, version: '9.9.9-checkout', commit: git(['rev-parse', 'HEAD'], path) }
}

/**
 * Build a throwaway repository root holding the gate and its tracked surfaces.
 * @param {{ readme?: string, version?: string, commit?: string, corpus?: boolean,
 *   deltaNamesVersion?: boolean, corpusStale?: boolean, manifestStale?: boolean,
 *   corpusDoc?: string, corpusDocName?: string, checkout?: boolean }} [options]
 *   surface text, corpus shape and whether to create a source checkout.
 * @returns {{ root: string, run: (args: string[]) => { status: number | undefined, stdout: string, stderr: string },
 *   checkout?: { path: string, version: string, commit: string }, deltaCommit: string, deltaVersion: string }}
 *   the root, a runner that executes the copied gate inside it, and the values the
 *   positive-control delta document will carry.
 */
function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(root)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  const gate = join(root, 'scripts', 'check-plan-citations.mjs')
  writeFileSync(gate, readFileSync(gateSource, 'utf8'))
  // The gate imports its target from `./dsh-target.mjs`; a synthetic fixture
  // module keeps the gate's single-source contract on test while the values stay
  // deliberately unlike the plan's real platform pin.
  const checkout = options.checkout === true ? createCheckout(root) : undefined
  const deltaVersion = options.version ?? checkout?.version ?? FIXTURE_TARGET_VERSION
  const deltaCommit = (options.commit ?? checkout?.commit ?? FIXTURE_TARGET_COMMIT).slice(0, 9)
  writeFileSync(join(root, 'scripts', 'dsh-target.mjs'), [
    `export const TARGET_VERSION = '${deltaVersion}'`,
    `export const TARGET_COMMIT = '${options.commit ?? checkout?.commit ?? FIXTURE_TARGET_COMMIT}'`,
    `export const DELTA_DOC = '.work/plan-v0.3/${FIXTURE_DELTA}'`,
    `export const BASELINE_VERSION = '${FIXTURE_BASELINE_VERSION}'`,
    `export const BASELINE_COMMIT = '${FIXTURE_BASELINE_COMMIT}'`,
    '',
  ].join('\n'))
  writeFileSync(join(root, 'README.md'), options.readme ?? '# fixture\n\nNo platform citations here.\n')
  for (const manifest of ['packages/controller/package.json', 'packages/web/package.json']) {
    mkdirSync(join(root, dirname(manifest)), { recursive: true })
    const stale = options.manifestStale === true && manifest === 'packages/controller/package.json'
    writeFileSync(
      join(root, manifest),
      stale
        ? `{\n  "name": "fixture",\n  "version": "1.0.0",\n  "peer": "${SUPERSEDED_RANGE}"\n}\n`
        : '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n',
    )
  }
  if (options.corpus === true) {
    const planDir = join(root, '.work', 'plan-v0.3')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(
      join(planDir, '01-MASTER-PLAN.md'),
      options.corpusStale === true
        ? `# fixture master\n\n## §1.4 Delta\n\nThe peer range ${SUPERSEDED_RANGE} is in force.\n`
        : '# fixture master\n\n## 1.4 Delta\n\nSee §1.4.\n',
    )
    writeFileSync(
      join(planDir, FIXTURE_DELTA),
      options.deltaNamesVersion === false
        ? `runtime commit ${deltaCommit}, version withheld\n`
        : `runtime commit ${deltaCommit} at version ${deltaVersion}\n`,
    )
    if (options.corpusDoc !== undefined) {
      writeFileSync(join(planDir, options.corpusDocName ?? '30-CARD-EDITS.md'), options.corpusDoc)
    }
  }
  let runIndex = 0
  const run = args => {
    runIndex += 1
    return runCaptured(process.execPath, [gate, ...args], {
      cwd: root,
      env: process.env,
      logDir: join(root, 'logs'),
      logName: `run-${String(runIndex)}`,
    })
  }
  return { root, run, checkout, deltaCommit, deltaVersion }
}

test('without the corpus the gate reports repository-only scope and still checks the README', () => {
  const { run } = fixture()
  const result = run([])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /scope=repository-only/)
  assert.match(result.stdout, /control\(skipped\)/)
  assert.match(result.stdout, /check-plan-citations: PASS \(scope=repository-only\)/)
  // The positive controls keep their repository scope explicit; a run without a
  // checkout must never look like a runtime-anchored verification.
  assert.match(result.stdout, /target=repository/)
  assert.match(result.stdout, /repository-scoped/)
})

test('a stale citation in the README fails the repository-only scope', () => {
  const { run } = fixture({ readme: `# fixture\n\nPeer range ${SUPERSEDED_RANGE} is in force.\n` })
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /superseded-range: README\.md:3/)
  assert.match(result.stdout, /FAIL \(1 findings, 0 control failures\)/)
})

test('an explicitly requested corpus that is missing stays a hard error', () => {
  const { run } = fixture()
  const result = run(['--plan-dir', join(tmpdir(), TEMP_PREFIX, 'absent')])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /plan directory not found/)
  assert.match(result.stderr, /fail-closed/)
})

test('with the corpus present the gate reports full scope and the repository target source', () => {
  const { run } = fixture({ corpus: true })
  const result = run([])
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, /scope=full/)
  assert.match(result.stdout, /target=repository/)
  assert.doesNotMatch(result.stdout, /control\(skipped\)/)
  assert.match(result.stdout, /check-plan-citations: PASS \(scope=full\)/)
})

test('full scope fails when the delta document stops naming the runtime version', () => {
  const { run } = fixture({ corpus: true, deltaNamesVersion: false })
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /control: the delta document does not name the current version 0\.0\.0-test/)
  assert.match(result.stdout, /FAIL \(0 findings, 1 control failures\)/)
})

test('full scope still fails on a stale citation inside the corpus', () => {
  const { run } = fixture({ corpus: true, corpusStale: true })
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /superseded-range: 01-MASTER-PLAN\.md:5/)
  assert.match(result.stdout, /FAIL \(1 findings, 0 control failures\)/)
})

test('the workspace manifests are scanned in either scope', () => {
  const { run } = fixture({ manifestStale: true })
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /superseded-range: packages\/controller\/package\.json:4/)
})

test('an unmarked retired-target citation in an active document fails the gate', () => {
  const { run } = fixture({
    corpus: true,
    corpusDoc: '# fixture card edits\n\n'
      + `The retired target ${FIXTURE_BASELINE_VERSION} is still in force.\n`
      + `The old commit ${FIXTURE_BASELINE_COMMIT.slice(0, 9)} is still the pin.\n`,
  })
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /retired-version-unmarked: 30-CARD-EDITS\.md:3/)
  assert.match(result.stdout, /retired-commit-unmarked: 30-CARD-EDITS\.md:4/)
  assert.match(result.stdout, /FAIL \(2 findings, 0 control failures\)/)
})

test('the retired target may be cited where the line says it is historical', () => {
  const { run } = fixture({
    corpus: true,
    corpusDoc: '# fixture card edits\n\n'
      + `Историческая база: ${FIXTURE_BASELINE_VERSION} — предыдущая цель, заменена.\n`
      + `Прежний commit ${FIXTURE_BASELINE_COMMIT.slice(0, 9)} остаётся negative control.\n`,
  })
  const result = run([])
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, /check-plan-citations: PASS \(scope=full\)/)
})

test('an unmarked retired range in an active document fails the gate (V-M0 §3.2)', () => {
  const { run } = fixture({
    corpus: true,
    corpusDoc: '# fixture card edits\n\n'
      + `We still publish the peer range ${RETIRED_RANGE}.\n`,
  })
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /retired-range-unmarked: 30-CARD-EDITS\.md:3/)
  assert.match(result.stdout, /FAIL \(1 findings, 0 control failures\)/)
})

test('the retired range may be cited where the line says it is historical (V-M0 §3.2)', () => {
  const { run } = fixture({
    corpus: true,
    corpusDoc: '# fixture card edits\n\n'
      + `Историческое состояние: ${RETIRED_RANGE} — диапазон снят кампанией 29.\n`,
  })
  const result = run([])
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, /check-plan-citations: PASS \(scope=full\)/)
})

test('a checkout is the target source and its commit is the positive control', () => {
  const { run, checkout } = fixture({ corpus: true, checkout: true })
  assert.ok(checkout !== undefined)
  const result = run(['--dsh-checkout', checkout.path])
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, /target=checkout/)
  assert.match(result.stdout, new RegExp(`version=${checkout.version.replaceAll('.', '\\.')}`))
  assert.match(result.stdout, new RegExp(`commit=${checkout.commit.slice(0, 9)}`))
})

test('a checkout whose HEAD the delta document does not name fails the positive control', () => {
  const { run, checkout } = fixture({ corpus: true, checkout: true })
  assert.ok(checkout !== undefined)
  // Move the checkout's HEAD so the fixture delta document (written before the
  // move) no longer names it. The gate must follow the tree, not its constants.
  writeFileSync(join(checkout.path, 'later.txt'), 'later\n')
  git(['add', '-A'], checkout.path)
  git(['commit', '-q', '-m', 'later'], checkout.path)
  const result = run(['--dsh-checkout', checkout.path])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /control: the delta document does not name the current commit/)
})
