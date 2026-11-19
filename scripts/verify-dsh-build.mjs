/** Read-only preflight of a built DSH source checkout of the pinned target; never restores legacy overlays. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { TARGET_COMMIT, TARGET_TAG, TARGET_VERSION } from './dsh-target.mjs'

const [flag, checkout, ...extra] = process.argv.slice(2)
assert.ok(flag === '--dsh-checkout' && checkout && extra.length === 0,
  'usage: node scripts/verify-dsh-build.mjs --dsh-checkout PATH')

const root = resolve(checkout)
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const manifest = (rel) => JSON.parse(readFileSync(resolve(root, rel), 'utf8'))

// The commit SHA is the anchor (D-01/E-01): a checkout of another commit is
// evidence for another target, however similar its version string looks.
assert.equal(git('rev-parse', 'HEAD'), TARGET_COMMIT,
  `--dsh-checkout is not the ${TARGET_TAG} commit (${TARGET_COMMIT})`)
assert.equal(git('status', '--porcelain'), '', 'DSH source checkout must be clean')
// Two independent version claims: the repository release and the package whose
// admission code the compatibility gate imports. If they disagreed, the compat
// verdicts would reason about a different runtime than the one the SHA names.
assert.equal(manifest('package.json').version, TARGET_VERSION, 'DSH checkout version')
assert.equal(manifest('packages/boot/app-boot/package.json').version, TARGET_VERSION,
  'DSH app-boot version (the admission code the compat gate imports)')
// Build integrity: the installed dependency tree must be the committed lock.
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
console.log(
  `DSH preflight: PASS (${TARGET_VERSION} @ ${TARGET_COMMIT.slice(0, 10)}, `
  + `${record.artifacts.fileCount} verified client artifacts)`,
)
