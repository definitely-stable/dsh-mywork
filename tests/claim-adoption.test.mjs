/**
 * Adoption of a queue-registered attempt by the claim saga (R-81; FREEZE-reject
 * §2.6, §2.7.1, §2.7.2, and counter-proofs K1/K2 of `falsify-reject.md`).
 *
 * The property this suite exists for is K1, and it is stated as a before/after in
 * one test rather than as prose. A review queue registers an attempt durably with
 * `operationId = review-reject:<reviewId>` and writes **no** claim intent. Because
 * `saga.settle` resolves the saga through `attempt.operationId`, that attempt is
 * unsettleable: the first thing this suite does is reproduce exactly that refusal
 * (`CONTRACT_MISMATCH: attempt "…" names no claim saga`). The claim then runs with
 * `attemptId` naming that attempt, adopts it instead of superseding it and instead
 * of minting a replacement, records its intent under the attempt's **own**
 * `operationId`, and the same `saga.settle` call is answered `ok`.
 *
 * The three ways a named attempt can fail to be adoptable — absent, terminal, or
 * another task's — are refusals (`CONTRACT_MISMATCH`, `details.reason:
 * 'attempt-not-adoptable'`) and not a silent mint, and this suite pins that no
 * attempt and no intent are left behind by them.
 *
 * The last two tests are §2.7.2: when the attempt already carries a worktree row,
 * the port is not asked for a second checkout at all, and the row's `baseSha` is
 * what gets verified against the pinned base. As in `worktree-binding.test.mjs`
 * the migration version is read from the allocator rather than typed here, and the
 * port and git reader are fakes; the ordinary path is the control at the end,
 * because an adoption that changed it would be a defect no matter what it fixed.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root, derived here so this suite needs no shared fixture module. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * One built package, loaded from its bundle.
 * @param name - package directory under `packages/`.
 */
async function built(name) {
  return import(pathToFileURL(join(repoRoot, 'packages', name, 'lib', 'index.js')).href)
}

const contracts = await built('contracts')
const core = await built('core')
const evidence = await built('evidence')
const execution = await built('execution')
const lease = await built('lease')
const planner = await built('planner')
const storage = await built('storage')

// The allocator is the composition layer's module, so it is imported from its
// source — the same way `worktree-binding.test.mjs` reaches it.
const allocatorModule = await import(
  pathToFileURL(join(repoRoot, 'packages', 'controller', 'src', 'migration-allocator.ts')).href
)

/** Temporary directories created by this suite, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-claim-adoption-'

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** A clock the suite advances by hand. */
function fakeClock(start = 1_000) {
  let value = start
  return {
    now: () => value,
    advance(by = 1_000) {
      value += by
      return value
    },
  }
}

/** Operation identity for one call. */
function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', controllerEpoch: 3, ...overrides })
}

/**
 * A deterministic `TaskGraphPort` for the claim path.
 *
 * It records every call, because two of the refusals below are statements about
 * what the saga did **not** do: an attempt that cannot be adopted must be refused
 * before the graph is claimed, not after.
 */
function fakeGraph() {
  const tasks = new Map()
  const calls = []
  return {
    tasks,
    calls,
    addTask(id, state = 'ready') {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state, revision: 1, dependsOn: [] })
      return this
    },
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        calls.push(`get:${id}`)
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task })
      },
      ready: async () => [],
      blocked: async () => [],
      claim: async command => {
        calls.push(`claim:${command.id}`)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (task.assignee !== undefined && task.assignee !== command.claimant) {
          return Object.freeze({ won: false, holder: task.assignee })
        }
        task.assignee = command.claimant
        return Object.freeze({ won: true, task: Object.freeze({ ...task }) })
      },
      transition: async command => {
        calls.push(`transition:${command.id}->${command.to}`)
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        if (!core.canTransitionTask(task.state, command.to)) {
          throw new core.MyWorkError('TASK_CONFLICT', `illegal transition ${task.state} → ${command.to}`)
        }
        task.state = command.to
        task.revision += 1
        return Object.freeze({ ...task })
      },
      dependencies: async () => [],
      mutatePlan: async () => ({ mode: 'atomic', created: {} }),
      doctor: async () => [],
    },
  }
}

/**
 * A fake worktree port and git reader that record every call.
 *
 * The count of `prepare` calls is a load-bearing assertion here: §2.7.2 says the
 * port is not called at all when the attempt already has a binding, and only a
 * call log can show an absence.
 * @param options - the head to report, and the root the prepared path is built in.
 */
function fakeIsolation(options = {}) {
  const calls = []
  const head = options.head ?? 'a'.repeat(40)
  const root = options.root ?? tempDirs[0]
  return {
    calls,
    prepares() {
      return calls.filter(call => call.kind === 'prepare').length
    },
    git: {
      async resolveHead(cwd) {
        calls.push({ kind: 'resolveHead', cwd })
        return core.ok(head, meta())
      },
      async diffHash() {
        throw new Error('the saga must not compute a diff hash')
      },
      async isClean() {
        throw new Error('the saga must not read cleanliness')
      },
      async commit() {
        throw new Error('the saga must not commit')
      },
      async land() {
        throw new Error('the saga must not land anything')
      },
      async abortLanding() {
        throw new Error('the saga must not abort a landing')
      },
    },
    port: {
      async prepare(request, callMeta) {
        calls.push({ kind: 'prepare', request })
        return core.ok(
          Object.freeze({
            attemptId: request.attemptId,
            workspaceId: request.workspaceId,
            taskId: request.taskId,
            path: join(root, `mywork-${request.taskId}-${request.attemptId}`),
            branch: `mywork/${request.taskId}-${request.attemptId}`,
            baseSha: request.baseSha,
          }),
          callMeta,
        )
      },
      async resolve() {
        throw new Error('the saga must not resolve a worktree')
      },
      async cleanup() {
        throw new Error('the saga must not clean up a worktree')
      },
      async list() {
        throw new Error('the saga must not list worktrees')
      },
    },
  }
}

/**
 * Open a controller database whose binding table carries an **allocated** version.
 *
 * The version comes from the single allocator over a first open, exactly as the
 * composition root does it; the store is then reopened with that migration in the
 * set. No number is written in this file.
 * @param clock - the clock the store reads.
 */
async function openBoundDatabase(clock) {
  const path = join(tempDir(), 'controller.sqlite')
  const base = [
    ...storage.MYWORK_MIGRATIONS,
    ...evidence.EVIDENCE_MIGRATIONS,
    ...lease.LEASE_MIGRATIONS,
    ...planner.PLAN_MUTATION_MIGRATIONS,
    ...execution.CLAIM_SAGA_MIGRATIONS,
  ]
  const before = await storage.openStore({ path, migrations: base, clock: { now: () => clock.now() } })
  let version
  try {
    version = allocatorModule.createMigrationAllocator(before).allocate({ key: 'attempt-worktree' })
  } finally {
    before.close()
  }
  const migrations = storage.canonicalMigrations([base, [execution.createAttemptWorktreeMigration(version)]])
  const store = await storage.openStore({ path, migrations, clock: { now: () => clock.now() } })
  return { store, version }
}

/**
 * Register an attempt the way a review queue does: a durable `attempt` row with its
 * own `operationId`, and — deliberately — no claim intent.
 * @param store - store to write through.
 * @param options - identity and state of the attempt.
 * @returns the fence the attempt was registered under.
 */
function registerAttempt(store, options) {
  const {
    id,
    taskId = 'T-1',
    agentId = 'Neo-1',
    state = 'leased',
    operationId = `review-reject:${id}`,
    controllerEpoch = 3,
  } = options
  return store.transaction(tx => {
    const fence = execution.allocateFence(tx, taskId, 1_000)
    execution.insertAttempt(tx, {
      id,
      taskId,
      workspaceId: 'W-1',
      agentId,
      state,
      revision: 1,
      fence,
      controllerEpoch,
      leaseExpiresAt: 60_000,
      operationId,
      createdAt: 1_000,
    })
    return fence
  })
}

/** The claim command of one task. */
function claimCommand(taskId, overrides = {}) {
  return {
    taskId,
    workspaceId: 'W-1',
    claimant: 'worker-1',
    agentId: 'Neo-1',
    expectedRevision: 1,
    leaseMs: 60_000,
    meta: meta(),
    ...overrides,
  }
}

/** How many attempt rows a task has, live or not. */
function attemptCount(store, taskId = 'T-1') {
  return store.transaction(tx => Number(tx.get('SELECT COUNT(*) AS n FROM attempt WHERE task_id = ?', taskId).n))
}

/** The live attempt of a task, read back from the store. */
function liveAttempt(store, taskId = 'T-1') {
  return store.transaction(tx => execution.readLiveAttempt(tx, taskId))
}

/** One attempt by id, read back from the store. */
function attemptById(store, attemptId) {
  return store.transaction(tx => execution.readAttempt(tx, attemptId))
}

/** Every worktree binding of one attempt. */
function bindingOf(store, attemptId) {
  return store.transaction(tx => execution.readAttemptWorktree(tx, attemptId))
}

/** A settlement of one attempt, with the authority §17 requires. */
function settleCommand(attemptId, fence, overrides = {}) {
  return {
    authority: {
      attemptId,
      expectedRevision: 1,
      controllerEpoch: 3,
      expectedFence: fence,
      at: 2_000,
    },
    to: 'completed',
    meta: meta({ operationId: `review-reject:${attemptId}`, controllerEpoch: 3 }),
    ...overrides,
  }
}

test('an attempt a review queue registered is unsettleable until a claim adopts it', async () => {
  const clock = fakeClock()
  const { store } = await openBoundDatabase(clock)
  try {
    const graph = fakeGraph().addTask('T-1')
    const isolation = fakeIsolation()
    const saga = execution.createClaimSaga({
      store,
      graph: graph.port,
      clock,
      worktrees: isolation.port,
      repository: 'C:\\ws',
      git: isolation.git,
    })

    // The state the review queue leaves behind: one live attempt, its own
    // operationId, no claim intent anywhere.
    const attemptId = 'attempt-reject-1'
    const operationId = 'review-reject:R-1'
    const fence = registerAttempt(store, { id: attemptId, operationId })
    assert.equal(store.transaction(tx => execution.readIntent(tx, operationId)), undefined)
    assert.equal(attemptCount(store), 1)

    // ---- before: K1 exactly as the counter-proof states it ----
    const unsettleable = await saga.settle(settleCommand(attemptId, fence))
    assert.equal(unsettleable.ok, false, 'without adoption the registered attempt is unsettleable')
    assert.equal(unsettleable.error.code, 'CONTRACT_MISMATCH')
    assert.match(unsettleable.error.message, /names no claim saga/)

    // ---- the claim adopts the attempt the caller named ----
    const claimed = await saga.claim(claimCommand('T-1', {
      attemptId,
      meta: meta({ operationId, controllerEpoch: 3 }),
    }))
    assert.equal(claimed.ok, true, `claim failed: ${JSON.stringify(claimed.error)}`)
    assert.equal(claimed.value.attemptId, attemptId, 'the claim must continue the named attempt')

    const adopted = liveAttempt(store)
    assert.notEqual(adopted, undefined, 'the adopted attempt must still be live')
    assert.equal(adopted.id, attemptId)
    assert.equal(adopted.fence, fence, 'the adopted attempt keeps its own fence')
    assert.equal(adopted.agentId, 'Neo-1', 'the adopted attempt keeps its own agent')
    assert.equal(adopted.operationId, operationId, 'attempt.operationId must not be rewritten')
    assert.equal(attemptCount(store), 1, 'adoption must not mint a second attempt')

    const intent = store.transaction(tx => execution.readIntent(tx, operationId))
    assert.equal(intent.attemptId, attemptId, 'the saga records the adopted attempt on its intent')
    assert.equal(intent.taskId, 'T-1')

    // ---- after: the same call, now answered ok. This is the K1 proof. ----
    const settled = await saga.settle(settleCommand(attemptId, fence))
    assert.equal(
      settled.ok,
      true,
      `K1 regression: settle still refused the adopted attempt: ${JSON.stringify(settled.error)}`,
    )
    assert.equal(settled.value.attemptId, attemptId)
    assert.equal(settled.value.state, 'completed')

    const after = attemptById(store, attemptId)
    assert.equal(after.state, 'completed')
    assert.equal(after.settledAt !== undefined, true, 'settling the adopted attempt frees the task lease slot')
    assert.equal(liveAttempt(store), undefined)
  } finally {
    store.close()
  }
})

test('a named attempt that cannot be adopted is refused, and nothing is minted', async () => {
  const clock = fakeClock()
  const { store } = await openBoundDatabase(clock)
  try {
    const graph = fakeGraph().addTask('T-1').addTask('T-2')
    const isolation = fakeIsolation()
    const saga = execution.createClaimSaga({
      store,
      graph: graph.port,
      clock,
      worktrees: isolation.port,
      repository: 'C:\\ws',
      git: isolation.git,
    })

    // A terminal attempt: registered, then settled, so it can no longer execute.
    const terminalId = 'attempt-terminal'
    const terminalFence = registerAttempt(store, { id: terminalId })
    store.transaction(tx => execution.settleAttempt(tx, terminalId, 'leased', 'completed', 1_500, 1, terminalFence))

    // Another task's attempt: live, but not this claim's to continue.
    const foreignId = 'attempt-foreign'
    registerAttempt(store, { id: foreignId, taskId: 'T-2' })

    const before = attemptCount(store)
    const cases = [
      { name: 'absent', attemptId: 'attempt-nope', taskId: 'T-1', operationId: 'op-absent' },
      { name: 'terminal', attemptId: terminalId, taskId: 'T-1', operationId: 'op-terminal' },
      { name: 'another task', attemptId: foreignId, taskId: 'T-1', operationId: 'op-foreign' },
    ]

    for (const refusal of cases) {
      const claimed = await saga.claim(claimCommand(refusal.taskId, {
        attemptId: refusal.attemptId,
        meta: meta({ operationId: refusal.operationId }),
      }))
      assert.equal(claimed.ok, false, `${refusal.name}: a claim naming an unusable attempt must be refused`)
      assert.equal(claimed.error.code, 'CONTRACT_MISMATCH', refusal.name)
      assert.equal(claimed.error.details.reason, 'attempt-not-adoptable', refusal.name)

      // The refusal is not a silent mint: no attempt, no intent, no graph claim.
      assert.equal(attemptCount(store), before, `${refusal.name}: no attempt may be created`)
      assert.equal(
        store.transaction(tx => execution.readIntent(tx, refusal.operationId)),
        undefined,
        `${refusal.name}: the refusal must leave no intent behind, or the operationId is stuck`,
      )
      assert.equal(
        graph.calls.includes(`claim:${refusal.taskId}`),
        false,
        `${refusal.name}: the graph must not be claimed for an attempt that cannot be adopted`,
      )
    }

    assert.equal(isolation.prepares(), 0, 'nothing may be prepared for a refused claim')
  } finally {
    store.close()
  }
})

test('an attempt that already has a worktree row is not prepared a second time', async () => {
  const clock = fakeClock()
  const { store } = await openBoundDatabase(clock)
  try {
    const graph = fakeGraph().addTask('T-1')
    const isolation = fakeIsolation({ head: 'c'.repeat(40) })
    const saga = execution.createClaimSaga({
      store,
      graph: graph.port,
      clock,
      worktrees: isolation.port,
      repository: 'C:\\ws',
      git: isolation.git,
    })

    // The binding the review queue copied from the rejected attempt: a different
    // directory from the one this port would build, cut from the pinned base.
    const attemptId = 'attempt-reject-2'
    const recordedPath = join(tempDirs[0], 'the-rejected-attempts-checkout')
    const fence = registerAttempt(store, { id: attemptId })
    store.transaction(tx => execution.insertAttemptWorktree(tx, {
      attemptId,
      path: recordedPath,
      branch: 'mywork/T-1-old',
      baseSha: 'c'.repeat(40),
      createdAt: 1_000,
    }))

    const claimed = await saga.claim(claimCommand('T-1', {
      attemptId,
      meta: meta({ operationId: `review-reject:${attemptId}` }),
    }))
    assert.equal(claimed.ok, true, `claim failed: ${JSON.stringify(claimed.error)}`)

    // §2.7.2: the port is not called at all, and the recorded checkout is the one
    // the attempt keeps.
    assert.equal(isolation.prepares(), 0, 'an attempt with a binding must not ask the port for another checkout')
    assert.deepEqual(
      isolation.calls.map(call => call.kind),
      ['resolveHead'],
      'the base is still pinned; the checkout is not created again',
    )
    const binding = bindingOf(store, attemptId)
    assert.equal(binding.path, recordedPath, 'the recorded path must survive the claim unchanged')
    assert.equal(binding.baseSha, 'c'.repeat(40))
    assert.equal(binding.branch, 'mywork/T-1-old')
    assert.equal(claimed.value.attemptId, attemptId)
    assert.equal(liveAttempt(store).fence, fence)
  } finally {
    store.close()
  }
})

test('a binding cut from a different base is a conflict, not a new checkout', async () => {
  const clock = fakeClock()
  const { store } = await openBoundDatabase(clock)
  try {
    const graph = fakeGraph().addTask('T-1')
    const isolation = fakeIsolation({ head: 'a'.repeat(40) })
    const saga = execution.createClaimSaga({
      store,
      graph: graph.port,
      clock,
      worktrees: isolation.port,
      repository: 'C:\\ws',
      git: isolation.git,
    })

    const attemptId = 'attempt-reject-3'
    const recordedPath = join(tempDirs[0], 'a-checkout-from-another-base')
    registerAttempt(store, { id: attemptId })
    store.transaction(tx => execution.insertAttemptWorktree(tx, {
      attemptId,
      path: recordedPath,
      branch: 'mywork/T-1-stale-base',
      baseSha: 'b'.repeat(40),
      createdAt: 1_000,
    }))

    await assert.rejects(
      () => saga.claim(claimCommand('T-1', {
        attemptId,
        meta: meta({ operationId: `review-reject:${attemptId}` }),
      })),
      error => error.code === 'conflict'
        && /is bound to base/.test(error.message)
        && error.details.recorded === 'b'.repeat(40)
        && error.details.pinned === 'a'.repeat(40),
    )

    assert.equal(isolation.prepares(), 0, 'a base mismatch must not be papered over with a new checkout')
    const binding = bindingOf(store, attemptId)
    assert.equal(binding.path, recordedPath, 'the recorded binding must not be rewritten')
    assert.equal(binding.baseSha, 'b'.repeat(40))
    assert.equal(liveAttempt(store).id, attemptId, 'the attempt stays live for §49 to see')
  } finally {
    store.close()
  }
})

test('the ordinary claim without an attemptId mints its own attempt exactly as before', async () => {
  const clock = fakeClock()
  const { store } = await openBoundDatabase(clock)
  try {
    const graph = fakeGraph().addTask('T-1')
    const isolation = fakeIsolation()
    const saga = execution.createClaimSaga({
      store,
      graph: graph.port,
      clock,
      worktrees: isolation.port,
      repository: 'C:\\ws',
      git: isolation.git,
    })

    const claimed = await saga.claim(claimCommand('T-1'))
    assert.equal(claimed.ok, true, `ordinary claim failed: ${JSON.stringify(claimed.error)}`)

    // The saga's own naming, its own fence, and its own checkout: the ordinary path
    // is what the five neighbouring suites pin, and adoption must not touch it.
    assert.equal(claimed.value.attemptId, 'attempt-op-1')
    const minted = liveAttempt(store)
    assert.equal(minted.id, 'attempt-op-1')
    assert.equal(minted.operationId, 'op-1')
    assert.equal(minted.agentId, 'Neo-1')
    assert.equal(isolation.prepares(), 1, 'an ordinary claim creates its checkout once')
    const binding = bindingOf(store, minted.id)
    assert.equal(binding.path, join(tempDirs[0], 'mywork-T-1-attempt-op-1'))
    assert.equal(binding.baseSha, 'a'.repeat(40))
    assert.equal(attemptCount(store), 1)
    assert.equal(contracts.MYWORK_ERROR_CODES.includes('CONTRACT_MISMATCH'), true)
  } finally {
    store.close()
  }
})
