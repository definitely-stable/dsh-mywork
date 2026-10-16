/**
 * The lifecycle race of `start()` and `stop()` (R-59; step 6, owner decision 0.4).
 *
 * The defect the registry records is exact: `started = false` was set **before**
 * `await shutdownOnce()`, so a lifecycle call that arrives while another is still
 * running composes or unwinds against a composition the other one is still
 * building — and `clearComposition()` then zeroes the newer state.
 *
 * The observable is durable, not a log line: a controller that lost its lease has
 * no live row in `registry.sqlite`, and a controller whose database handle is
 * still open leaves a state directory that cannot be removed on Windows. Both are
 * read from **outside** the application (`MYWORK_DATABASE_MIGRATIONS` on the same
 * file, and `rmSync`), so a bug that leaves the in-process getters consistent
 * still shows up here. `probe-a5.mjs` of the design falsification reproduced
 * exactly this leak against the pre-fix build; this suite is that probe, turned
 * into an assertion.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { adapterTesting, lease, storage } from './lib/fixtures.mjs'

/** Repository root, derived from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The built controller, exactly as a consumer receives it. */
const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

/** Homes this suite created, removed once it is done. */
const homes = []

after(() => {
  for (const dir of homes) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      process.stderr.write(`start-race: could not remove ${dir}: ${error.message}\n`)
    }
  }
})

/** A fresh `$DSH_HOME`, so no test can reach the live profile. */
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-start-race-'))
  homes.push(dir)
  return dir
}

/** Let every queued microtask run, so an interleaving has room to develop. */
async function drain(rounds = 64) {
  for (let round = 0; round < rounds; round += 1) await Promise.resolve()
}

/**
 * The live lease of the scope, read through a second connection to the same file.
 *
 * A handle of its own, because the question is what the *durable* state says —
 * asking the application that may be the one holding it would be circular.
 */
async function liveLease(home) {
  const probe = await storage.openStore({
    path: join(home, 'dsh-mywork', 'state', 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  try {
    return lease.createLeaseStore(probe).read('local')
  } finally {
    probe.close()
  }
}

test('a stop issued during a start releases everything: no live lease, no open handle', async () => {
  const home = tempHome()
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: new adapterTesting.FakeClock(1_000),
    instanceId: 'start-race',
  })

  // The interleaving R-59 names: the start runs to its first await, then the stop
  // arrives — without the lifecycle chain, the stop unwinds an empty composition
  // and the start then composes everything *after* the unwind cleared it.
  const starting = app.start()
  const stopping = app.stop()
  await drain()
  const settled = await Promise.allSettled([starting, stopping])
  assert.equal(settled.length, 2)

  // The assertion with teeth: with the lifecycle chain the stop is ordered *after*
  // the start, so the composition is already down here. A stop that ran
  // concurrently would unwind an empty composition while the start went on
  // composing, and the store would still be open — which is the `prefix-stop`
  // mutant the step's review used to prove this suite can fail.
  assert.equal(app.store, undefined, 'the stop waited for the start, so nothing is composed')
  assert.equal(app.lease, undefined, 'and no lease is held')
  assert.equal(app.admitting, false, 'and a stopped controller admits nothing')

  // F12 of the step's review: the flag and the composition have to agree, so this
  // start — issued with **no** preparatory stop — must really compose. A start
  // that answered from a stale flag would resolve successfully over an empty
  // composition and leave `store` undefined.
  await app.start()
  assert.notEqual(app.store, undefined, 'the start issued after the race composed a controller')
  assert.notEqual(app.lease, undefined, 'and took a lease')
  assert.equal(app.admitting, true)
  assert.deepEqual(
    app.services.map(service => service.name),
    ['evidence', 'lease', 'planner', 'execution', 'scheduler'],
    'exactly one set of subsystems is up',
  )

  // What an operator does next, and the durable half of the same claim: after it,
  // the lease must be expired in the file and the state directory removable.
  await app.stop()
  assert.equal(app.store, undefined, 'no store survives the stop')
  assert.equal(app.registry, undefined, 'no registry handle survives the stop')
  assert.equal(app.lease, undefined, 'no lease survives the stop')
  assert.equal(app.admitting, false, 'a stopped controller admits nothing')
  assert.equal((await liveLease(home)).leaseUntil, 0, 'the durable lease row was released')

  assert.doesNotThrow(() => {
    rmSync(join(home, 'dsh-mywork', 'state'), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  }, 'the state directory is removable: no SQLite handle was left open')
})

test('a second start issued while a start is failing is told the truth, not "started"', async () => {
  const scratch = tempHome()
  const home = join(scratch, 'home')
  // A file where the home directory must be: `mkdirSync` fails, which is the
  // deterministic failure path a start has — no timing and no injected fault.
  writeFileSync(home, 'not a directory')
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: new adapterTesting.FakeClock(1_000),
    instanceId: 'start-failure',
  })

  const first = app.start()
  const second = app.start()
  const settled = await Promise.allSettled([first, second])

  assert.equal(settled[0].status, 'rejected', 'the first start fails: its home is a file')
  assert.equal(
    settled[1].status,
    'rejected',
    'the caller that arrived during the failing start is refused, not told the controller is up',
  )
  assert.equal(app.store, undefined)
  assert.equal(app.admitting, false)

  // And the failure is not fatal: once the obstruction is gone, a start works.
  rmSync(home, { force: true })
  await app.start()
  assert.notEqual(app.store, undefined, 'the retry composed a store')
  assert.equal(app.admitting, true)
  await app.stop()
})

test('two full cycles over one home compose fresh state each time', async () => {  const home = tempHome()
  const app = controller.createMyWorkApplication({
    dshHome: home,
    clock: new adapterTesting.FakeClock(1_000),
    instanceId: 'start-cycle',
  })

  await app.start()
  assert.notEqual(app.lease, undefined)
  assert.notEqual(await liveLease(home), undefined, 'the first leadership holds a durable lease')
  await app.stop()
  assert.equal(app.lease, undefined, 'the first leadership released its lease')
  assert.equal((await liveLease(home)).leaseUntil, 0)

  // A second full cycle over the same home: a start that inherited anything from
  // the first composition would refuse here (a live lease) or read a closed store.
  await app.start()
  assert.notEqual(app.store, undefined, 'the second start composed a fresh store')
  assert.notEqual(app.lease, undefined, 'and took a fresh lease')
  assert.equal(app.admitting, true)
  await app.stop()
  assert.equal(app.store, undefined)
  assert.equal(app.admitting, false)
})
