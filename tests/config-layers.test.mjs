/**
 * The configuration layer writer and the resolution it feeds (§6.3; plan 24 T05-A).
 *
 * The resolver existed and nothing stored a layer, so a deployment resolved no
 * `workflow` layer and the context port refused every attempt with
 * `missing:['workflow']` (R-70). This suite pins the source that closes it: one
 * validated, revisioned, audited writer, and a resolution that picks the team and
 * workflow documents the chain itself selects.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { adapterTesting, contracts, core } from './lib/fixtures.mjs'
import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'

const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })

function meta(operationId) {
  return { operationId, correlationId: 'corr-config' }
}

/** A writer and a source over a fresh store, with an epoch the test moves. */
async function harness() {
  const state = await openState(tempDir())
  let epoch = 5
  let open = true
  const writer = controller.createConfigLayerWriter({
    store: state.store,
    clock: manualClock(20_000),
    currentEpoch: () => epoch,
  })
  const source = controller.createWorkspaceConfigSource(() => (open ? state.store : undefined))
  let seq = 0
  return {
    state,
    writer,
    source,
    setEpoch(value) {
      epoch = value
    },
    closeStore() {
      open = false
    },
    /** Declare one document at the revision it stands at now. */
    async declare(declaration, operationId = `op-${(seq += 1)}`) {
      const expectedRevision = writer.revisionOf(declaration.layer, declaration.scopeId)
      return writer.declareLayer({ declaration, expectedRevision, controllerEpoch: epoch }, OWNER, meta(operationId))
    },
    rows() {
      return state.store.read(reader => reader.all('SELECT layer, scope_id, revision FROM config_layer ORDER BY layer, scope_id, revision'))
        .map(row => ({ ...row }))
    },
    audits() {
      return state.store.read(reader => reader.all("SELECT workspace_id FROM audit_events WHERE type = 'config.declared' ORDER BY position"))
        .map(row => row.workspace_id)
    },
    events() {
      return state.store.outbox.pending().map(record => record.envelope).filter(envelope => envelope.type === 'config.declared')
    },
    close: () => state.close(),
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

test('T05-A: layer documents have an owner, and only MyWork DB writes them', () => {
  assert.deepEqual([...core.authorityOf('config.layers').owners], ['mywork-db'])
  assert.equal(core.assertWriteAuthority('config.layers', 'task-board', meta('op')).ok, false)
  assert.ok(contracts.AUDIT_EVENT_TYPES.includes('config.declared'))
  assert.ok(contracts.MYWORK_EVENT_TYPES.includes('config.declared'))
  assert.deepEqual([...contracts.DECLARED_CONFIG_LAYERS], ['platform-default', 'global', 'team', 'workflow', 'workspace'])
})

test('T05-A: a layer is declared at revision 1, then 2, every revision kept, audited and published', async () => {
  const h = await harness()
  try {
    const first = value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/a'] } }, 'op-a'))
    assert.deepEqual({ ...first, declaredBy: { ...first.declaredBy } }, {
      layer: 'workflow',
      scopeId: 'ship',
      revision: 1,
      operationId: 'op-a',
      declaredBy: OWNER,
      declaredAt: 20_000,
    })
    assert.equal(value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/b'] } })).revision, 2)
    assert.equal(value(await h.declare({ layer: 'global', values: { teamId: 'core' } })).scopeId, '', 'an unscoped layer is stored under the empty scope')
    assert.equal(h.writer.revisionOf('workflow', 'ship'), 2)
    assert.equal(h.writer.revisionOf('global'), 1)
    assert.equal(h.writer.revisionOf('team', 'core'), 0, 'a document never declared stands at 0')
    assert.deepEqual(h.rows(), [
      { layer: 'global', scope_id: '', revision: 1 },
      { layer: 'workflow', scope_id: 'ship', revision: 1 },
      { layer: 'workflow', scope_id: 'ship', revision: 2 },
    ])
    assert.deepEqual(h.audits(), ['mywork.config', 'mywork.config', 'mywork.config'])
    value(await h.declare({ layer: 'workspace', scopeId: 'W-1', values: {} }))
    assert.equal(h.audits().at(-1), 'W-1', 'a workspace layer is audited under its workspace')
    // The outbox reads by (workspace, sequence): the workspace layer is published
    // under its own workspace, everything else under the configuration scope.
    assert.deepEqual(h.events().map(event => event.payload), [
      { layer: 'workspace', scopeId: 'W-1', revision: 1, declaredBy: 'owner-1' },
      { layer: 'workflow', scopeId: 'ship', revision: 1, declaredBy: 'owner-1' },
      { layer: 'workflow', scopeId: 'ship', revision: 2, declaredBy: 'owner-1' },
      { layer: 'global', scopeId: '', revision: 1, declaredBy: 'owner-1' },
    ])
  } finally {
    h.close()
  }
})

test('T05-A: stale, foreign-epoch, leaderless, malformed and mis-scoped writes are refused and write nothing', async () => {
  const h = await harness()
  try {
    const good = { layer: 'workflow', scopeId: 'ship', values: {} }
    refused(await h.writer.declareLayer({ declaration: good, expectedRevision: 1, controllerEpoch: 5 }, OWNER, meta('op-stale')), 'STALE_REVISION')
    refused(await h.writer.declareLayer({ declaration: good, expectedRevision: 0, controllerEpoch: 4 }, OWNER, meta('op-epoch')), 'LEASE_LOST')
    h.setEpoch(undefined)
    refused(await h.writer.declareLayer({ declaration: good, expectedRevision: 0, controllerEpoch: 5 }, OWNER, meta('op-none')), 'LEASE_LOST')
    h.setEpoch(5)
    refused(await h.writer.declareLayer({ declaration: good, expectedRevision: 0, controllerEpoch: 5, actor: OWNER }, OWNER, meta('op-body')), 'CONTRACT_MISMATCH')
    refused(await h.writer.declareLayer({ declaration: good, expectedRevision: 0, controllerEpoch: 5 }, { kind: 'agent', id: 'x' }, meta('op-actor')), 'SECURITY_DENIED')
    refused(await h.writer.declareLayer({ declaration: good, controllerEpoch: 5 }, OWNER, meta('op-cas')), 'CONTRACT_MISMATCH')
    for (const [declaration, field] of [
      [{ layer: 'task', scopeId: 'T-1', values: {} }, 'layer'],
      [{ layer: 'global', scopeId: 'x', values: {} }, 'scopeId'],
      [{ layer: 'workspace', values: {} }, 'scopeId'],
      [{ layer: 'team', scopeId: ' core', values: {} }, 'scopeId'],
      [{ layer: 'workflow', scopeId: 'ship', values: { workflowid: 'typo' } }, 'values'],
      [{ layer: 'workflow', scopeId: 'ship', values: { pools: { pools: { workers: { minActive: 3, maxActive: 1 } } } } }, 'values'],
      [{ layer: 'workflow', scopeId: 'ship', values: {}, revision: 9 }, 'revision'],
    ]) {
      const error = refused(await h.writer.declareLayer({ declaration, expectedRevision: 0, controllerEpoch: 5 }, OWNER, meta(`op-${field}`)), 'CONTRACT_MISMATCH')
      assert.equal(error.details.field, field, JSON.stringify(declaration))
    }
    assert.deepEqual(h.rows(), [], 'no refusal wrote a document')
    assert.deepEqual(h.audits(), [])
  } finally {
    h.close()
  }
})

test('T05-A: a retry replays its revision, and another body under the same operation id is refused', async () => {
  const h = await harness()
  try {
    const command = { declaration: { layer: 'team', scopeId: 'core', values: { workflowId: 'ship' } }, expectedRevision: 0, controllerEpoch: 5 }
    const first = value(await h.writer.declareLayer(command, OWNER, meta('op-r')))
    h.setEpoch(6)
    const again = value(await h.writer.declareLayer(command, OWNER, meta('op-r')))
    assert.equal(again.revision, first.revision, 'the replay answers the recorded revision even after the epoch moved')
    // The retry a failover produces carries the new epoch, and one that re-read
    // the document carries the new revision: neither is another body.
    const failover = value(await h.writer.declareLayer({ ...command, controllerEpoch: 6 }, OWNER, meta('op-r')))
    assert.equal(failover.revision, first.revision)
    const reread = value(await h.writer.declareLayer({ ...command, expectedRevision: 1, controllerEpoch: 6 }, OWNER, meta('op-r')))
    assert.equal(reread.revision, first.revision)
    refused(await h.writer.declareLayer({ ...command, declaration: { ...command.declaration, values: {} } }, OWNER, meta('op-r')), 'OPERATION_ID_REUSED')
    // The actor is part of what was asked: another one under the same id is not a retry.
    refused(await h.writer.declareLayer(command, { kind: 'owner', id: 'owner-2' }, meta('op-r')), 'OPERATION_ID_REUSED')
    assert.equal(h.rows().length, 1)
  } finally {
    h.close()
  }
})

test('T05-A: a workspace resolves the team and workflow documents its own chain selects', async () => {
  const h = await harness()
  try {
    const empty = value(h.source.resolve('W-1', meta('read-0')))
    assert.deepEqual([...empty.appliedLayers], [], 'no document is no layer, never an invented one')
    assert.equal(empty.layerRevisions.workflow, undefined, 'and so no workflow revision to freeze')

    value(await h.declare({ layer: 'global', values: { teamId: 'core', memoryRoutes: ['m/global'] } }))
    value(await h.declare({ layer: 'team', scopeId: 'core', values: { workflowId: 'ship' } }))
    value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/ship'] } }))
    value(await h.declare({ layer: 'workflow', scopeId: 'other', values: { memoryRoutes: ['m/other'] } }))
    const resolved = value(h.source.resolve('W-1', meta('read-1')))
    assert.deepEqual([...resolved.appliedLayers], ['global', 'team', 'workflow'])
    assert.equal(resolved.teamId, 'core')
    assert.equal(resolved.workflowId, 'ship')
    assert.deepEqual([...resolved.memoryRoutes], ['m/ship'], 'the selected workflow, not another one stored beside it')
    assert.deepEqual({ ...resolved.layerRevisions }, { global: 1, team: 1, workflow: 1 })

    // A new revision of the workflow document is the revision an attempt now freezes.
    value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/ship-2'] } }))
    assert.equal(value(h.source.resolve('W-1', meta('read-2'))).layerRevisions.workflow, 2)

    // A workspace that selects another workflow gets that one; one that selects a
    // team with no document gets no team layer and the global workflow choice.
    value(await h.declare({ layer: 'workspace', scopeId: 'W-2', values: { workflowId: 'other' } }))
    const other = value(h.source.resolve('W-2', meta('read-3')))
    assert.equal(other.workflowId, 'other')
    assert.deepEqual([...other.memoryRoutes], ['m/other'])
    assert.equal(other.layerRevisions.workspace, 1)
    value(await h.declare({ layer: 'workspace', scopeId: 'W-3', values: { teamId: 'nobody' } }))
    const bare = value(h.source.resolve('W-3', meta('read-4')))
    assert.equal(bare.teamId, 'nobody')
    assert.equal(bare.workflowId, undefined)
    assert.equal(bare.layerRevisions.workflow, undefined)
  } finally {
    h.close()
  }
})

test('T05-A: a chain that answers twice, a mode violation, and a closed store are refused', async () => {
  const h = await harness()
  try {
    value(await h.declare({ layer: 'global', values: { teamId: 'core' } }))
    value(await h.declare({ layer: 'team', scopeId: 'core', values: { teamId: 'someone-else' } }))
    const twice = refused(h.source.resolve('W-1', meta('read-twice')), 'CONTRACT_MISMATCH')
    assert.equal(twice.details.domain, 'teamId')

    value(await h.declare({ layer: 'team', scopeId: 'core', values: { workflowId: 'ship' } }))
    value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { workflowId: 'renamed' } }))
    assert.equal(refused(h.source.resolve('W-1', meta('read-wf')), 'CONTRACT_MISMATCH').details.domain, 'workflowId')

    value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: {} }))
    value(await h.declare({ layer: 'workspace', scopeId: 'W-1', values: { namespaces: { runtime: 'shared' } } }))
    refused(h.source.resolve('W-1', meta('read-runtime')), 'SECURITY_DENIED')

    h.closeStore()
    assert.equal(refused(h.source.resolve('W-1', meta('read-closed')), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')
  } finally {
    h.close()
  }
})

test('T05-A: the composition root writes through the leader epoch and resolves only while its store is open', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-config-'))
  const app = controller.createMyWorkApplication({ dshHome: home, clock: new adapterTesting.FakeClock(1_000) })
  try {
    assert.equal(app.configLayers, undefined, 'no writer before the database opens')
    refused(app.workspaceConfig.resolve('W-1', meta('read-before')), 'ADAPTER_UNAVAILABLE')

    await app.start()
    const epoch = app.lease.info().epoch
    const declaration = { layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/ship'] } }
    refused(
      await app.configLayers.declareLayer({ declaration, expectedRevision: 0, controllerEpoch: epoch + 1 }, OWNER, meta('op-other-epoch')),
      'LEASE_LOST',
    )
    value(await app.configLayers.declareLayer({ declaration, expectedRevision: 0, controllerEpoch: epoch }, OWNER, meta('op-app-1')))
    value(await app.configLayers.declareLayer(
      { declaration: { layer: 'workspace', scopeId: 'W-1', values: { workflowId: 'ship' } }, expectedRevision: 0, controllerEpoch: epoch },
      OWNER,
      meta('op-app-2'),
    ))
    const resolved = value(app.workspaceConfig.resolve('W-1', meta('read-open')))
    assert.deepEqual([...resolved.memoryRoutes], ['m/ship'])
    assert.deepEqual({ ...resolved.layerRevisions }, { workflow: 1, workspace: 1 })

    await app.stop()
    assert.equal(app.configLayers, undefined, 'the writer is dropped with the database')
    assert.equal(
      refused(app.workspaceConfig.resolve('W-1', meta('read-after')), 'ADAPTER_UNAVAILABLE').details.reason,
      'store-unavailable',
      'a closed database is refused, never an empty configuration',
    )
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('T05-A: a value that is not plain data, a __proto__ key and an unauditable workspace id are refused before any write', async () => {
  const h = await harness()
  try {
    class Values {}
    for (const values of [new Date(0), new Map(), new Values(), Object.create({ teamId: 'core' })]) {
      refused(await h.declare({ layer: 'global', values }), 'CONTRACT_MISMATCH')
    }
    refused(await h.declare(Object.create({ layer: 'global', values: {} })), 'CONTRACT_MISMATCH')
    const proto = refused(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { blueprints: JSON.parse('{"__proto__": 1}') } }), 'CONTRACT_MISMATCH')
    assert.match(proto.message, /values\.blueprints\.__proto__/)
    refused(await h.declare({ layer: 'workspace', scopeId: 'team/a', values: {} }), 'CONTRACT_MISMATCH')
    // Shaped like an id, and still not one the audit may carry.
    refused(await h.declare({ layer: 'workspace', scopeId: 'sk_live_abcdefghijklmnop', values: {} }), 'CONTRACT_MISMATCH')
    // Keys that `Object.keys` cannot see would be dropped from the stored document.
    refused(await h.declare({ layer: 'global', values: { teamId: 'core', [Symbol('hidden')]: 1 } }), 'CONTRACT_MISMATCH')
    refused(await h.declare({ layer: 'global', values: Object.defineProperty({ teamId: 'core' }, 'workflowId', { value: 'ship', enumerable: false }) }), 'CONTRACT_MISMATCH')
    refused(await h.declare({ layer: 'workspace', scopeId: 'W 1', values: {} }), 'CONTRACT_MISMATCH')
    refused(await h.declare({ layer: 'team', scopeId: '', values: {} }), 'CONTRACT_MISMATCH')
    assert.deepEqual(h.rows(), [])
    assert.deepEqual(h.audits(), [])
    assert.deepEqual(h.events(), [], 'a refused write publishes nothing either')
  } finally {
    h.close()
  }
})

test('T05-A: a stored document no writer produced refuses only the chains that select it', async () => {
  const h = await harness()
  try {
    value(await h.declare({ layer: 'workspace', scopeId: 'W-1', values: { teamId: 'core' } }))
    value(await h.declare({ layer: 'team', scopeId: 'core', values: { workflowId: 'ship' } }))
    value(await h.declare({ layer: 'workflow', scopeId: 'ship', values: { memoryRoutes: ['m/ship'] } }))
    const insert = (scopeId, values) => h.state.store.transaction(tx => tx.run(
      `INSERT INTO config_layer (layer, scope_id, revision, layer_values, operation_id, digest, declared_by, declared_at)
       VALUES ('workflow', ?, (SELECT COALESCE(MAX(revision), 0) + 1 FROM config_layer WHERE layer = 'workflow' AND scope_id = ?), ?, ?, 'raw', 'raw', 1)`,
      scopeId, scopeId, values, `op-raw-${scopeId}-${values.length}`,
    ))
    // A corrupt row of a workflow nobody selects does not break this workspace.
    insert('other', '{not json')
    assert.equal(value(h.source.resolve('W-1', meta('read-1'))).workflowId, 'ship')
    // The selected one, broken, is a named refusal rather than a thrown error.
    insert('ship', 'null')
    const broken = refused(h.source.resolve('W-1', meta('read-2')), 'CONTRACT_MISMATCH')
    assert.deepEqual([broken.details.reason, broken.details.layer, broken.details.scopeId], ['document-unreadable', 'workflow', 'ship'])
  } finally {
    h.close()
  }
})

test('T05-A: a controller that lost its lease writes no layer under the epoch it remembers', async () => {
  const LEASE_MS = 3_000
  const home = mkdtempSync(join(tmpdir(), 'dsh-mywork-config-lease-'))
  const clock = new adapterTesting.FakeClock(1_000)
  const app = controller.createMyWorkApplication({ dshHome: home, clock, leaseMs: LEASE_MS })
  try {
    await app.start()
    const epoch = app.lease.info().epoch
    // The lease expires before any heartbeat has run: the durable row, not the
    // heartbeat's memory, is what refuses the write.
    const advancing = clock.advance(LEASE_MS * 4)
    assert.equal(app.admitting, true, 'the heartbeat has not observed the expiry yet')
    refused(await app.configLayers.declareLayer({ declaration: { layer: 'global', values: { teamId: 'early' } }, expectedRevision: 0, controllerEpoch: epoch }, OWNER, meta('op-early')), 'LEASE_LOST')
    await advancing
    // One jump past the whole window: the renewal finds the row expired.
    await clock.advance(LEASE_MS * 4)
    for (let round = 0; round < 32; round += 1) await Promise.resolve()
    assert.equal(app.admitting, false, 'the heartbeat recorded the loss')
    assert.equal(app.lease.info().epoch, epoch, 'the runtime still remembers the epoch it held')
    const declaration = { layer: 'global', values: { teamId: 'core' } }
    refused(await app.configLayers.declareLayer({ declaration, expectedRevision: 0, controllerEpoch: epoch }, OWNER, meta('op-lost')), 'LEASE_LOST')
    assert.equal(app.configLayers.revisionOf('global'), 0, 'nothing was written')
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
