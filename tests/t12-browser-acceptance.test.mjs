import assert from 'node:assert/strict'
import test from 'node:test'
import { applySimulatedBatch, buildT12Snapshot, parseArgs } from '../scripts/t12-browser-acceptance.mjs'

test('t12-browser-acceptance parseArgs extracts optional --screenshot-dir', () => {
  assert.deepEqual(parseArgs([]), { screenshotDir: undefined })
  assert.deepEqual(parseArgs(['--screenshot-dir', 'C:/tmp/shots']), { screenshotDir: 'C:/tmp/shots' })
})

test('t12-browser-acceptance buildT12Snapshot seeds >=22 ready cards and optional R-2 removal', () => {
  const full = buildT12Snapshot(22, true)
  const ready = full.zones.find(z => z.zone === 'ready')
  assert.equal(ready.cards.length, 22)
  assert.ok(ready.cards.some(c => c.taskId === 'R-2'))

  const withoutR2 = buildT12Snapshot(22, false)
  const readyAfter = withoutR2.zones.find(z => z.zone === 'ready')
  assert.equal(readyAfter.cards.length, 21)
  assert.equal(readyAfter.cards.some(c => c.taskId === 'R-2'), false)
})

test('t12-browser-acceptance applySimulatedBatch produces partial outcome then exact replay on retry', () => {
  const seen = new Map()
  const request = {
    operationId: 'batch-op-1',
    intents: [
      { operationId: 'batch-op-1:0', taskId: 'P-1', toState: 'blocked', reason: 'check' },
      { operationId: 'batch-op-1:1', taskId: 'R-1', toState: 'blocked', reason: 'check' },
    ],
  }
  const first = applySimulatedBatch(request, seen)
  assert.equal(first.status, 200)
  assert.equal(first.body.value.results[0].ok, true)
  assert.equal(first.body.value.results[0].value.replayed, false)
  assert.equal(first.body.value.results[1].ok, false)
  assert.equal(first.body.value.results[1].error.code, 'TASK_CONFLICT')

  const retry = applySimulatedBatch(request, seen)
  assert.equal(retry.status, 200)
  assert.equal(retry.body.value.results[0].ok, true)
  assert.equal(retry.body.value.results[0].value.replayed, true)
  assert.equal(retry.body.value.results[1].ok, true)
  assert.equal(retry.body.value.results[1].value.replayed, false)
})
