// P-20 fake-model rehearsal driver (scratch, gitignored).
//
// Boots the accepted staging profile configuration from an ISOLATED copy
// (`C:\DSH-Backups\migration-20261119-rc5\p20-home`) against the real DSH
// 0.2.2-rc.5 checkout launcher, with the real provider adapters disabled and the
// keyless `llm-replay` adapter mounted from a recorded Session fixture. Then it
// drives ONE bounded attempt through the production MyWork path
// `AttemptRunPort -> DshAgentRuntime` (same code an analysis session uses), with
// a separate git worktree, budget hooks (<=6 requests, <=100k tokens, <=180s)
// and a deterministic check that the model-requested tool really executed.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const REPO = 'H:/Repo/DSH-MyWork'
const BASE = `${REPO}/.tmp/p20-canary`
// The tool sandbox grants write access on the worktree before running a command.
// On this machine that grant fails with Win32 5 for a worktree under H:\Repo, so the
// rehearsal can point the worktree at a local temp directory instead (shape unchanged,
// separate git worktree still). The evidence records which root was used.
const WORKROOT = process.env['P20_WORKROOT'] ?? `${BASE}/p20-worktree-root`
const WORKTREE = `${WORKROOT}/worktree`
const REPOSITORY = `${WORKROOT}/repository`
const SENTINEL = `${WORKTREE}/CANARY-SENTINEL.txt`
const SENTINEL_TEXT = 'DSH-022-RC5-FAKE-MODEL'
const CHECKPOINT = `${BASE}/checkpoints.json`
const FIXTURE = `${BASE}/fixture.jsonl`
const OVERLAY = `${BASE}/p20-fake-model.patch.yml`
const RESULT = process.env['P20_RESULT'] ?? `${BASE}/p20-result.json`
const OBS = { startedAt: new Date().toISOString(), steps: [] }
const DSH_HOME = process.env['DSH_HOME'] ?? ''
const persist = () => { try { writeFileSync(RESULT, JSON.stringify(OBS, null, 2)) } catch { /* best effort */ } }
const report = (label, data) => { OBS.steps.push({ label, at: new Date().toISOString(), ...(data === undefined ? {} : { data }) }); persist() }
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

const safety = setTimeout(() => { report('safety:exit', { exitCode: process.exitCode ?? 1 }); process.exit(process.exitCode ?? 1) }, 240_000)
safety.unref?.()

try {
  // 0. fresh canary state inside the isolated home (never the accepted staging home).
  if (DSH_HOME !== '') {
    for (const dir of ['sessions', 'storages', 'dsh-mywork']) rmSync(`${DSH_HOME}/${dir}`, { recursive: true, force: true })
    report('state:cleared', { dshHome: DSH_HOME, cleared: ['sessions', 'storages', 'dsh-mywork'] })
  }
  // 1. isolate the worktree: a throwaway repository and one detached worktree.
  rmSync(REPOSITORY, { recursive: true, force: true })
  rmSync(WORKTREE, { recursive: true, force: true })
  rmSync(CHECKPOINT, { force: true })
  mkdirSync(REPOSITORY, { recursive: true })
  git(REPOSITORY, 'init')
  git(REPOSITORY, 'config', 'user.name', 'MyWork P-20')
  git(REPOSITORY, 'config', 'user.email', 'p20@localhost')
  writeFileSync(`${REPOSITORY}/README.txt`, 'P-20 fake-model rehearsal input\n')
  git(REPOSITORY, 'add', 'README.txt')
  git(REPOSITORY, 'commit', '-m', 'Initialize isolated P-20 fixture')
  const baseSha = git(REPOSITORY, 'rev-parse', 'HEAD')
  git(REPOSITORY, 'worktree', 'add', '--detach', WORKTREE, baseSha)
  report('worktree:ready', { repository: REPOSITORY, worktree: WORKTREE, baseSha })

  // 2. build the replay fixture from the committed 0.2.2 snapshot: the recorded
  // model asks for the `bash` tool; the rehearsal patches the call to `pwsh` with
  // the isolated worktree's sentinel path, so a successful run writes a real file.
  const command = `Set-Content -Path '${SENTINEL}' -Value '${SENTINEL_TEXT}'`
  const transform = value => {
    if (typeof value === 'string') {
      if (value === 'bash') return 'pwsh'
      if (value.includes('MINIMAL_BASH_CARD_OK') && value.trimStart().startsWith('{')) {
        const parsed = JSON.parse(value)
        if (typeof parsed.command === 'string') {
          parsed.command = command
          parsed.description = 'Write the P-20 canary sentinel file'
          return JSON.stringify(parsed)
        }
      }
      return value
    }
    if (Array.isArray(value)) return value.map(transform)
    if (value !== null && typeof value === 'object') {
      const out = {}
      for (const [key, entry] of Object.entries(value)) out[key] = transform(entry)
      return out
    }
    return value
  }
  const template = readFileSync('C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5/snapshots/web/minimal-preset/session.v4.jsonl', 'utf8')
  const lines = template.split(/\r?\n/).filter(line => line.trim() !== '')
  writeFileSync(FIXTURE, `${lines.map(line => JSON.stringify(transform(JSON.parse(line)))).join('\n')}\n`)
  report('fixture:written', { template: 'snapshots/web/minimal-preset/session.v4.jsonl', lines: lines.length, command, sentinel: SENTINEL })

  // 3. boot the real launcher over the isolated staging-profile copy + fake model.
  const { loadLayeredEnv } = await import('file:///C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5/packages/boot/app-boot/lib/index.js')
  const { runProfile } = await import('file:///C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5/apps/cli/src/profile-boot.ts')
  const { DshAgentRuntime, createAttemptRunPort, bridgeMeasurement } = await import('file:///H:/Repo/DSH-MyWork/packages/controller/lib/index.js')
  const { attemptRunId } = await import('file:///H:/Repo/DSH-MyWork/packages/contracts/lib/index.js')
  const { defineOperationMeta } = await import('file:///H:/Repo/DSH-MyWork/packages/core/lib/index.js')
  const bootStarted = Date.now()
  const { ctx, shutdown } = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'web',
    patchFiles: [OVERLAY],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '3096'],
  })
  report('boot:settled', { durationMs: Date.now() - bootStarted })
  const bootEntries = [...ctx.loader.entries()].map(entry => ({ id: entry.options.id, name: entry.options.name, state: entry.fiber?.state ?? null }))
  report('boot:entries', { llmRelated: bootEntries.filter(entry => /llm|replay/i.test(String(entry.id)) || /llm|replay/i.test(String(entry.name))) })

  const llm = ctx.get('llm')
  let providers = null
  try { providers = llm?.listProviders?.() ?? null } catch (error) { providers = { error: String(error) } }
  report('fake-model:installed', { providers, replayProvider: Array.isArray(providers) && providers.some(provider => provider.id === 'opencode-go') })

  // 4. drive ONE bounded attempt through the production ports.
  const controller = ctx.get('sessionController')
  const api = {
    controller,
    ...(ctx.get('sessionQuery') === undefined ? {} : { sessionQuery: ctx.get('sessionQuery') }),
    ...(ctx.get('agents') === undefined ? {} : { agents: ctx.get('agents') }),
    ...(ctx.get('commands') === undefined ? {} : { commands: ctx.get('commands') }),
  }
  const runtime = new DshAgentRuntime(api)
  const checkpoints = {
    load (id) { if (!existsSync(CHECKPOINT)) return undefined; const saved = JSON.parse(readFileSync(CHECKPOINT, 'utf8')); return saved.handle?.runId === id ? saved : undefined },
    save (id, value) { writeFileSync(CHECKPOINT, JSON.stringify(value)) },
  }
  const attemptPort = createAttemptRunPort({ runtime, checkpoints })
  const attemptId = 'p20-fake-model-20261120'
  const runId = attemptRunId(attemptId)
  const scope = { agentPreset: 'standard', permission: 'workspace-write', model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' } }
  const meta = defineOperationMeta({ operationId: 'p20-fake-model-20261120', correlationId: 'p20-fake-model' })
  const abort = new AbortController()
  const meter = ctx.get('tokenMeter')
  let sessionId
  let requests = 0
  let usageTokens = 0
  let stopReason = null
  let wallHit = false
  const stepUsageTokens = []
  const toolNames = []
  const recordedEvents = []
  const agentErrors = []
  try {
    ctx.on('agent/error', payload => {
      if (agentErrors.length >= 20) return
      const error = payload?.error ?? payload
      const id = payload?.agent?.session?.id ?? payload?.agentId ?? payload?.sessionId ?? payload?.id ?? null
      agentErrors.push({ id: id === null ? null : String(id), message: String(error?.message ?? error), stack: String(error?.stack ?? '').slice(0, 3000) })
    })
  } catch { /* event may be absent in this build */ }
  const eventSessionId = payload => payload?.agent?.session?.id ?? payload?.session?.id ?? payload?.agent?.id
  const recordEvent = event => {
    if (recordedEvents.length >= 300) return
    const interesting = ['turn/end', 'agent/error', 'error', 'assistant/message', 'tool/call', 'tool/result', 'request/header', 'step/end', 'session/title', 'permission/preset', 'sandbox/mode', 'approval/policy']
    if (!interesting.includes(event.type)) return
    let data
    try { data = JSON.stringify(event.data ?? null).slice(0, 800) } catch { data = '<unserializable>' }
    recordedEvents.push({ type: event.type, data })
  }
  const measureNow = () => { try { const agent = ctx.get('agents')?.get?.(sessionId); return agent === undefined ? undefined : meter?.measure?.(agent.session) } catch { return undefined } }
  const stop = reason => { stopReason = reason; abort.abort() }
  ctx.on('agent/pre-step', async (payload, next) => {
    const id = eventSessionId(payload)
    if (id === undefined) return next()
    sessionId ??= id
    if (id !== sessionId) return next()
    if (requests >= 6 || usageTokens >= 100_000) { stop('step/token ceiling'); return { kind: 'reject' } }
    return next()
  })
  ctx.on('agent/request', async (payload, next) => {
    const id = eventSessionId(payload)
    const config = await next()
    if (id === undefined) return config
    sessionId ??= id
    if (id !== sessionId) return config
    requests += 1
    const measured = measureNow()
    const estimate = measured?.totalTokens ?? measured?.baseline?.usage?.totalTokens ?? 0
    if (usageTokens + estimate + 8192 > 100_000) { stop('token ceiling before call'); throw new Error('P-20 budget guard refused the request') }
    return { ...config, maxTokens: 8192 }
  })
  ctx.on('session/event', (session, event) => {
    sessionId ??= session.id
    recordEvent(event)
    if (event.type === 'assistant/message' && event.data?.usage !== undefined) {
      const usage = event.data.usage
      const total = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
      stepUsageTokens.push(total)
      usageTokens += total
      if (usageTokens >= 100_000) stop('token ceiling')
    }
    if (event.type === 'tool/call' && typeof event.data?.name === 'string') toolNames.push(event.data.name)
  })
  const wall = setTimeout(() => { wallHit = true; stop('180 second wall limit') }, 180_000)
  let result
  let error = null
  try {
    result = await attemptPort.run({
      runId,
      attemptId,
      worktree: { path: WORKTREE, branch: 'HEAD', baseSha, headSha: baseSha },
      frozen: { config: 1 },
      scope,
      prompt: `Use the pwsh tool to run exactly this command, then reply exactly MINIMAL_PRESET_REQUEST_OK and stop.\n${command}`,
      meta,
      signal: abort.signal,
    })
    const saved = checkpoints.load(runId)
    if (saved?.handle?.sessionId !== undefined) sessionId = saved.handle.sessionId
  } catch (caught) {
    error = String(caught?.message ?? caught).slice(0, 1200)
    if (abort.signal.aborted && stopReason === null) stopReason = 'aborted'
  } finally {
    clearTimeout(wall)
  }
  const sentinelExists = existsSync(SENTINEL)
  const sentinelContent = sentinelExists ? readFileSync(SENTINEL, 'utf8').trim() : null
  const measurement = sessionId === undefined ? undefined : measureNow()
  let charge = null
  try { charge = measurement === undefined ? null : bridgeMeasurement({ measurement, route: scope.model }) } catch (caught) { charge = { error: String(caught?.message ?? caught) } }
  const value = result?.value ?? null
  report('canary:result', {
    ok: result?.ok ?? false,
    outcome: value?.outcome ?? null,
    terminalReason: value?.reason ?? null,
    sessionId: sessionId ?? null,
    requests, wallHit, stopReason, usageTokens, stepUsageTokens,
    measurement: measurement ?? null, charge, toolNames,
    recordedEvents,
    agentErrors,
    sentinelExists, sentinelContent, error, runId, attemptId, route: scope.model,
  })
  const proved = result?.ok === true && value?.outcome === 'completed' && sentinelExists && sentinelContent === SENTINEL_TEXT
    && requests > 0 && requests <= 6 && usageTokens < 100_000 && wallHit === false
  report('budget:verdict', {
    requests, requestsLimit: 6, usageTokens, tokenLimit: 100_000, outputMargin: 8192,
    withinBudget: requests <= 6 && usageTokens < 100_000, wallSecondsLimit: 180, wallHit,
    meteredRoute: scope.model,
  })
  report('summary', {
    proved,
    provedMeans: proved ? 'bounded fake-model rehearsal completed through the production AttemptRunPort->DshAgentRuntime path; model-requested tool executed; budgets held' : 'rehearsal did not complete — see canary:result',
    notProved: [
      'provider behavior (deterministic replay model; zero provider I/O, no credentials)',
      'production SQLite checkpoint / scheduler-claim-review-integration path (file-backed checkpoints in this rehearsal)',
      'production usefulness, latency, p95',
    ],
  })
  await shutdown.shutdown(0)
  report('graceful:done', { exitCode: process.exitCode ?? 0 })
  clearTimeout(safety)
} catch (caught) {
  report('fatal', { message: String(caught?.message ?? caught), stack: String(caught?.stack ?? '').slice(0, 4000) })
  clearTimeout(safety)
  process.exitCode = 1
}
