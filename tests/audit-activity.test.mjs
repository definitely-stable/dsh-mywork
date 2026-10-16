/**
 * `readAttemptActivity` acceptance (architecture §50 stall detection, §52
 * workspace isolation, §34 append-only audit; plan v0.3 §10.2).
 *
 * The stall detector asks one question on every safety tick — "when did each
 * attempt last act?" — and it must ask the database rather than reduce the whole
 * log in memory, because a periodic check may not cost the size of the log.
 * What has to hold: one answer per attempt, carrying that attempt's NEWEST
 * `occurred_at`; events with no attempt never become activity; the workspace
 * filter keeps another workspace's attempts out (§52); an empty journal answers
 * `[]`; and the question changes nothing — the append-only audit is read, never
 * touched.
 *
 * Every database lives under `<repo>/.tmp/step5/evidence/`, and `DSH_HOME` is
 * pinned to a scratch home before the built bundles load: a suite that reached
 * the live profile would fail instead of passing quietly.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'

import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

// Pinned before the built bundles are imported: a bundle that opens state reads
// `$DSH_HOME`, and every path below is asserted to stay inside `<repo>/.tmp`.
const scratchHome = scratchDshHome('step5-evidence')

const { contracts, evidence, storage } = await import('./lib/fixtures.mjs')

/** Where this suite keeps its databases: the scratch area its card declares. */
const scratchDir = join(scratchRoot, 'step5', 'evidence')

mkdirSync(scratchDir, { recursive: true })

/** One directory per run, so a second run never reads the first run's rows. */
const runDir = mkdtempSync(join(scratchDir, 'run-'))

/**
 * A database path inside this run's directory and inside the scratch root.
 * @param name - database name, without extension.
 * @returns the absolute path to open.
 */
function databasePath(name) {
  // The positive assertion `tmp-home.mjs` asks for: this suite addresses
  // `<repo>/.tmp` and never the user's profile — not even to look at it.
  assertScratchHome()
  const path = resolve(runDir, `${name}.sqlite`)
  assert.ok(
    path.startsWith(`${resolve(scratchDir)}${sep}`),
    `refusing to open a database outside the declared scratch area: ${path}`,
  )
  return path
}

/**
 * Open a scratch MyWork database carrying the evidence schema.
 * @param name - database name, without extension.
 * @returns the open store; the caller closes it.
 */
async function openDatabase(name) {
  return storage.openStore({
    path: databasePath(name),
    migrations: [...storage.MYWORK_MIGRATIONS, ...evidence.EVIDENCE_MIGRATIONS],
    clock: { now: () => 7_000 },
  })
}

/**
 * A §34 audit entry; `occurredAt` and `workspaceId` are the fields every
 * assertion below turns on.
 * @param overrides - fields to replace.
 */
function auditEntry(overrides = {}) {
  return {
    schema: contracts.AUDIT_SCHEMA,
    auditId: 'au-1',
    type: 'attempt.assigned',
    workspaceId: 'W-1',
    correlationId: 'corr-1',
    occurredAt: 1_000,
    ...overrides,
  }
}

/**
 * Append one event through the real append path, in its own transaction.
 * @param store - the open store.
 * @param overrides - fields to replace on the fixture entry.
 */
function append(store, overrides) {
  return store.transaction(tx => evidence.appendAuditEntry(tx, auditEntry(overrides)))
}

/**
 * Read the activity the way the detector does: on the store's read surface,
 * without opening a transaction.
 * @param store - the open store.
 * @param workspaceId - optional workspace filter.
 */
function activity(store, workspaceId) {
  return store.read(reader =>
    workspaceId === undefined
      ? evidence.readAttemptActivity(reader)
      : evidence.readAttemptActivity(reader, workspaceId),
  )
}

/**
 * Read the activity through a reader that records every statement it is asked
 * to run, so "one query per check" is observable rather than asserted by trust.
 * @param store - the open store.
 * @param workspaceId - optional workspace filter.
 * @returns the answer and the statements the call issued.
 */
function instrumentedActivity(store, workspaceId) {
  return store.read(reader => {
    const statements = []
    const counted = {
      get(sql, ...params) {
        statements.push(sql)
        return reader.get(sql, ...params)
      },
      all(sql, ...params) {
        statements.push(sql)
        return reader.all(sql, ...params)
      },
    }
    const observed =
      workspaceId === undefined
        ? evidence.readAttemptActivity(counted)
        : evidence.readAttemptActivity(counted, workspaceId)
    return { observed, statements }
  })
}

/**
 * Activity normalised to its two fields and sorted by attempt id: the answer is
 * a set of attempts and the plan promises no order, so a test that depended on
 * one would pin an accident.
 * @param entries - the answer to normalise.
 */
function byAttempt(entries) {
  return entries
    .map(entry => ({ attemptId: entry.attemptId, lastEventAt: entry.lastEventAt }))
    .sort((left, right) => (left.attemptId < right.attemptId ? -1 : left.attemptId > right.attemptId ? 1 : 0))
}

/**
 * The exact number of rows in the append-only journal.
 * @param store - the open store.
 */
function journalRows(store) {
  return store.read(reader => Number(reader.get('SELECT count(*) AS n FROM audit_events').n))
}

/**
 * The two numbers an append moves: the row count and the position high-water
 * mark. Comparing them before and after a read is what "the read wrote nothing"
 * means on a table whose rows can never be rewritten.
 * @param store - the open store.
 */
function journalFingerprint(store) {
  return store.read(reader => {
    const row = reader.get('SELECT count(*) AS rows, max(position) AS high FROM audit_events')
    return { rows: Number(row.rows), high: row.high === null ? null : Number(row.high) }
  })
}

/**
 * Run a call that must be refused and return the failure.
 * @param fn - the call that must throw.
 * @param code - expected `EvidenceError` code.
 */
function refusal(fn, code) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, `expected a refusal with code ${code}, but the call succeeded`)
  assert.equal(caught.name, 'EvidenceError', `expected an EvidenceError, got ${caught.name}: ${caught.message}`)
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`)
  return caught
}

/**
 * Run a call the DATABASE must refuse and return the failure. These surface as
 * SQLite errors carrying the marker a trigger raised, not as an `EvidenceError`.
 * @param fn - the call that must throw.
 * @param marker - marker text the trigger raises.
 */
function databaseRefusal(fn, marker) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, `expected the database to refuse with "${marker}", but the call succeeded`)
  assert.match(caught.message, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  return caught
}

/** Scratch home this suite pinned, for the report and for a failed assertion. */
assert.ok(scratchHome.startsWith(resolve(scratchRoot)), `scratch home is not in the scratch root: ${scratchHome}`)

test('several events of one attempt answer once, with that attempt\'s newest occurred_at', async () => {
  const store = await openDatabase('max-per-attempt')
  try {
    // Three events of one attempt. The NEWEST is inserted first and the last
    // inserted is the middle one, so a read that took the LAST row (3_000) or a
    // row per event is red below. The mirror case — a read that took the FIRST
    // row — is caught by the two-attempt test, where an attempt's newest event
    // is its last; one test cannot separate that variant from MAX.
    append(store, { auditId: 'au-1', attemptId: 'A-1', occurredAt: 5_000 })
    append(store, { auditId: 'au-2', attemptId: 'A-1', occurredAt: 1_000 })
    append(store, { auditId: 'au-3', attemptId: 'A-1', occurredAt: 3_000 })
    assert.equal(journalRows(store), 3, 'the three events are really in the journal')

    const observed = activity(store)
    assert.deepEqual(byAttempt(observed), [{ attemptId: 'A-1', lastEventAt: 5_000 }])
    assert.ok(Object.isFrozen(observed), 'the answer is a readonly value')
    assert.ok(Object.isFrozen(observed[0]), 'so is every entry of it')

    // Negative controls: one answer for three events, and it is the maximum —
    // not the row inserted last (3_000), not the row inserted first (1_000), and
    // not the row order of the table (position order would answer 3_000).
    assert.equal(observed.length, 1, 'three events of one attempt are one answer, never three')
    assert.notEqual(observed[0].lastEventAt, 3_000)
    assert.notEqual(observed[0].lastEventAt, 1_000)
  } finally {
    store.close()
  }
})

test('two attempts keep their own newest event, with no cross-attempt accounting', async () => {
  const store = await openDatabase('two-attempts')
  try {
    append(store, { auditId: 'au-1', attemptId: 'A-1', occurredAt: 2_000 })
    append(store, { auditId: 'au-2', attemptId: 'A-2', occurredAt: 9_000 })
    append(store, { auditId: 'au-3', attemptId: 'A-1', occurredAt: 4_000 })
    assert.equal(journalRows(store), 3)

    const observed = activity(store)
    assert.deepEqual(byAttempt(observed), [
      { attemptId: 'A-1', lastEventAt: 4_000 },
      { attemptId: 'A-2', lastEventAt: 9_000 },
    ])

    // Negative controls. One answer per attempt (a read without GROUP BY would
    // answer once, with the global maximum), each carrying its OWN newest time:
    // A-2's 9_000 must not leak into A-1, and A-1's newer row must not be
    // attributed to A-2.
    assert.equal(new Set(observed.map(entry => entry.attemptId)).size, observed.length, 'no attempt is answered twice')
    assert.equal(observed.find(entry => entry.attemptId === 'A-1').lastEventAt, 4_000)
    assert.equal(observed.find(entry => entry.attemptId === 'A-2').lastEventAt, 9_000)
  } finally {
    store.close()
  }
})

test('events without an attempt never become activity, and stay in the journal', async () => {
  const store = await openDatabase('no-attempt')
  try {
    // The attempt-less events are NEWER than the attempt's own event, so an
    // implementation that dropped `attempt_id IS NOT NULL` would answer with a
    // phantom attempt carrying the newest time — and, through `String(null)`,
    // would even name it "null".
    append(store, { auditId: 'au-1', type: 'task.created', taskId: 'T-1', occurredAt: 8_000 })
    append(store, { auditId: 'au-2', type: 'task.created', taskId: 'T-1', occurredAt: 9_000 })
    append(store, { auditId: 'au-3', type: 'review.approved', reviewId: 'R-1', occurredAt: 9_500 })
    append(store, { auditId: 'au-4', attemptId: 'A-1', occurredAt: 2_000 })

    assert.equal(journalRows(store), 4)
    assert.equal(
      store.read(reader => Number(reader.get('SELECT count(*) AS n FROM audit_events WHERE attempt_id IS NULL').n)),
      3,
      'three of the four events carry no attempt',
    )

    const observed = activity(store)
    assert.deepEqual(byAttempt(observed), [{ attemptId: 'A-1', lastEventAt: 2_000 }])

    // Negative control: the three attempt-less events are really in the journal
    // — the public read sees all four — so their absence from the activity is
    // the filter at work rather than an empty table.
    assert.equal(evidence.createAuditLog(store).read().length, 4)
    assert.deepEqual(observed.map(entry => entry.attemptId), ['A-1'], 'only the attempt with events is answered')
    assert.equal(
      observed.some(entry => entry.attemptId === 'null' || entry.attemptId === 'undefined'),
      false,
      'a null column never becomes the attempt named "null"',
    )
  } finally {
    store.close()
  }
})

test('the workspace filter keeps another workspace\'s attempts out, and a malformed id is refused', async () => {
  const store = await openDatabase('workspace-filter')
  try {
    append(store, { auditId: 'au-1', workspaceId: 'W-1', attemptId: 'A-1', occurredAt: 1_000 })
    append(store, { auditId: 'au-2', workspaceId: 'W-1', attemptId: 'A-1', occurredAt: 6_000 })
    append(store, { auditId: 'au-3', workspaceId: 'W-2', attemptId: 'A-2', occurredAt: 9_000 })

    assert.deepEqual(byAttempt(activity(store, 'W-1')), [{ attemptId: 'A-1', lastEventAt: 6_000 }])
    assert.deepEqual(byAttempt(activity(store, 'W-2')), [{ attemptId: 'A-2', lastEventAt: 9_000 }])
    assert.deepEqual(activity(store, 'W-3'), [], 'a workspace with no events answers nothing')

    // Positive control for the filter: unfiltered, both workspaces are there, so
    // the two filtered answers above are the filter at work and not a filter
    // that answers nothing at all (§52 keeps workspaces apart).
    assert.deepEqual(byAttempt(activity(store)), [
      { attemptId: 'A-1', lastEventAt: 6_000 },
      { attemptId: 'A-2', lastEventAt: 9_000 },
    ])
    assert.notEqual(
      activity(store, 'W-1').length,
      activity(store).length,
      'the filter must actually remove the other workspace',
    )
    assert.deepEqual(activity(store, 'x'.repeat(65)), [], 'long domain references remain valid workspace filters')

    // Negative control on the argument: a value that is not a usable identifier
    // is refused rather than silently read as "no filter" — otherwise a mistyped
    // workspace would hand the detector every workspace's attempts.
    for (const bad of ['', 'has space', 'W/1', 42, null]) {
      refusal(() => activity(store, bad), 'invalid-input')
    }
    // The same `readId` guard `readAuditLog` uses refuses recognizable secret
    // material with its own code; that is the shared behaviour, not a new rule.
    refusal(() => activity(store, 'password=hunter2000'), 'secret-material')

    // A refused read is a read: the journal is untouched by any of the above.
    assert.equal(journalRows(store), 3)
  } finally {
    store.close()
  }
})

test('an empty journal answers with an empty list, and a seeded one does not', async () => {
  const store = await openDatabase('empty-journal')
  try {
    assert.equal(journalRows(store), 0)
    const empty = activity(store)
    assert.deepEqual(empty, [])
    assert.deepEqual(activity(store, 'W-1'), [], 'a filter over an empty journal is empty too')

    // Positive control: the same call on the same store answers with the event
    // that is now there, so the `[]` above is the empty journal and not a
    // function that always answers `[]` — nor a store that silently lost its
    // rows.
    append(store, { auditId: 'au-1', workspaceId: 'W-1', attemptId: 'A-1', occurredAt: 1_000 })
    assert.deepEqual(byAttempt(activity(store)), [{ attemptId: 'A-1', lastEventAt: 1_000 }])
    assert.deepEqual(byAttempt(activity(store, 'W-1')), [{ attemptId: 'A-1', lastEventAt: 1_000 }])
    // And the seeded answer is not a blanket "return everything": the other
    // workspace is still empty, and the journal holds exactly one row.
    assert.deepEqual(activity(store, 'W-2'), [])
    assert.equal(journalRows(store), 1)
  } finally {
    store.close()
  }
})

test('the read issues one SELECT and leaves the append-only journal exactly as it was', async () => {
  const store = await openDatabase('read-only')
  try {
    append(store, { auditId: 'au-1', attemptId: 'A-1', occurredAt: 1_000 })
    append(store, { auditId: 'au-2', attemptId: 'A-1', occurredAt: 2_000 })
    append(store, { auditId: 'au-3', attemptId: 'A-2', occurredAt: 3_000 })

    const before = journalFingerprint(store)
    assert.deepEqual(before, { rows: 3, high: 3 })

    for (const scope of [undefined, 'W-1']) {
      const { observed, statements } = instrumentedActivity(store, scope)

      // Positive control: the instrumented read is the same question and really
      // answered it.
      assert.deepEqual(byAttempt(observed), byAttempt(activity(store, scope)))

      // One statement per check, and a statement that only reads. Reading the
      // whole log to reduce it in memory would show up here as more statements;
      // a mutation would show up in the fingerprint below.
      assert.equal(statements.length, 1, `expected one statement, saw: ${statements.join(' | ')}`)
      assert.match(statements[0], /^\s*SELECT\b/i, 'the activity query is a read')
      assert.doesNotMatch(statements[0], /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i)
    }

    // The journal is exactly as it was: same rows, same position high-water
    // mark, so the query neither appended nor rewrote anything.
    assert.deepEqual(journalFingerprint(store), before)

    // Negative control that the read left the table's own guard standing: the
    // append-only trigger still refuses a rewrite after the read.
    databaseRefusal(
      () => store.transaction(tx => tx.run("UPDATE audit_events SET type = 'human.override'")),
      evidence.AUDIT_APPEND_ONLY_MARKER,
    )
    assert.deepEqual(journalFingerprint(store), before)
  } finally {
    store.close()
  }
})
