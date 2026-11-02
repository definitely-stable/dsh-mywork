/**
 * Runner canon: the root scripts and CI enter the workspace the same way
 * (R-06, design §D7, FREEZE-reject §2.5).
 *
 * The defect R-06 records is a *nested* bare `pnpm`. The old `check` was
 * `pnpm run typecheck && pnpm run build && …` — a chain that re-entered the
 * package manager instead of calling the steps it names, so a machine on which
 * `pnpm` is not directly resolvable (corepack shims, a frozen global install)
 * failed the gate although every step in it is callable. The canon is one way
 * in, through the launcher the repository already requires: `corepack pnpm -r
 * run …`, and self-contained `node …` for the scripts that take no package
 * manager at all.
 *
 * Everything here is asserted on *parsed values* — the `scripts` object of the
 * root manifest and the scalar `run:` bodies of the workflow — and never on the
 * text of a file. `scripts/*.mjs` and the workflow comments say `pnpm run build`
 * in prose; a text scan would report that as the defect, and prose cannot break
 * a build. A block scalar (`run: |`) is a shell script rather than a step body
 * and is skipped for the same reason.
 *
 * The parse is asserted to be non-empty and to have found the canon, so a
 * matcher that silently stopped matching cannot make this file vacuously green.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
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

/** How a root script reaches the package manager inside the workspace. */
const CANON_PREFIX = 'corepack pnpm -r run '

/** The five scripts R-06 translated; each must still route through pnpm. */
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

test('the root scripts parse, and the canon is among them', () => {
  const values = Object.values(scripts)
  assert.ok(values.length > 0, 'parsed no root scripts at all')

  // Non-vacuity: the rules below only mean something if the parsed set actually
  // contains pnpm-naming values and at least one canonical one. A parse that
  // returned nothing would satisfy "no offenders" without proving anything.
  const namingPnpm = Object.entries(scripts).filter(([, value]) => /\bpnpm\b/.test(value))
  assert.ok(namingPnpm.length > 0,
    'no root script names pnpm; the parse is empty rather than the canon complete')
  assert.ok(values.some(value => value.startsWith(CANON_PREFIX)),
    `no root script starts with "${CANON_PREFIX}"`)

  // And the five scripts R-06 fixed must still be among them: dropping one from
  // the pnpm-naming set would otherwise make the canon rules quieter, not louder.
  for (const name of CANON_SCRIPTS) {
    assert.ok(namingPnpm.some(([key]) => key === name), `the root script "${name}" no longer names pnpm`)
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

test('the check chain still runs today\u2019s seven steps, in order, each self-contained', () => {
  const value = scripts.check
  assert.equal(typeof value, 'string', 'the root manifest has no "check" script')

  // Each segment must resolve to a root script by its value: a step quietly
  // rewritten to something no script names — or deleted — cannot hide behind a
  // shorter chain, and the order is compared, not just the membership.
  const steps = segmentsOf(value).map(segment => {
    const key = Object.keys(scripts).find(name => scripts[name] === segment)
    assert.ok(key !== undefined, `check segment names no root script: ${segment}`)
    return key
  })
  assert.deepEqual(steps, CHECK_STEPS, `check steps: ${JSON.stringify(steps)}`)

  // The defect's shape, pinned directly: no step may re-enter the package
  // manager as `pnpm run <step>`. Every segment is either the workspace canon
  // or a direct `node` call.
  for (const segment of segmentsOf(value)) {
    assert.ok(segment.startsWith('corepack pnpm ') || segment.startsWith('node '),
      `check segment is not a self-contained call: ${segment}`)
  }
})
