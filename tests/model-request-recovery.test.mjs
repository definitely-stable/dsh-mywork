import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { repoRoot } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const step = { sessionId: 'own', turn: 2, step: 0 }
const event = (kind, seq = 2, turn = 2) => ({ type: 'turn/end', seq, data: { turn, reason: { kind } } })

test('production completion proof requires a real own-session end of the exact request turn', async () => {
  const history = end => [{ type: 'turn/start', seq: 0 }, { type: 'step/start', seq: 1 }, end]
  let inspection = { meta: { id: 'own' }, inheritedEventCount: 1, events: history(event('completed')) }
  let reads = 0
  const api = { async inspect(sessionId) { reads++; assert.equal(sessionId, 'own'); return inspection } }
  const read = () => controller.readCompletedModelRequests(api, [step, { ...step, step: 1 }])
  assert.deepEqual([...await read()].sort(), ['own:2:0', 'own:2:1'])
  assert.equal(reads, 1, 'one owner inspection per session, never per call')
  for (const kind of ['max-tokens', 'error', 'aborted']) {
    inspection = { ...inspection, events: history(event(kind)) }
    assert.equal((await read()).size, 2)
  }
  for (const kind of ['interrupted', 'forked', 'unknown']) {
    inspection = { ...inspection, events: history(event(kind)) }
    assert.equal((await read()).size, 0, 'synthetic log closure never proves quiescence')
  }
  for (const invalid of [
    { meta: { id: 'other' }, inheritedEventCount: 0, events: history(event('completed')) },
    { meta: { id: 'own' }, inheritedEventCount: 3, events: history(event('completed', 2)) },
    { meta: { id: 'own' }, events: history(event('completed')) },
    { meta: { id: 'own' }, inheritedEventCount: 0, events: history(event('completed', 2, 1)) },
  ]) { inspection = invalid; assert.equal((await read()).size, 0) }
  assert.equal((await controller.readCompletedModelRequests(undefined, [step])).size, 0)
  assert.equal((await controller.readCompletedModelRequests({ inspect() { throw new Error('unreadable') } }, [step])).size, 0)
})
