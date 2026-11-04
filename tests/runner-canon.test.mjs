/**
 * Root commands share the workspace lock and use the existing shell-free pnpm
 * launcher. A fixture runs the seven check phases and proves fail-fast order.
 * CI still enters through corepack; bare nested pnpm remains forbidden (R-06).
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const workflowPath = join(repoRoot, '.github', 'workflows', 'ci.yml')
if (!existsSync(workflowPath)) {
  throw new Error('runner canon tests: missing .github/workflows/ci.yml')
}

const rootManifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
const scripts = rootManifest.scripts ?? {}
const workflowSource = readFileSync(workflowPath, 'utf8')

/** How CI enters the package manager. */
const CANON_PREFIX = 'corepack pnpm -r run '

/** The five package-manager operations covered by the workspace runner. */
const CANON_SCRIPTS = ['build', 'typecheck', 'check', 'pack:local', 'verify:profile']

/**
 * The steps the `check` chain runs, in the order it runs them. The runtime
 * gate (S5-03) goes first: nothing after it means anything on a refused runtime.
 */
const CHECK_STEPS = ['check:runtime', 'typecheck', 'build', 'smoke', 'test', 'check:plan', 'check:ledgers']

/**
 * `pnpm` used as a command word: `pnpm run …`, but not a path component such as
 * `scripts/pnpm-x.mjs`, which names no invocation.
 */
const PNPM_COMMAND = /(?:^|[\s&|;("'])pnpm(?=[\s&|;)"']|$)/

/**
 * The command segments of one script value.
 *
 * `&&` is the only separator the root scripts use, and splitting on it is what
 * makes a nested bare `pnpm` visible at all: a value-level `startsWith` accepts
 * `corepack pnpm -r run build && pnpm run smoke`, which is the same defect one
 * segment later.
 */
function segmentsOf(value) {
  return value
    .split('&&')
    .map(segment => segment.trim())
    .filter(segment => segment !== '')
}

/** Segments that invoke `pnpm` as a command while bypassing `corepack`. */
function barePnpmSegments(value) {
  return segmentsOf(value).filter(segment => {
    // Mask the legitimately canonical occurrences first: what remains is a
    // second way into the same package manager, which the canon forbids.
    const masked = segment.replace(/corepack\s+pnpm(?=\s|$)/g, 'corepack __canon__')
    return PNPM_COMMAND.test(masked)
  })
}

/** A YAML scalar as it reads, with a matching surrounding quote pair removed. */
function unquote(value) {
  const quote = value[0]
  if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
    return value.slice(1, -1)
  }
  return value
}

/**
 * Scalar `run:` bodies of the workflow, with their 1-based line numbers.
 *
 * The workflow is scanned line by line, not parsed as YAML: the repository has
 * no YAML dependency, and `ci.yml` uses only two shapes — plain scalars and
 * block scalars. A block scalar's body is shell, so it is skipped until the
 * first non-empty line indented no deeper than its own key.
 */
function scalarRuns(source) {
  const lines = source.split(/\r?\n/)
  const runs = []
  let blockIndent = -1
  lines.forEach((line, index) => {
    const indent = /^ */.exec(line)[0].length
    if (blockIndent >= 0) {
      if (line.trim() === '' || indent > blockIndent) return
      blockIndent = -1
    }
    const match = /^\s*(?:-\s*)?run:\s*(.*)$/.exec(line)
    if (match === null) return
    const value = match[1].trim()
    if (value === '' || /^[|>]/.test(value)) {
      blockIndent = indent
      return
    }
    runs.push({ line: index + 1, value: unquote(value) })
  })
  return runs
}

const workflowRuns = scalarRuns(workflowSource)

test('root workspace commands use one lock and the self-contained runner', () => {
  const modes = { build: 'build', typecheck: 'typecheck', check: 'check', 'pack:local': 'pack', 'verify:profile': 'verify-profile' }
  for (const name of CANON_SCRIPTS) {
    assert.equal(scripts[name], `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs ${modes[name]}`)
  }
})

test('every root script that names pnpm reaches it through corepack, not a nested pnpm', () => {
  const offenders = []
  for (const [name, value] of Object.entries(scripts)) {
    if (!/\bpnpm\b/.test(value)) continue
    const bare = barePnpmSegments(value)
    // The canon's rule, stated at value level: a script that names pnpm either
    // starts from the canon prefix or does not invoke pnpm as a command at all.
    if (!value.startsWith(CANON_PREFIX) && bare.length > 0) {
      offenders.push(`scripts.${name} = ${value}`)
      continue
    }
    // The teeth the defect needs, stated at segment level. This is the rule the
    // old `check` failed: its first segment was already a bare `pnpm`.
    for (const segment of bare) {
      offenders.push(`scripts.${name} segment = ${segment}`)
    }
  }
  assert.deepEqual(offenders, [],
    `root scripts invoking a bare pnpm: ${JSON.stringify(offenders, null, 2)}`)
})

test('every workflow step that names pnpm invokes the same canon', () => {
  assert.ok(workflowRuns.length > 0, 'parsed no scalar run: bodies from the workflow')
  const namingPnpm = workflowRuns.filter(({ value }) => /\bpnpm\b/.test(value))
  assert.ok(namingPnpm.length > 0,
    'no workflow step names pnpm; the parse is empty rather than the workflow canonical')
  // The canon of the workflow is the same canon, on the other carrier (§6
  // criterion 10: CI uses the same entry point).
  assert.ok(namingPnpm.some(({ value }) => value.startsWith(CANON_PREFIX)),
    `no workflow step starts with "${CANON_PREFIX}"; steps naming pnpm: ` +
      JSON.stringify(namingPnpm, null, 2))

  const offenders = namingPnpm
    .filter(({ value }) => !value.startsWith('corepack pnpm'))
    .map(({ line, value }) => `ci.yml:${line}: ${value}`)
  assert.deepEqual(offenders, [],
    `workflow steps invoking a bare pnpm: ${JSON.stringify(offenders, null, 2)}`)
})

test('the check runner executes all seven steps in order and stops at a failed step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mywork-check-chain-'))
  try {
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true })
    copyFileSync(join(repoRoot, 'scripts/workspace.mjs'), join(dir, 'scripts/workspace.mjs'))
    copyFileSync(join(repoRoot, 'scripts/lib/process.mjs'), join(dir, 'scripts/lib/process.mjs'))
    const output = join(dir, 'steps.jsonl'), fake = join(dir, 'pnpm.mjs')
    const record = "import {appendFileSync} from 'node:fs'; const step=STEP; appendFileSync(process.env.CHAIN_LOG,JSON.stringify({step,args:process.argv.slice(2)})+'\\n'); if(process.env.CHAIN_FAIL===step)process.exit(7)"
    writeFileSync(fake, record.replace('STEP', 'process.argv[process.argv.indexOf("run")+1]'))
    const files = { 'check-runtime.mjs': 'check:runtime', 'smoke.mjs': 'smoke', 'run-tests.mjs': 'test', 'check-plan-citations.mjs': 'check:plan', 'ledger-sync.mjs': 'check:ledgers', 'pack.mjs': 'pack', 'verify-profile.mjs': 'profile' }
    for (const [file, step] of Object.entries(files)) writeFileSync(join(dir, 'scripts', file), record.replace('STEP', JSON.stringify(step)))
    for (const fail of ['', 'smoke']) {
      writeFileSync(output, '')
      const result = spawnSync(process.execPath, [join(dir, 'scripts/workspace.mjs'), 'check'], { encoding: 'utf8', env: { ...process.env, npm_execpath: fake, CHAIN_LOG: output, CHAIN_FAIL: fail } })
      assert.equal(result.status, fail ? 7 : 0, result.stderr)
      const rows = readFileSync(output, 'utf8').trim().split('\n').map(row => JSON.parse(row))
      assert.deepEqual(rows.map(row => row.step), fail ? CHECK_STEPS.slice(0, 4) : CHECK_STEPS)
      for (const row of rows.filter(row => ['build', 'typecheck'].includes(row.step))) {
        assert.deepEqual(row.args, ['-r', '--workspace-concurrency=1', 'run', row.step])
      }
      if (!fail) assert.deepEqual(rows.at(-1).args, ['--strict', '--scope', 'repository-only'])
    }
    for (const [mode, args, expectedSteps] of [
      ['verify-profile', ['--keep', '--dsh-bin', 'C:/tool folder/dsh.exe'], ['build', 'profile']],
      ['pack', ['--fixture-option'], ['build', 'pack']],
      ['build', ['--watch'], ['build']],
      ['typecheck', ['--pretty', 'false'], ['typecheck']],
      ['test', ['tests/one file.test.mjs'], ['test']],
      ['check', ['--fixture-option'], CHECK_STEPS],
    ]) {
      writeFileSync(output, '')
      const result = spawnSync(process.execPath, [join(dir, 'scripts/workspace.mjs'), mode, ...args], { encoding: 'utf8', env: { ...process.env, npm_execpath: fake, CHAIN_LOG: output, CHAIN_FAIL: '' } })
      assert.equal(result.status, 0, result.stderr)
      const rows = readFileSync(output, 'utf8').trim().split('\n').map(row => JSON.parse(row))
      assert.deepEqual(rows.map(row => row.step), expectedSteps, mode)
      const prefix = ['build', 'typecheck'].includes(mode) ? ['-r', '--workspace-concurrency=1', 'run', mode]
        : mode === 'check' ? ['--strict', '--scope', 'repository-only'] : []
      assert.deepEqual(rows.at(-1).args, [...prefix, ...args], `${mode} preserves CLI arguments`)
      if (mode === 'check') assert.deepEqual(rows.find(row => row.step === 'test').args, ['tests/**/*.test.mjs'])
    }
  } finally {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir(), 'mywork-check-chain-')))
    rmSync(dir, { recursive: true, force: true })
  }
})
