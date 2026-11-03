/**
 * The route and configuration of one attempt, resolved per request (§6.3, §21.6,
 * §29; plan 24 T05-A C2).
 *
 * The context port took one route and one workspace configuration at construction,
 * so a deployment could only name the configuration of nobody in particular. This
 * suite pins the resolver that answers both for the attempt that asks — the
 * workspace's declared layers, and the model policy of the blueprint the attempt
 * froze walked against the live catalog — and the port that materializes through it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { adapterTesting, core } from './lib/fixtures.mjs'
import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'

const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })
const POLICY = Object.freeze({ preferred: 'opencode-go/deepseek-v4.1-flash', fallback: ['glm/air'], escalation: [] })

/** The development catalog: the flashed model and one fallback. */
function catalog(overrides = {}) {
  return new adapterTesting.FakeModelCatalog({
    providers: [
      { id: 'opencode-go', name: 'OpenCode Go' },
      { id: 'glm', name: 'GLM' },
    ],
    models: {
      'opencode-go': [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 128_000 }],
      glm: [{ id: 'air', name: 'GLM Air', contextWindow: 32_768 }],
    },
    ...overrides,
  })
}

/** One declared identity; the resolver reads the identity id and the blueprint. */
function agent(overrides = {}) {
  return {
    identity: { id: 'Neo-1' },
    role: { id: 'worker' },
    blueprint: { id: 'bp-worker', revision: 3, modelPolicy: POLICY },
    ...overrides,
  }
}

function meta(operationId, expectedRevision = 7) {
  return core.defineOperationMeta({ operationId, correlationId: 'corr-ctx', expectedRevision })
}

/** What one attempt asks the fabric to freeze. */
function request(overrides = {}) {
  return {
    attemptId: 'attempt-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    worktreePath: 'H:/tmp/attempt-1',
    frozen: { role: 4, 'agent-blueprint': 3 },
    ...overrides,
  }
}

function value(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got a success`)
  assert.equal(result.error.code, code, result.error.message)
  return result.error
}

/** A store with declared layers, a resolver over it, and handles the test moves. */
async function harness() {
  const state = await openState(tempDir())
  let open = true
  const writer = controller.createConfigLayerWriter({ store: state.store, clock: manualClock(20_000), currentEpoch: () => 5 })
  const source = controller.createWorkspaceConfigSource(() => (open ? state.store : undefined))
  const h = {
    state,
    source,
    port: catalog(),
    agents: [agent()],
    attempts: new Map([['attempt-1', 'Neo-1'], ['attempt-2', 'Neo-1']]),
    closeStore() {
      open = false
    },
    async declare(declaration, operationId) {
      const expectedRevision = writer.revisionOf(declaration.layer, declaration.scopeId)
      return value(await writer.declareLayer({ declaration, expectedRevision, controllerEpoch: 5 }, OWNER, meta(operationId)))
    },
    close: () => state.close(),
  }
  h.resolver = controller.createAttemptContextResolver({
    workspaceConfig: () => source,
    attemptAgent: attemptId => h.attempts.get(attemptId),
    agents: async () => h.agents,
    catalog: () => h.port,
  })
  await h.declare({ layer: 'workspace', scopeId: 'W-1', values: { workflowId: 'ship' } }, 'op-ws')
  await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/ship'] } }, 'op-wf-1')
  return h
}

test('T05-A C2: an attempt resolves its workspace layers and the route of the blueprint it froze', async () => {
  const h = await harness()
  try {
    const resolved = value(await h.resolver.resolve(request(), meta('read-1')))
    assert.deepEqual(resolved.route.route, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
    assert.equal(resolved.route.role, 'preferred')
    assert.equal(resolved.route.contextWindow, 128_000, 'the window the catalog published, not a constant')
    assert.equal(resolved.workspaceConfig.workflowId, 'ship')
    assert.deepEqual({ ...resolved.workspaceConfig.layerRevisions }, { workflow: 1, workspace: 1 })

    // The preferred route gone, the policy's fallback is the route.
    h.port = catalog({ models: { 'opencode-go': [], glm: [{ id: 'air', name: 'GLM Air', contextWindow: 32_768 }] } })
    const fallback = value(await h.resolver.resolve(request(), meta('read-2')))
    assert.deepEqual(fallback.route.route, { provider: 'glm', model: 'air' })
    assert.equal(fallback.route.contextWindow, 32_768)
  } finally {
    h.close()
  }
})

test('T05-A C2: every missing input is a named refusal, never a guessed route or configuration', async () => {
  const h = await harness()
  try {
    assert.equal(refused(await h.resolver.resolve(request({ attemptId: 'attempt-9' }), meta('r-a')), 'ADAPTER_UNAVAILABLE').details.reason, 'attempt-unavailable')

    h.attempts.set('attempt-1', 'Ghost-1')
    assert.equal(refused(await h.resolver.resolve(request(), meta('r-b')), 'CONTRACT_MISMATCH').details.agentId, 'Ghost-1')
    h.attempts.set('attempt-1', 'Neo-1')

    // A blueprint declared after the launch is not the route of this attempt.
    const stale = refused(await h.resolver.resolve(request({ frozen: { role: 4, 'agent-blueprint': 2 } }), meta('r-c')), 'STALE_REVISION')
    assert.deepEqual([stale.details.expected, stale.details.actual], [2, 3])
    // An attempt that froze no blueprint is not routed against the one declared now,
    // and a missing catalog does not hide that.
    const catalogPort = h.port
    h.port = undefined
    for (const frozen of [{ role: 4 }, { role: 4, 'agent-blueprint': 'three' }]) {
      const unfrozen = refused(await h.resolver.resolve(request({ frozen }), meta('r-c2')), 'CONTRACT_MISMATCH')
      assert.deepEqual(unfrozen.details.missing, ['agent-blueprint'])
    }
    h.port = catalogPort

    h.agents = undefined
    assert.equal(refused(await h.resolver.resolve(request(), meta('r-d')), 'ADAPTER_UNAVAILABLE').details.reason, 'agents-unavailable')
    h.agents = [agent()]

    const port = h.port
    h.port = undefined
    assert.equal(refused(await h.resolver.resolve(request(), meta('r-e')), 'ADAPTER_UNAVAILABLE').details.reason, 'catalog-unavailable')
    h.port = catalog({ models: { 'opencode-go': [], glm: [] } })
    const unserved = refused(await h.resolver.resolve(request(), meta('r-f')), 'CAPABILITY_UNSUPPORTED')
    assert.equal(unserved.details.blueprintId, 'bp-worker')
    assert.equal(unserved.details.evaluations.length, 2, 'the whole walk is reported, not only that nothing was chosen')
    assert.deepEqual(
      unserved.details.evaluations.map(evaluation => [evaluation.candidate, evaluation.role, evaluation.outcome]),
      [['opencode-go/deepseek-v4.1-flash', 'preferred', 'refused'], ['glm/air', 'fallback', 'refused']],
      'each candidate keeps its role and outcome',
    )
    // Escalation stays off: a policy that only escalates selects nothing.
    h.agents = [agent({ blueprint: { id: 'bp-worker', revision: 3, modelPolicy: { preferred: 'glm/missing', fallback: [], escalation: ['opencode-go/deepseek-v4.1-flash'] } } })]
    h.port = port
    const escalated = refused(await h.resolver.resolve(request(), meta('r-f2')), 'CAPABILITY_UNSUPPORTED')
    assert.ok(escalated.details.evaluations.every(evaluation => evaluation.outcome !== 'selected'), 'no escalation candidate is selected')
    h.agents = [agent()]
    h.port = port

    h.closeStore()
    assert.equal(refused(await h.resolver.resolve(request(), meta('r-g')), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')
  } finally {
    h.close()
  }
})

test('T05-A C2: a port that resolves per request freezes the layer revision current at each attempt', async () => {
  const h = await harness()
  try {
    const port = controller.createAttemptContextPort({
      resolve: (attempt, operation) => h.resolver.resolve(attempt, operation),
      clock: { now: () => 50_000 },
    })
    const first = value(await port.materialize(request(), meta('mat-1')))
    assert.equal(first.revisions.workflow, 1)
    assert.equal(first.modelRoute.model, 'deepseek-v4.1-flash')
    assert.equal(first.contextWindow, 128_000)

    // The document moves on; the next attempt is measured against it, without a
    // remount — the value is read on the call, not captured at construction.
    await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/ship-2'] } }, 'op-wf-2')
    const second = value(await port.materialize(request({ attemptId: 'attempt-2' }), meta('mat-2')))
    assert.equal(second.revisions.workflow, 2)

    // The same attempt again is the same decision: the layer declared since, a
    // vanished attempt row and a closed store do not give it a second fingerprint.
    const again = value(await port.materialize(request(), meta('mat-1b')))
    assert.equal(again.revisions.workflow, 1)
    assert.equal(again.revision, first.revision)
    // A catalog that moved does not move the route of an attempt already decided.
    const catalogPort = h.port
    h.port = catalog({ models: { 'opencode-go': [], glm: [{ id: 'air', name: 'GLM Air', contextWindow: 32_768 }] } })
    const moved = value(await port.materialize(request(), meta('mat-1d')))
    assert.equal(moved.modelRoute.model, 'deepseek-v4.1-flash')
    assert.equal(moved.revision, first.revision)
    h.port = catalogPort
    h.attempts.delete('attempt-1')
    assert.equal(value(await port.materialize(request(), meta('mat-1c'))).revision, first.revision)

    // The resolver's refusal is the attempt's, and a resolver that throws is contained.
    assert.equal(refused(await port.materialize(request({ attemptId: 'attempt-3' }), meta('mat-3')), 'ADAPTER_UNAVAILABLE').details.reason, 'attempt-unavailable')
    const route = value(await h.resolver.resolve(request({ attemptId: 'attempt-2' }), meta('route-only'))).route
    const throwing = controller.createAttemptContextPort({ resolve: async () => { throw new Error('broke') }, clock: { now: () => 1 } })
    assert.match(refused(await throwing.materialize(request(), meta('mat-4')), 'ADAPTER_UNAVAILABLE').message, /broke/)

    // A resolver that answers success without a value is refused, not dereferenced.
    for (const answer of [{ ok: true }, { ok: true, value: { route } }, undefined]) {
      const hollow = controller.createAttemptContextPort({ resolve: async () => answer, clock: { now: () => 1 } })
      assert.equal(refused(await hollow.materialize(request(), meta('mat-5')), 'CONTRACT_MISMATCH').details.attemptId, 'attempt-1')
    }

    const resolved = value(await h.resolver.resolve(request({ attemptId: 'attempt-2' }), meta('both')))
    for (const held of [{ route }, { workspaceConfig: resolved.workspaceConfig }]) {
      assert.throws(
        () => controller.createAttemptContextPort({ resolve: () => undefined, ...held }),
        /per request or holds them, not both/,
      )
    }
  } finally {
    h.close()
  }
})

test('T05-A C2: two first calls of one attempt that race end on one decision', async () => {
  const h = await harness()
  try {
    let calls = 0
    let firstResolved
    const resolvedFirst = new Promise(resolve => { firstResolved = resolve })
    const fallback = catalog({ models: { 'opencode-go': [], glm: [{ id: 'air', name: 'GLM Air', contextWindow: 32_768 }] } })
    const port = controller.createAttemptContextPort({
      // The first call resolves the preferred route and answers late; the second
      // resolves the fallback only after that and answers first, so it decides.
      resolve: async (attempt, operation) => {
        calls += 1
        if (calls === 1) {
          const answer = await h.resolver.resolve(attempt, operation)
          firstResolved()
          await new Promise(resolve => setTimeout(resolve, 25))
          return answer
        }
        await resolvedFirst
        h.port = fallback
        return h.resolver.resolve(attempt, operation)
      },
      clock: { now: () => 60_000 },
    })
    const [slow, fast] = await Promise.all([port.materialize(request(), meta('race-1')), port.materialize(request(), meta('race-2'))])
    assert.equal(value(fast).modelRoute.model, 'air')
    assert.equal(value(slow).modelRoute.model, 'air', 'the late resolution is dropped for the decision already taken')
    assert.equal(value(slow).revision, value(fast).revision)
  } finally {
    h.close()
  }
})

test('T05-A C2: a dependency that throws is a typed refusal, never a rejected promise', async () => {
  const h = await harness()
  try {
    const broken = name => controller.createAttemptContextResolver({
      workspaceConfig: name === 'source' ? () => { throw new Error('source broke') }
        : name === 'resolve' ? () => ({ resolve: () => { throw new Error('layers broke') } })
          : () => h.source,
      attemptAgent: name === 'attempt' ? () => { throw new Error('row broke') } : attemptId => h.attempts.get(attemptId),
      agents: name === 'agents' ? async () => { throw new Error('team broke') } : async () => h.agents,
      catalog: name === 'catalog' ? () => { throw new Error('catalog broke') } : () => h.port,
    })
    const expected = {
      source: ['config-unavailable', /source broke/],
      resolve: ['config-unavailable', /layers broke/],
      attempt: ['attempt-unavailable', /row broke/],
      agents: ['agents-unavailable', /team broke/],
      catalog: ['catalog-unavailable', /catalog broke/],
    }
    for (const [name, [reason, message]] of Object.entries(expected)) {
      const error = refused(await broken(name).resolve(request(), meta(`throw-${name}`)), 'ADAPTER_UNAVAILABLE')
      assert.equal(error.details.reason, reason, name)
      assert.match(error.message, message)
    }
  } finally {
    h.close()
  }
})

test('T05-A C2: the composition root resolves an attempt from its own store, identities and catalog', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-ctx-'))
  const app = controller.createMyWorkApplication({ dshHome: home, clock: new adapterTesting.FakeClock(1_000) })
  try {
    assert.equal(typeof app.attemptContextResolver.resolve, 'function')
    await app.start()
    // No attempt row exists, so no identity and no route can be named.
    const missing = refused(await app.attemptContextResolver.resolve(request(), meta('app-1')), 'ADAPTER_UNAVAILABLE')
    assert.equal(missing.details.reason, 'attempt-unavailable')
    // The attempt row names an identity nobody declared.
    app.store.transaction(tx => tx.run(
      `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
         lease_expires_at, operation_id, created_at, settled_at)
       VALUES ('attempt-1', 'T-1', 'W-1', 'Neo-1', 'leased', 1, 1, 1, 90000, 'op-attempt-1', 1000, NULL)`,
    ))
    assert.equal(refused(await app.attemptContextResolver.resolve(request(), meta('app-1b')), 'CONTRACT_MISMATCH').details.agentId, 'Neo-1')
    await app.stop()
    // A closed database is refused before anything else is read.
    assert.equal(
      refused(await app.attemptContextResolver.resolve(request(), meta('app-2')), 'ADAPTER_UNAVAILABLE').details.reason,
      'store-unavailable',
    )
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
