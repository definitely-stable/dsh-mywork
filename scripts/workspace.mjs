#!/usr/bin/env node
/** Standard workspace checks share the existing workspace lock and build serially. */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCaptured, runPnpm } from './lib/process.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const [mode, ...args] = process.argv.slice(2)
const pnpm = (name, ...args) => ({ name, pnpm: ['-r', '--workspace-concurrency=1', 'run', name, ...args] })
const node = (name, file, ...args) => ({ name, node: [file, ...args] })
const build = pnpm('build', ...(mode === 'build' ? args : []))
const types = pnpm('typecheck', ...(mode === 'typecheck' ? args : []))
const tests = node('tests', 'scripts/run-tests.mjs', ...(mode === 'test' && args.length ? args : ['tests/**/*.test.mjs']))
const steps = {
  build: [build],
  typecheck: [types],
  test: [tests],
  check: [node('runtime', 'scripts/check-runtime.mjs'), types, build,
    node('smoke', 'scripts/smoke.mjs'), tests,
    node('plan', 'scripts/check-plan-citations.mjs'),
    node('ledgers', 'scripts/ledger-sync.mjs', '--strict', '--scope', 'repository-only', ...args)],
  pack: [build, node('pack', 'scripts/pack.mjs', ...args)],
  'verify-profile': [build, node('profile', 'scripts/verify-profile.mjs', ...args)],
}[mode]

if (!steps) {
  process.stderr.write('workspace: expected build, typecheck, test, check, pack or verify-profile\n')
  process.exitCode = 2
} else {
  const logDir = join(root, '.tmp', 'checks', String(process.pid))
  process.stdout.write(`workspace: ${mode}; logs: ${logDir}\n`)
  for (const step of steps) {
    process.stdout.write(`workspace: ${step.name}\n`)
    const options = { cwd: root, env: process.env, logDir, logName: step.name }
    const result = step.pnpm
      ? runPnpm(step.pnpm, options)
      : runCaptured(process.execPath, step.node, options)
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    if (result.error || result.status !== 0) {
      if (result.error) process.stderr.write(`workspace: ${result.error.message}\n`)
      process.exitCode = result.status || 1
      break
    }
  }
}
