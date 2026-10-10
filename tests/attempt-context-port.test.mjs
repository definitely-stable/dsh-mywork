/**
 * The production context seam of the worker (W-CTX): one frozen snapshot per attempt.
 *
 * `AttemptContextPort` (`packages/execution/src/worker.ts:126-165`) is the worker's
 * only door to §21's fabric, and the port in `packages/controller/src/attempt-context.ts`
 * is the deployment's side of it. Six properties are what this suite is for, and
 * each of them is a refusal to lie:
 *
 * - **The snapshot is the contract's own.** Every assertion about the answer reads
 *   the closed `ContextSnapshot` shape (`packages/contracts/src/context.ts:783-845`)
 *   as the fabric built it, so a hand-made look-alike with fifteen fields would fail
 *   here rather than at the first reader that expects the other four.
 * - **The route is named by the deployment.** The port has no route of its own and
 *   invents none: a deployment that names none gets a typed refusal, never a
 *   snapshot measured against a route nobody selected (§21.6, §29).
 * - **The revisions are the attempt's.** The `task` revision travels in the
 *   operation meta (`meta.expectedRevision` is the revision the admission observed,
 *   `packages/execution/src/worker.ts:184-185`), the role, role-strategy, and
 *   blueprint revisions come from the attempt's frozen families. A family the
 *   attempt did not freeze is named in the refusal; no number is minted to fill
 *   the hole.
 * - **The `workflow` revision is the applied configuration layer's.** Nothing in
 *   this deployment freezes a `workflow` family (`frozenRevisionsOf`,
 *   `packages/controller/src/attempt-launch.ts:257-264`), so the port takes the
 *   number from `ResolvedWorkspaceConfig.layerRevisions['workflow']` — a resolution
 *   the test builds with the real resolver rather than a literal. The provenance is
 *   what is asserted: the snapshot's number equals the resolution's own published
 *   layer revision, follows the layer when the layer moves, ignores a `workflow`
 *   counter in `request.frozen`, and is refused rather than minted when the
 *   deployment composed no resolution.
 * - **An empty discovery is named, not hidden.** With no provider answering, the
 *   fabric materializes an empty snapshot and the test says so in words: the port
 *   reports "no provider answered" as empty item and provenance lists, never as a
 *   successful assembly of context that does not exist.
 * - **One attempt, one fingerprint.** The snapshot's `createdAt` is part of the
 *   canonical form the revision is minted for, so the port pins the materialization
 *   time of an attempt: a second `materialize` of the same attempt answers with the
 *   same fingerprint even while the clock moves. A second attempt is a second
 *   snapshot, which is what `createContextSnapshotRevisionRegistry` numbers.
 *
 * Every fake here is literal: no model, no network, no store. The port is the only
 * production code under test.
 */

import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

// The controller bundle reads `DSH_HOME` when it mounts, so the scratch home is
// established before it is imported — never the live profile.
scratchDshHome('attempt-context-port')
assertScratchHome()

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller bundle, exactly as a deployment receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** The built contracts and core, for the closed snapshot shape and the registry. */
const { contracts, core } = await import(pathToFileURL(join(repoRoot, 'tests', 'lib', 'fixtures.mjs')).href)

if (typeof controller.createAttemptContextPort !== 'function') {
  throw new Error(
    'W-CTX: packages/controller/lib/index.js does not carry createAttemptContextPort. '
      + 'The controller builds one bundle from src/index.ts, so the barrel must re-export '
      + '"createAttemptContextPort" (and type "AttemptContextOptions") from "./attempt-context.ts"',
  )
}
const createAttemptContextPort = controller.createAttemptContextPort

/** The development route of §62 item 7, with the window §21.6 needs to derive a budget. */
const WINDOW = 128_000

/** Provenance of a selected route, as §29 records it on the attempt. */
function routeProvenance(overrides = {}) {
  return {
    route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    role: 'preferred',
    contextWindow: WINDOW,
    evaluations: [],
    ...overrides,
  }
}

/** Operation identity of one materialization; `expectedRevision` is the task revision. */
function operationMeta(overrides = {}) {
  return core.defineOperationMeta({
    operationId: 'op-attempt-1',
    correlationId: 'corr-1',
    expectedRevision: 7,
    ...overrides,
  })
}

/** What one attempt asks the fabric to freeze. */
function attemptRequest(overrides = {}) {
  return {
    attemptId: 'attempt-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    worktreePath: 'H:/tmp/attempt-1',
    // The families this deployment actually freezes: `frozenRevisionsOf` writes
    // role, role-strategy, and agent-blueprint (`attempt-launch.ts:257-264`), and
    // the `config` family its callers add. No `workflow` family — that revision is
    // the resolved configuration's (W-CTX, `R-70`).
    frozen: { role: 4, 'agent-blueprint': 17, config: 2 },
    ...overrides,
  }
}

/** A real §6.3 resolution of the attempt's workspace, resolved by the canon resolver. */
function resolveWorkspace(layers) {
  const resolved = core.resolveWorkspaceConfig(
    {
      workspaceId: 'W-1',
      mode: 'inherit',
      layers,
      revisions: core.createConfigRevisionRegistry(),
    },
    operationMeta(),
  )
  assert.equal(resolved.ok, true, `the fixture resolution must succeed: ${resolved.ok ? '' : resolved.error.message}`)
  return resolved.value
}

/** The resolution of a workspace whose applied `workflow` layer carries this revision. */
function workspaceConfig(workflowLayerRevision) {
  return resolveWorkspace([
    { layer: 'workflow', revision: workflowLayerRevision, values: { workflowId: 'wf-1' } },
  ])
}

/**
 * One applied layer that is not the `workflow` layer: a real resolution that names
 * no workflow revision at all.
 */
function workspaceConfigWithoutWorkflowLayer() {
  return resolveWorkspace([{ layer: 'workspace', revision: 6, values: { blueprints: { 'bp-1': 3 } } }])
}

/**
 * A clock the test moves by hand, and counts the reads of.
 *
 * Counting matters: the port pins the materialization time of an attempt, so a
 * second call must not read the clock again.
 */
function fakeClock(start = 1_000) {
  let now = start
  let reads = 0
  return {
    port: {
      now: () => {
        reads += 1
        return now
      },
      sleep: async () => {},
    },
    advance(ms) {
      now += ms
    },
    reads: () => reads,
  }
}

/** A candidate the fabric can verify: mandatory, measured, and pinned to a revision. */
function candidate(overrides = {}) {
  const uri = overrides.uri ?? 'task:T-1'
  const source = overrides.source ?? 'canon'
  return {
    uri,
    source,
    kind: 'task-contract',
    level: 'L1',
    estimatedTokens: 120,
    revision: 'r1',
    contentHash: 'h1',
    scopes: [{ kind: 'workspace', id: 'W-1' }],
    provenance: [{ source, uri }],
    ...overrides,
  }
}

/** A literal provider: it answers what the test wrote, and records how often it was asked. */
function fakeProvider(provider, items, overrides = {}) {
  const asked = []
  return {
    asked,
    binding: {
      provider,
      port: {
        capabilities: async () => ({
          levels: ['L0', 'L1', 'L2'],
          onDemandMaterialization: false,
          classes: [],
          scopeKinds: ['workspace'],
          ...overrides,
        }),
        discover: async request => {
          asked.push(request)
          return items
        },
        materialize: async () => {
          throw new Error(`the "${provider}" fixture serves no on-demand body`)
        },
      },
    },
  }
}

/** The refusal of a failed result, with the failed call's own guard. */
function refusal(result) {
  assert.equal(result.ok, false, 'the call was expected to refuse')
  assert.equal(result.value, undefined, 'a refusal carries no value')
  return result.error
}

// ---------------------------------------------------------------------------
// The route is the deployment's, never the port's
// ---------------------------------------------------------------------------

test('a deployment that names no route is refused, not answered with an invented route', async () => {
  const clock = fakeClock()
  const registry = core.createContextSnapshotRevisionRegistry()
  const provider = fakeProvider('canon', [candidate()])
  const port = createAttemptContextPort({
    clock: clock.port,
    registry,
    providers: [provider.binding],
  })
  const meta = operationMeta()

  const result = await port.materialize(attemptRequest(), meta)

  const error = refusal(result)
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.match(error.message, /route/, 'the refusal names the missing route')
  assert.equal(result.meta, meta, 'the operation identity is carried by the refusal')
  // Nothing was read or minted on the way to the refusal: no clock reading, no
  // revision, and not one provider asked about a context nobody measured.
  assert.equal(clock.reads(), 0)
  assert.equal(registry.size(), 0)
  assert.deepEqual(provider.asked, [])
})

// ---------------------------------------------------------------------------
// The revisions are the attempt's
// ---------------------------------------------------------------------------

test('a deployment that names no workflow revision is refused, naming every family it lacks', async () => {
  // Exactly the set the attempt fixtures freeze (`tests/attempt-revisions.test.mjs:258`,
  // `frozenRevisionsOf` in `attempt-launch.ts:257-264`): config, role, and blueprint.
  // The snapshot also needs a workflow revision, and this deployment composes no
  // resolved configuration, so the port has no source for it — the gap is named
  // instead of filled (`R-70`).
  const port = createAttemptContextPort({ route: routeProvenance(), clock: fakeClock().port })

  const result = await port.materialize(
    attemptRequest({ frozen: { config: 2, role: 4, 'agent-blueprint': 17 } }),
    operationMeta(),
  )

  const error = refusal(result)
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.deepEqual(error.details.missing, ['workflow'], 'the family it lacks is named, and only it')
  assert.match(error.message, /workflow/)
  // The refusal carries the hole itself; a snapshot with a workflow of zero is the
  // answer this port does not give (the case is proved in its own test below).

  // The same frozen set with a meta that names no task revision — the whole gap of
  // this seam today, stated in one answer instead of two attempts to guess it.
  const both = await port.materialize(
    attemptRequest({ frozen: { config: 2, role: 4, 'agent-blueprint': 17 } }),
    operationMeta({ expectedRevision: undefined }),
  )
  assert.deepEqual(refusal(both).details.missing, ['task', 'workflow'])
})

test('a workflow counter in the attempt’s frozen set is not a source', async () => {
  // The frozen family is what the attempt's admission wrote, and this deployment
  // writes no workflow into it — a number there is a decoy, not a revision of any
  // applied layer. The port must not take it as one (`R-70`, §35).
  const port = createAttemptContextPort({ route: routeProvenance(), clock: fakeClock().port })

  const result = await port.materialize(
    attemptRequest({ frozen: { workflow: 12, role: 4, 'agent-blueprint': 17 } }),
    operationMeta(),
  )

  const error = refusal(result)
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.deepEqual(error.details.missing, ['workflow'], 'the frozen decoy did not become the snapshot’s workflow')
})

test('a resolution that applied no workflow layer names no workflow revision, and no zero is minted', async () => {
  const config = workspaceConfigWithoutWorkflowLayer()
  assert.equal(config.layerRevisions.workflow, undefined, 'the fixture really applied no workflow layer')
  assert.deepEqual(config.appliedLayers, ['workspace'], 'and it is a resolution that did apply a layer')
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    workspaceConfig: config,
  })

  const result = await port.materialize(attemptRequest(), operationMeta())

  const error = refusal(result)
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.deepEqual(error.details.missing, ['workflow'], 'an absent applied layer is a hole, and it is named')
})

test('a meta that names no task revision is refused: the snapshot has no task revision to record', async () => {
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    workspaceConfig: workspaceConfig(4_242_001),
  })

  const result = await port.materialize(attemptRequest(), operationMeta({ expectedRevision: undefined }))

  const error = refusal(result)
  assert.equal(error.code, 'CONTRACT_MISMATCH')
  assert.deepEqual(error.details.missing, ['task'], 'the task revision travels in the meta, and it was absent')
})

// ---------------------------------------------------------------------------
// The workflow revision is the applied configuration layer's
// ---------------------------------------------------------------------------

test('the snapshot’s workflow revision is the applied workflow layer’s own revision', async () => {
  // The resolution is built by the canon resolver, not by hand: the test can then
  // compare the snapshot against the number the resolver itself published, so what
  // is asserted is the *origin* of the value and not merely that a number arrived.
  const config = workspaceConfig(4_242_001)
  assert.equal(config.layerRevisions.workflow, 4_242_001, 'the applied layer document’s revision, as resolved')
  assert.ok(config.appliedLayers.includes('workflow'), 'the layer the revision belongs to was applied (§6.3)')

  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    workspaceConfig: config,
  })

  const result = await port.materialize(attemptRequest(), operationMeta())

  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.equal(
    result.value.revisions.workflow,
    config.layerRevisions.workflow,
    'the snapshot records the revision of the applied workflow configuration layer, nothing else',
  )
  assert.equal(result.value.revisions.workflow, 4_242_001)
})

test('the workflow revision follows the applied layer, so a fabricated constant cannot pass', async () => {
  // Two resolutions of the same workspace with two different workflow layer
  // revisions: the number the snapshot records moves with the layer. A port that
  // hard-coded a revision (or read one from anywhere but the layer) would answer
  // the same number twice, and this test would fail.
  const firstConfig = workspaceConfig(4_242_001)
  const secondConfig = workspaceConfig(4_242_777)
  assert.notEqual(firstConfig.layerRevisions.workflow, secondConfig.layerRevisions.workflow)

  const firstPort = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    workspaceConfig: firstConfig,
  })
  const secondPort = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    workspaceConfig: secondConfig,
  })

  const first = await firstPort.materialize(attemptRequest(), operationMeta())
  const second = await secondPort.materialize(
    attemptRequest({ attemptId: 'attempt-2', taskId: 'T-2' }),
    operationMeta({ operationId: 'op-attempt-2' }),
  )

  assert.equal(first.ok, true, first.ok ? '' : `${first.error.code}: ${first.error.message}`)
  assert.equal(second.ok, true, second.ok ? '' : `${second.error.code}: ${second.error.message}`)
  assert.equal(first.value.revisions.workflow, 4_242_001)
  assert.equal(second.value.revisions.workflow, 4_242_777, 'the applied layer moved, and the snapshot moved with it')
  assert.notEqual(
    first.value.revisions.workflow,
    second.value.revisions.workflow,
    'a constant would have answered the same number twice',
  )
})

test('the frozen workflow family is ignored in favour of the applied layer, even when both are present', async () => {
  const config = workspaceConfig(4_242_001)
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    workspaceConfig: config,
  })

  const result = await port.materialize(
    attemptRequest({ frozen: { workflow: 99, role: 4, 'agent-blueprint': 17 } }),
    operationMeta(),
  )

  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.equal(result.value.revisions.workflow, 4_242_001, 'the resolved layer is the source, not the frozen family')
  assert.notEqual(result.value.revisions.workflow, 99, 'the decoy did not win')
})

// ---------------------------------------------------------------------------
// The snapshot is the fabric's own, and an empty discovery is named
// ---------------------------------------------------------------------------

test('an attempt whose revisions are all named materializes the fabric’s snapshot, with no provider answering', async () => {
  const clock = fakeClock(4_242)
  const config = workspaceConfig(4_242_001)
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: clock.port,
    discovery: undefined,
    workspaceConfig: config,
  })
  const meta = operationMeta()

  const result = await port.materialize(attemptRequest(), meta)

  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.equal(result.meta, meta)
  const snapshot = result.value

  // The snapshot is the contract's closed shape, built by the fabric. The one
  // optional field missing is `memoryQuery`: this seam names no memory query, so
  // the key is absent rather than filled with an empty string.
  const namedByTheSeam = contracts.CONTEXT_SNAPSHOT_FIELDS.filter(field => field !== 'memoryQuery')
  assert.deepEqual(
    Object.keys(snapshot).slice().sort(),
    [...namedByTheSeam].sort(),
    'the snapshot carries the contract’s fields and nothing else',
  )

  assert.equal(snapshot.attemptId, 'attempt-1')
  assert.equal(snapshot.taskId, 'T-1')
  assert.equal(snapshot.workspaceId, 'W-1')
  assert.equal(snapshot.createdAt, 4_242, 'the materialization time is the clock the deployment named')
  assert.deepEqual(snapshot.revisions, {
    task: 7,
    role: 4,
    blueprint: 17,
    workflow: config.layerRevisions.workflow,
    config: 2,
  }, 'the quartet is complete, and its workflow member is the applied layer’s revision')
  assert.deepEqual(snapshot.skillRevisions, {})
  assert.deepEqual(snapshot.modelRoute, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(snapshot.modelRouteRole, 'preferred')
  assert.equal(snapshot.contextWindow, WINDOW)
  assert.deepEqual(snapshot.toolSurface, [])
  assert.deepEqual(snapshot.items, [])
  assert.deepEqual(snapshot.contentHashes, {})
  assert.deepEqual(snapshot.dropped, [])
  assert.equal(snapshot.budget.contextWindow, WINDOW)
  assert.equal(snapshot.tokenEstimates.total, 0)
  assert.equal(typeof snapshot.fingerprint, 'string')
  assert.ok(snapshot.fingerprint.length > 0)
  assert.equal(snapshot.revision, 1, 'the first state this port minted, from the registry it owns')

  // No provider answered. That is a fact the snapshot states, not a gap the test
  // papers over: the item list and the provenance are empty, and the refusal to
  // invent context is the whole point of the port.
  assert.deepEqual(snapshot.provenance, [], 'no provider answered, so no provider is recorded as provenance')
})

test('the tool surface, the policy, and the skill revisions the deployment names reach the snapshot', async () => {
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    toolSurface: ['shell', 'read'],
    skillRevisions: { testing: 3 },
    policy: contracts.DEFAULT_CONTEXT_POLICY,
    workspaceConfig: workspaceConfig(4_242_001),
  })

  const result = await port.materialize(attemptRequest(), operationMeta())

  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.deepEqual(result.value.toolSurface, ['shell', 'read'])
  assert.deepEqual(result.value.skillRevisions, { testing: 3 })
  assert.equal(result.value.budget.contextWindow, WINDOW)
})

// ---------------------------------------------------------------------------
// One attempt, one fingerprint
// ---------------------------------------------------------------------------

test('the same attempt materializes the same fingerprint and revision while the clock moves', async () => {
  const clock = fakeClock(1_000)
  const registry = core.createContextSnapshotRevisionRegistry()
  const provider = fakeProvider('canon', [candidate()])
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: clock.port,
    registry,
    providers: [provider.binding],
    workspaceConfig: workspaceConfig(4_242_001),
  })
  const request = attemptRequest()
  const meta = operationMeta()

  const first = await port.materialize(request, meta)
  clock.advance(90_000)
  const second = await port.materialize(request, meta)

  assert.equal(first.ok, true, first.ok ? '' : `${first.error.code}: ${first.error.message}`)
  assert.equal(second.ok, true, second.ok ? '' : `${second.error.code}: ${second.error.message}`)
  assert.equal(second.value.fingerprint, first.value.fingerprint, 'a repeat of one attempt is the same state')
  assert.equal(second.value.revision, first.value.revision, 'and the registry keeps the revision it minted for it')
  assert.equal(second.value.createdAt, first.value.createdAt, 'the materialization time is pinned, not re-read')
  assert.equal(clock.reads(), 1, 'the pin is what makes the fingerprint survive a moving clock')
  assert.equal(registry.size(), 1)
  assert.equal(provider.asked.length, 1, 'the discovery of one attempt is decided once, not re-run')
})

test('a second attempt is a second snapshot, and the registry mints it its own revision', async () => {
  const registry = core.createContextSnapshotRevisionRegistry()
  const config = workspaceConfig(4_242_001)
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    registry,
    workspaceConfig: config,
  })

  const first = await port.materialize(attemptRequest(), operationMeta())
  const second = await port.materialize(
    attemptRequest({ attemptId: 'attempt-2', taskId: 'T-2', frozen: { role: 4, 'agent-blueprint': 18 } }),
    operationMeta({ operationId: 'op-attempt-2', expectedRevision: 9 }),
  )

  assert.equal(first.ok, true, first.ok ? '' : `${first.error.code}: ${first.error.message}`)
  assert.equal(second.ok, true, second.ok ? '' : `${second.error.code}: ${second.error.message}`)
  assert.notEqual(second.value.fingerprint, first.value.fingerprint)
  assert.equal(second.value.revision, 2)
  assert.deepEqual(second.value.revisions, {
    task: 9,
    role: 4,
    blueprint: 18,
    workflow: config.layerRevisions.workflow,
  })
  assert.equal(registry.size(), 2)
})

// ---------------------------------------------------------------------------
// The fabric's own refusals are the port's refusals
// ---------------------------------------------------------------------------

test('a route that published no window is refused through the fabric’s own refusal (§21.6)', async () => {
  const registry = core.createContextSnapshotRevisionRegistry()
  const port = createAttemptContextPort({
    route: routeProvenance({ contextWindow: undefined }),
    clock: fakeClock().port,
    registry,
    workspaceConfig: workspaceConfig(4_242_001),
  })

  const result = await port.materialize(attemptRequest(), operationMeta())

  const error = refusal(result)
  assert.equal(error.code, 'CONTRACT_MISMATCH', 'the fabric maps this refusal to CONTRACT_MISMATCH')
  assert.equal(error.details.refusal, 'context-window-undisclosed')
  assert.match(error.message, /context window/)
  assert.equal(registry.size(), 0, 'a refused snapshot mints no revision')
})

test('a malformed request is a typed refusal, never a throw', async () => {
  const port = createAttemptContextPort({ route: routeProvenance(), clock: fakeClock().port })

  const badId = await port.materialize(attemptRequest({ attemptId: '' }), operationMeta())
  assert.equal(refusal(badId).code, 'CONTRACT_MISMATCH')
  assert.match(refusal(badId).message, /attemptId/)

  const noFrozen = await port.materialize(attemptRequest({ frozen: undefined }), operationMeta())
  assert.equal(refusal(noFrozen).code, 'CONTRACT_MISMATCH')
  assert.match(refusal(noFrozen).message, /frozen/)
})

test('a malformed option fails at the composition root, not as a snapshot', () => {
  // A deployment that hands the port something that is not a provider list has a
  // composition mistake, and it must not become a port that answers strangely.
  assert.throws(() => createAttemptContextPort({ route: routeProvenance(), providers: 'canon' }), TypeError)
  assert.throws(() => createAttemptContextPort({ route: routeProvenance(), toolSurface: 'shell' }), TypeError)
  assert.throws(() => createAttemptContextPort({ route: 'opencode-go/flash' }), TypeError)
  // A resolution that is not a resolution is the same class of mistake: the port
  // must not read a workflow revision out of a string.
  assert.throws(
    () => createAttemptContextPort({ route: routeProvenance(), workspaceConfig: 'W-1' }),
    TypeError,
  )
})

// ---------------------------------------------------------------------------
// A cancelled caller is answered without touching anything
// ---------------------------------------------------------------------------

test('a cancelled caller is refused before the clock, the registry, or a provider is touched', async () => {
  const clock = fakeClock()
  const registry = core.createContextSnapshotRevisionRegistry()
  const provider = fakeProvider('canon', [candidate()])
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: clock.port,
    registry,
    providers: [provider.binding],
  })

  const result = await port.materialize(attemptRequest(), operationMeta(), { signal: AbortSignal.abort() })

  const error = refusal(result)
  assert.equal(error.code, 'ADAPTER_UNAVAILABLE', '§42 names no cancellation code; the reason is in the details')
  assert.equal(error.details.reason, 'cancelled')
  assert.equal(clock.reads(), 0)
  assert.equal(registry.size(), 0)
  assert.deepEqual(provider.asked, [])
})

// ---------------------------------------------------------------------------
// Discovery happens behind the port, and what it answered is what is frozen
// ---------------------------------------------------------------------------

test('the port discovers through the providers it was given, and records what they answered', async () => {
  const item = candidate({ uri: 'task:T-1:contract', source: 'canon' })
  const provider = fakeProvider('canon', [item])
  const port = createAttemptContextPort({
    route: routeProvenance(),
    clock: fakeClock().port,
    providers: [provider.binding],
    workspaceConfig: workspaceConfig(4_242_001),
  })

  const result = await port.materialize(attemptRequest(), operationMeta())

  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  assert.deepEqual(provider.asked, [{ scopes: [{ kind: 'workspace', id: 'W-1' }] }], 'the pass asks about the attempt’s workspace')
  assert.deepEqual(result.value.items.map(entry => entry.uri), ['task:T-1:contract'])
  assert.equal(result.value.items[0].mandatory, true)
  // The snapshot's provenance names the provider that answered *and* the provenance
  // of the item it froze: both are what a later reader has to compare against.
  assert.deepEqual(result.value.provenance, [
    { source: 'canon', uri: 'mywork:context/canon' },
    { source: 'canon', uri: 'task:T-1:contract' },
  ])
  assert.equal(result.value.tokenEstimates.mandatory, 120)
})
