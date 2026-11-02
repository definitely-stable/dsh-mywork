/** Read-only preflight for the pinned source installation; never restores legacy overlays. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [flag, checkout, ...extra] = process.argv.slice(2)
assert.ok(flag === '--dsh-checkout' && checkout && extra.length === 0,
  'usage: node scripts/verify-dsh-build.mjs --dsh-checkout PATH')
const root = resolve(checkout)
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
assert.equal(git('rev-parse', 'HEAD'), 'b830ec950faba0a46dda564be3e2d854afed94f1', 'wrong DSH revision')
assert.equal(git('status', '--porcelain'), '', 'DSH source checkout must be clean')
assert.equal(JSON.parse(readFileSync(resolve(root, 'package.json'))).version, '0.2.1-rc.5')
assert.ok(readFileSync(resolve(root, 'pnpm-lock.yaml')).equals(
  readFileSync(resolve(root, 'node_modules/.pnpm/lock.yaml'))), 'installed dependency lock differs')
for (const canary of [
  'apps/web/dist/index.html',
  'packages/api/job-controller/lib/client.js',
  'packages/typert/loader/lib/index.js',
  'packages/settings/settings/lib/index.js',
]) assert.ok(existsSync(resolve(root, canary)), `missing build artifact: ${canary}`)

const { readClientBuildRecord, repositoryClientBuildEnvironment } = await import(
  pathToFileURL(resolve(root, 'scripts/client-build-environment.ts')).href)
const record = readClientBuildRecord(root, repositoryClientBuildEnvironment(root, {}))
console.log(`DSH preflight: PASS (0.2.1-rc.5, ${record.artifacts.fileCount} verified client artifacts)`)
