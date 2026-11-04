/**
 * MyWork's own runtime invariants (MW-074, Q-36): each rule is read back from
 * the rows a real store holds, a broken rule is an `INVARIANT_VIOLATED` error
 * that names the package owning it, and the platform's invariant seam is not
 * used anywhere.
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

// The mount below opens its state under `$DSH_HOME`; pin it before the bundle loads.
const home = scratchDshHome('invariants-runtime')
assertScratchHome()

const { contracts, execution, repoRoot } = await import('./lib/fixtures.mjs')
const { controller, openState, tempDir } = await import('./lib/board-state.mjs')
const { Context } = await import('@deepseek-ai/cordis')

/** Insert one attempt row as the execution store would hold it. */
function attempt(store, { id, task, state, settledAt = null, at = 1_000 }) {
  store.transaction(tx => tx.run(
    `INSERT INTO attempt (attempt_id, task_id, workspace_id, agent_id, state, revision, fence,
                          controller_epoch, lease_expires_at, operation_id, created_at, settled_at)
     VALUES (?, ?, 'W-1', 'agent-1', ?, 1, 1, 1, ?, ?, ?, ?)`,
    id, task, state, at + 60_000, `op-${id}`, at, settledAt,
  ))
}

/** Insert one artifact row. */
function artifact(store, { id, kind }) {
  store.transaction(tx => tx.run(
    `INSERT INTO artifacts (artifact_id, hash, kind, workspace_id, correlation_id, content_type, size, created_at, bytes)
     VALUES (?, 'h', ?, 'W-1', 'corr', 'application/json', 1, 1, x'00')`,
    id, kind,
  ))
}

/** Insert one gate decision, with its audit entry when `audited`. */
function gateDecision(store, decisionId, audited) {
  store.transaction(tx => {
    tx.run(
      `INSERT INTO blocker_gate_decision (decision_id, workspace_id, blocker_task_id, action, dependent_ids, decided_by, decided_at, correlation_id)
       VALUES (?, 'W-1', 'T-blocker', 'void', '[]', 'person', 5, 'corr')`,
      decisionId,
    )
    if (audited) {
      tx.run(
        `INSERT INTO audit_events (audit_id, type, workspace_id, correlation_id, occurred_at, task_id)
         VALUES (?, 'gate.decided', 'W-1', 'corr', 5, 'T-blocker')`,
        execution.evidenceIdentifier(`audit-${decisionId}`),
      )
    }
  })
}

/** The report over one store. */
function report(store) {
  return store.read(reader => controller.checkInvariants(reader))
}

/** The finding of one invariant. */
function finding(store, id) {
  return report(store).findings.find(entry => entry.id === id)
}

test('Q-36: a store written by MyWork\'s own flows holds every invariant, and every one is checked', async () => {
  const state = await openState(tempDir())
  try {
    attempt(state.store, { id: 'A-1', task: 'T-1', state: 'completed', settledAt: 2_000 })
    artifact(state.store, { id: execution.contextSnapshotArtifactId('A-1'), kind: 'context-snapshot' })
    attempt(state.store, { id: 'A-2', task: 'T-2', state: 'running' })
    gateDecision(state.store, 'D-1', true)
    const checked = report(state.store)
    assert.equal(checked.held, true, JSON.stringify(checked.findings))
    assert.deepEqual(checked.findings.map(entry => entry.status), checked.findings.map(() => 'held'), 'none is unchecked on a migrated store')
    assert.deepEqual(checked.findings.map(entry => entry.id), controller.MYWORK_INVARIANTS.map(entry => entry.id))
    assert.ok(controller.MYWORK_INVARIANTS.length >= 3)
    assert.doesNotThrow(() => state.store.read(reader => controller.assertInvariants(reader)))
  } finally {
    state.close()
  }
})

test('Q-36 (а): a completed attempt without its frozen context is INVARIANT_VIOLATED, attributed to execution', async () => {
  const state = await openState(tempDir())
  try {
    attempt(state.store, { id: 'A-bare', task: 'T-1', state: 'completed', settledAt: 2_000 })
    const found = finding(state.store, 'attempt.completed-has-context-snapshot')
    assert.equal(found.status, 'violated')
    assert.deepEqual(found.violations.map(entry => entry.subject), ['A-bare'])
    assert.throws(() => state.store.read(reader => controller.assertInvariants(reader)), error => {
      assert.equal(error.code, 'INVARIANT_VIOLATED')
      assert.ok(contracts.MYWORK_ERROR_CODES.includes(error.code), 'the code is in the closed registry')
      assert.match(error.message, /attempt\.completed-has-context-snapshot/)
      assert.match(error.message, /@dsh-mywork\/execution/)
      assert.equal(error.details.owner, '@dsh-mywork/execution')
      return true
    })
    // A snapshot marked for deletion by retention still counts as on record.
    state.store.transaction(tx => tx.run(
      'INSERT INTO artifact_tombstone (artifact_id, marked_at) VALUES (?, 3)',
      execution.contextSnapshotArtifactId('A-bare'),
    ))
    assert.equal(finding(state.store, 'attempt.completed-has-context-snapshot').status, 'held')
  } finally {
    state.close()
  }
})

test('Q-36 (в): an attempt is settled exactly when its state is terminal — no state holds a slot waiting', async () => {
  const state = await openState(tempDir())
  try {
    attempt(state.store, { id: 'A-held', task: 'T-1', state: 'failed', at: 1_000 })
    attempt(state.store, { id: 'A-freed', task: 'T-2', state: 'running', settledAt: 2_000, at: 1_001 })
    attempt(state.store, { id: 'A-fine', task: 'T-3', state: 'cancelled', settledAt: 2_000, at: 1_002 })
    const found = finding(state.store, 'attempt.lifecycle-consistent')
    assert.equal(found.status, 'violated')
    assert.deepEqual(found.violations.map(entry => entry.subject), ['A-held', 'A-freed'])
    assert.match(found.violations[0].detail, /holds its task's slot/)
    assert.match(found.violations[1].detail, /slot was freed/)
    // An attempt waiting for a person (plan 24 §7.4) is live: it keeps its task and
    // is not settled, so the rule holds for it while the decision is open.
    attempt(state.store, { id: 'A-waiting', task: 'T-4', state: 'waiting-human', at: 1_003 })
    assert.deepEqual(finding(state.store, 'attempt.lifecycle-consistent').violations.map(entry => entry.subject), ['A-held', 'A-freed'])
  } finally {
    state.close()
  }
})

test('Q-36 (г): a gate decision without its gate.decided audit entry is violated, attributed to the planner', async () => {
  const state = await openState(tempDir())
  try {
    gateDecision(state.store, 'D-audited', true)
    gateDecision(state.store, 'D-silent', false)
    const found = finding(state.store, 'gate.decision-audited')
    assert.equal(found.status, 'violated')
    assert.equal(found.owner, '@dsh-mywork/planner')
    assert.deepEqual(found.violations.map(entry => entry.subject), ['D-silent'])
  } finally {
    state.close()
  }
})

for (const kind of ['context', 'gate']) {
  test(`Q-36: a concurrent valid ${kind} commit cannot produce an invariant violation`, async () => {
    const dir = tempDir()
    const state = await openState(dir)
    const writer = await openState(dir)
    const id = `race-${'x'.repeat(200)}`
    let committed = false
    try {
      const invariant = controller.MYWORK_INVARIANTS.find(entry => entry.id === (kind === 'context'
        ? 'attempt.completed-has-context-snapshot'
        : 'gate.decision-audited'))
      const checked = state.store.read(reader => controller.checkInvariants({
        ...reader,
        all(sql, ...params) {
          const rows = reader.all(sql, ...params)
          if (!committed) {
            committed = true
            if (kind === 'context') {
              artifact(writer.store, { id: execution.contextSnapshotArtifactId(id), kind: 'context-snapshot' })
              attempt(writer.store, { id, task: 'T-race', state: 'completed', settledAt: 2_000 })
            } else {
              gateDecision(writer.store, id, true)
            }
          }
          return rows
        },
      }, [invariant]))
      assert.equal(committed, true)
      assert.equal(checked.findings[0].status, 'held', JSON.stringify(checked))
      assert.equal(report(state.store).held, true, 'the committed rows also hold the invariants')
    } finally {
      writer.close()
      state.close()
    }
  })
}

test('Q-36: a store that cannot answer a check reports it unchecked, never held', () => {
  const broken = { get() { throw new Error('no such table: attempt') }, all() { throw new Error('no such table: attempt') } }
  const checked = controller.checkInvariants(broken)
  assert.deepEqual(checked.findings.map(entry => entry.status), checked.findings.map(() => 'unchecked'))
  assert.match(checked.findings[0].reason, /no such table/)
  assert.equal(checked.held, true, 'unchecked is not a violation…')
  assert.equal(checked.findings.some(entry => entry.status === 'held'), false, '…and not a pass either')
})

test('Q-36: the mount checks the invariants and logs a violation with its owner, without failing the row', async () => {
  const stateDir = join(home, 'dsh-mywork', 'state')
  const first = new Context()
  const mounted = first.plugin(controller, { diagnostics: false })
  await mounted.await()
  await mounted.dispose()
  const state = await openState(stateDir)
  try {
    state.store.transaction(tx => tx.run("DELETE FROM attempt WHERE attempt_id = 'A-mount'"))
    attempt(state.store, { id: 'A-mount', task: 'T-mount', state: 'completed', settledAt: 2_000 })
  } finally {
    state.close()
  }
  const ctx = new Context()
  const fiber = ctx.plugin(controller, { diagnostics: false })
  await fiber.await()
  try {
    assert.ok(ctx.get('myworkController') !== undefined, 'the row mounted')
    const errors = ctx.logger.buffer.filter(entry => entry.type === 'error').map(entry => String(entry.args[0]))
    assert.ok(
      errors.some(line => line.includes('attempt.completed-has-context-snapshot') && line.includes('@dsh-mywork/execution') && line.includes('A-mount')),
      JSON.stringify(errors),
    )
  } finally {
    await fiber.dispose()
    const cleanup = await openState(stateDir)
    try {
      cleanup.store.transaction(tx => tx.run("DELETE FROM attempt WHERE attempt_id = 'A-mount'"))
    } finally {
      cleanup.close()
    }
  }
})

/** Every file under a directory, skipping build output and dependencies. */
function filesUnder(dir) {
  const found = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'lib' || name === 'dist') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) found.push(...filesUnder(path))
    else found.push(path)
  }
  return found
}

test('Q-36: no package declares an ./invariant subpath or registers with the platform\'s ctx.invariants', () => {
  const packages = join(repoRoot, 'packages')
  const manifests = readdirSync(packages).map(name => join(packages, name, 'package.json'))
  assert.ok(manifests.length > 10, 'the scan must see the packages')
  for (const manifest of manifests) {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.equal(Object.hasOwn(parsed.exports ?? {}, './invariant'), false, manifest)
  }
  const sources = filesUnder(packages).filter(path => path.endsWith('.ts'))
  assert.ok(sources.some(path => path.endsWith('invariant.ts')), 'the scan must see MyWork\'s own module')
  for (const source of sources) {
    const text = readFileSync(source, 'utf8')
    assert.equal(/ctx\.invariants|inject:\s*\[[^\]]*'invariants'/.test(text), false, source)
  }
})
