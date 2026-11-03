/**
 * The Null task-board adapter (B-17, §36, §39): a deployment with no board
 * declares so and refuses, instead of answering an empty board.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { adapterSdk, adapterTesting, contracts } from './lib/fixtures.mjs'
import { controller } from './lib/board-state.mjs'

test('B-17 (а): the Null adapter declares every board capability false', () => {
  const registration = controller.nullTaskBoardRegistration()
  assert.equal(registration.kind, 'task-board')
  assert.equal(registration.id, controller.NULL_TASK_BOARD_ADAPTER_ID)
  assert.equal(registration.contractVersion, adapterSdk.portContractOf('task-board').contractVersion)
  assert.deepEqual(Object.keys(registration.capabilities).sort(), [...contracts.TASK_BOARD_CAPABILITIES].sort(), 'one flag per port method')
  assert.ok(Object.values(registration.capabilities).every(flag => flag === false), 'nothing is claimed')
})

test('B-17 (в): the Null adapter passes the registry contract checks', async () => {
  const checks = adapterSdk.commonAdapterChecks({ registration: controller.nullTaskBoardRegistration(), context: undefined })
  const report = await adapterSdk.runConformance({
    kind: 'task-board',
    checks,
    clock: new adapterTesting.FakeClock(0),
    adapterId: controller.NULL_TASK_BOARD_ADAPTER_ID,
    contractVersion: 'task-board/v1',
  })
  assert.equal(report.failed, 0, JSON.stringify(report.results, undefined, 2))
  assert.equal(report.skipped, 0, 'every check applies: the adapter declares capabilities false')
  assert.equal(report.passed, checks.length)
  assert.equal(report.port, 'TaskBoardPort')
})

test('B-17 (г): asking the Null adapter for a capability, or calling it, refuses as CAPABILITY_UNSUPPORTED', async () => {
  const registry = adapterSdk.createAdapterRegistry()
  registry.register(controller.nullTaskBoardRegistration(), undefined)
  for (const capability of contracts.TASK_BOARD_CAPABILITIES) {
    const resolution = registry.resolve('task-board', { capabilities: [capability] })
    assert.equal(resolution.ok, false, capability)
    assert.equal(resolution.refusal.code, 'CAPABILITY_UNSUPPORTED', capability)
  }
  // A caller that skips the declaration and calls anyway is refused the same
  // way, and never handed an empty board that would read as "no work".
  const resolved = registry.resolve('task-board')
  assert.equal(resolved.ok, true)
  for (const call of [() => resolved.adapter.snapshot(), () => resolved.adapter.move({})]) {
    await assert.rejects(call(), error => {
      assert.equal(error.code, 'CAPABILITY_UNSUPPORTED')
      assert.ok(contracts.MYWORK_ERROR_CODES.includes(error.code))
      assert.equal(error.details.missing.length, 1)
      return true
    })
  }
})
