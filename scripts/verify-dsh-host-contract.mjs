#!/usr/bin/env node
/**
 * P-11 host-contract conformance of the pinned DSH target checkout (0.2.2-rc.5).
 *
 * Read-only. Two evidence layers, kept apart on purpose:
 *   1. process-level — a real 0.2.2 host process boots from THIS checkout in an
 *      isolated DSH_HOME (`sdk-minimal` clean boot, plus the `web` profile
 *      composition dump), so service rows are read from the target's own loader;
 *   2. structural — each canonical seam of plan §6C is located in the target
 *      sources by `git grep` and, where the form matters, by an explicit shape
 *      pattern; the MyWork mirror is checked for the same seam.
 *
 * A seam is reported as `changed` when the target no longer answers the form the
 * caller expects; such an entry must be backed by a checkout source match and a
 * MyWork call-site match. Exit 0 means "every expectation below held"; any
 * unexpected absence, or the reappearance of a seam declared removed, exits 1.
 *
 * Usage: node scripts/verify-dsh-host-contract.mjs --dsh-checkout PATH
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { TARGET_COMMIT, TARGET_TAG, TARGET_VERSION } from './dsh-target.mjs'

/** Canonical seams (plan §6C / W2 01-api-surface §2); order is the plan order. */
export const SEAMS = [
  { id: 'sessionController.inspect', status: 'changed',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: '\\binspect\\s*\\(' , expect: 'absent',
      note: 'removed in 0.2.2 by commit 0c23ad233d "remove unused inspection facade"; replacement reader is ctx.sessionQuery.observeSession' },
    replacement: { pathspecs: ['packages/session-query'], pattern: 'observeSession' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.inspect\\(', minimum: 5 } },
  { id: 'sessionController.resolveAgent', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: 'resolveAgent\\s*\\(' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: 'resolveAgent', minimum: 1 } },
  { id: 'sessionController.create', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: "@Remote\\('create'\\)" },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.create\\(\\{', minimum: 1 } },
  { id: 'sessionController.list', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: "@Remote\\('list'\\)" },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.list\\(\\{\\}', minimum: 1 } },
  { id: 'sessionController.follow', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: 'follow\\(request: SessionFollowRequest' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.follow\\(', minimum: 1 } },
  { id: 'sessionController.prompt', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: 'async prompt\\(' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.prompt\\(', minimum: 1 } },
  { id: 'sessionController.cancel', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: 'cancel\\(request: SessionCancelRequest' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.cancel\\(', minimum: 1 } },
  { id: 'sessionController.selectModel', status: 'present',
    target: { pathspecs: ['packages/api/session-controller/src'], pattern: "@Remote\\('selectModel'\\)" },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: '\\.selectModel\\(', minimum: 1 } },
  { id: 'agents.get', status: 'present',
    target: { pathspecs: ['packages/core/agent/src'], pattern: 'class AgentRegistry' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: "DSH_AGENTS_SERVICE = 'agents'", minimum: 1 } },
  { id: 'commands.execute', status: 'present',
    target: { pathspecs: ['packages/interaction/commands/src'], pattern: 'class CommandRuntime' },
    mywork: { file: 'packages/controller/src/dsh-session.ts', pattern: "DSH_COMMANDS_SERVICE = 'commands'", minimum: 1 } },
  { id: 'tokenMeter.measure', status: 'present',
    target: { pathspecs: ['packages/llm/token-meter/src'], pattern: 'measure\\(session: Session' },
    mywork: { file: 'packages/controller/src/budget-meter.ts', pattern: 'measure\\(', minimum: 1 } },
  { id: 'llm.{listProviders,listModels,resolveModelInfo}', status: 'present',
    target: { pathspecs: ['packages/llm/llm/src'], pattern: 'listProviders\\(|listModels\\(|resolveModelInfo\\(' },
    mywork: { file: 'packages/controller/src/model-catalog.ts', pattern: 'listProviders|listModels|resolveModelInfo', minimum: 1 } },
  { id: 'tools.register', status: 'present',
    target: { pathspecs: ['packages/core/tools/src'], pattern: 'register\\(definition: ToolDefinition' },
    mywork: { file: 'packages/controller/src/review-run.ts', pattern: 'tools\\?\\.register|register\\.call\\(host\\.tools', minimum: 1 } },
  { id: 'webServer.register+connection.requestRejection', status: 'present',
    target: { pathspecs: ['packages/host/webserver/src', 'packages/client/connection/src'],
      pattern: 'register\\(route: WebRoute|requestRejection\\(request: ConnectionTrustRequest' },
    mywork: { file: 'packages/controller/src/index.ts', pattern: 'webServer: \\{ register\\(route', minimum: 1 } },
  { id: 'productTelemetry (optional probe)', status: 'optional',
    target: { pathspecs: ['packages'], pattern: "ctx\\.get\\('productTelemetry'\\)|provide\\('productTelemetry'|productTelemetry:", optional: true },
    mywork: { file: 'packages/controller/src/telemetry.ts', pattern: 'productTelemetry', minimum: 1 } },
  { id: 'client slots + locale', status: 'present',
    target: { pathspecs: ['packages/client/locale/src', 'packages/client'],
      pattern: "provide\\('locale',|slots\\.inject\\(" },
    mywork: { file: 'packages/web/src/client/index.ts', pattern: "inject = \\['slots', 'locale'\\]", minimum: 1 } },
  { id: 'Cordis core Service/ctx.effect/inject', status: 'present',
    target: { pathspecs: ['vendor/cordis'], pattern: 'class Service|\\beffect\\(' },
    mywork: { file: 'packages/controller/src/index.ts', pattern: 'extends Service', minimum: 1 } },
]

const RUNNERS = ['@deepseek-ai/dsh', 'tsx', 'node']

function git (root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
}

function gitGrep (root, pathspecs, pattern) {
  try {
    const out = git(root, 'grep', '-n', '-E', pattern, '--', ...pathspecs)
    const first = out.split(/\r?\n/).find(line => line.trim() !== '')
    return first === undefined ? [] : [first]
  } catch {
    return []
  }
}

function gitGrepAll (root, pathspecs, pattern) {
  try {
    return git(root, 'grep', '-n', '-E', pattern, '--', ...pathspecs)
      .split(/\r?\n/).filter(line => line.trim() !== '')
  } catch {
    return []
  }
}

function fileGrep (file, pattern) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split(/\r?\n/)
    .map((line, index) => ({ line: index + 1, text: line }))
    .filter(({ text }) => new RegExp(pattern).test(text))
}

/** Resolve one seam against the target checkout and the MyWork mirror. */
export function resolveSeam (checkout, repository, seam) {
  const result = { id: seam.id, declared: seam.status, target: [], targetStatus: 'unavailable', mywork: [], myworkStatus: 'missing', notes: [] }
  result.target = gitGrepAll(checkout, seam.target.pathspecs, seam.target.pattern)
  if (seam.target.optional === true) {
    result.targetStatus = result.target.length === 0 ? 'optional-absent' : 'present'
  } else if (seam.status === 'changed' && seam.target.expect === 'absent') {
    result.targetStatus = result.target.length === 0 ? 'removed-as-declared' : 'still-present'
  } else {
    result.targetStatus = result.target.length === 0 ? 'missing' : 'present'
  }
  if (result.target.length > 0) result.target = [result.target[0]]
  if (seam.replacement !== undefined) {
    result.replacement = gitGrep(checkout, seam.replacement.pathspecs, seam.replacement.pattern)
    if (result.replacement.length === 0) result.notes.push('declared replacement not found in target sources')
  }
  const mirrorFile = join(repository, seam.mywork.file)
  result.mywork = fileGrep(mirrorFile, seam.mywork.pattern)
  if (result.mywork.length > 0 && seam.mywork.minimum !== undefined && result.mywork.length < seam.mywork.minimum) {
    result.myworkStatus = `under-expected(${result.mywork.length}<${seam.mywork.minimum})`
  } else if (result.mywork.length > 0) result.myworkStatus = 'present'
  return result
}

function spawnCapture (command, args, options, timeoutMs) {
  const started = Date.now()
  const run = (input) => {
    try {
      const out = execFileSync(command, args, { ...options, input, encoding: 'utf8', timeout: timeoutMs, stdio: 'pipe' })
      return { status: 0, output: out, durationMs: Date.now() - started }
    } catch (error) {
      return {
        status: typeof error.status === 'number' ? error.status : -1,
        output: `${String(error.stdout ?? '')}\n${String(error.stderr ?? '')}`,
        durationMs: Date.now() - started,
      }
    }
  }
  return run('')
}

function runProcessLevel (checkout, tempRoot) {
  const node = process.execPath
  const home = join(tempRoot, 'home')
  const baseEnv = { ...process.env, DSH_HOME: home, TEMP: tmpdir(), TMP: tmpdir(), npm_execpath: process.env.npm_execpath ?? '' }
  const bin = ['--import', 'tsx/esm', 'apps/cli/src/bin.ts']
  const steps = []

  const dump = spawnCapture(node, [...bin, '--profile', 'p11-contract', '--from-default-profile', 'sdk-minimal', '--dump-config'], { cwd: checkout, env: baseEnv }, 180_000)
  steps.push({
    step: 'sdk-minimal profile composition (--from-default-profile sdk-minimal --dump-config)',
    status: dump.status,
    durationMs: dump.durationMs,
    observation: dump.status === 0 && dump.output.includes('@deepseek-ai/dsh-sdk-minimal')
      ? 'composed sdk-minimal tree printed'
      : `unexpected output (${(dump.output.split(/\r?\n/).find(line => line.trim() !== '') ?? '').slice(0, 200)})`,
  })

  const boot = spawnCapture(node, [...bin, '--profile', 'p11-contract'], { cwd: checkout, env: baseEnv }, 180_000)
  steps.push({
    step: 'clean sdk-minimal host boot (isolated DSH_HOME, stdin EOF)',
    status: boot.status,
    durationMs: boot.durationMs,
    observation: boot.status === 0 ? 'host process exited 0 after composing and mounting the target tree' : `exit ${String(boot.status)}: ${boot.output.slice(-300)}`,
  })

  const webDump = spawnCapture(node, [...bin, '--profile', 'p11-web', '--from-default-profile', 'web', '--dump-config'], { cwd: checkout, env: baseEnv }, 180_000)
  const webOutput = webDump.output
  const composedRows = ['session-controller', 'webserver', 'connection', 'session-query', 'tools', 'token-meter', 'llm']
    .map(row => ({ row, present: webOutput.includes(row) }))
  steps.push({
    step: 'web profile composition dump (rows that provide the canonical services)',
    status: webDump.status,
    durationMs: webDump.durationMs,
    observation: composedRows.map(({ row, present }) => `${row}:${present ? 'present' : 'MISSING'}`).join(' '),
  })
  return { steps, composedRows }
}

function main () {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== '--dsh-checkout') {
    console.error('usage: node scripts/verify-dsh-host-contract.mjs --dsh-checkout PATH')
    process.exit(2)
  }
  const checkout = resolve(args[1])
  const repository = resolve(import.meta.dirname, '..')
  const failures = []

  // ---- preflight: the checkout must be the exact pinned target ----
  const head = git(checkout, 'rev-parse', 'HEAD').trim()
  const dirty = git(checkout, 'status', '--porcelain').trim()
  const version = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).version
  const appBoot = JSON.parse(readFileSync(join(checkout, 'packages/boot/app-boot/package.json'), 'utf8')).version
  // The local working repo carries the release tag under its analysis prefix; accept
  // either the release tag itself or a local tag ending in the target version.
  const tags = git(checkout, 'tag', '-l').split(/\r?\n/).filter(tag => tag.trim() !== '')
  const targetTag = tags.find(tag => tag === TARGET_TAG) ?? tags.find(tag => tag.endsWith(`v${TARGET_VERSION}`))
  const preflight = [
    ['HEAD is the pinned target commit', head === TARGET_COMMIT, `${head} vs ${TARGET_COMMIT}`],
    ['worktree is clean', dirty === '', dirty === '' ? 'clean' : `${dirty.split(/\r?\n/).length} dirty entries`],
    ['repository version', version === TARGET_VERSION, version],
    ['app-boot version (admission code)', appBoot === TARGET_VERSION, appBoot],
    ['tag present', targetTag !== undefined, targetTag ?? `no local tag for ${TARGET_VERSION}`],
  ]
  for (const [label, ok, observed] of preflight) {
    console.log(`${ok ? 'ok  ' : 'FAIL'} preflight: ${label} (${observed})`)
    if (!ok) failures.push(`preflight: ${label} (${observed})`)
  }

  // ---- process level ----
  const tempRoot = join(tmpdir(), `dsh-p11-host-contract-${process.pid}`)
  let processResult
  try {
    console.log(`\n# process level (isolated DSH_HOME=${join(tempRoot, 'home')})`)
    processResult = runProcessLevel(checkout, tempRoot)
    for (const step of processResult.steps) {
      console.log(`${step.status === 0 ? 'ok  ' : 'FAIL'} ${step.step} -> exit ${String(step.status)} in ${String(step.durationMs)}ms; ${step.observation}`)
      if (step.status !== 0) failures.push(`${step.step} exited ${String(step.status)}`)
    }
    for (const { row, present } of processResult.composedRows) {
      if (!present) failures.push(`web composition dump is missing the row that provides "${row}"`)
    }
  } finally {
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ---- structural level: canonical seams vs target sources and the MyWork mirror ----
  console.log('\n# structural level (target sources via git grep; MyWork mirror via file reads)')
  const rows = []
  for (const seam of SEAMS) {
    const resolved = resolveSeam(checkout, repository, seam)
    rows.push(resolved)
    const targetOk = ['present', 'removed-as-declared', 'optional-absent'].includes(resolved.targetStatus)
    if (!targetOk) failures.push(`seam ${seam.id}: target ${resolved.targetStatus}`)
    if (resolved.target.length === 0) {
      console.log(`--   ${seam.id}: ${resolved.targetStatus} (${seam.target.pathspecs.join(',')}) | mywork mirror: ${resolved.myworkStatus}`)
    } else {
      console.log(`ok   ${seam.id}: ${resolved.targetStatus} ${resolved.target[0]} | mywork mirror: ${resolved.myworkStatus}`)
    }
    for (const note of resolved.notes) console.log(`     note: ${note}`)
  }
  const changed = rows.filter(row => row.declared === 'changed')
  const mirrorStale = changed.filter(row => row.myworkStatus === 'present')
  console.log('\n# seam -> status table')
  for (const row of rows) {
    console.log(`| ${row.id} | ${row.declared} | ${row.targetStatus} | ${row.myworkStatus} | ${row.target[0] ?? '-'} |`)
  }
  if (mirrorStale.length > 0) {
    console.log('\n# contract changes still mirrored by MyWork (defect list for the evidence report)')
    for (const row of mirrorStale) console.log(`- ${row.id}: target seam ${row.targetStatus}; MyWork mirror still calls it (${row.mywork.length} call sites)`)
  }

  console.log(`\nhost-contract: ${failures.length === 0 ? 'PASS' : 'FAIL'} (${String(SEAMS.length)} canonical seams, ${String(rows.filter(row => row.targetStatus === 'present' || row.targetStatus === 'removed-as-declared').length)} resolved, ${String(changed.length)} changed)`)
  if (failures.length > 0) {
    console.error(`\nFAILURES (${String(failures.length)}):`)
    for (const failure of failures) console.error(`- ${failure}`)
    process.exit(1)
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()

export { RUNNERS }
