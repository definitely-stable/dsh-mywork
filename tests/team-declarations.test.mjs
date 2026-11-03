/**
 * The declaration writer (plan 24 T05-A, R-55): workspaces and the roster the
 * scheduler reads are written through one validated, revisioned, audited path.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { blueprintFixture, contracts, core, evidence, identityFixture, roleFixture } from './lib/fixtures.mjs'
import { controller, manualClock, openState, tempDir } from './lib/board-state.mjs'

const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })
const SERVED = new Set(['deepseek/flash', 'glm/air', 'frontier/pro'])

/** Operation identity for one call. */
function meta(operationId) {
  return { operationId, correlationId: 'corr-declare' }
}

/** A catalog port that serves exactly the given routes, and can be taken down. */
function catalogPort(served = SERVED) {
  const port = {
    down: false,
    async resolveModelInfo(provider, model) {
      if (port.down) throw new Error('provider timed out')
      if (served.has(`${provider}/${model}`)) return { provider, id: model, name: model }
      throw Object.assign(new Error(`unknown model ${provider}/${model}`), { code: contracts.CATALOG_UNKNOWN_MODEL })
    },
  }
  return port
}

/** A workspace as a deployment declares it. */
function workspace(overrides = {}) {
  return {
    workspaceId: 'W-1',
    enabled: true,
    root: process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo',
    harnessPolicy: 'workspace-write',
    pools: { workers: { minActive: 1, maxActive: 4 } },
    roles: { 'backend-developer': { maxActive: 2 } },
    budget: { maxAttempts: 3 },
    ...overrides,
  }
}

/** The fixture identity with the role and blueprint it resolved. */
function agent(overrides = {}) {
  return { identity: identityFixture(), role: roleFixture(), blueprint: blueprintFixture(), ...overrides }
}

/** A writer over a fresh store, with an epoch and a catalog the test moves. */
async function harness() {
  const state = await openState(tempDir())
  const clock = manualClock(10_000)
  let epoch = 3
  const catalog = { port: catalogPort() }
  const writer = controller.createTeamDeclarationWriter({
    store: state.store,
    clock,
    currentEpoch: () => epoch,
    catalog: () => catalog.port,
  })
  return {
    state,
    clock,
    writer,
    catalog,
    team: () => controller.createTeamStateStore(state.store),
    setEpoch(value) {
      epoch = value
    },
    audits(type = 'team.declared') {
      return state.store.read(reader => reader.all('SELECT workspace_id, agent_id FROM audit_events WHERE type = ? ORDER BY position', type))
        .map(row => ({ ...row }))
    },
    events() {
      return state.store.outbox.pending().map(record => record.envelope).filter(envelope => envelope.type === 'team.declared')
    },
    close: () => state.close(),
  }
}

/** The value of a success. */
function value(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The error of a refusal, checked against `code`. */
function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got a success`)
  assert.equal(result.error.code, code, result.error.message)
  return result.error
}

test('T05-A: the declarations have an owner in the authority matrix, and only MyWork DB writes them', () => {
  for (const domain of ['team.workspace', 'team.roster']) {
    assert.deepEqual([...core.authorityOf(domain).owners], ['mywork-db'])
    assert.equal(core.assertWriteAuthority(domain, 'task-board', { operationId: 'op', correlationId: 'c' }).ok, false)
  }
  assert.ok(contracts.AUDIT_EVENT_TYPES.includes('team.declared'))
  assert.ok(contracts.MYWORK_EVENT_TYPES.includes('team.declared'))
})

test('T05-A: a workspace is declared at revision 1, read by the scheduler, audited and published together', async () => {
  const h = await harness()
  try {
    const record = value(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')))
    assert.deepEqual({ ...record, declaredBy: { ...record.declaredBy } }, {
      kind: 'workspace',
      subjectId: 'W-1',
      revision: 1,
      operationId: 'op-w1',
      declaredBy: OWNER,
      declaredAt: 10_000,
    })
    const [read] = h.team().workspaces()
    assert.equal(read.workspaceId, 'W-1')
    assert.equal(read.enabled, true)
    assert.deepEqual([...read.ledgers], [], 'a new workspace has spent nothing')
    assert.equal(h.writer.revisionOf('workspace', 'W-1'), 1)
    assert.deepEqual(h.audits(), [{ workspace_id: 'W-1', agent_id: null }])
    assert.equal(h.events().length, 1)
    assert.deepEqual(h.events()[0].payload, { kind: 'workspace', subjectId: 'W-1', revision: 1, declaredBy: 'owner-1' })
  } finally {
    h.close()
  }
})

test('T05-A: a new revision changes the policy, never the usage already measured', async () => {
  const h = await harness()
  try {
    value(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')))
    const spent = [{ scope: 'workspace-day', consumption: { tokens: { kind: 'known', value: 1_500 }, cost: { kind: 'unknown', reason: 'no rate' }, attempts: 2, reviewLoops: 0, plannerCalls: 1, steps: 7 } }]
    h.state.store.transaction(tx => tx.run('UPDATE team_workspace SET ledgers = ? WHERE workspace_id = ?', JSON.stringify(spent), 'W-1'))
    assert.equal(h.writer.revisionOf('workspace', 'W-1'), 1, 'measuring usage is not a new declaration')
    const second = value(await h.writer.declareWorkspace({
      declaration: workspace({ budget: { maxAttempts: 5 }, enabled: false }),
      expectedRevision: 1,
      controllerEpoch: 3,
    }, OWNER, meta('op-w2')))
    assert.equal(second.revision, 2)
    const [read] = h.team().workspaces()
    assert.equal(read.budget.maxAttempts, 5)
    assert.equal(read.enabled, false)
    assert.deepEqual(JSON.parse(JSON.stringify(read.ledgers)), spent, 'the spent budget survived the new limit')
    // A declaration cannot carry usage at all.
    const error = refused(await h.writer.declareWorkspace({
      declaration: { ...workspace(), ledgers: [] },
      expectedRevision: 2,
      controllerEpoch: 3,
    }, OWNER, meta('op-w3')), 'CONTRACT_MISMATCH')
    assert.equal(error.details.field, 'ledgers')
  } finally {
    h.close()
  }
})

test('T05-A: a stale revision, a lost or absent leader, and an untrusted actor are refused before any write', async () => {
  const h = await harness()
  try {
    value(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')))
    refused(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-again')), 'STALE_REVISION')
    refused(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 1, controllerEpoch: 2 }, OWNER, meta('op-old-epoch')), 'LEASE_LOST')
    h.setEpoch(undefined)
    refused(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-no-leader')), 'LEASE_LOST')
    h.setEpoch(3)
    refused(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 1, controllerEpoch: 3 }, { kind: 'agent', id: 'Neo-1' }, meta('op-agent')), 'SECURITY_DENIED')
    const smuggled = refused(await h.writer.declareWorkspace({
      declaration: workspace(),
      expectedRevision: 1,
      controllerEpoch: 3,
      actor: OWNER,
    }, OWNER, meta('op-body-actor')), 'CONTRACT_MISMATCH')
    assert.equal(smuggled.details.field, 'actor')
    for (const field of ['expectedRevision', 'controllerEpoch']) {
      const command = { declaration: workspace(), expectedRevision: 1, controllerEpoch: 3 }
      delete command[field]
      refused(await h.writer.declareWorkspace(command, OWNER, meta(`op-no-${field}`)), 'CONTRACT_MISMATCH')
    }
    assert.equal(h.writer.revisionOf('workspace', 'W-1'), 1)
    assert.equal(h.audits().length, 1, 'no refusal wrote anything')
  } finally {
    h.close()
  }
})

test('T05-A: a declaration the scheduler could not read is refused, so it is never stored', async () => {
  const h = await harness()
  try {
    const relative = refused(await h.writer.declareWorkspace({ declaration: workspace({ root: 'repo' }), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-rel')), 'CONTRACT_MISMATCH')
    assert.equal(relative.details.field, 'root')
    refused(await h.writer.declareWorkspace({ declaration: workspace({ harnessPolicy: 'anything' }), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-policy')), 'CONTRACT_MISMATCH')
    // The nested limits are the reader's to judge: a pool limit with an unknown field.
    refused(await h.writer.declareWorkspace({
      declaration: workspace({ pools: { workers: { minActive: 1, maxActive: 4, burst: 9 } } }),
      expectedRevision: 0,
      controllerEpoch: 3,
    }, OWNER, meta('op-pool')), 'CONTRACT_MISMATCH')
    assert.equal(h.team().workspaces().length, 0)
    assert.equal(h.audits().length, 0)
  } finally {
    h.close()
  }
})

test('T05-A: a retry replays the recorded revision, and another body under the same operation id is refused', async () => {
  const h = await harness()
  try {
    const first = value(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')))
    value(await h.writer.declareWorkspace({ declaration: workspace({ enabled: false }), expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-w2')))
    h.setEpoch(4)
    const replayed = value(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')))
    assert.equal(replayed.revision, first.revision, 'the outcome of that operation, across a new epoch')
    // The retry a failover produces carries the new epoch and a re-read revision:
    // the preconditions moved, the body did not.
    const retried = value(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 2, controllerEpoch: 4 }, OWNER, meta('op-w1')))
    assert.equal(retried.revision, first.revision)
    // An id the audit cannot record is refused before the transaction, as a contract error.
    refused(await h.writer.declareWorkspace({ declaration: workspace({ workspaceId: 'team/a' }), expectedRevision: 0, controllerEpoch: 4 }, OWNER, meta('op-w3')), 'CONTRACT_MISMATCH')
    refused(await h.writer.declareWorkspace({ declaration: workspace({ workspaceId: 'sk_live_abcdefghijklmnop' }), expectedRevision: 0, controllerEpoch: 4 }, OWNER, meta('op-w4')), 'CONTRACT_MISMATCH')
    refused(await h.writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 4 }, { kind: 'owner', id: 'owner-2' }, meta('op-w1')), 'OPERATION_ID_REUSED')
    refused(await h.writer.declareWorkspace({ declaration: workspace({ enabled: false }), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')), 'OPERATION_ID_REUSED')
    assert.equal(h.writer.revisionOf('workspace', 'W-1'), 2)
  } finally {
    h.close()
  }
})

test('T05-A: an agent is declared only with models the catalog serves, its role and blueprint agreeing', async () => {
  const h = await harness()
  try {
    const record = value(await h.writer.declareAgent({ declaration: agent(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-a1')))
    assert.equal(record.kind, 'agent')
    assert.equal(record.revision, 1)
    const [read] = h.team().agents()
    assert.equal(read.identity.id, agent().identity.id)
    assert.deepEqual(h.audits(), [{ workspace_id: controller.TEAM_ROSTER_AUDIT_SCOPE, agent_id: agent().identity.id }])

    // A model nobody serves: the declaration is not taken.
    h.catalog.port = catalogPort(new Set(['deepseek/flash', 'glm/air']))
    const unserved = refused(await h.writer.declareAgent({ declaration: agent(), expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-a2')), 'CONTRACT_MISMATCH')
    assert.equal(unserved.details.reason, 'model-not-in-catalog')
    assert.equal(unserved.details.route, 'frontier/pro')
    // A catalog that does not answer, or none at all: unknown is not "served".
    h.catalog.port = catalogPort()
    h.catalog.port.down = true
    assert.equal(refused(await h.writer.declareAgent({ declaration: agent(), expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-a3')), 'ADAPTER_UNAVAILABLE').details.reason, 'catalog-unavailable')
    h.catalog.port = undefined
    assert.equal(refused(await h.writer.declareAgent({ declaration: agent(), expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-a4')), 'ADAPTER_UNAVAILABLE').details.reason, 'catalog-unavailable')
    h.catalog.port = catalogPort()
    // An identity that names another blueprint revision than the one it resolved.
    const drifted = agent({ identity: { ...identityFixture(), blueprintRevision: blueprintFixture().revision + 1 } })
    const mismatch = refused(await h.writer.declareAgent({ declaration: drifted, expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-a5')), 'CONTRACT_MISMATCH')
    assert.equal(mismatch.details.field, 'identity.blueprintRevision')
    assert.equal(h.writer.revisionOf('agent', agent().identity.id), 1)
  } finally {
    h.close()
  }
})

test('T05-A: the declarations and their history survive a cold restart', async () => {
  const dir = tempDir()
  let state = await openState(dir)
  const writerOver = store => controller.createTeamDeclarationWriter({
    store,
    clock: manualClock(10_000),
    currentEpoch: () => 3,
    catalog: () => catalogPort(),
  })
  try {
    value(await writerOver(state.store).declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1')))
  } finally {
    state.close()
  }
  state = await openState(dir)
  try {
    const writer = writerOver(state.store)
    assert.equal(writer.revisionOf('workspace', 'W-1'), 1)
    assert.equal(value(await writer.declareWorkspace({ declaration: workspace(), expectedRevision: 0, controllerEpoch: 3 }, OWNER, meta('op-w1'))).revision, 1)
    assert.equal(value(await writer.declareWorkspace({ declaration: workspace({ enabled: false }), expectedRevision: 1, controllerEpoch: 3 }, OWNER, meta('op-w2'))).revision, 2)
    assert.equal(state.store.read(reader => evidence.readAuditLog(reader, { workspaceId: 'W-1', type: 'team.declared' })).length, 2)
  } finally {
    state.close()
  }
})
