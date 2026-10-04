/**
 * The admission journal: a bounded window of the decisions a tick made, plus the
 * counters the window cannot show (§7, §10.3, §12 criterion 12).
 *
 * What is under test is the surface the composition root publishes, not the
 * idempotence of the claim path: a decision is a proposal a later tick re-derives
 * from state, so the journal is observability and `dropped` counts evictions,
 * never work that was lost.
 *
 * The tests read the built controller exactly as a consumer does, so a bundle
 * that forgot to publish the module fails here instead of passing on sources.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, repoRoot } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('admission journal tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/**
 * One admission, complete enough for the journal, which keeps it by reference.
 * @param index - the decision's ordinal, used as its task id.
 */
function admissionFixture(index) {
  return Object.freeze({
    kind: 'worker',
    workspaceId: 'W-1',
    pool: 'workers',
    roleId: 'backend-developer',
    agentId: `Neo-${index}`,
    blueprintId: 'backend-developer-default',
    taskId: `T-${index}`,
    rank: Object.freeze({ priority: 0, agingMs: 0, agingBonus: 0, score: 0 }),
    budgetScopes: Object.freeze([]),
  })
}

/**
 * The event kick decision `index` was made under.
 * @param index - the decision's ordinal.
 */
function kickFixture(index) {
  return Object.freeze({ source: 'event', event: 'task.ready', workspaceId: 'W-1', taskId: `T-${index}` })
}

/**
 * The plan a decision belongs to.
 *
 * The journal is documented to read the plan's `kick` and nothing else; the proxy
 * turns any other read into a thrown error, so that claim is tested rather than
 * assumed.
 * @param kick - the kick the plan carries.
 */
function planFixture(kick) {
  return new Proxy(Object.freeze({ kick }), {
    get(target, property, receiver) {
      if (property !== 'kick') throw new Error(`the journal read plan.${String(property)}`)
      return Reflect.get(target, property, receiver)
    },
  })
}

test('the controller surface publishes the journal (§11 wiring)', () => {
  assert.equal(
    typeof controller.createAdmissionJournal,
    'function',
    'packages/controller/src/index.ts must re-export createAdmissionJournal',
  )
  assert.equal(controller.ADMISSION_JOURNAL_CAPACITY, 64, 'the default window is the §10.3 constant')
})

test('a new journal is empty and reports the window it will keep', () => {
  const journal = controller.createAdmissionJournal({ clock: new adapterTesting.FakeClock(1_000) })

  assert.deepEqual(journal.entries(), [])
  assert.deepEqual(journal.stats(), { admitted: 0, retained: 0, dropped: 0, capacity: 64 })
  assert.equal(Object.isFrozen(journal.entries()), true, 'the window is frozen even when empty')
  assert.equal(Object.isFrozen(journal.stats()), true, 'the counters are a frozen snapshot')
})

test('the sink is the port: two arguments, synchronous, and it returns nothing', () => {
  const journal = controller.createAdmissionJournal({ clock: new adapterTesting.FakeClock(0) })

  assert.equal(typeof journal.admit, 'object')
  assert.equal(typeof journal.admit.admit, 'function')
  assert.equal(journal.admit.admit.length, 2, 'admit(admission, plan), like SchedulerAdmitPort')

  const returned = journal.admit.admit(admissionFixture(1), planFixture(kickFixture(1)))
  assert.equal(returned, undefined, 'the port allows void, so the sink never returns a promise')
  assert.equal(returned instanceof Promise, false)
  assert.equal(journal.stats().admitted, 1, 'the decision is counted even though the sink returns nothing')
})

test('one decision is recorded whole: the reading, the kick, and the decision itself', async () => {
  const clock = new adapterTesting.FakeClock(1_000)
  const journal = controller.createAdmissionJournal({ clock })
  const admission = admissionFixture(1)

  journal.admit.admit(admission, planFixture(kickFixture(1)))
  const [entry] = journal.entries()

  assert.equal(entry.at, 1_000, 'the reading comes from the injected clock')
  assert.deepEqual(entry.kick, kickFixture(1), 'the kick is kept as the plan carried it')
  assert.equal(entry.admission, admission, 'the decision is kept by reference, not copied')
  assert.equal(Object.isFrozen(entry), true)

  await clock.advance(25)
  journal.admit.admit(admissionFixture(2), planFixture(kickFixture(2)))
  assert.deepEqual(journal.entries().map(record => record.at), [1_000, 1_025], 'time moves with the clock')
  assert.deepEqual(journal.stats(), { admitted: 2, retained: 2, dropped: 0, capacity: 64 })
})

test('200 decisions keep the last 64, in order, and count the other 136 as evicted', () => {
  const journal = controller.createAdmissionJournal({ clock: new adapterTesting.FakeClock(5_000), capacity: 64 })
  for (let index = 1; index <= 200; index += 1) {
    journal.admit.admit(admissionFixture(index), planFixture(kickFixture(index)))
  }

  assert.deepEqual(journal.stats(), { admitted: 200, retained: 64, dropped: 136, capacity: 64 })

  const entries = journal.entries()
  const tail = Array.from({ length: 64 }, (_, offset) => `T-${137 + offset}`)
  assert.equal(entries.length, 64)
  assert.deepEqual(entries.map(entry => entry.admission.taskId), tail, 'the tail survives, oldest first')
  assert.deepEqual(entries.map(entry => entry.kick.taskId), tail, 'each decision keeps the kick it was made under')
  assert.equal(Object.isFrozen(entries), true)
  assert.ok(entries.every(entry => Object.isFrozen(entry)), 'every retained entry is frozen')
  assert.equal(journal.stats().dropped, journal.stats().admitted - journal.stats().retained)
})

test('the window evicts exactly at its boundary: the 65th decision drops the first', () => {
  const journal = controller.createAdmissionJournal({ clock: new adapterTesting.FakeClock(0), capacity: 8 })
  for (let index = 1; index <= 9; index += 1) {
    journal.admit.admit(admissionFixture(index), planFixture(kickFixture(index)))
  }

  assert.deepEqual(journal.stats(), { admitted: 9, retained: 8, dropped: 1, capacity: 8 })
  assert.deepEqual(journal.entries().map(entry => entry.admission.taskId), [
    'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7', 'T-8', 'T-9',
  ])
})

test('a reader cannot mutate the window or a retained entry', () => {
  const journal = controller.createAdmissionJournal({ clock: new adapterTesting.FakeClock(7) })
  journal.admit.admit(admissionFixture(1), planFixture(kickFixture(1)))
  journal.admit.admit(admissionFixture(2), planFixture(kickFixture(2)))

  const entries = journal.entries()
  assert.throws(() => entries.push(entries[0]), TypeError, 'the array is frozen')
  assert.throws(() => { entries[0] = entries[1] }, TypeError, 'a slot cannot be rewritten')
  assert.throws(() => { entries[0].at = 0 }, TypeError, 'an entry cannot be rewritten')

  assert.deepEqual(journal.entries().map(entry => entry.admission.taskId), ['T-1', 'T-2'], 'the journal is unchanged')
})

test('the journal reads the plan\'s kick and nothing else of the plan', () => {
  const journal = controller.createAdmissionJournal({ clock: new adapterTesting.FakeClock(3) })

  // The proxy throws on any read other than `kick`, so reaching the assertion
  // below is the proof: the plan needs no other field, and none is touched.
  journal.admit.admit(admissionFixture(1), planFixture(kickFixture(1)))

  assert.deepEqual(journal.entries()[0].kick, kickFixture(1))
})

test('a capacity below one, or not a safe integer, is a programming error', () => {
  const clock = new adapterTesting.FakeClock(0)
  const refused = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]

  for (const capacity of refused) {
    assert.throws(
      () => controller.createAdmissionJournal({ clock, capacity }),
      error => error instanceof TypeError && /capacity/.test(error.message),
      `capacity ${String(capacity)} must be refused`,
    )
  }

  assert.equal(controller.createAdmissionJournal({ clock, capacity: 1 }).stats().capacity, 1, 'one is allowed')
})

test('a journal without a readable clock is refused before it records anything', () => {
  assert.throws(() => controller.createAdmissionJournal({}), TypeError, 'no clock at all')
  assert.throws(() => controller.createAdmissionJournal({ clock: {} }), TypeError, 'a clock that cannot read time')
  assert.throws(() => controller.createAdmissionJournal({ clock: null }), TypeError, 'a null clock')
})
