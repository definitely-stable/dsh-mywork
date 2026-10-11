/**
 * R-88 budget of the planner's evidence identities: the module-local bounded
 * derivation `packages/planner/src/service.ts` grows (FREEZE-idfamily.md §F-14…§F-17).
 *
 * Four lines composed a caller's operation id straight into the evidence store and
 * were refused *there*, throwing `EvidenceError invalid-input` out of `submit` and
 * `decideGate` instead of answering with a `Result` — the operation was left with
 * `plan_mutation.state = 'applying'` and no audit row at all. Measured on the real
 * store, with the clock pinned below so `stamp` is the production 22 characters
 * (13-digit epoch ms, `-`, 8 hex), each composition has its own overhead and
 * therefore its own first refusal:
 *
 * ```text
 *   plan-<op>-report-<stamp>                   overhead 35   refuses at op length 30
 *   plan-<op>-plan.mutation.applied-<stamp>    overhead 50   refuses at op length 15
 *   plan-<op>-plan.mutation.recovered-<stamp>  overhead 52   refuses at op length 13
 *   artifact-gate-<op>                         overhead 14   refuses at op length 51
 *   audit-gate-<op>                            overhead 11   refuses at op length 54
 * ```
 *
 * The overheads differ by line (35 against 52), so a single fold of the operation id
 * reused by every line would change bytes on operations that work today — on the
 * artifact line everything from op length 30 to 51 is inside the budget while the
 * audit line of the same settlement is not. Each line is therefore folded by its own
 * full composition, and that is what the byte-for-byte tests below hold.
 *
 * **The threshold depends on the clock, and the clock here is injected.** `stamp` is
 * `${checkedAt}-${uuid8}`, so its length is `digits(checkedAt) + 9`, and every
 * refusal length above moves with it: the 13-digit epoch millisecond used here gives
 * the production 22 characters, while the `FakeClock(1_000)` every `plan-mutation`
 * test uses gives 13 and would move all five thresholds **9 characters later**
 * (`plan-<op>-plan.mutation.recovered-<stamp>` would refuse at op length 22, not 13).
 * The clock is frozen at one 13-digit reading so the observation is reproducible and
 * the arithmetic in this header is the arithmetic the assertions use.
 *
 * Nothing here reimplements the fold. What is asserted about a folded identity is
 * what a reader can see in the row: its size, its shape, the head it kept, and that
 * two keys sharing a head do not share an identity. Where a line still fits, the test
 * asserts the exact bytes the planner wrote **before** the derivation existed — read
 * as the composition of the operation id, the line's suffix, and the stamp the
 * sibling row carries — which is the property a fold must not disturb.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { adapterTesting, contracts, core, evidence, lease, planner, storage } from './lib/fixtures.mjs'

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-planner-id-'

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    // Refuse anything this suite did not create, and treat a locked database as a
    // best-effort cleanup: the assertion above is what protects the filesystem.
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/**
 * The clock every observation in this suite is taken under: one 13-digit epoch
 * millisecond, so `stamp` is 22 characters exactly as a live controller produces it.
 */
const CLOCK_AT = 1_700_000_000_000

/** The shape and size the evidence store accepts (`packages/evidence/src/metadata.ts:37-40`). */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const MAX_ID_LENGTH = 64

/** The shape of a folded identity: a readable head, a dash, 32 hex characters. */
const FOLDED_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*-[0-9a-f]{32}$/

/** Characters of the readable head a folded identity keeps, and the digest that follows it. */
const FOLDED_HEAD_LENGTH = 12
const FOLDED_DIGEST_LENGTH = 32

/** A folded identity is `head` + `-` + digest, so this is the only length it can have. */
const FOLDED_LENGTH = FOLDED_HEAD_LENGTH + 1 + FOLDED_DIGEST_LENGTH

/** One operation identity, as a caller builds it. */
function metaFor(operationId) {
  return core.defineOperationMeta({ operationId, correlationId: 'corr-1' })
}

/** Open a temporary controller database carrying every schema the planner writes through. */
async function openPlannerDatabase(clock) {
  return storage.openStore({
    path: join(tempDir(), 'controller.sqlite'),
    migrations: [
      ...storage.MYWORK_MIGRATIONS,
      ...evidence.EVIDENCE_MIGRATIONS,
      ...lease.LEASE_MIGRATIONS,
      ...planner.PLAN_MUTATION_MIGRATIONS,
    ],
    clock: { now: () => clock.now() },
  })
}

/**
 * A deterministic `TaskGraphPort` with one cancelled blocker holding two dependents,
 * a composite mutation that creates one task and removes both edges, and a switch
 * that makes the retirement part fail — the two reachable settlement branches.
 *
 * `mutatePlan` really removes the edges it is asked to remove, or the operation would
 * never verify and every case below would quietly observe the recovery branch instead
 * of the one it names.
 */
function fakeGraph(options = {}) {
  const tasks = new Map([
    ['B-1', { id: 'B-1', workspaceId: 'W-1', title: 'B-1', description: '', state: 'cancelled', revision: 1 }],
    ['D-1', { id: 'D-1', workspaceId: 'W-1', title: 'D-1', description: '', state: 'blocked', revision: 1 }],
    ['D-2', { id: 'D-2', workspaceId: 'W-1', title: 'D-2', description: '', state: 'blocked', revision: 1 }],
  ])
  const key = (from, to) => `${from}\u0000${to}`
  const edges = new Map([
    [key('D-1', 'B-1'), { from: 'D-1', to: 'B-1', kind: 'blocks' }],
    [key('D-2', 'B-1'), { from: 'D-2', to: 'B-1', kind: 'blocks' }],
  ])
  let created = 0
  return {
    tasks,
    edges,
    /** Add one cancelled blocker with one blocked dependent, for the gate scenarios. */
    addBlocker(id) {
      tasks.set(id, { id, workspaceId: 'W-1', title: id, description: '', state: 'cancelled', revision: 1 })
      tasks.set(`D-${id}`, {
        id: `D-${id}`,
        workspaceId: 'W-1',
        title: `D-${id}`,
        description: '',
        state: 'blocked',
        revision: 1,
      })
      edges.set(key(`D-${id}`, id), { from: `D-${id}`, to: id, kind: 'blocks' })
      return this
    },
    port: {
      capabilities: async () => ({ adapterId: 'fake', contractVersion: 'taskgraph/v1', capabilities: {}, source: 'declared' }),
      get: async id => {
        const task = tasks.get(id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${id}"`)
        return Object.freeze({ ...task, dependsOn: [...edges.values()].filter(entry => entry.from === id).map(entry => entry.to) })
      },
      ready: async () =>
        [...tasks.values()].filter(task => task.state === 'ready').map(task => ({ id: task.id, state: task.state })),
      blocked: async () => [],
      claim: async () => ({ won: true }),
      transition: async command => {
        if (options.transitionThrows === true) throw new core.MyWorkError('TASK_CONFLICT', 'the graph refused the release')
        const task = tasks.get(command.id)
        if (task === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task "${command.id}"`)
        task.state = command.to
        task.revision += 1
        return Object.freeze({ ...task })
      },
      dependencies: async () => [...edges.values()],
      mutatePlan: async command => {
        const mapping = {}
        for (const spec of command.create ?? []) {
          created += 1
          const id = `mw-${created}`
          mapping[spec.key] = id
          tasks.set(id, {
            id,
            workspaceId: 'W-1',
            title: spec.title,
            description: spec.description ?? '',
            state: 'ready',
            revision: 1,
          })
        }
        for (const entry of command.removeDependencies ?? []) edges.delete(key(entry.from, entry.to))
        if (options.afterMutatePlan !== undefined) await options.afterMutatePlan(command)
        return Object.freeze({
          mode: (command.removeDependencies ?? []).length > 0 ? 'staged' : 'atomic',
          created: mapping,
          addedDependencies: command.addDependencies ?? [],
          removedDependencies: command.removeDependencies ?? [],
        })
      },
      doctor: async () => [],
    },
  }
}

/** A planner over a fresh temporary store, a fresh fake graph, and the frozen clock. */
async function plannerFixture(options = {}) {
  const clock = new adapterTesting.FakeClock(CLOCK_AT)
  const store = await openPlannerDatabase(clock)
  const graph = fakeGraph(options)
  return { clock, store, graph, planner: planner.createPlanner({ store, graph: graph.port, clock }) }
}

/** The composite mutation: create one task, drop both blocker edges, release both dependents. */
function compositeIntent(operationId) {
  return {
    workspaceId: 'W-1',
    origin: 'replan',
    command: {
      baseRevision: 0,
      create: [{ key: 'n1', title: 'New work' }],
      removeDependencies: [
        { from: 'D-1', to: 'B-1', kind: 'blocks' },
        { from: 'D-2', to: 'B-1', kind: 'blocks' },
      ],
      meta: metaFor(operationId),
    },
    retire: [
      { taskId: 'D-1', to: 'ready' },
      { taskId: 'D-2', to: 'ready' },
    ],
  }
}

/** Every audit row, as the database holds it. */
function auditRows(store) {
  return store.transaction(tx =>
    tx.all('SELECT audit_id, artifact_id, type, workspace_id FROM audit_events ORDER BY position'),
  )
}

/** Every artifact identity, as the database holds it. */
function artifactRows(store) {
  return store.transaction(tx => tx.all('SELECT artifact_id FROM artifacts ORDER BY artifact_id').map(row => row.artifact_id))
}

/** The planner's own row for one operation. */
function mutationRow(store, operationId) {
  return store.transaction(tx =>
    tx.get('SELECT operation_id, state FROM plan_mutation WHERE operation_id = ?', operationId),
  )
}

/** Assert that one durable identity is one the evidence store would accept. */
function assertInsideBudget(identity, label) {
  assert.equal(typeof identity, 'string', `${label}: an identity must be a string`)
  assert.ok(identity.length <= MAX_ID_LENGTH, `${label}: ${identity.length} characters is over the store's ${MAX_ID_LENGTH}`)
  assert.ok(ID_PATTERN.test(identity), `${label}: "${identity}" is outside the accepted shape`)
}

/**
 * Assert that every durable identity in the store is inside the budget, that a folded
 * one has the folded shape and keeps the head of the composition it folded, and that
 * every audit row naming an artifact names one the store actually holds.
 */
function assertStoreBudgeted(store) {
  const artifacts = artifactRows(store)
  for (const artifactId of artifacts) assertInsideBudget(artifactId, 'artifacts.artifact_id')
  for (const row of auditRows(store)) {
    assertInsideBudget(row.audit_id, 'audit_events.audit_id')
    if (row.artifact_id === null) continue
    assertInsideBudget(row.artifact_id, 'audit_events.artifact_id')
    assert.ok(
      artifacts.includes(row.artifact_id),
      `audit ${row.audit_id} names the artifact ${row.artifact_id}, which no artifact row holds`,
    )
  }
}

/** Assert that an identity folded exactly as the derivation promises: head + '-' + 32 hex. */
function assertFolded(identity, composition, label) {
  assert.notEqual(identity, composition, `${label}: an over-budget composition must not be stored verbatim`)
  assert.match(identity, FOLDED_PATTERN, `${label}: a folded identity carries a digest`)
  assert.equal(identity.length, FOLDED_LENGTH, `${label}: a folded identity is ${FOLDED_LENGTH} characters`)
  assert.ok(
    identity.startsWith(`${composition.slice(0, FOLDED_HEAD_LENGTH)}-`),
    `${label}: a folded identity must keep the head of the composition it folded`,
  )
  assert.equal(identity.slice(FOLDED_HEAD_LENGTH + 1).length, FOLDED_DIGEST_LENGTH)
  assertInsideBudget(identity, label)
}

/** Assert that an identity is exactly the composition today's planner wrote. */
function assertVerbatim(identity, composition, label) {
  assert.equal(identity, composition, `${label}: an identity inside the budget must keep its bytes`)
  assertInsideBudget(identity, label)
}

/**
 * The stamp one settlement used, read back from the artifact line: `stamp` is the
 * suffix after `plan-<operationId>-report-`, and both lines of one settlement share it.
 */
function stampOf(artifactId, operationId) {
  const prefix = `plan-${operationId}-report-`
  assert.ok(artifactId.startsWith(prefix), `${artifactId} does not carry the artifact composition of this operation`)
  return artifactId.slice(prefix.length)
}

// ---------------------------------------------------------------------------
// 0 — the boundary this whole suite is about, measured on the real store
// ---------------------------------------------------------------------------

/** One audit entry the evidence layer validates at the identity given. */
function auditEntry(auditId) {
  return {
    schema: contracts.AUDIT_SCHEMA,
    auditId,
    type: 'gate.decided',
    workspaceId: 'W-1',
    correlationId: 'corr-1',
    occurredAt: CLOCK_AT,
  }
}

/** One artifact request the evidence layer validates at the identity given. */
function artifactRequest(artifactId) {
  return {
    artifactId,
    kind: 'planner-dag',
    workspaceId: 'W-1',
    correlationId: 'corr-1',
    contentType: 'application/json',
    bytes: new TextEncoder().encode('{}'),
  }
}

/** Run one action and answer what it threw, or `undefined` when it returned. */
function captureThrow(action) {
  try {
    action()
  } catch (error) {
    return error
  }
  return undefined
}

test('the store accepts 64 characters and refuses 65, on both tables the planner writes', async () => {
  const clock = new adapterTesting.FakeClock(CLOCK_AT)
  const store = await openPlannerDatabase(clock)
  try {
    const accepted = 'a'.repeat(64)
    const refused = 'a'.repeat(65)
    assert.equal(store.transaction(tx => evidence.appendAuditEntry(tx, auditEntry(accepted))).appended, true)
    const refusedAudit = captureThrow(() => store.transaction(tx => evidence.appendAuditEntry(tx, auditEntry(refused))))
    assert.equal(refusedAudit?.code, 'invalid-input')
    assert.equal(refusedAudit?.details.length, 65)

    assert.equal(store.transaction(tx => evidence.putArtifact(tx, artifactRequest(accepted), clock.now())).created, true)
    const refusedArtifact = captureThrow(() =>
      store.transaction(tx => evidence.putArtifact(tx, artifactRequest(refused), clock.now())),
    )
    assert.equal(refusedArtifact?.code, 'invalid-input')
    assert.equal(refusedArtifact?.details.length, 65)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 1 — RED: the two keys that throw today, on the two settlement branches
// ---------------------------------------------------------------------------

test('R-88: a 13-character key settles the recovered branch instead of throwing', async () => {
  // `plan-<13>-plan.mutation.recovered-<22>` is 65 characters: the audit line of the
  // recovery branch is the first refusal in the whole family, and before the
  // derivation it threw `EvidenceError invalid-input` out of `submit` — leaving
  // `plan_mutation.state = 'applying'` and no audit row, because the state change and
  // the evidence write share the transaction that rolled back.
  const operationId = 'o'.repeat(13)
  const { store, graph, planner: taskSetter } = await plannerFixture({ transitionThrows: true })
  try {
    const failure = await taskSetter.submit(compositeIntent(operationId))
    assert.equal(failure.ok, false, 'a retirement the graph refused is a refusal, not a value')
    assert.equal(failure.error.code, 'PLAN_MUTATION_RECOVERY')
    assert.equal(mutationRow(store, operationId).state, 'recovery')

    const audits = auditRows(store)
    assert.equal(audits.length, 1, 'the recovery is one fact')
    assert.equal(audits[0].type, 'plan.mutation.recovered')
    const artifacts = artifactRows(store)
    assert.equal(artifacts.length, 1, 'and it carries one artifact')
    assert.equal(audits[0].artifact_id, artifacts[0], 'the audit row names the artifact the store holds')
    assert.equal(graph.edges.size, 0, 'the removal parts had already landed, which is why the operation recovers')
    assertStoreBudgeted(store)
  } finally {
    store.close()
  }
})

test('R-88: a 58-character key applies instead of throwing, and the plan column keeps it verbatim', async () => {
  // `plan-<58>-report-<22>` is 93 characters: on this branch every line is over the
  // budget, and the artifact line refuses first. Before the derivation `submit`
  // threw from inside `commit`, so the operation stayed `applying` with nothing
  // recorded — the same failure mode as the 13-character key, one line earlier.
  const operationId = 'o'.repeat(58)
  const { store, planner: taskSetter } = await plannerFixture()
  try {
    const applied = await taskSetter.submit(compositeIntent(operationId))
    assert.equal(applied.ok, true, applied.ok ? '' : `${applied.error.code}: ${applied.error.message}`)
    assert.equal(applied.value.state, 'applied')

    const row = mutationRow(store, operationId)
    assert.equal(row.state, 'applied', 'the journal must not be left mid-flight')
    // (в) The fold is an evidence-identity concern: the domain column carries the
    // operation id the caller named, character for character.
    assert.equal(row.operation_id, operationId)
    assert.equal(row.operation_id.length, 58)

    const audits = auditRows(store)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].type, 'plan.mutation.applied')
    const artifacts = artifactRows(store)
    assert.equal(artifacts.length, 1)
    assert.equal(audits[0].artifact_id, artifacts[0])
    assertFolded(audits[0].audit_id, `plan-${operationId}-plan.mutation.applied-${'x'.repeat(22)}`, 'audit at 58')
    assertFolded(artifacts[0], `plan-${operationId}-report-${'x'.repeat(22)}`, 'artifact at 58')
    assertStoreBudgeted(store)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 2 — byte for byte where the line still fits: 12/13, 29/30
// ---------------------------------------------------------------------------

test('R-88: the settlement lines keep their bytes at 12, 14 and 29, and fold at 13 and 30', async () => {
  // One settlement writes two lines from one stamp. Where the artifact line is still
  // inside the budget the stamp is read back out of it and the audit line is then
  // required to be exactly `plan-<op>-<type>-<that stamp>` — a rewrite that changed
  // any byte of either line (the concern behind M-P2 and M-P3) fails here. From 30
  // characters both lines fold, so the stamp is no longer readable in either row and
  // the assertions there are the shape, the size and the head.
  //
  // 12/13 is the recovery audit boundary (52 + 12 = 64, 52 + 13 = 65); 14/15 is the
  // `applied` audit boundary (50 + 14 = 64); 29/30 is the artifact boundary
  // (35 + 29 = 64, 35 + 30 = 65). Each is asserted in both directions.
  const cases = [
    { branch: 'recovered', length: 12, auditFolds: false },
    { branch: 'recovered', length: 13, auditFolds: true },
    { branch: 'applied', length: 14, auditFolds: false },
    { branch: 'applied', length: 15, auditFolds: true },
    { branch: 'applied', length: 29, auditFolds: true },
    { branch: 'applied', length: 30, auditFolds: true },
  ]
  for (const scenario of cases) {
    const operationId = 'o'.repeat(scenario.length)
    const { store, planner: taskSetter } = await plannerFixture({ transitionThrows: scenario.branch === 'recovered' })
    try {
      const result = await taskSetter.submit(compositeIntent(operationId))
      assert.equal(
        result.ok,
        scenario.branch === 'applied',
        `${scenario.branch} at ${scenario.length}: ${result.ok ? '' : `${result.error.code} ${result.error.message}`}`,
      )
      const label = `${scenario.branch} at ${scenario.length}`
      const audits = auditRows(store)
      assert.equal(audits.length, 1, `${label}: one settlement, one audit row`)
      const artifactId = artifactRows(store)[0]
      const type = scenario.branch === 'applied' ? 'plan.mutation.applied' : 'plan.mutation.recovered'
      const artifactPrefix = `plan-${operationId}-report-`
      const auditPrefix = `plan-${operationId}-${type}-`

      if (35 + scenario.length > MAX_ID_LENGTH) {
        // Both lines are over the budget, so neither row carries the stamp: what a
        // reader can see is the shape, the size, and the head of the composition.
        assertFolded(artifactId, artifactPrefix, `${label} artifact`)
        assertFolded(audits[0].audit_id, auditPrefix, `${label} audit`)
      } else {
        const stamp = stampOf(artifactId, operationId)
        assert.equal(stamp.length, 22, `${label}: the pinned 13-digit clock gives a 22-character stamp`)
        assert.ok(stamp.startsWith(`${CLOCK_AT}-`), `${label}: the stamp starts at the clock reading the store was opened with`)
        assert.match(stamp.slice(String(CLOCK_AT).length + 1), /^[0-9a-f]{8}$/, `${label}: the stamp's suffix is the uuid head`)
        assertVerbatim(artifactId, `${artifactPrefix}${stamp}`, `${label} artifact`)
        const auditComposition = `${auditPrefix}${stamp}`
        assert.equal(
          auditComposition.length,
          (scenario.branch === 'applied' ? 50 : 52) + scenario.length,
          `${label}: the measured overhead of this line`,
        )
        if (scenario.auditFolds) assertFolded(audits[0].audit_id, auditComposition, `${label} audit`)
        else assertVerbatim(audits[0].audit_id, auditComposition, `${label} audit`)
      }
      assert.equal(audits[0].artifact_id, artifactId, `${label}: provenance — the audit names the artifact it wrote`)
      assertStoreBudgeted(store)
    } finally {
      store.close()
    }
  }
})

// ---------------------------------------------------------------------------
// 3 — byte for byte on the gate lines: 50/51, 53/54
// ---------------------------------------------------------------------------

test('R-88: the gate lines keep their bytes at 50 and fold at 51 and 54, each by its own composition', async () => {
  // The two gate lines have *different* budgets: `artifact-gate-<op>` is 14 characters
  // of overhead and refuses at 51, `audit-gate-<op>` is 11 and refuses at 54. A single
  // fold of the operation id would therefore over-fold the audit line on operations
  // 51..53 — the artifact line needs a fold there and the audit line does not.
  const cases = [
    { length: 50, artifactFolds: false, auditFolds: false },
    { length: 51, artifactFolds: true, auditFolds: false },
    { length: 53, artifactFolds: true, auditFolds: false },
    { length: 54, artifactFolds: true, auditFolds: true },
  ]
  for (const scenario of cases) {
    const operationId = 'g'.repeat(scenario.length)
    const { store, planner: taskSetter } = await plannerFixture()
    try {
      const decided = await taskSetter.decideGate({
        workspaceId: 'W-1',
        blockerTaskId: 'B-1',
        action: 'keep-blocking',
        reason: 'the vendor still owes the API key',
        decision: { decidedBy: 'operator', at: CLOCK_AT },
        meta: metaFor(operationId),
      })
      assert.equal(decided.ok, true, decided.ok ? '' : `${decided.error.code}: ${decided.error.message}`)
      const label = `gate at ${scenario.length}`

      const audits = auditRows(store)
      assert.equal(audits.length, 1)
      assert.equal(audits[0].type, 'gate.decided')
      const artifactId = artifactRows(store)[0]
      assert.equal(audits[0].artifact_id, artifactId, `${label}: provenance`)

      const artifactComposition = `artifact-gate-${operationId}`
      assert.equal(artifactComposition.length, 14 + scenario.length, `${label}: the measured overhead of this line`)
      if (scenario.artifactFolds) assertFolded(artifactId, artifactComposition, `${label} artifact`)
      else assertVerbatim(artifactId, artifactComposition, `${label} artifact`)

      const auditComposition = `audit-gate-${operationId}`
      assert.equal(auditComposition.length, 11 + scenario.length, `${label}: the measured overhead of this line`)
      if (scenario.auditFolds) assertFolded(audits[0].audit_id, auditComposition, `${label} audit`)
      else assertVerbatim(audits[0].audit_id, auditComposition, `${label} audit`)

      // The decision id is a domain column, not an evidence identity: it is not
      // folded, and the gate record still names the artifact the store was given.
      const decisions = store.transaction(tx => planner.readGateDecisions(tx, 'W-1', 'B-1'))
      assert.equal(decisions.length, 1)
      assert.equal(decisions[0].decisionId, `gate-${operationId}`, `${label}: the decision column keeps the composition`)
      assert.equal(decisions[0].artifactId, artifactId, `${label}: and it names the artifact that was stored`)
      assertStoreBudgeted(store)
    } finally {
      store.close()
    }
  }
})

// ---------------------------------------------------------------------------
// 4 — the digest covers the full composition, not the head
// ---------------------------------------------------------------------------

test('R-88: two keys that share a head fold to two different identities', async () => {
  // The head is exactly what two operations with the same prefix share, so a
  // derivation that digested the head would merge two facts into one identity — and
  // the store's unique audit id would then answer `appended: false` instead of
  // recording the second fact. Both keys are over the recovered audit budget.
  //
  // One store each: a recovery leaves the admission pause in place, so a second
  // staged operation in the same workspace is refused for a reason that has nothing
  // to do with the identity under test.
  const shared = 'p'.repeat(FOLDED_HEAD_LENGTH)
  const keys = [`${shared}${'a'.repeat(11)}`, `${shared}${'b'.repeat(11)}`]
  const folded = []
  for (const operationId of keys) {
    const { store, planner: taskSetter } = await plannerFixture({ transitionThrows: true })
    try {
      const failure = await taskSetter.submit(compositeIntent(operationId))
      assert.equal(failure.ok, false)
      assert.equal(failure.error.code, 'PLAN_MUTATION_RECOVERY')
      const audits = auditRows(store)
      assert.equal(audits.length, 1)
      assertFolded(audits[0].audit_id, `plan-${operationId}-plan.mutation.recovered-${'x'.repeat(22)}`, `key ${operationId}`)
      folded.push(audits[0].audit_id)
      assertStoreBudgeted(store)
    } finally {
      store.close()
    }
  }
  assert.equal(
    folded[0].slice(0, FOLDED_HEAD_LENGTH),
    folded[1].slice(0, FOLDED_HEAD_LENGTH),
    'the two keys share the head their compositions share',
  )
  assert.notEqual(folded[0], folded[1], 'a head-digest would collapse these two into one identity')
})

// ---------------------------------------------------------------------------
// 5 — totality: a ladder of lengths on both paths
// ---------------------------------------------------------------------------

test('R-88: the gate path stays inside the budget from 1 to 70 characters', async () => {
  // Every length, one decision each, on one store: the identities are all distinct
  // because the operation ids are, and the row count below is what refuses a
  // derivation that folded two of them into one.
  const { store, graph, planner: taskSetter } = await plannerFixture()
  const lengths = []
  for (let length = 1; length <= 70; length += 1) lengths.push(length)
  try {
    for (const length of lengths) {
      const blocker = `B-${length}`
      graph.addBlocker(blocker)
      const decided = await taskSetter.decideGate({
        workspaceId: 'W-1',
        blockerTaskId: blocker,
        action: 'keep-blocking',
        reason: 'the vendor still owes the API key',
        decision: { decidedBy: 'operator', at: CLOCK_AT },
        meta: metaFor('g'.repeat(length)),
      })
      assert.equal(decided.ok, true, `gate at ${length}: ${decided.ok ? '' : `${decided.error.code}: ${decided.error.message}`}`)
    }
    assert.equal(auditRows(store).length, lengths.length, 'one audit row per decision')
    assert.equal(artifactRows(store).length, lengths.length, 'one artifact per decision')
    assertStoreBudgeted(store)
  } finally {
    store.close()
  }
})

test('R-88: the plan path stays inside the budget over a ladder of lengths', async () => {
  // One store per length, because a plan revision advances and an admission pause is
  // per workspace; both settlement branches are exercised, and the journal column is
  // required to carry the operation id the caller named at every length.
  const ladder = [
    { branch: 'applied', length: 1 },
    { branch: 'applied', length: 14 },
    { branch: 'applied', length: 15 },
    { branch: 'applied', length: 16 },
    { branch: 'applied', length: 29 },
    { branch: 'applied', length: 30 },
    { branch: 'applied', length: 31 },
    { branch: 'applied', length: 58 },
    { branch: 'applied', length: 64 },
    { branch: 'applied', length: 65 },
    { branch: 'applied', length: 97 },
    { branch: 'applied', length: 128 },
    { branch: 'applied', length: 300 },
    { branch: 'recovered', length: 1 },
    { branch: 'recovered', length: 12 },
    { branch: 'recovered', length: 13 },
    { branch: 'recovered', length: 52 },
    { branch: 'recovered', length: 58 },
    { branch: 'recovered', length: 97 },
    { branch: 'recovered', length: 300 },
  ]
  for (const scenario of ladder) {
    const operationId = 'o'.repeat(scenario.length)
    const { store, planner: taskSetter } = await plannerFixture({ transitionThrows: scenario.branch === 'recovered' })
    try {
      const result = await taskSetter.submit(compositeIntent(operationId))
      const label = `${scenario.branch} at ${scenario.length}`
      assert.equal(
        result.ok,
        scenario.branch === 'applied',
        `${label}: ${result.ok ? '' : `${result.error.code}: ${result.error.message}`}`,
      )
      const row = mutationRow(store, operationId)
      assert.equal(row.operation_id, operationId, `${label}: the journal keeps the caller's key verbatim`)
      assert.equal(row.state, scenario.branch === 'applied' ? 'applied' : 'recovery', `${label}: the journal settles`)
      assert.equal(auditRows(store).length, 1, `${label}: one settlement, one audit row`)
      assertStoreBudgeted(store)
    } finally {
      store.close()
    }
  }
})
