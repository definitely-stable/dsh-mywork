import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '../../../..')
const temp = join(root, '.tmp')
const hash = value => createHash('sha256').update(value).digest('hex')
const corePath = join(root, 'packages/core/lib/index.js')
const controllerPath = join(root, 'packages/controller/lib/index.js')
const originalCore = readFileSync(corePath, 'utf8')
const originalController = readFileSync(controllerPath, 'utf8')
const patch = (text, from, to) => {
  assert.equal(text.split(from).length, 2, `mutation must match once: ${from}`)
  return text.replace(from, to)
}
const cases = [
  {
    name: 'cache', bundle: originalCore,
    from: '"inputTokens",\n\t\t"cacheReadTokens",', to: '"inputTokens",\n\t\t"ignoredCacheReadTokens",',
    test: 'tests/budget.test.mjs', pattern: 'cache buckets join',
    copy(source) { return source.replace("import { contracts, core } from './lib/fixtures.mjs'", "import { contracts } from '../tests/lib/fixtures.mjs'\nimport * as core from './t05c-negative-cache-bundle.mjs'") },
  },
  {
    name: 'slot', bundle: originalController,
    from: 'await ledger.calls.acquire(identity, request?.signal);', to: '/* negative control: bypass slot acquisition and dispatch validation */',
    test: 'tests/model-request.test.mjs', pattern: 'stream boundary refuses missing reservation',
    copy(source) { return source.replaceAll("from './lib/", "from '../tests/lib/")
      .replace("join(repoRoot, 'packages', 'controller', 'lib', 'index.js')", "join(repoRoot, '.tmp', 't05c-negative-slot-bundle.mjs')")
      .replace("scratchDshHome('model-request')", "scratchDshHome('t05c-negative-slot')")
      .replace("join(repoRoot, '.tmp', 'model-request')", "join(repoRoot, '.tmp', 't05c-negative-slot')") },
  },
  {
    name: 'projection', bundle: originalController,
    from: 'const budgeted = deps.budgets?.project(candidates) ?? candidates;', to: 'const budgeted = candidates;',
    test: 'tests/scheduler-budget-projection.test.mjs', pattern: 'real scheduler admits a new task',
    copy(source) { return source.replaceAll("from './lib/", "from '../tests/lib/")
      .replace("'packages/controller/lib/index.js'", "'.tmp/t05c-negative-projection-bundle.mjs'")
      .replace("join(repoRoot, '.tmp', 'scheduler-budget-projection'", "join(repoRoot, '.tmp', 't05c-negative-projection'") },
  },
]
mkdirSync(temp, { recursive: true })
for (const control of cases) {
  const bundle = join(temp, `t05c-negative-${control.name}-bundle.mjs`)
  const test = join(temp, `t05c-negative-${control.name}.test.mjs`)
  writeFileSync(bundle, patch(control.bundle, control.from, control.to))
  writeFileSync(test, control.copy(readFileSync(join(root, control.test), 'utf8')))
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=${control.pattern}`, test], { cwd: root, encoding: 'utf8' })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  writeFileSync(join(temp, `t05c-negative-${control.name}.log`), output)
  assert.equal(result.status, 1, `${control.name}: mutation must fail its regression; ${output}`)
  assert.match(output, /AssertionError/, `${control.name}: must fail behavior assertion, not loading`)
  console.log(`${control.name}: expected regression failure, exit ${result.status}`)
}
assert.equal(hash(readFileSync(corePath, 'utf8')), hash(originalCore))
assert.equal(hash(readFileSync(controllerPath, 'utf8')), hash(originalController))
console.log(`original bundles unchanged; core=${hash(originalCore)}; controller=${hash(originalController)}`)
