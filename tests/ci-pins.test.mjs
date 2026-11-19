/**
 * P-04 CI pins: the workflow is the executable half of the DSH target policy,
 * and this file keeps it from drifting. The repository has no YAML dependency,
 * so `ci.yml` is parsed as text; the assertions are about executed `run:`
 * bodies and job blocks, never about comment prose.
 *
 * Covered here (plan P-04, D-02/D-06, E-01/E-02):
 *   - the installed DSH CLI is exactly the target from `scripts/dsh-target.mjs`;
 *   - a CI step compares the installed CLI with that same single source;
 *   - both source-tree verify gates have CI steps (conditional: source checkout
 *     is local/staging only — the limitation is documented in the workflow);
 *   - the Node-22 refusal job is still present and still refuses (D-06/P-08);
 *   - every acceptance job runs on the pinned Node patch.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CLI_PIN, NODE_VERSION, TARGET_VERSION } from '../scripts/dsh-target.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workflowPath = '.github/workflows/ci.yml'
const ci = readFileSync(resolve(ROOT, workflowPath), 'utf8')
const lines = ci.split(/\r?\n/)

/** The Node patch the negative-control job must keep refusing (D-06/P-08). */
const REFUSED_NODE = '22.19.0'

/** Jobs that must run the acceptance runtime. */
const ACCEPTANCE_JOBS = ['build-test', 'beads-backend', 'profile']

/**
 * Job blocks of the workflow: top-level keys of the `jobs:` mapping, each with
 * the lines that belong to it.
 * @returns {Map<string, string[]>} job name → body lines.
 */
function workflowJobs() {
  const start = lines.findIndex(line => /^jobs:\s*$/.test(line))
  assert.notEqual(start, -1, `${workflowPath} has no jobs: mapping`)
  const jobs = new Map()
  let current
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (/^\S/.test(line)) break
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
    if (header !== null) {
      current = header[1]
      jobs.set(current, [])
      continue
    }
    if (current !== undefined) jobs.get(current).push(line)
  }
  return jobs
}

/**
 * Every `key: value` scalar in a body, quotes stripped.
 * @param {string[]} body - lines of a job or of the whole workflow.
 * @param {string} key - the scalar key.
 * @returns {string[]} the values.
 */
function scalars(body, key) {
  const pattern = new RegExp(`^\\s*${key}:\\s*['"]?([^'"\\s#]+)['"]?`)
  return body.map(line => pattern.exec(line)).filter(match => match !== null).map(match => match[1])
}

/**
 * Bodies of every executed `run:` command in a workflow (plain scalars and
 * block scalars alike).
 *
 * Comment lines are NOT executed: a line whose trim starts with `#` and a plain
 * scalar value that starts with `#` are dropped, so a commented-out step can
 * never satisfy a pin/gate assertion (V-M0 MAJOR §3.1). The docstring of this
 * file promises "never about comment prose"; that promise is implemented here.
 *
 * @param {string} source - the workflow file.
 * @returns {string[]} the command bodies.
 */
function runBodies(source) {
  const sourceLines = source.split(/\r?\n/)
  const bodies = []
  let blockIndent = -1
  let body = []
  const flush = () => {
    if (blockIndent < 0) return
    bodies.push(body.join('\n'))
    blockIndent = -1
    body = []
  }
  sourceLines.forEach(line => {
    const indent = /^ */.exec(line)[0].length
    if (blockIndent >= 0) {
      if (line.trim() === '' || indent > blockIndent) {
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
      body = []
      return
    }
    const scalar = value.replace(/^(['"])(.*)\1$/, '$2')
    if (!scalar.trim().startsWith('#')) bodies.push(scalar)
  })
  flush()
  return bodies
}

const jobs = workflowJobs()
const runs = runBodies(ci)
const executed = runs.join('\n')

test('P-04 the CI installs the exact target CLI and no other DSH pin', () => {
  assert.ok(executed.includes(`npm install -g ${CLI_PIN}`),
    `CI must install the exact target CLI (${CLI_PIN})`)
  const pins = [...ci.matchAll(/@deepseek-ai\/dsh@([0-9A-Za-z.-]+)/g)].map(match => match[1])
  assert.ok(pins.length > 0, 'CI must pin the DSH CLI explicitly, not float it')
  for (const version of pins) {
    assert.equal(version, TARGET_VERSION,
      `stale DSH CLI pin ${version}; the target is ${TARGET_VERSION} from scripts/dsh-target.mjs`)
  }
  assert.ok(!ci.includes('@deepseek-ai/dsh@0.2.1-rc.5'),
    'the retired exact pin must not survive in CI')
})

test('P-04 a CI step checks the installed CLI against the single source', () => {
  const checks = runs.filter(body => body.includes('scripts/dsh-target.mjs') && body.includes('dsh --version'))
  assert.ok(checks.length > 0,
    'no CI step compares the installed dsh CLI with TARGET_VERSION from scripts/dsh-target.mjs')
  assert.ok(checks.some(body => /\bthrow\b/.test(body)),
    'the CLI/single-source check must fail (throw), not warn')
})

test('P-04 both DSH source-tree verify gates have CI steps', () => {
  assert.ok(runs.length > 0, 'the workflow parser found no run bodies')
  for (const script of ['scripts/verify-dsh-build.mjs', 'scripts/verify-dsh-compatibility.mjs']) {
    assert.ok(executed.includes(`node ${script}`),
      `CI has no step invoking ${script} (E-02: an unwired gate is a deleted gate)`)
  }
  // The limitation is part of the requirement: a source checkout cannot exist on
  // a bare runner, so the step is conditional on `vars.DSH_CHECKOUT`.
  assert.match(ci, /vars\.DSH_CHECKOUT/, 'the source-gate step must be gated on vars.DSH_CHECKOUT')
  assert.match(ci, /local\/staging/i, 'the workflow must document that the source gates are local/staging only')
})

test('P-04 a commented-out call is not an executed run body (V-M0 MAJOR regression)', () => {
  // Falsification from the independent review: commenting out the real calls
  // inside the `run: |` body left the suites green. The same parser now drops
  // comment lines, and a real call is still visible (positive control).
  const synthetic = [
    'jobs:',
    '  profile:',
    '    runs-on: windows-latest',
    '    steps:',
    '      - name: commented block-scalar run body',
    '        run: |',
    '          # node scripts/verify-dsh-build.mjs --dsh-checkout C:\\target',
    '          # node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\\target',
    '          echo not-a-gate',
    '      - name: quoted comment scalar',
    "        run: '# node scripts/verify-dsh-build.mjs --dsh-checkout C:\\target'",
    '',
  ].join('\n')
  const visible = runBodies(synthetic).join('\n')
  for (const script of ['scripts/verify-dsh-build.mjs', 'scripts/verify-dsh-compatibility.mjs']) {
    assert.ok(!visible.includes(script), `a commented-out call must never count as executed: ${script}`)
  }
  const positive = runBodies([
    'jobs:',
    '  profile:',
    '    steps:',
    '      - name: real call',
    '        run: |',
    '          node scripts/verify-dsh-build.mjs --dsh-checkout C:\\target',
    '',
  ].join('\n'))
  assert.ok(positive.join('\n').includes('node scripts/verify-dsh-build.mjs'),
    'the parser must still accept a real invocation')
})

test('P-04 the Node-22 refusal negative control is alive and still refuses', () => {
  assert.ok(jobs.has('node22-refusal'), 'ci.yml has no node22-refusal job (D-06/P-08: negative control)')
  const negative = jobs.get('node22-refusal')
  assert.deepEqual(scalars(negative, 'node-version'), [REFUSED_NODE],
    'the negative-control job must keep running the refused Node line')
  assert.ok(negative.some(line => line.includes('name: node 22.19.0 — refused as production (negative)')),
    'the negative-control job lost its explanatory name')
  const body = negative.join('\n')
  assert.ok(body.includes('node scripts/check-runtime.mjs'),
    'the negative-control job no longer runs the runtime gate')
  assert.ok(body.includes('check-runtime accepted Node 22.19.0'),
    'the negative-control job lost the assertion that the gate refuses Node 22')
  assert.ok(body.includes('sqliteWalResetSafe') && body.includes('sqliteVersion'),
    'the negative-control job no longer asserts the measured SQLite refusal')
  assert.ok(body.includes('reasons'),
    'the negative-control job no longer asserts the Node-line refusal reason')
})

test('P-04 every acceptance job runs the pinned Node patch', () => {
  for (const job of ACCEPTANCE_JOBS) {
    assert.ok(jobs.has(job), `ci.yml has no ${job} job`)
    const versions = scalars(jobs.get(job), 'node-version')
    assert.ok(versions.length > 0, `${job} sets no node-version`)
    assert.deepEqual(versions, [NODE_VERSION],
      `${job} must run the pinned Node ${NODE_VERSION} (D-06)`)
  }
  const all = [...jobs.values()].flatMap(body => scalars(body, 'node-version'))
  for (const version of all) {
    assert.ok(version === NODE_VERSION || version === REFUSED_NODE,
      `unexpected Node version in CI: ${version}; no other line is claimed or refused by policy`)
  }
})

test('P-04 the workflow still has the split gates and valid basic structure', () => {
  assert.ok(!/\t/.test(ci), 'ci.yml must not contain tab indentation')
  for (const job of ['build-test', 'node22-refusal', 'beads-backend', 'profile']) {
    assert.ok(jobs.has(job), `ci.yml lost the ${job} job`)
    assert.deepEqual(scalars(jobs.get(job), 'runs-on'), ['windows-latest'],
      `${job} must keep its windows-latest runner (the scripts are Windows-specific)`)
  }
  // Gate P depends on gate L so "the CLI is missing" cannot be reported as
  // "the plugin is broken" (R-21); the dependency is part of the split.
  assert.ok(jobs.get('profile').some(line => /^\s*needs:\s*build-test\s*$/.test(line)),
    'the profile gate must keep `needs: build-test` (R-21 split)')
})
