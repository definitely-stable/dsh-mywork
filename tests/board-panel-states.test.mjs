/**
 * Board panel lifecycle (B-10, v0.2 §5.17).
 *
 * `panelStateFor` is the one place that decides whether the user reads "no
 * work", "not connected" or "stale". The failure this suite guards against is a
 * projection that degrades into `empty`: a read that threw says nothing about
 * how many tasks exist, and a board whose controller never mounted is not an
 * empty board.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { contracts, core } from './lib/fixtures.mjs'

/** Every combination of the inputs, so the table below is checked exhaustively. */
function* inputs() {
  for (const registered of [true, false]) {
    for (const read of ['ok', 'failed', 'partial']) {
      for (const cardCount of [0, 1, 40]) {
        for (const recovery of [undefined, false, true]) {
          for (const paused of [undefined, false, true]) {
            yield {
              registered,
              read,
              cardCount,
              ...(recovery === undefined ? {} : { recovery }),
              ...(paused === undefined ? {} : { paused }),
            }
          }
        }
      }
    }
  }
}

/** The rule table, written independently of the implementation. */
function expected(input) {
  if (!input.registered) return 'unavailable'
  if (input.read === 'failed' || input.read === 'partial') return 'degraded'
  if (input.recovery === true) return 'recovery'
  if (input.paused === true) return 'paused'
  return input.cardCount === 0 ? 'empty' : 'ready'
}

test('the panel has exactly seven states and empty is not unavailable', () => {
  assert.equal(contracts.BOARD_PANEL_STATES.length, 7)
  assert.notEqual('empty', 'unavailable')
  assert.ok(contracts.BOARD_PANEL_STATES.includes('empty'))
  assert.ok(contracts.BOARD_PANEL_STATES.includes('unavailable'))
})

test('a healthy workspace with no tasks is empty, a board with no controller is unavailable', () => {
  assert.equal(core.panelStateFor({ registered: true, read: 'ok', cardCount: 0 }), 'empty')
  assert.equal(core.panelStateFor({ registered: false, read: 'ok', cardCount: 0 }), 'unavailable')
})

test('a failed or partial read is degraded and never empty, whatever the card count', () => {
  for (const read of ['failed', 'partial']) {
    for (const cardCount of [0, 1, 7]) {
      assert.equal(core.panelStateFor({ registered: true, read, cardCount }), 'degraded', `${read}/${cardCount}`)
    }
  }
})

test('unavailable outranks every other signal', () => {
  for (const read of ['ok', 'failed', 'partial']) {
    assert.equal(
      core.panelStateFor({ registered: false, read, cardCount: 3, recovery: true, paused: true }),
      'unavailable',
    )
  }
})

test('degradation outranks recovery and pause; recovery outranks pause', () => {
  assert.equal(
    core.panelStateFor({ registered: true, read: 'failed', cardCount: 3, recovery: true, paused: true }),
    'degraded',
  )
  assert.equal(core.panelStateFor({ registered: true, read: 'ok', cardCount: 3, recovery: true, paused: true }), 'recovery')
  assert.equal(core.panelStateFor({ registered: true, read: 'ok', cardCount: 3, paused: true }), 'paused')
  // A banner over an empty board is still the banner, not "empty".
  assert.equal(core.panelStateFor({ registered: true, read: 'ok', cardCount: 0, paused: true }), 'paused')
})

test('populated healthy boards are ready', () => {
  assert.equal(core.panelStateFor({ registered: true, read: 'ok', cardCount: 1 }), 'ready')
  assert.equal(core.panelStateFor({ registered: true, read: 'ok', cardCount: 3, recovery: false, paused: false }), 'ready')
})

test('every input combination agrees with the rule table and lands on a declared state', () => {
  let seen = 0
  const produced = new Set()
  for (const input of inputs()) {
    const state = core.panelStateFor(input)
    assert.equal(state, expected(input), JSON.stringify(input))
    assert.ok(contracts.BOARD_PANEL_STATES.includes(state))
    produced.add(state)
    seen += 1
  }
  assert.equal(seen, 2 * 3 * 3 * 3 * 3)
  // `loading` is the UI's pre-snapshot state; nothing here may produce it, and
  // `reconciliation-pending` is a degradation reason, never a panel state.
  assert.deepEqual([...produced].sort(), ['degraded', 'empty', 'paused', 'ready', 'recovery', 'unavailable'])
  assert.equal(contracts.BOARD_PANEL_STATES.includes('reconciliation-pending'), false)
})
