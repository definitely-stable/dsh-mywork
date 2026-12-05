/**
 * Row-level composition of the controller: the catalog is observed during
 * activation, and the §16.1 scheduler arming as the row's own mount shows it (W6).
 *
 * The controller row (`packages/controller/src/index.ts`) publishes exactly two
 * services — `myworkController` (`:435`) and `myworkAdapters` (`:487`). The
 * application object, its scheduler, and its arming snapshot never leave
 * `apply()`, so a row-level test cannot read `schedulerArming.snapshot()`. Two
 * fakes make the composition observable anyway:
 *
 * 1. **A fake `llm` registry.** `mountModelCatalog` registers it as the
 *    `model-catalog` adapter, and `catalog.refresh()` — which `arm()` runs before
 *    the first tick — calls `listProviders()`/`listModels()` on it. A call into
 *    the fake therefore proves the observation ran *while the adapter was
 *    registered*, i.e. before `await app.start()`. With the mount below
 *    `app.start()` the refresh would take the empty-registry branch
 *    (`catalog-observation.ts:76-80`), mark itself ready, and never call the
 *    provider — the counter stays 0 and the first test goes red.
 * 2. **An injected `FakeClock`.** Arming's only outward artefact is the timer the
 *    scheduler's safety loop schedules: one `clock.sleep(60_000)`.
 *
 * A trap this suite names instead of walking into: at activation the row also
 * runs a controller heartbeat on the *same* clock (`startControllerHeartbeat`,
 * `leaseMs / 3` = 5 s), so `FakeClock.pendingSleeps >= 1` is satisfied by a row
 * that never armed anything. Every arming assertion below is therefore made on
 * the recorded **delay** (`DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs`), and
 * two negative controls show the signal is conditional: the guard test (no agent
 * registry ⇒ no safety sleep at all) and the retirement test (a taskgraph that
 * never appears ⇒ the timer stops by itself).
 *
 * One consequence of driving a 60 s interval with a fake clock is stated here
 * rather than left as a surprise: the first advance jumps every timer by a
 * minute, which is far past the 15 s lease the heartbeat renews, so that loop
 * loses leadership and exits on its first beat. From the second advance on, the
 * safety timer is the only sleeper left, and `pendingOf(SAFETY_INTERVAL_MS)`
 * reads it unambiguously. The arming itself never depends on the lease: the row
 * keeps ticking (observed below), it just stops claiming leadership.
 *
 * Behaviour is exercised through a real Cordis `Context` with
 * `ctx.plugin(controller, { diagnostics: false })` — the precedent is
 * `tests/routing.test.mjs:409`. `DSH_HOME` is pinned under `<repo>/.tmp/` before
 * the bundle is imported and `assertScratchHome()` proves it positively, so the
 * live profile is never addressed, not even to compare against it.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { adapterSdk, adapterTesting, contracts, repoRoot } from './lib/fixtures.mjs'
import { assertScratchHome, scratchDshHome, scratchRoot } from './lib/tmp-home.mjs'

// Before the controller bundle is imported: mounting it opens the SQLite state
// under `DSH_HOME`, and a suite that did not pin it would write into the real
// profile (see `tests/lib/tmp-home.mjs`).
scratchDshHome('scheduler-arming-catalog')
assertScratchHome()

// The controller is the published bundle, loaded the way a consumer loads it.
const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
const controller = await import(pathToFileURL(controllerEntry).href)

const { Context } = await import('@deepseek-ai/cordis')

/**
 * The safety interval the row's scheduler uses: it composes `createScheduler`
 * without a policy (`app.ts:978`), so the contract default applies.
 */
const SAFETY_INTERVAL_MS = contracts.DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs
assert.ok(
  Number.isSafeInteger(SAFETY_INTERVAL_MS) && SAFETY_INTERVAL_MS > 0,
  'the scheduler policy must name a positive safety interval; the arming assertions read it',
)

/**
 * Consecutive failed ticks after which the runtime retires its own timer.
 *
 * The row composes `createScheduler` through the controller bundle, and that
 * bundle inlines the scheduler package, so the effective default lives in
 * `packages/controller/lib/index.js` — the same constant in
 * `packages/scheduler/lib/index.js` is not the one this row runs. A mutation
 * aimed at the control below must therefore target the controller bundle: the
 * same edit in the scheduler bundle leaves every assertion here green
 * (measured during the delta review, finding ДF2).
 */
const FAILURE_LIMIT = 5

/** How long one safety tick is given to settle before it is called retired. */
const SETTLE_BUDGET_MS = 250

/**
 * {@link adapterTesting.FakeClock} plus the two things this suite has to read
 * back: which delays were requested, and which of them are still pending.
 *
 * `pendingSleeps` alone cannot identify the scheduler — the controller heartbeat
 * sleeps on the same clock — so the recorded delay is the observable: the
 * scheduler is the only part of the row that ever asks for
 * {@link SAFETY_INTERVAL_MS} milliseconds.
 */
class RecordingClock extends adapterTesting.FakeClock {
  #sleeps = []

  /**
   * Record the delay, then delegate; the entry is marked when the sleep settles.
   * @param ms - delay in milliseconds.
   * @param signal - optional cancellation.
   */
  sleep(ms, signal) {
    const entry = { ms, settled: false }
    this.#sleeps.push(entry)
    return super.sleep(ms, signal).then(
      () => {
        entry.settled = true
      },
      error => {
        entry.settled = true
        throw error
      },
    )
  }

  /** Every delay requested so far, in request order. */
  sleeps() {
    return [...this.#sleeps]
  }

  /** Every request for exactly `ms` milliseconds. */
  sleepsOf(ms) {
    return this.#sleeps.filter(entry => entry.ms === ms)
  }

  /** Requests for exactly `ms` that no `advance()` and no abort has settled yet. */
  pendingOf(ms) {
    return this.sleepsOf(ms).filter(entry => !entry.settled).length
  }
}

/**
 * Mount one controller row on a real Cordis context with fake platform services.
 *
 * `withAgents: false` models a profile whose deployment cannot answer the
 * liveness question: no `agents` service means `resolveDshAgentLiveness` returns
 * `undefined` (`dsh-session.ts:835`), the `instances` source is left uncomposed,
 * and `missingSources()` keeps naming it — which is exactly the condition
 * `arm()` refuses to arm on.
 * @param options - which fake platform services to provide.
 * @returns the context, the fiber, the clock, the fake's call counters, and the adapter registry.
 */
function fakeLlm(calls) {
  return {
    listProviders: () => {
      calls.providers += 1
      return [{ id: 'opencode-go', name: 'OpenCode Go' }]
    },
    listModels: async provider => {
      calls.models += 1
      return [{ provider, id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }]
    },
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
  }
}

async function mountRow({ withAgents = true, withLlm = true } = {}) {
  const clock = new RecordingClock(1_000)
  const calls = { providers: 0, models: 0 }
  const ctx = new Context()
  await ctx.plugin({
    name: 'scheduler-arming-catalog:fixtures',
    apply(context) {
      context.provide(contracts.MYWORK_CLOCK_SERVICE, clock)
      // The shape `mountModelCatalog` binds: DSH's `llm` service.
      if (withLlm) context.provide('llm', fakeLlm(calls))
      // DSH's agent registry. It is what composes the `instances` source; the
      // fake answers "nothing is live" without pretending the registry cannot
      // enumerate (an empty `list()` is an answer, `undefined` would be
      // "unknown", and the two are different facts in this projection).
      if (withAgents) context.provide('agents', { get: () => undefined, list: () => [] })
    },
  })
  const fiber = ctx.plugin(controller, { diagnostics: false })
  await fiber.await()
  return {
    ctx,
    fiber,
    clock,
    calls,
    disposed: false,
    adapters: ctx.get(contracts.MYWORK_ADAPTERS_SERVICE),
  }
}

/** Dispose one row exactly once, whether the test passed or failed. */
async function disposeOnce(row) {
  if (row.disposed) return
  row.disposed = true
  await row.fiber.dispose()
}

/**
 * Advance one safety interval and report where the row's safety loop settled.
 *
 * The loop sleeps *before* it ticks, so "a new sleep appeared" is the row
 * saying "one tick finished, and the timer still stands". A loop that reached
 * its consecutive-failure limit schedules nothing and retires itself instead.
 * @param clock - the row's injected clock.
 * @returns `scheduled`, or `retired` when no new safety sleep appeared in budget.
 */
async function advanceSafetyInterval(clock) {
  const before = clock.sleepsOf(SAFETY_INTERVAL_MS).length
  await clock.advance(SAFETY_INTERVAL_MS)
  const rounds = Math.ceil(SETTLE_BUDGET_MS / 5)
  for (let index = 0; index < rounds; index += 1) {
    if (clock.sleepsOf(SAFETY_INTERVAL_MS).length > before) return 'scheduled'
    await delay(5)
  }
  return clock.pendingOf(SAFETY_INTERVAL_MS) === 0 ? 'retired' : 'stuck'
}

test('the row observes the registered model catalog while it is still activating (§8 move)', async () => {
  const home = assertScratchHome()
  assert.equal(
    resolve(home).startsWith(resolve(scratchRoot)),
    true,
    'mounting a row opens real state, so the home must be inside <repo>/.tmp',
  )

  const row = await mountRow()
  try {
    assert.deepEqual(
      row.adapters.list('model-catalog').map(manifest => manifest.adapterId),
      ['dsh-llm'],
      'the DSH registry must be registered as the model-catalog port',
    )
    // This is the assertion the regression breaks. With `mountModelCatalog`
    // below `await app.start()`, `catalog.refresh()` finds an empty registry,
    // takes the "known empty observation" branch, and never touches the fake:
    // `providers` stays 0 while the adapter is registered a moment later, so
    // every other assertion in this test still passes.
    assert.ok(
      row.calls.providers >= 1,
      'catalog.refresh() must read the providers of the registered adapter before the row finishes activating',
    )
    assert.ok(
      row.calls.models >= 1,
      'the refresh must await the models of every provider listProviders() answered with',
    )
    assert.equal(
      row.calls.models,
      row.calls.providers,
      'one listModels() per provider read: the refresh awaited the provider read before the row finished mounting',
    )
  } finally {
    await disposeOnce(row)
  }
})

test('a complete observation arms the safety timer, and disposing the row leaves no sleep behind', async () => {
  const row = await mountRow()
  try {
    // The weak form the design note asks for; it is kept only next to the
    // precise one, because the heartbeat alone would satisfy it (see the guard
    // test below, where an unarmed row still has a pending sleep).
    assert.ok(row.clock.pendingSleeps >= 1, 'an armed row has at least one pending sleep')
    // The fixture mounts without a taskgraph adapter, so this row's startup tick
    // fails with ADAPTER_UNAVAILABLE and the timer is armed anyway: the decision
    // is about the completeness of the *observation*, never about a backend row
    // that is allowed to mount later (§4.4-У1).
    assert.equal(
      row.clock.sleepsOf(SAFETY_INTERVAL_MS).length,
      1,
      'activation schedules exactly one safety interval: the timer armed by arm()',
    )
    assert.equal(
      row.clock.pendingOf(SAFETY_INTERVAL_MS),
      1,
      'and it is still pending, so the timer is armed rather than spent',
    )
    assert.ok(
      row.clock.sleeps().some(entry => entry.ms !== SAFETY_INTERVAL_MS),
      'the same clock carries another sleeper (the controller heartbeat), which is why pendingSleeps alone proves nothing',
    )
  } finally {
    await disposeOnce(row)
  }
  assert.equal(row.clock.pendingSleeps, 0, 'disposing the row must cancel every sleep it scheduled (§12 criterion 6)')
  assert.equal(row.clock.pendingOf(SAFETY_INTERVAL_MS), 0, 'no safety sleep outlives the row')
})

test('U1: a failed startup tick keeps the timer, and the row recovers once the taskgraph adapter appears', async () => {
  const row = await mountRow()
  try {
    assert.deepEqual(row.adapters.list('taskgraph'), [], 'the fixture mounts without a task graph on purpose')
    // §4.4-У1: the startup tick fails with ADAPTER_UNAVAILABLE here, and it must
    // be the first of a series rather than a refusal to arm — the adapter may
    // mount later, and a deployment that refused forever would never recover.
    assert.equal(
      row.clock.pendingOf(SAFETY_INTERVAL_MS),
      1,
      'a failed startup tick must not disarm the row: the safety timer keeps standing',
    )

    let readyReads = 0
    row.adapters.register({
      kind: 'taskgraph',
      id: 'w6-fake-taskgraph',
      contractVersion: adapterSdk.portContractVersion('taskgraph'),
      capabilities: {},
      create: () => ({
        // An empty ready list is a complete answer: `readReadyTasks` then asks
        // `get()` for nothing, and the tick decides over an empty workload.
        ready: async () => {
          readyReads += 1
          return []
        },
        get: async () => {
          throw new Error('the fixture has no ready task, so get() must never be called')
        },
      }),
    })

    // Five intervals. A series that kept failing would reach the runtime's own
    // limit and retire its timer after the fourth (see the control test below),
    // so surviving five ticks is what "the deployment recovered" means here.
    for (let round = 1; round <= FAILURE_LIMIT; round += 1) {
      const outcome = await advanceSafetyInterval(row.clock)
      assert.equal(
        outcome,
        'scheduled',
        `the safety loop must survive tick ${round}: the row is recoverable, not permanently disarmed`,
      )
    }

    assert.equal(readyReads, FAILURE_LIMIT, 'every safety tick resolved the task graph through the registry')
    assert.equal(
      row.clock.sleepsOf(SAFETY_INTERVAL_MS).length,
      FAILURE_LIMIT + 1,
      'one safety sleep at activation plus one per completed tick',
    )
    assert.equal(
      row.clock.pendingOf(SAFETY_INTERVAL_MS),
      1,
      'the timer still stands after five ticks: the deployment recovered instead of being retired',
    )
    assert.ok(row.clock.pendingSleeps >= 1, 'and the row is still alive on its clock')
    assert.notEqual(row.ctx.get(contracts.MYWORK_CONTROLLER_SERVICE), undefined, 'the row is still mounted')
  } finally {
    await disposeOnce(row)
  }
})

test('the guard: without the DSH agent registry the row schedules no safety sleep at all', async () => {
  const row = await mountRow({ withAgents: false })
  try {
    // §4.4/§12 criterion 2: an incomplete observation is not armed. A timer that
    // could only fail would be a background error loop, so there is none.
    assert.equal(
      row.clock.sleepsOf(SAFETY_INTERVAL_MS).length,
      0,
      'an observation missing the `instances` source must not schedule a safety interval',
    )
    assert.equal(row.clock.pendingOf(SAFETY_INTERVAL_MS), 0)
    // The reason the assertion above has to name the delay: this row is NOT
    // armed, yet it still has a pending sleep.
    assert.ok(
      row.clock.pendingSleeps >= 1,
      'the heartbeat still sleeps on this clock, so pendingSleeps >= 1 cannot be the arming signal',
    )
  } finally {
    await disposeOnce(row)
  }
})

test('control for the recovery test: a taskgraph that never appears retires the timer by itself', async () => {
  const row = await mountRow()
  try {
    assert.equal(
      row.clock.pendingOf(SAFETY_INTERVAL_MS),
      1,
      'this control starts from exactly the state the recovery test starts from',
    )

    const outcomes = []
    for (let round = 1; round <= FAILURE_LIMIT + 1; round += 1) {
      const outcome = await advanceSafetyInterval(row.clock)
      outcomes.push(outcome)
      if (outcome !== 'scheduled') break
    }

    assert.equal(
      outcomes[0],
      'scheduled',
      'one failed tick is not enough to disarm — the У1 rule the recovery test relies on',
    )
    const retiredAt = outcomes.indexOf('retired')
    assert.ok(retiredAt >= 1, 'a series of failing ticks must end in a timer that retires itself')
    const sleepsWhenRetired = row.clock.sleepsOf(SAFETY_INTERVAL_MS).length
    // An equality, not a ceiling: the ceiling held for a limit of two as well, so
    // it could not tell the deployment's limit from a much stricter one. The
    // retired series scheduled one bounded sleep per tolerated failure — the
    // startup tick is the first of them — so the number moves with the limit and
    // a changed `failureLimit` turns this control red.
    assert.equal(
      sleepsWhenRetired,
      FAILURE_LIMIT - 1,
      'the retired series scheduled one bounded sleep per tolerated failure, never an endless loop',
    )
    assert.ok(
      retiredAt + 2 === FAILURE_LIMIT,
      'the startup tick is the first failure of the series (У1), so retirement lands on round FAILURE_LIMIT - 2',
    )
    assert.equal(row.clock.pendingOf(SAFETY_INTERVAL_MS), 0, 'no safety sleep stands once the limit was reached')

    // And it stays retired: nothing in this row re-arms a timer on its own.
    const trailing = await advanceSafetyInterval(row.clock)
    assert.equal(trailing, 'retired', 'a retired timer must not come back by itself')
    assert.equal(
      row.clock.sleepsOf(SAFETY_INTERVAL_MS).length,
      sleepsWhenRetired,
      'and it must never schedule again',
    )
    // Which is what makes the recovery test's closing assertion mean something:
    // the row is perfectly capable of ending with no standing safety sleep, so
    // "a safety sleep is still pending after five ticks" there is a statement
    // about the recovered graph, not about a clock that always has a sleeper.
  } finally {
    await disposeOnce(row)
  }
})

test('when llm mounts after the controller activates, the catalog adapter registers and refreshes', async () => {
  assertScratchHome()
  const row = await mountRow({ withLlm: false })
  try {
    assert.deepEqual(row.adapters.list('model-catalog'), [])
    const llmFiber = row.ctx.plugin({
      name: 'scheduler-arming-catalog:late-llm',
      apply(context) {
        context.provide('llm', fakeLlm(row.calls))
      },
    })
    await llmFiber.await()
    // Refresh runs asynchronously once inject fires and populates app.catalog.
    const doctorEntry = () => row.ctx.get('myworkController').doctor().find(item => item.check === 'model.catalog')
    for (let i = 0; i < 40 && doctorEntry()?.severity !== 'ok'; i += 1) await delay(5)
    assert.deepEqual(row.adapters.list('model-catalog').map(manifest => manifest.adapterId), ['dsh-llm'])
    assert.ok(row.calls.providers >= 1)
    assert.ok(row.calls.models >= 1)
    const entry = doctorEntry()
    assert.equal(entry?.severity, 'ok')
    assert.match(String(entry?.detail), /providers=1; models=1; outages=0/)
    await llmFiber.dispose()
  } finally {
    await disposeOnce(row)
  }
})

test('structural regression check, no behaviour exercised: index.ts mounts the catalog before starting the app', () => {
  // A structural check, named as one: it exercises no behaviour and reads the
  // row's source. The *consequence* of the order it guards is caught
  // behaviourally by the first test of this suite (an activation-time refresh
  // that never reaches the registry); what only the source can say is that the
  // order itself is the one §8 asks for, on the exact line, rather than through a
  // downstream effect a later slice could mask (a second refresh, say). The cost
  // is fidelity: it judges the text of this file, so it would also pass for a row
  // built from a different composition that keeps these two statements here.
  const source = readFileSync(join(repoRoot, 'packages', 'controller', 'src', 'index.ts'), 'utf8')
  const mountAt = source.indexOf('mountModelCatalog(ctx, adapters)')
  const startAt = source.indexOf('await app.start()')

  assert.ok(mountAt >= 0, 'the row source must call mountModelCatalog(ctx, adapters); the assertion is vacuous without it')
  assert.ok(startAt >= 0, 'the row source must call await app.start(); the assertion is vacuous without it')
  assert.ok(
    mountAt < startAt,
    'mountModelCatalog(ctx, adapters) must run before await app.start(): §16.1 observes the catalog before arming, '
    + 'and a refresh over an empty registry marks the observation ready and empty (catalog-observation.ts:76-80)',
  )
  assert.equal(
    source.split('mountModelCatalog(ctx, adapters)').length - 1,
    1,
    'exactly one call site, so the comparison has a single meaning',
  )
  assert.equal(
    source.split('await app.start()').length - 1,
    1,
    'exactly one awaited start, so the comparison has a single meaning',
  )
})
