/**
 * P-03/E-02 wiring: a verify gate that no npm script and no CI step invokes is
 * effectively deleted. W2 `sub-06-version-pins.md` §3 found exactly that — both
 * DSH gates carried the strongest checks in the repository (exact SHA, exact
 * version, twelve admission verdicts) and never ran automatically, so their
 * drift was silent. This file turns that finding into a failing test: it parses
 * the root manifest and the workflow as data, so a comment or an example can
 * never satisfy it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { TARGET_COMMIT, TARGET_VERSION } from '../scripts/dsh-target.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative) => readFileSync(resolve(ROOT, relative), 'utf8')
const scripts = JSON.parse(read('package.json')).scripts ?? {}
const workflow = read('.github/workflows/ci.yml')

/** The two source-tree gates and the npm script each is reachable through. */
const GATES = [
  { npm: 'verify:dsh-build', script: 'scripts/verify-dsh-build.mjs' },
  { npm: 'verify:dsh-compat', script: 'scripts/verify-dsh-compatibility.mjs' },
]

/**
 * A YAML scalar as it reads, with a matching surrounding quote pair removed.
 * @param {string} value - the raw scalar.
 * @returns {string} the scalar value.
 */
function unquote(value) {
  const quote = value[0]
  if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
    return value.slice(1, -1)
  }
  return value
}

/**
 * Every `run:` body of the workflow, with its 1-based line of the `run:` key.
 *
 * The workflow is scanned line by line, not parsed as YAML: the repository has
 * no YAML dependency and `ci.yml` uses only two shapes — plain scalars and block
 * scalars. Unlike `tests/runner-canon.test.mjs` (which needs shell scalars only),
 * block-scalar bodies are kept here, because a multi-line PowerShell step is
 * still a step: a gate invoked inside one is wired, and one that is not must be
 * reported missing.
 *
 * Comment lines are NOT part of a body: a line whose trim starts with `#` is
 * never executed, so it must not satisfy the gate assertions (V-M0 MAJOR §3.1 —
 * `# node scripts/verify-...` inside a `run: |` body is a disabled gate, not a
 * wired one). The same rule applies to a plain scalar `run: '# …'`.
 *
 * @param {string} source - the workflow file.
 * @returns {{ line: number, body: string }[]} the executed command bodies.
 */
function workflowRuns(source) {
  const lines = source.split(/\r?\n/)
  const runs = []
  let blockIndent = -1
  let blockStart = 0
  let body = []
  const flush = () => {
    if (blockIndent < 0) return
    runs.push({ line: blockStart, body: body.join('\n') })
    blockIndent = -1
    body = []
  }
  lines.forEach((line, index) => {
    const indent = /^ */.exec(line)[0].length
    if (blockIndent >= 0) {
      if (line.trim() === '' || indent > blockIndent) {
        // Comment lines inside the body are not executed: keep them out of the
        // text the gate assertions search.
        if (!line.trim().startsWith('#')) body.push(line)
        return
      }
      flush()
    }
    const match = /^\s*(?:-\s*)?run:\s*(.*)$/.exec(line)
    if (match === null) return
    const value = match[1].trim()
    if (value === '' || /^[|>]/.test(value)) {
      blockIndent = indent
      blockStart = index + 1
      body = []
      return
    }
    const scalar = unquote(value)
    if (!scalar.trim().startsWith('#')) runs.push({ line: index + 1, body: scalar })
  })
  flush()
  return runs
}

const runs = workflowRuns(workflow)
const executed = runs.map(run => run.body).join('\n')

test('P-03 each DSH verify gate has a root npm script that invokes it', () => {
  for (const gate of GATES) {
    assert.ok(Object.hasOwn(scripts, gate.npm), `root package.json has no ${gate.npm} script: the gate has no canonical caller`)
    assert.ok(scripts[gate.npm].includes(gate.script), `scripts.${gate.npm} does not invoke ${gate.script}`)
  }
  assert.ok(scripts['verify:dsh-target']?.includes('tests/dsh-target.test.mjs'),
    'scripts.verify:dsh-target must run the P-01 enforcement test')
  assert.ok(scripts['verify:dsh'] !== undefined, 'root package.json must expose a verify:dsh aggregate')
  for (const file of ['tests/dsh-target.test.mjs', 'tests/dsh-gates-wiring.test.mjs']) {
    assert.ok(scripts['verify:dsh'].includes(file), `scripts.verify:dsh must invoke ${file}`)
  }
})

test('P-03 CI executes each DSH verify gate in a run step, not a comment', () => {
  // Non-vacuous parser: a canonical command that must stay in the workflow has
  // to be visible to this scan before the gate assertions below mean anything.
  assert.ok(runs.length > 0, 'the workflow parser found no run steps')
  assert.ok(executed.includes('node scripts/check-runtime.mjs'),
    'workflow parser sanity: the production runtime gate is not visible as a run body')
  for (const gate of GATES) {
    assert.ok(executed.includes(`node ${gate.script}`),
      `CI has no run step invoking \`node ${gate.script}\`: E-02 counts that gate as deleted`)
  }
})

test('P-03 a commented-out gate call does not count as executed (V-M0 MAJOR regression)', () => {
  // Falsification from the independent review: replace the real calls inside a
  // `run: |` body with `# node scripts/...` and the suite stayed green. A
  // synthetic workflow is parsed with the same helper, so this cannot recur.
  const synthetic = [
    'jobs:',
    '  profile:',
    '    runs-on: windows-latest',
    '    steps:',
    '      - name: commented block-scalar run body',
    '        run: |',
    '          # node scripts/verify-dsh-build.mjs --dsh-checkout C:\\target',
    '          # node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\\target',
    '      - name: quoted comment scalar',
    "        run: '# node scripts/verify-dsh-build.mjs --dsh-checkout C:\\target'",
    '',
  ].join('\n')
  const parsed = workflowRuns(synthetic)
  const visible = parsed.map(run => run.body).join('\n')
  for (const gate of GATES) {
    assert.ok(!visible.includes(gate.script), `a commented-out call must never count as executed: ${gate.script}`)
  }
  // Positive control: the same helper DOES see a real call, so the assertion
  // above is not passing because the parser silently drops every body.
  const positive = workflowRuns([
    'jobs:',
    '  profile:',
    '    steps:',
    '      - name: real call',
    '        run: |',
    '          node scripts/verify-dsh-build.mjs --dsh-checkout C:\\target',
    '',
  ].join('\n'))
  assert.ok(positive.map(run => run.body).join('\n').includes('node scripts/verify-dsh-build.mjs'),
    'the parser must still accept a real invocation')
})

test('P-03 the gates derive from scripts/dsh-target.mjs instead of copying the target', () => {
  for (const gate of GATES) {
    const source = read(gate.script)
    assert.match(source, /from '\.\/dsh-target\.mjs'/, `${gate.script} must import the single source (E-01)`)
    assert.ok(!source.includes(`'${TARGET_VERSION}'`) && !source.includes(`"${TARGET_VERSION}"`),
      `${gate.script} must not hardcode the target version; import TARGET_VERSION`)
    assert.ok(!source.includes(`'${TARGET_COMMIT}'`) && !source.includes(`"${TARGET_COMMIT}"`),
      `${gate.script} must not hardcode the target SHA; import TARGET_COMMIT`)
    for (const retired of ['b830ec95', '0.2.1-rc.5']) {
      assert.ok(!source.includes(`'${retired}`) && !source.includes(`"${retired}`),
        `${gate.script} still carries the retired pin literal ${retired}`)
    }
    assert.ok(source.includes('--dsh-checkout'), `${gate.script} must require an explicit --dsh-checkout`)
  }
  const compatibility = read('scripts/verify-dsh-compatibility.mjs')
  assert.ok(compatibility.includes('plugin-compatibility.ts'),
    'verify-dsh-compatibility.mjs must import the real admission implementation from the checkout')
  assert.ok(compatibility.includes('evaluatePluginCompatibility'),
    'verify-dsh-compatibility.mjs must call the real evaluatePluginCompatibility')
})

test('P-03/F-05 verify-profile refuses the 0.2.2 silent-skip classes', () => {
  const source = read('scripts/verify-profile.mjs')
  const markers = /const INACTIVE_MARKERS = \[([\s\S]*?)\]/.exec(source)
  assert.ok(markers !== null, 'verify-profile.mjs must declare INACTIVE_MARKERS')
  for (const marker of ['did not activate', 'failed to import', 'cannot resolve profile bundle', 'skipping profile bundle']) {
    assert.ok(markers[1].includes(`'${marker}'`), `INACTIVE_MARKERS lost "${marker}" (F-05)`)
  }
  const activeRows = /const REQUIRED_ACTIVE_ROWS = \[([\s\S]*?)\]/.exec(source)
  assert.ok(activeRows !== null, 'verify-profile.mjs must declare the rows that must stay active (F-05)')
  for (const rowId of ['mywork-controller', 'mywork-web']) {
    assert.ok(activeRows[1].includes(`'${rowId}'`), `REQUIRED_ACTIVE_ROWS lost ${rowId} (F-05)`)
  }
  assert.match(source, /expectRowActive\(composed\.stdout, rowId\)/,
    'the disabled-row check must run against the composed --dump-config output')
  assert.ok(source.includes('disabled'), 'the F-05 check must inspect the row-level disabled field')
})
