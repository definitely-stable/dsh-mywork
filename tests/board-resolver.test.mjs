/**
 * The drop resolver (B-07) and the placement invariant of `applyDropIntent`
 * (B-08, V1 A-13).
 *
 * `resolveDropIntent` is the one function between a gesture and the domain: a
 * drop resolves into `board.reorder` or `board.rezone`, or into a typed refusal
 * that carries what the caller needs to repair it. The eight scenarios of the
 * plan are pinned here, plus the invariant that runs before every other check.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { contracts, core, meta, repoRoot } from './lib/fixtures.mjs'

const M = meta()

/** A coherent placement; the defaults are a `ready` card at zone revision 4. */
function placement(overrides = {}) {
  const exactState = overrides.exactState ?? 'ready'
  return {
    viewId: 'default',
    taskId: 'T-1',
    zone: contracts.ZONE_BY_STATE[exactState],
    exactState,
    order: 'V',
    columnRevision: 4,
    boardRevision: 9,
    ...overrides,
  }
}

/** An intent for the placement above; the defaults are a reorder. */
function intent(card, overrides = {}) {
  return {
    operationId: 'op-drop-1',
    viewId: card.viewId,
    taskId: card.taskId,
    fromZone: card.zone,
    toZone: card.zone,
    expectedColumnRevision: card.columnRevision,
    ...overrides,
  }
}

test('B-07 (1): a drop inside the zone is a reorder carrying the insertion point', () => {
  const card = placement()
  const resolved = core.resolveDropIntent(card, intent(card, { beforeTaskId: 'T-2', afterTaskId: 'T-0' }), M)
  assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.error.message)
  assert.deepEqual({ ...resolved.value }, {
    command: 'board.reorder',
    taskId: 'T-1',
    zone: 'ready',
    state: 'ready',
    expectedColumnRevision: 4,
    beforeTaskId: 'T-2',
    afterTaskId: 'T-0',
  })
})

test('B-07 (2): ready → blocked is a rezone naming the target state and the reason', () => {
  const card = placement()
  const resolved = core.resolveDropIntent(card, intent(card, { toZone: 'blocked', reason: '  waiting for keys  ' }), M)
  assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.error.message)
  assert.equal(resolved.value.command, 'board.rezone')
  assert.equal(resolved.value.fromState, 'ready')
  assert.equal(resolved.value.toState, 'blocked')
  assert.equal(resolved.value.zone, 'blocked')
  assert.equal(resolved.value.reason, 'waiting for keys', 'the reason is trimmed')
})

test('B-07 (3): a drop into assigned or in-progress is ADMISSION_REQUIRED with the legal targets', () => {
  const card = placement()
  for (const extra of [{ toZone: 'in-progress' }, { toZone: 'in-progress', toState: 'assigned' }]) {
    const refused = core.resolveDropIntent(card, intent(card, extra), M)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'ADMISSION_REQUIRED', JSON.stringify(extra))
    assert.deepEqual(refused.error.details.legalTargets, [...core.legalDropTargets('ready')])
  }
})

test('B-07 (4): a zone with two candidate states and none named is TARGET_STATE_REQUIRED', () => {
  // `blocked` may go back to planning or forward to ready; the cancelled zone
  // admits only `cancelled`, so the ambiguous case is a zone with two owned
  // states. None exists in the contract's zone table today, so the property is
  // pinned the other way round: every zone a card can reach admits exactly one
  // owned state, and naming the state is never needed for a zone-level drop.
  for (const state of contracts.TASK_STATES) {
    const byZone = new Map()
    for (const target of core.rezoneTargetsOf(state)) {
      const zone = contracts.ZONE_BY_STATE[target]
      byZone.set(zone, [...(byZone.get(zone) ?? []), target])
    }
    for (const [zone, targets] of byZone) {
      assert.equal(targets.length, 1, `${state} → ${zone} must be unambiguous, got ${targets.join(', ')}`)
    }
  }
  // A lane is a presentation grouping (D02=C), and the UI's `queue` lane draws
  // two zones; the UI names the state there, and a name whose zone is not the
  // drop zone is refused rather than guessed.
  const blocked = placement({ exactState: 'blocked' })
  const contradicted = core.resolveDropIntent(blocked, intent(blocked, { toZone: 'backlog', toState: 'blocked' }), M)
  assert.equal(contradicted.ok, false)
  assert.equal(contradicted.error.code, 'CONTRACT_MISMATCH')
  // The ambiguity answer stays in the resolver for a zone table that gains a
  // second owned state per zone; until then it is unreachable, which the loop
  // above proves rather than assumes.
  assert.ok(contracts.MYWORK_ERROR_CODES.includes('TARGET_STATE_REQUIRED'))
  const source = readFileSync(join(repoRoot, 'packages', 'core', 'src', 'board-resolve.ts'), 'utf8')
  assert.match(source, /'TARGET_STATE_REQUIRED'/, 'the resolver answers an ambiguous zone with the code')
})

test('B-07 (5): an illegal target is TASK_CONFLICT with legalTargets === legalDropTargets(state)', () => {
  const card = placement()
  const refused = core.resolveDropIntent(card, intent(card, { toZone: 'error' }), M)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'TASK_CONFLICT')
  assert.deepEqual(refused.error.details.legalTargets, [...core.legalDropTargets('ready')])
  // A running card is reordered, never dragged out of its run.
  const running = placement({ exactState: 'executing', activeAttemptId: 'A-1' })
  const out = core.resolveDropIntent(running, intent(running, { toZone: 'ready' }), M)
  assert.equal(out.ok, false)
  assert.equal(out.error.code, 'TASK_CONFLICT')
  assert.deepEqual(out.error.details.rezoneTargets, [])
})

test('B-07 (6): a stale zone revision or a card that already left is STALE_COLUMN_REVISION', () => {
  const card = placement()
  const stale = core.resolveDropIntent(card, intent(card, { expectedColumnRevision: 3 }), M)
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'STALE_COLUMN_REVISION')
  assert.equal(stale.error.details.columnRevision, 4)
  const moved = core.resolveDropIntent(card, intent(card, { fromZone: 'backlog' }), M)
  assert.equal(moved.ok, false)
  assert.equal(moved.error.code, 'STALE_COLUMN_REVISION')
})

test('B-07 (7): an incoherent placement is CONTRACT_MISMATCH before any other check', () => {
  // Zone and state disagree, AND the revision is stale, AND the target is
  // illegal: the invariant answers first, so nothing is judged against a lie.
  const lying = placement({ exactState: 'done', zone: 'backlog' })
  const refused = core.resolveDropIntent(lying, intent(lying, { toZone: 'error', expectedColumnRevision: 1 }), M)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
  assert.equal(refused.error.details.expected, 'done')
})

test('B-07 (8): a named state must render in the drop zone', () => {
  const card = placement({ exactState: 'planned' })
  const contradicted = core.resolveDropIntent(card, intent(card, { toZone: 'ready', toState: 'blocked', reason: 'x' }), M)
  assert.equal(contradicted.ok, false)
  assert.equal(contradicted.error.code, 'CONTRACT_MISMATCH')
  const agreed = core.resolveDropIntent(card, intent(card, { toZone: 'blocked', toState: 'blocked', reason: 'x' }), M)
  assert.equal(agreed.ok, true)
  assert.equal(agreed.value.toState, 'blocked')
  const unknown = core.resolveDropIntent(card, intent(card, { toZone: 'ready', toState: 'started' }), M)
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'CONTRACT_MISMATCH')
})

test('MW-050: a drop into blocked or cancelled without a reason is REASON_REQUIRED', () => {
  const card = placement()
  for (const toZone of ['blocked', 'cancelled']) {
    for (const reason of [undefined, '', '   ']) {
      const refused = core.resolveDropIntent(card, intent(card, { toZone, ...(reason === undefined ? {} : { reason }) }), M)
      assert.equal(refused.ok, false, `${toZone} with ${JSON.stringify(reason)}`)
      assert.equal(refused.error.code, 'REASON_REQUIRED')
    }
  }
  const long = core.resolveDropIntent(card, intent(card, { toZone: 'blocked', reason: 'x'.repeat(501) }), M)
  assert.equal(long.ok, false)
  assert.equal(long.error.code, 'CONTRACT_MISMATCH')
  // `ready` needs none: a retry or a release is self-explanatory.
  const failed = placement({ exactState: 'failed' })
  const retried = core.resolveDropIntent(failed, intent(failed, { toZone: 'ready' }), M)
  assert.equal(retried.ok, true)
  assert.equal(retried.value.reason, undefined)
})

test('move reasons strip invisible characters and reject control characters', () => {
  const card = placement()
  const move = reason => core.resolveDropIntent(card, intent(card, { toZone: 'blocked', reason }), M)
  const cleaned = move(' \u200bwaiting\u2060 ')
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.value.reason, 'waiting')
  assert.equal(move('\u200b\u2060').error.code, 'REASON_REQUIRED')
  for (const control of ['\0', '\t', '\n', '\r', '\u0085', '\u2028', '\u2029']) {
    const refused = move('waiting' + control + 'on access')
    assert.equal(refused.ok, false, JSON.stringify(control))
    assert.equal(refused.error.code, 'CONTRACT_MISMATCH')
  }
})

test('a card cannot be placed next to itself, and an intent for another card is refused', () => {
  const card = placement()
  const self = core.resolveDropIntent(card, intent(card, { beforeTaskId: 'T-1' }), M)
  assert.equal(self.ok, false)
  assert.equal(self.error.code, 'CONTRACT_MISMATCH')
  const other = core.resolveDropIntent(card, intent(card, { taskId: 'T-9' }), M)
  assert.equal(other.ok, false)
  assert.equal(other.error.code, 'CONTRACT_MISMATCH')
})

test('the resolver restates no transition table (gate of B-07)', () => {
  const source = readFileSync(join(repoRoot, 'packages', 'core', 'src', 'board-resolve.ts'), 'utf8')
  assert.equal(source.includes('TASK_TRANSITIONS'), false)
  assert.equal(source.includes('allowedTaskTransitions'), false, 'reachability comes from rezoneTargetsOf only')
})

// ------------------------------------------------------------------- B-08

test('B-08: applyDropIntent refuses an incoherent placement instead of moving it', () => {
  // Before the fix, `toZone === placement.zone` let a `done` card that claimed
  // `backlog` be "moved" to `done`, quietly repairing the lie.
  const lying = placement({ exactState: 'done', zone: 'backlog' })
  const applied = core.applyDropIntent(lying, intent(lying, { toZone: 'done' }), 'W', M)
  assert.equal(applied.ok, false, 'expected CONTRACT_MISMATCH, got ok')
  assert.equal(applied.error.code, 'CONTRACT_MISMATCH')
  assert.equal(applied.error.details.expected, 'done')
  // The same lie with a reorder intent is refused too: the invariant runs first.
  const reorder = core.applyDropIntent(lying, intent(lying, { toZone: 'backlog' }), 'W', M)
  assert.equal(reorder.ok, false)
  assert.equal(reorder.error.code, 'CONTRACT_MISMATCH')
})

test('B-08: a coherent reorder is applied and bumps the zone revision once', () => {
  const card = placement()
  const applied = core.applyDropIntent(card, intent(card), 'W', M)
  assert.equal(applied.ok, true)
  assert.equal(applied.value.placement.order, 'W')
  assert.equal(applied.value.columnRevision, 5)
  assert.equal(core.assertSinglePlacement([applied.value.placement], M).ok, true)
})

test('legacy placement never acknowledges a state change inside the same zone', () => {
  for (const [from, to] of [['draft', 'planned'], ['assigned', 'executing']]) {
    const card = placement({ exactState: from })
    const drop = intent(card, { toState: to })
    const applied = core.applyDropIntent(card, drop, 'W', M)
    assert.equal(applied.ok, false, from + ' -> ' + to)
    assert.equal(applied.error.code, 'TASK_CONFLICT')
    assert.equal(card.exactState, from)
  }
  const draft = placement({ exactState: 'draft' })
  const resolved = core.resolveDropIntent(draft, intent(draft, { toState: 'planned' }), M)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.value.command, 'board.rezone', 'a same-zone state change still needs the command path')
})

test('both drop entry points reject inconsistent intent before applying a placement', () => {
  const card = placement()
  const cases = [
    [{ taskId: 'T-other' }, 'CONTRACT_MISMATCH'],
    [{ viewId: 'other', expectedColumnRevision: 0 }, 'CONTRACT_MISMATCH'],
    [{ fromZone: 'backlog' }, 'STALE_COLUMN_REVISION'],
    [{ expectedColumnRevision: 0 }, 'STALE_COLUMN_REVISION'],
    [{ toState: 'not-a-state' }, 'CONTRACT_MISMATCH'],
    [{ toState: 'blocked' }, 'CONTRACT_MISMATCH'],
    [{ reason: 42 }, 'CONTRACT_MISMATCH'],
    [{ beforeTaskId: card.taskId }, 'CONTRACT_MISMATCH'],
    [{ afterTaskId: card.taskId }, 'CONTRACT_MISMATCH'],
  ]
  for (const [extra, code] of cases) {
    const drop = intent(card, extra)
    const resolved = core.resolveDropIntent(card, drop, M)
    const applied = core.applyDropIntent(card, drop, 'W', M)
    for (const answer of [resolved, applied]) {
      assert.equal(answer.ok, false, JSON.stringify(extra))
      assert.equal(answer.error.code, code, JSON.stringify(extra))
    }
  }
  const incoherent = placement({ exactState: 'done', zone: 'backlog' })
  const drop = intent(incoherent, { expectedColumnRevision: 0 })
  for (const answer of [
    core.resolveDropIntent(incoherent, drop, M),
    core.applyDropIntent(incoherent, drop, 'W', M),
  ]) {
    assert.equal(answer.error.code, 'CONTRACT_MISMATCH')
    assert.equal(answer.error.details.expected, 'done', 'coherence is checked before stale revision')
  }
})
