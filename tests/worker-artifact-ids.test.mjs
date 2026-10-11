/**
 * The identity family the worker derives for its three artifacts: the snapshot, the
 * report, and the verdict of each gate (`R-90`, FREEZE-idfamily §F-7…§F-13).
 *
 * The three identities are compositions — `context-snapshot-<attemptId>`,
 * `worker-report-<attemptId>`, `gate-result-<attemptId>-<gateId>` — and the attempt
 * id they append is itself the output of the `evidenceIdentifier` funnel, so it may
 * be a 45-character fold of a long operation key. The store caps an identifier at 64
 * characters, and the verdict is twelve characters longer than the snapshot: a folded
 * attempt id composed a 67-character verdict for `typecheck` and the write was
 * refused, while the same attempt id left the snapshot at 62 and the report at 59.
 * This suite carries that finding as evidence. The specimen inputs are the funnel's
 * own output over `attempt-<operationId>` — the composition the saga mints
 * (`packages/execution/src/service.ts:724`, pinned for the saga itself by
 * `tests/operation-id-budget.test.mjs:420-451`) — never a 45-character literal:
 * length 45 is reachable both verbatim (operation id 37) and by folding (57 and
 * longer), so the mode is chosen by the input, never inferred from the output.
 *
 * The store is the judge of the bound. Every family is written to a real artifact
 * store, and an identity is "usable" here only when that write succeeds — the 64
 * characters are never asserted as a constant of this file (§F-12(д)); the refused
 * legacy compositions are written too, so the bound is visible as a refusal.
 *
 * The literals of the three compositions are written here rather than imported from
 * the vocabulary this layer exports: a test that composed its expectation from the
 * constants the composer itself uses would assert nothing. The same reasoning keeps
 * the literal at `tests/attempt-head-pin.test.mjs:90-92` in place.
 *
 * No model is called, no DSH row is mounted; the only state is a throwaway SQLite
 * database under a fresh temporary directory.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { evidence, execution, storage } from './lib/fixtures.mjs'

/** Prefix every directory this suite creates carries, so cleanup stays inside it. */
const TEMP_PREFIX = 'dsh-mywork-worker-artifact-ids-'

/** Instant every artifact write is stamped with; no identity here is derived from time. */
const NOW = 1_776_000_000_000

/** The workspace every artifact belongs to. */
const WORKSPACE = 'W-1'

/** The gate id the verdict family is composed with. */
const GATE = 'typecheck'

/** Pattern of the identity the store accepts (`packages/evidence/src/metadata.ts:37`). */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

/** Temporary directories this suite created, removed at the end. */
const tempDirs = []

/** The one store this suite writes through, opened on first use and closed in `after`. */
let store

/** How many writes this suite has made; it keeps the bytes of two writes distinct. */
let writes = 0

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  tempDirs.push(dir)
  return dir
}

after(() => {
  if (store !== undefined) {
    try {
      store.close()
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), TEMP_PREFIX)), `refusing to remove ${dir}`)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A store left open by a failing test keeps the file locked on Windows.
    }
  }
})

/** The artifact store, opened on first use. */
async function artifacts() {
  store ??= await storage.openStore({
    path: join(tempDir(), 'evidence.sqlite'),
    migrations: [...storage.MYWORK_MIGRATIONS, ...evidence.EVIDENCE_MIGRATIONS],
  })
  return store
}

/**
 * Write one artifact under `artifactId`, answering what the store said.
 *
 * The refusal is returned rather than thrown so a test can assert on it: a store
 * refusal is the evidence that an identity is over budget, not an accident.
 */
function write(artifactId) {
  writes += 1
  try {
    store.transaction(tx =>
      evidence.putArtifact(
        tx,
        {
          artifactId,
          kind: 'worker-report',
          workspaceId: WORKSPACE,
          correlationId: 'corr-1',
          contentType: 'application/json',
          bytes: new TextEncoder().encode(`worker-artifact-ids-${writes}`),
        },
        NOW,
      ),
    )
    return { ok: true }
  } catch (error) {
    return { ok: false, name: error?.name, code: error?.code, message: error?.message, details: error?.details }
  }
}

/** Assert the store stored the identity — a successful write, not a shape this suite likes. */
function assertStored(artifactId, label) {
  const outcome = write(artifactId)
  assert.equal(
    outcome.ok,
    true,
    `${label}: the store refused "${artifactId}" of ${artifactId.length} characters — ${outcome.name} ${outcome.code}: ${outcome.message}`,
  )
  return artifactId
}

/** Assert the store refused the identity, and answer the refusal for inspection. */
function assertRefused(artifactId, label) {
  const outcome = write(artifactId)
  assert.equal(outcome.ok, false, `${label}: the store stored "${artifactId}" of ${artifactId.length} characters`)
  return outcome
}

/**
 * The fold the frozen contract fixes: the first twelve characters of the full
 * composition, a hyphen, and 32 hex characters of its digest (`§F-7`).
 *
 * Computed here rather than imported because the point of the assertion is *which*
 * identity the composer returned: "some identifier the store accepts" would also be
 * satisfied by truncation or by a rename. Every composition below starts with a
 * letter, so the readable head is exactly its first twelve characters.
 */
function fold(composed) {
  return `${composed.slice(0, 12)}-${createHash('sha256').update(composed).digest('hex').slice(0, 32)}`
}

/** One operation key: letters only, so every composition below stays inside the shape. */
function operationId(length) {
  return 'z'.repeat(length)
}

/** The attempt id the saga mints for one operation key: `attempt-<operationId>` through the funnel. */
function attemptId(length) {
  return execution.evidenceIdentifier(`attempt-${operationId(length)}`)
}

/** The snapshot identity as this layer composed it before the fix (`R-90`). */
function legacySnapshotId(id) {
  return `context-snapshot-${id}`
}

/** The report identity as this layer composed it before the fix (`R-90`). */
function legacyReportId(id) {
  return `worker-report-${id}`
}

/** The verdict identity as this layer composed it before the fix (`R-90`). */
function legacyGateResultId(id, gateId) {
  return `gate-result-${id}-${gateId}`
}

test('the barrel names the third composer and the funnel (§F-9)', () => {
  // The built bundle is a single file, so naming `gateResultArtifactId` directly is
  // what the additive exports exist for: without them the only reachable RED was an
  // end-to-end worker run, and no test could compare the composer byte for byte.
  assert.equal(typeof execution.contextSnapshotArtifactId, 'function')
  assert.equal(typeof execution.workerReportArtifactId, 'function')
  assert.equal(typeof execution.gateResultArtifactId, 'function', 'the barrel must name the composer under test')
  assert.equal(typeof execution.evidenceIdentifier, 'function', 'the barrel must name the funnel')
  assert.equal(execution.GATE_RESULT_ARTIFACT_PREFIX, 'gate-result-')
})

test('(г) the inputs are the funnel own output, and length 45 is not a fold marker', async () => {
  const verbatim = attemptId(56)
  assert.equal(verbatim, `attempt-${operationId(56)}`, 'the 64-character mint must keep its bytes')
  assert.equal(verbatim.length, 64, 'operation id 56 is the only input whose mint is exactly 64 characters')
  assert.ok(ID_PATTERN.test(verbatim))

  const overBudget = `attempt-${operationId(57)}`
  assert.equal(overBudget.length, 65)
  const folded = attemptId(57)
  assert.notEqual(folded, overBudget, 'a 65-character mint must fold')
  assert.equal(folded, fold(overBudget))
  assert.equal(folded.length, 45)

  const literal = attemptId(37)
  assert.equal(literal, `attempt-${operationId(37)}`, 'a 45-character mint is also reachable verbatim')
  assert.equal(literal.length, 45)
  assert.notEqual(folded, literal, 'the two routes to length 45 must not share one identity')

  await artifacts()
  const refusal = assertRefused(overBudget, 'the unfolded attempt mint')
  assert.equal(refusal.code, 'invalid-input')
  assert.match(refusal.message, /not a usable identifier/)
  assert.equal(refusal.details.length, 65)
  assertStored(verbatim, 'the 64-character attempt mint')
})

test('(а) a folded attempt id: the verdict is stored and the shorter families keep their bytes', async () => {
  await artifacts()
  const id = attemptId(57)
  assert.equal(id.length, 45, 'the specimen must be the folded attempt id, built by the funnel')

  assert.equal(execution.contextSnapshotArtifactId(id), legacySnapshotId(id), 'the snapshot must keep its bytes')
  assert.equal(legacySnapshotId(id).length, 62)
  assertStored(legacySnapshotId(id), 'the snapshot of a folded attempt')

  assert.equal(execution.workerReportArtifactId(id), legacyReportId(id), 'the report must keep its bytes')
  assert.equal(legacyReportId(id).length, 59)
  assertStored(legacyReportId(id), 'the report of a folded attempt')

  // A gate id of four characters fits even beside a folded attempt id, so the
  // boundary is the gate id's length and not the fold: the fix must not move this.
  assert.equal(execution.gateResultArtifactId(id, 'lint'), legacyGateResultId(id, 'lint'))
  assert.equal(legacyGateResultId(id, 'lint').length, 62)
  assertStored(legacyGateResultId(id, 'lint'), 'the verdict of a short gate id')

  const composed = legacyGateResultId(id, GATE)
  assert.equal(composed.length, 67, 'the legacy verdict composition of a folded attempt is over budget')
  assert.equal(assertRefused(composed, 'the legacy verdict composition').code, 'invalid-input')

  const verdict = execution.gateResultArtifactId(id, GATE)
  assert.notEqual(verdict, composed, 'a 67-character verdict id must not be stored as composed')
  assert.equal(verdict, fold(composed))
  assert.ok(ID_PATTERN.test(verdict))
  assertStored(verdict, 'the verdict of a folded attempt')

  // The digest covers the whole composition, not the head both families share: two
  // folded attempt ids of the same length must not fold to one verdict identity.
  const other = execution.gateResultArtifactId(attemptId(58), GATE)
  assert.equal(other.length, verdict.length)
  assert.notEqual(other, verdict, 'two folded attempts must keep two distinct verdict identities')
})

test('(б) a verbatim 64-character attempt id: all three families become storable', async () => {
  await artifacts()
  const id = attemptId(56)
  assert.equal(id, `attempt-${operationId(56)}`, 'this input is the one verbatim 64-character mint')

  const composed = {
    snapshot: legacySnapshotId(id),
    report: legacyReportId(id),
    verdict: legacyGateResultId(id, GATE),
  }
  assert.deepEqual(
    [composed.snapshot.length, composed.report.length, composed.verdict.length],
    [81, 78, 86],
    'every legacy composition of a 64-character attempt id is over budget',
  )
  for (const [family, legacy] of Object.entries(composed)) {
    assert.equal(assertRefused(legacy, `the legacy ${family} composition`).code, 'invalid-input')
  }

  const stored = {
    snapshot: execution.contextSnapshotArtifactId(id),
    report: execution.workerReportArtifactId(id),
    verdict: execution.gateResultArtifactId(id, GATE),
  }
  assert.equal(stored.snapshot, fold(composed.snapshot))
  assert.equal(stored.report, fold(composed.report))
  assert.equal(stored.verdict, fold(composed.verdict))
  for (const [family, identity] of Object.entries(stored)) {
    assert.ok(ID_PATTERN.test(identity), `${family}: "${identity}" is not a usable shape`)
    assertStored(identity, `the ${family} of a 64-character attempt`)
  }
})

test('(в) byte for byte where today works, and the gate family crosses from refusal to storable', async () => {
  await artifacts()

  // Operation id 34 is the largest input at which all three legacy compositions are
  // still inside the budget — the verdict is the family that binds, at exactly 64.
  for (const length of [1, 34]) {
    const id = attemptId(length)
    assert.equal(execution.contextSnapshotArtifactId(id), legacySnapshotId(id), `the snapshot must keep its bytes at operation length ${length}`)
    assert.equal(execution.workerReportArtifactId(id), legacyReportId(id), `the report must keep its bytes at operation length ${length}`)
    assert.equal(execution.gateResultArtifactId(id, GATE), legacyGateResultId(id, GATE), `the verdict must keep its bytes at operation length ${length}`)
    assertStored(legacySnapshotId(id), `the snapshot at operation length ${length}`)
    assertStored(legacyReportId(id), `the report at operation length ${length}`)
    assertStored(legacyGateResultId(id, GATE), `the verdict at operation length ${length}`)
  }
  assert.equal(legacyGateResultId(attemptId(34), GATE).length, 64)

  // Each family keeps its bytes up to its own last accepted input: the snapshot
  // reaches 64 characters at operation id 39 and the report at 42. Stronger than
  // "unchanged at a safe input": the funnel returns everything that fitted.
  const snapshotBoundary = attemptId(39)
  assert.equal(execution.contextSnapshotArtifactId(snapshotBoundary), legacySnapshotId(snapshotBoundary))
  assert.equal(legacySnapshotId(snapshotBoundary).length, 64)
  assertStored(legacySnapshotId(snapshotBoundary), 'the snapshot at its last accepted input (operation id 39)')

  const reportBoundary = attemptId(42)
  assert.equal(execution.workerReportArtifactId(reportBoundary), legacyReportId(reportBoundary))
  assert.equal(legacyReportId(reportBoundary).length, 64)
  assertStored(legacyReportId(reportBoundary), 'the report at its last accepted input (operation id 42)')

  const reportOver = attemptId(43)
  assert.equal(legacyReportId(reportOver).length, 65)
  assert.equal(assertRefused(legacyReportId(reportOver), 'the report at operation length 43').code, 'invalid-input')
  assert.equal(execution.workerReportArtifactId(reportOver), fold(legacyReportId(reportOver)))
  assertStored(execution.workerReportArtifactId(reportOver), 'the report at operation length 43')

  // The verdict family refuses from operation id 35 — long before the attempt id
  // folds — so this is a repair of a refusal, not a change of a working identity.
  for (let length = 35; length <= 42; length += 1) {
    const id = attemptId(length)
    const legacy = legacyGateResultId(id, GATE)
    assert.ok(legacy.length > 64, `the legacy verdict at operation length ${length} must be over the store budget`)
    assert.equal(assertRefused(legacy, `the legacy verdict at operation length ${length}`).code, 'invalid-input')
    const verdict = execution.gateResultArtifactId(id, GATE)
    assert.notEqual(verdict, legacy, `the verdict at operation length ${length} must stop being the legacy composition`)
    assert.equal(verdict, fold(legacy))
    assertStored(verdict, `the verdict at operation length ${length}`)
  }
})
