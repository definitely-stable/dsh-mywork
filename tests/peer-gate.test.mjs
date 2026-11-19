import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

import { PINNED_NODE } from '../scripts/check-runtime.mjs'
import { SUPPORTED_RANGE } from '../scripts/dsh-target.mjs'

const manifest = pkg => JSON.parse(readFileSync(new URL(`../${pkg}/package.json`, import.meta.url)))
const text = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
// S5-03: the runtime gate owns the pin; Node 22.19.0 links SQLite 3.50.4
// without the WAL-reset fix and is no longer an accepted floor.
const nodeRange = `^${PINNED_NODE}`
/** The historical runtime the negative CI job must keep refusing. */
const REFUSED_NODE = '22.19.0'

/** `jobs:` of the CI workflow as job id → the job's lines (plain text, no YAML parser). */
function workflowJobs() {
  const lines = text('.github/workflows/ci.yml').split(/\r?\n/)
  const jobs = new Map()
  let inJobs = false
  let current
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inJobs = line.trim() === 'jobs:'
      current = undefined
      continue
    }
    const header = inJobs ? /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line) : null
    if (header !== null) {
      current = header[1]
      jobs.set(current, [])
    } else if (current !== undefined) {
      jobs.get(current).push(line)
    }
  }
  return jobs
}

/** Every `node-version:` value a job sets, quotes stripped. */
function nodeVersions(jobLines) {
  return jobLines
    .map(line => /^\s*node-version:\s*['"]?([^'"\s#]+)['"]?/.exec(line))
    .filter(match => match !== null)
    .map(match => match[1])
}

test('the development workspace and delivered bundles share the supported Node floor', () => {
  for (const pkg of ['.', 'packages/controller', 'packages/web']) {
    assert.equal(manifest(pkg).engines.node, nodeRange, pkg)
  }
})

test('every production CI job runs the pin the runtime gate enforces', () => {
  const jobs = workflowJobs()
  for (const job of ['build-test', 'beads-backend', 'profile']) {
    assert.ok(jobs.has(job), `ci.yml has no ${job} job`)
    const versions = nodeVersions(jobs.get(job))
    assert.ok(versions.length > 0, `${job} sets no node-version`)
    for (const version of versions) assert.equal(version, PINNED_NODE, job)
  }
  assert.ok(jobs.has('node22-refusal'), 'ci.yml has no node22-refusal job')
  assert.deepEqual(nodeVersions(jobs.get('node22-refusal')), [REFUSED_NODE])
})

test('the README names the same pin', () => {
  const readme = text('README.md')
  assert.ok(readme.includes(`Node.js ${PINNED_NODE}`), `README must name Node.js ${PINNED_NODE}`)
  assert.ok(readme.includes(`\`${nodeRange}\``), `README must name engines ${nodeRange}`)
})

test('only the delivered bundles declare the supported DSH range', () => {
  for (const pkg of readdirSync(new URL('../packages/', import.meta.url))) {
    const value = manifest(`packages/${pkg}`)
    if (['controller', 'web'].includes(pkg)) {
      assert.equal(value.engines.dsh, SUPPORTED_RANGE)
      assert.equal(value.peerDependencies['@deepseek-ai/dsh'], value.engines.dsh)
    } else {
      assert.equal(value.peerDependencies?.['@deepseek-ai/dsh'], undefined)
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      assert.equal(value[field]?.['@deepseek-ai/dsh'], undefined, `${pkg}: ${field} must not install a second Harness`)
    }
  }
})
