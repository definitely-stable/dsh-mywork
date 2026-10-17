/**
 * `board.move` split into `board.reorder` and `board.rezone` (B-06).
 *
 * A rezone is a `TaskState` change, so its target is a closed union of the
 * states the board owns. The runtime half is checked here; the compile-time half
 * — `'done'` or `'assigned'` cannot be written as a `RezoneTarget` — lives in
 * `packages/contracts/src/board-rezone.type-test.ts`, which the package's
 * `typecheck` compiles, and this file pins that those guards exist.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { contracts, core, repoRoot } from './lib/fixtures.mjs'

test('B-06 (а): CARD_COMMANDS has no board.move, and the two verbs that replace it', () => {
  assert.equal(contracts.CARD_COMMANDS.includes('board.move'), false)
  assert.ok(contracts.CARD_COMMANDS.includes('board.reorder'))
  assert.ok(contracts.CARD_COMMANDS.includes('board.rezone'))
})

test('B-06 (б): a resolved rezone carries a toState from REZONE_TARGETS, for every legal drop', () => {
  let rezones = 0
  for (const state of contracts.TASK_STATES) {
    for (const target of core.rezoneTargetsOf(state)) {
      assert.ok(contracts.REZONE_TARGETS.includes(target), `${state} → ${target}`)
      const zone = contracts.ZONE_BY_STATE[state]
      const resolved = core.resolveDropIntent(
        { viewId: 'v', taskId: 'T', zone, exactState: state, order: 'V', columnRevision: 1, boardRevision: 1 },
        {
          operationId: 'op',
          viewId: 'v',
          taskId: 'T',
          fromZone: zone,
          toZone: contracts.ZONE_BY_STATE[target],
          toState: target,
          expectedColumnRevision: 1,
          reason: 'because',
        },
        core.defineOperationMeta({ operationId: 'op', correlationId: 'c' }),
      )
      assert.equal(resolved.ok, true, `${state} → ${target}: ${resolved.ok ? '' : resolved.error.message}`)
      if (target === state) continue
      assert.equal(resolved.value.command, 'board.rezone')
      assert.equal(resolved.value.toState, target)
      rezones += 1
    }
  }
  assert.ok(rezones >= 10, `expected the owned edges to be exercised, got ${rezones}`)
})

test('B-06 (в): the rezone targets of ready do not contain assigned (admission-only)', () => {
  assert.equal(core.canTransitionTask('ready', 'assigned'), true, 'guard: the edge exists in the machine')
  assert.equal(core.rezoneTargetsOf('ready').includes('assigned'), false)
  assert.equal(contracts.REZONE_TARGETS.includes('assigned'), false)
  assert.deepEqual([...core.boardMoves().rezoneTargets.ready], ['blocked', 'cancelled'])
})

test('B-06 (г): the compile-time guards against an arbitrary state are in place', () => {
  const source = readFileSync(join(repoRoot, 'packages', 'contracts', 'src', 'board-rezone.type-test.ts'), 'utf8')
  for (const forbidden of ['done', 'assigned', 'needs-attention']) {
    assert.match(
      source,
      new RegExp(`// @ts-expect-error[^\\n]*\\n[^\\n]*RezoneTarget = '${forbidden}'`),
      `a typecheck guard must refuse '${forbidden}'`,
    )
  }
  // The package typecheck covers the file: its tsconfig includes all of `src`.
  const tsconfig = JSON.parse(readFileSync(join(repoRoot, 'packages', 'contracts', 'tsconfig.json'), 'utf8'))
  assert.ok(tsconfig.include.includes('src'))
})

test('boardMoves is derived from rezoneTargetsOf for all sixteen states', () => {
  const moves = core.boardMoves()
  assert.deepEqual(Object.keys(moves.rezoneTargets).sort(), [...contracts.TASK_STATES].sort())
  for (const state of contracts.TASK_STATES) {
    assert.deepEqual([...moves.rezoneTargets[state]], [...core.rezoneTargetsOf(state)], state)
  }
  assert.deepEqual([...moves.reasonRequired], ['blocked', 'cancelled'])
})
