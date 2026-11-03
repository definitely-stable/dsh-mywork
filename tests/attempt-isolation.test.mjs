/**
 * The production worktree isolation (§19; plan 24 T05-A).
 *
 * The isolation seam was injected by tests only, so a deployment that switched
 * the attempt runtime on could not run an attempt at all. This suite pins what
 * the row now composes in its place, over a real repository and the real
 * controller store:
 *
 * - the row's `isolation` declaration is read strictly — a typo fails the mount;
 * - the worktree registry answers for the checkouts an **earlier process**
 *   created, from the durable `attempt_worktree` row the saga wrote, and a
 *   removal is not resurrected from that row;
 * - the composed seam cuts a real worktree under the default directory, reads its
 *   head through the same git port, and finds it again after a "restart";
 * - the launch claims nothing for a workspace whose declared root is not the
 *   repository its attempts are cut from.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { adapterTesting } from './lib/fixtures.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

const TEMP_PREFIX = 'dsh-mywork-isolation-'
const tempDirs = []
const apps = []

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(async () => {
  for (const app of apps) await app.stop()
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`)
  return result.stdout.trim()
}

/** One repository with an identity and one commit on `main`. */
function repository() {
  const dir = tempDir()
  git(['init', '-q', '-b', 'main'], dir)
  git(['config', 'user.email', 'mywork-tests@example.invalid'], dir)
  git(['config', 'user.name', 'MyWork Tests'], dir)
  writeFileSync(join(dir, 'README.md'), '# fixture\n')
  git(['add', '--', 'README.md'], dir)
  git(['commit', '-q', '-m', 'fixture: initial commit'], dir)
  return dir
}

/** A started application over a fresh home: the store every durable read goes through. */
async function startedApp() {
  const home = tempDir()
  const app = controller.createMyWorkApplication({ dshHome: home, clock: new adapterTesting.FakeClock(1_000) })
  apps.push(app)
  await app.start()
  return app
}

/** The two rows a claim leaves behind: the attempt, and the binding of its checkout. */
function recordBinding(app, { attemptId, taskId = 'T-1', workspaceId = 'W-1', path, branch, baseSha }) {
  app.store.transaction(tx => {
    tx.run(
      `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
         lease_expires_at, operation_id, created_at, settled_at)
       VALUES (?, ?, ?, 'Neo-1', 'leased', 1, 1, 1, 90000, ?, 1000, NULL)`,
      attemptId,
      taskId,
      workspaceId,
      `op-${attemptId}`,
    )
    tx.run(
      `INSERT INTO attempt_worktree (attempt_id, path, branch, base_sha, head_sha, created_at, settled_at)
       VALUES (?, ?, ?, ?, NULL, 1000, NULL)`,
      attemptId,
      path,
      branch,
      baseSha,
    )
  })
}

const meta = core.defineOperationMeta({ operationId: 'op-isolation', correlationId: 'isolation' })
const SHA = 'a'.repeat(40)

test('the isolation declaration is read strictly: a typo fails the mount', () => {
  assert.equal(controller.readAttemptIsolationConfig(undefined), undefined, 'no declaration is no isolation')
  const absolute = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo'
  assert.deepEqual(controller.readAttemptIsolationConfig({ repository: absolute }), { repository: absolute })
  assert.deepEqual(
    controller.readAttemptIsolationConfig({ repository: absolute, retentionMs: 0 }),
    { repository: absolute, retentionMs: 0 },
  )
  for (const [value, pattern] of [
    [null, /an object/],
    ['C:/repo', /an object/],
    [{}, /repository must be an absolute path/],
    [{ repository: 'relative/repo' }, /repository must be an absolute path/],
    [{ repository: ` ${absolute}` }, /repository must be an absolute path/],
    [{ repository: absolute, worktreeRoot: 'wt' }, /worktreeRoot must be an absolute path/],
    [{ repository: absolute, retentionMs: -1 }, /retentionMs/],
    [{ repository: absolute, retentionMs: 1.5 }, /retentionMs/],
    [{ repository: absolute, branchPrefix: 'x/' }, /does not take "branchPrefix"/],
    // Rooted on whatever drive the process runs from, drive-relative, an
    // incomplete UNC prefix: `isAbsolute` accepts some of them, the guard cannot use any.
    [{ repository: '\\repo' }, /repository must be an absolute path/],
    [{ repository: 'C:repo' }, /repository must be an absolute path/],
    [{ repository: '\\\\server' }, /repository must be an absolute path/],
  ]) {
    assert.throws(() => controller.readAttemptIsolationConfig(value), pattern, JSON.stringify(value))
  }
})

test('the registry answers from the durable binding, and a removal is not resurrected', async () => {
  const app = await startedApp()
  const path = join(tempDir(), 'mywork-T-1-A-1')
  mkdirSync(path)
  recordBinding(app, { attemptId: 'A-1', path, branch: 'mywork/T-1-A-1', baseSha: SHA })

  const registry = controller.createDurableWorktreeRegistry(() => app.store)
  assert.deepEqual(
    registry.get('A-1'),
    { attemptId: 'A-1', workspaceId: 'W-1', taskId: 'T-1', path, branch: 'mywork/T-1-A-1', baseSha: SHA },
    'the workspace and the task come from the attempt that owns the binding',
  )
  assert.equal(registry.get('A-unknown'), undefined)
  assert.deepEqual(registry.entries('W-1').map(entry => entry.attemptId), ['A-1'])
  assert.deepEqual(registry.entries('W-other'), [])

  // What this process prepared is answered from memory, ahead of the row.
  registry.put({ attemptId: 'A-2', workspaceId: 'W-1', taskId: 'T-2', path: join(path, '..', 'two'), branch: 'mywork/T-2-A-2', baseSha: SHA })
  assert.deepEqual(registry.entries('W-1').map(entry => entry.attemptId), ['A-2', 'A-1'])

  registry.remove('A-1')
  assert.equal(registry.get('A-1'), undefined, 'a removed checkout is not read back from its history row')
  assert.deepEqual(registry.entries('W-1').map(entry => entry.attemptId), ['A-2'])

  // A restart has no memory: the row is the binding again.
  const restarted = controller.createDurableWorktreeRegistry(() => app.store)
  assert.equal(restarted.get('A-1')?.path, path)
  assert.equal(restarted.get('A-2'), undefined, 'memory does not survive the restart; only the durable row does')

  // No store open — before activation, after a lost lease — is "nothing on file",
  // and so is a store that closed under the caller or cannot be read.
  const closed = controller.createDurableWorktreeRegistry(() => undefined)
  assert.equal(closed.get('A-1'), undefined)
  assert.deepEqual(closed.entries('W-1'), [])
  const broken = controller.createDurableWorktreeRegistry(() => ({ read() { throw new Error('store-closed') } }))
  assert.equal(broken.get('A-1'), undefined)
  assert.deepEqual(broken.entries('W-1'), [])

  // A checkout an earlier process removed is not registered again by the next one.
  rmSync(path, { recursive: true, force: true })
  const later = controller.createDurableWorktreeRegistry(() => app.store)
  assert.equal(later.get('A-1'), undefined, 'the row is history; the directory is gone')
  assert.deepEqual(later.entries('W-1'), [])
})

test('the composed isolation cuts a real worktree, reads its head, and finds it after a restart', async () => {
  const app = await startedApp()
  const checkout = repository()
  const base = git(['rev-parse', 'HEAD'], checkout)
  const myworkRoot = tempDir()
  const composed = controller.createProductionIsolation({
    config: { repository: checkout },
    myworkRoot,
    store: () => app.store,
  })
  assert.equal(composed.worktreeRoot, join(myworkRoot, controller.ATTEMPT_WORKTREES_DIR_NAME))
  assert.equal(composed.isolation.repository, checkout)

  const head = await composed.isolation.git.resolveHead(checkout, meta)
  assert.equal(head.ok, true)
  assert.equal(head.value, base, 'the git port is real: it reads the checkout the saga pins the base from')

  const prepared = await composed.isolation.worktrees.prepare(
    { workspaceId: 'W-1', taskId: 'T-1', attemptId: 'A-1', baseSha: base },
    meta,
  )
  assert.equal(prepared.ok, true, prepared.ok ? '' : prepared.error.message)
  assert.ok(prepared.value.branch.startsWith(controller.ATTEMPT_BRANCH_PREFIX))
  assert.ok(core.isWithinRoot(composed.worktreeRoot, prepared.value.path), 'the worktree lives under the default root')
  assert.ok(existsSync(join(prepared.value.path, 'README.md')))
  assert.equal(await composed.readHead(prepared.value.path), base, 'the head reader reads the attempt\'s own checkout')
  await assert.rejects(composed.readHead(tempDir()), 'a directory that is no checkout has no head to pin')
  await assert.rejects(composed.readHead(join(myworkRoot, 'gone')), /no longer exists/, 'a deleted worktree is named, not read as a missing git')

  // The saga writes the binding in the same cycle; a restarted deployment reads it.
  recordBinding(app, { attemptId: 'A-1', path: prepared.value.path, branch: prepared.value.branch, baseSha: base })
  const restarted = controller.createProductionIsolation({ config: { repository: checkout }, myworkRoot, store: () => app.store })
  const resolved = await restarted.isolation.worktrees.resolve('A-1', meta)
  assert.equal(resolved.ok, true, 'the checkout an earlier process created is found from its durable row')
  assert.equal(resolved.value.path, prepared.value.path)

  const cleaned = await restarted.isolation.worktrees.cleanup('A-1', meta)
  assert.equal(cleaned.ok, true, cleaned.ok ? '' : cleaned.error.message)
  assert.equal(cleaned.value, 'removed')
  assert.equal(existsSync(prepared.value.path), false, 'the restarted deployment could remove what it did not create in memory')
  assert.equal((await restarted.isolation.worktrees.resolve('A-1', meta)).ok, false, 'and it is not resurrected afterwards')

  // Nor by the next process: its registry reads the row, finds no directory, and a
  // repeated cleanup is the idempotent "removed" rather than a git failure.
  const third = controller.createProductionIsolation({ config: { repository: checkout }, myworkRoot, store: () => app.store })
  assert.equal((await third.isolation.worktrees.resolve('A-1', meta)).ok, false)
  const again = await third.isolation.worktrees.cleanup('A-1', meta)
  assert.equal(again.ok, true, again.ok ? '' : again.error.message)
  assert.equal(again.value, 'removed')

  // §19: worktrees are never cut inside the shared checkout, named or by default.
  assert.throws(
    () => controller.createProductionIsolation({ config: { repository: checkout, worktreeRoot: join(checkout, 'wt') }, myworkRoot, store: () => app.store }),
    /lies inside the repository/,
  )
  assert.throws(
    () => controller.createProductionIsolation({ config: { repository: checkout }, myworkRoot: join(checkout, '.mywork'), store: () => app.store }),
    /lies inside the repository/,
  )
})

/** A launch double with a declared workspace, as the precheck reads it. */
function launchFor(repository, root, workspaces) {
  return controller.createAttemptLaunch({
    worker: () => undefined,
    store: () => undefined,
    graph: { async get() { return { revision: 1, title: 't', description: '' } } },
    agents: async () => [{
      identity: { id: 'Neo-1' },
      role: { id: 'worker', contractRevision: 1, strategyRevision: 1 },
      blueprint: { id: 'BP-1', revision: 1, preset: 'mywork-worker', roleId: 'worker' },
    }],
    ...(repository === undefined ? {} : { repository }),
    workspaces: workspaces ?? (async () => (root === undefined ? [] : [{ workspaceId: 'W-1', root }])),
    admitting: () => true,
    bindings: () => undefined,
    leaseMs: 60_000,
    clock: new adapterTesting.FakeClock(1_000),
  })
}

test('the launch claims nothing for a workspace rooted outside the repository', async () => {
  const decision = {
    kind: 'worker',
    workspaceId: 'W-1',
    pool: 'workers',
    roleId: 'worker',
    agentId: 'Neo-1',
    blueprintId: 'BP-1',
    taskId: 'T-1',
    rank: { priority: 0, agingMs: 0, agingBonus: 0, score: 0 },
    budgetScopes: [],
  }
  const repo = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo'
  const inside = join(repo, 'packages', 'app')
  const sibling = process.platform === 'win32' ? 'C:\\work\\repo-other' : '/work/repo-other'

  assert.deepEqual(await launchFor(repo, repo).precheck(decision), { ok: true }, 'the checkout itself')
  assert.deepEqual(await launchFor(repo, inside).precheck(decision), { ok: true }, 'a workspace inside the checkout')
  if (process.platform === 'win32') {
    assert.deepEqual(await launchFor(repo, 'c:/WORK/repo').precheck(decision), { ok: true }, 'drive paths compare case-insensitively')
  }

  const foreign = launchFor(repo, sibling)
  const refused = await foreign.precheck(decision)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'WORKSPACE_OUTSIDE_REPOSITORY')
  assert.match(refused.reason, /repo-other/)
  assert.equal(foreign.stats().refused, 1, 'the refusal is recorded on the surface')

  const unknown = await launchFor(repo, undefined).precheck(decision)
  assert.equal(unknown.code, 'WORKSPACE_OUTSIDE_REPOSITORY', 'an unreadable root cannot be confirmed, so it is not claimed')
  assert.match(unknown.reason, /could not be read/)

  const relative = await launchFor(repo, 'packages').precheck(decision)
  assert.equal(relative.code, 'WORKSPACE_OUTSIDE_REPOSITORY', 'a relative root would resolve against the repository and always pass')
  const throwing = await launchFor(repo, undefined, async () => { throw new Error('team state closed') }).precheck(decision)
  assert.equal(throwing.code, 'WORKSPACE_OUTSIDE_REPOSITORY', 'a source that throws is an unreadable root')

  assert.deepEqual(
    await launchFor(undefined, sibling).precheck(decision),
    { ok: true },
    'a deployment without isolation has no repository to hold a root against',
  )
})
