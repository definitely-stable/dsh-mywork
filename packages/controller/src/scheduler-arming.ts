/**
 * §16.1 arming of the scheduler, and the §16.2 safety reconcile that owns it.
 *
 * The scheduler runtime is deliberately blind: it starts a timer and ticks, and
 * it has no opinion about whether this deployment can produce a truthful
 * observation at all. This module is that opinion. It is the one place where
 * "should the timer run here?" is answered, and it answers with a guard rather
 * than with a guess:
 *
 * - **The guard is `missingSources()`.** A deployment whose `instances` source is
 *   not composed (no platform liveness registry) has no truthful state to read,
 *   and `read()` refuses on *every* tick. Arming there would buy a background
 *   loop made only of failures — the exact defect this step removes. So an
 *   incomplete observation is not armed at all: nothing is started, no timer is
 *   scheduled, and the reason is recorded.
 * - **The second guard is `missingSeams()`.** A deployment that runs attempts
 *   (it composed the paid runtime) but lacks another seam a launch needs would
 *   turn every admitted decision into a claim and an attempt that nothing runs,
 *   held until the §50 stall detector escalates it. A timer there produces
 *   stranded work rather than failures, so it is not armed either, and the
 *   missing seams are named.
 * - **The startup tick is a probe, not a condition.** `taskgraph` resolves
 *   lazily and may mount after this root, so a failing startup tick must not
 *   refuse the arming forever. It is counted as the first of a consecutive
 *   series, and the runtime's own failure limit — `start()`'s counterpart, not
 *   this module's — retires the loop if the cause is permanent.
 * - **`arm()` never throws.** Arming runs inside a mount path; a refusal that
 *   escaped as an exception would take the whole controller row down with it. So
 *   every refusal is *recorded* (`reason`, `detail`, `lastRefreshError`) and the
 *   snapshot is returned.
 *
 * The other half of the module is the §16.2 safety reconcile port. It runs
 * before the state read of a safety tick, closes the bindings the platform no
 * longer lists, and turns each way that can fail into a counter instead of an
 * exception: a missing store or port is `skipped`, an unenumerable registry is
 * `unknownLiveness` (never "nobody is live"), and a refusing store is
 * `failures`. "Unknown" and "zero" stay different facts here, exactly as they do
 * in the projection.
 *
 * Diagnostics (opt-in) write one line per **transition** — armed, not armed,
 * disarmed — never one per tick: a timer that ticks every interval must not
 * become a log flood.
 * @module
 */

import type { ClockPort, OperationMeta, SessionId } from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'
import type { Scheduler, SchedulerSafetyPort, SchedulerSnapshot } from '@dsh-mywork/scheduler'

import type { AgentLivenessPort } from './agent-liveness.ts'
import type { CatalogObservation } from './catalog-observation.ts'
import type { InstanceBindingStore } from './instance-binding.ts'
import type { SchedulerStateProjection, SchedulerStateSourceName } from './scheduler-state.ts'

/** Why a snapshot reports the arming as not armed. */
export type SchedulerDisarmReason = 'incomplete-observation' | 'missing-seams' | 'stopped'

/** What the §16.2 safety reconcile has done so far (§38 observability). */
export interface SchedulerSafetySnapshot {
  /** Times the port was asked to reconcile. */
  readonly passes: number
  /** Bindings a reconcile actually closed, summed over every pass. */
  readonly closed: number
  /** Passes skipped because the registry cannot enumerate (`liveSessions() === undefined`). */
  readonly unknownLiveness: number
  /** Passes skipped because the store or the liveness port is not composed. */
  readonly skipped: number
  /** Passes that failed: a refused reconcile, or a store/port that threw. */
  readonly failures: number
  /** Message of the last failure; sticky, so a later success does not hide it. */
  readonly lastError?: string
}

/** The arming as the composition root observes it. */
export interface SchedulerArmingSnapshot {
  /** The arming committed to the timer *and* the runtime reports it as running. */
  readonly armed: boolean
  /** Why it is not armed; absent while it is. */
  readonly reason?: SchedulerDisarmReason
  /** Why exactly this way, human-readable. */
  readonly detail?: string
  /** Required observation sources not composed right now, from the projection. */
  readonly missingSources: readonly SchedulerStateSourceName[]
  /** Launch seams the deployment runs attempts without, in the order the launch reads them. */
  readonly missingSeams: readonly string[]
  /** Message of a refused `catalog.refresh()`; the arming continues regardless. */
  readonly lastRefreshError?: string
  /** The runtime's own snapshot, mirrored without recomputation. */
  readonly runtime: SchedulerSnapshot
  /** §16.2 counters of the safety reconcile. */
  readonly safety: SchedulerSafetySnapshot
}

/** What {@link createSchedulerArming} needs. */
export interface SchedulerArmingDeps {
  /** The runtime whose timer is armed. */
  readonly scheduler: Scheduler
  /** Completeness diagnostic of the observation the ticks read. */
  readonly state: SchedulerStateProjection
  /** Observation boundary refreshed before the first tick (§16.1). */
  readonly catalog: CatalogObservation
  /**
   * The durable bindings, resolved per pass.
   *
   * Lazy because the store exists only while this controller leads: a resolver
   * that answers `undefined` is a deployment without the store, not an empty one.
   */
  readonly bindings: () => InstanceBindingStore | undefined
  /** The platform's live agents, resolved per pass; absent means "cannot say". */
  readonly liveness: () => AgentLivenessPort | undefined
  /**
   * The seams an attempt launch needs and this deployment did not compose,
   * asked on every `arm()`.
   *
   * Empty means either a complete launch or a deployment that runs no attempts
   * at all (no runtime): both admit honestly. Absent reads as empty.
   */
  readonly missingSeams?: () => readonly string[]
  /** Time source: the only clock this module reads. */
  readonly clock: ClockPort
  /** Write one lifecycle line per state transition to stderr. Default false. */
  readonly diagnostics?: boolean
}

/** The arming of one controller epoch. */
export interface SchedulerArming {
  /** §16.2 compensation the scheduler calls before reading state on a safety tick. */
  readonly safety: SchedulerSafetyPort
  /**
   * Observe the catalog and arm the timer, or refuse without arming.
   *
   * Never rejects: every refusal is recorded in the returned snapshot.
   */
  arm(): Promise<SchedulerArmingSnapshot>
  /** Disarm the timer and record why. Idempotent, and never rejects. */
  disarm(reason: SchedulerDisarmReason, detail?: string): Promise<void>
  /** Read what the arming has done so far. */
  snapshot(): SchedulerArmingSnapshot
}

/**
 * Operation identity of one safety reconcile.
 *
 * Stable rather than growing, by the precedent of the tick's own meta
 * (`core/src/scheduler.ts`): a reconcile is idempotent, and the identity exists
 * only to satisfy the write gate it passes, never to key a row.
 */
const SAFETY_RECONCILE_META: OperationMeta = defineOperationMeta({
  operationId: 'scheduler-safety-reconcile',
  correlationId: 'scheduler',
})

/** The transition a diagnostic line reports; only a change is written. */
type ArmingNotice = 'armed' | 'not-armed' | 'disarmed'

/**
 * Build the controller-owned arming of one scheduler runtime.
 * @param deps - the runtime, the observation boundary, the safety sources, and the clock.
 * @throws {TypeError} when a dependency is malformed; the arming itself never throws.
 */
export function createSchedulerArming(deps: SchedulerArmingDeps): SchedulerArming {
  if (deps === null || typeof deps !== 'object') {
    throw new TypeError('dsh-mywork: scheduler arming needs its dependencies')
  }
  const { scheduler, state, catalog, bindings, liveness, clock } = deps
  if (
    typeof scheduler?.start !== 'function'
    || typeof scheduler?.stop !== 'function'
    || typeof scheduler?.snapshot !== 'function'
  ) {
    throw new TypeError('dsh-mywork: scheduler arming needs a scheduler with start(), stop(), and snapshot()')
  }
  if (typeof state?.missingSources !== 'function') {
    throw new TypeError('dsh-mywork: scheduler arming needs a state projection with missingSources()')
  }
  if (typeof catalog?.refresh !== 'function') {
    throw new TypeError('dsh-mywork: scheduler arming needs a catalog observation with refresh()')
  }
  if (typeof bindings !== 'function' || typeof liveness !== 'function') {
    throw new TypeError('dsh-mywork: scheduler arming needs lazy bindings and liveness resolvers')
  }
  if (typeof clock?.now !== 'function') {
    throw new TypeError('dsh-mywork: scheduler arming needs a clock with now()')
  }
  if (deps.missingSeams !== undefined && typeof deps.missingSeams !== 'function') {
    throw new TypeError('dsh-mywork: scheduler arming needs missingSeams as a resolver')
  }
  const seams = deps.missingSeams ?? ((): readonly string[] => [])
  const diagnostics = deps.diagnostics === true

  /** Own flag: `arm()` committed to the timer (a refused startup tick included). */
  let committed = false
  let reason: SchedulerDisarmReason | undefined
  let detail: string | undefined
  let lastRefreshError: string | undefined
  /** The last list the seam resolver answered, for a snapshot taken while it throws. */
  let lastSeams: readonly string[] = Object.freeze([])

  /** The last notice written to stderr, so a repeated state writes nothing. */
  let notice: ArmingNotice | undefined

  const safety = {
    passes: 0,
    closed: 0,
    unknownLiveness: 0,
    skipped: 0,
    failures: 0,
    lastError: undefined as string | undefined,
  }

  /** Write one diagnostic line, but only when the transition is a new one. */
  function note(transition: ArmingNotice, line: string): void {
    if (!diagnostics || notice === transition) return
    notice = transition
    process.stderr.write(`dsh-mywork: ${line}\n`)
  }

  /**
   * Read the seam resolver. A resolver that throws is not "nothing is missing":
   * it is read as one unreadable seam, so the guard refuses instead of arming.
   */
  function readSeams(): readonly string[] {
    try {
      lastSeams = Object.freeze([...seams()])
    } catch (error) {
      lastSeams = Object.freeze([`(the launch seams could not be read: ${messageOf(error)})`])
    }
    return lastSeams
  }

  /** Read the runtime once and report the arming as both halves state it. */
  function snapshot(): SchedulerArmingSnapshot {
    const runtime = scheduler.snapshot()
    return Object.freeze({
      armed: committed && runtime.running,
      ...(reason === undefined ? {} : { reason }),
      ...(detail === undefined ? {} : { detail }),
      missingSources: state.missingSources(),
      missingSeams: readSeams(),
      ...(lastRefreshError === undefined ? {} : { lastRefreshError }),
      runtime,
      safety: Object.freeze({
        passes: safety.passes,
        closed: safety.closed,
        unknownLiveness: safety.unknownLiveness,
        skipped: safety.skipped,
        failures: safety.failures,
        ...(safety.lastError === undefined ? {} : { lastError: safety.lastError }),
      }),
    })
  }

  /** {@inheritDoc SchedulerArming.arm} */
  async function arm(): Promise<SchedulerArmingSnapshot> {
    // Step 1: an arming that already committed is not re-observed and not
    // restarted; the caller gets the current reading. The launch seams are the
    // exception: a launch that lost a seam since the commit would claim work it
    // cannot start, so the arming is withdrawn rather than kept.
    if (committed) {
      const lost = readSeams()
      if (lost.length === 0) return snapshot()
      await disarm('missing-seams', seamsDetail(lost))
      return snapshot()
    }

    try {
      // Step 2: the guard. An observation that cannot be read truthfully is not
      // armed at all — a timer there could only fail, one interval at a time.
      const missing = state.missingSources()
      if (missing.length > 0) {
        committed = false
        reason = 'incomplete-observation'
        // A guard that never armed observed no catalog either: a refusal recorded
        // by an earlier attempt must not outlive the attempt that produced it.
        lastRefreshError = undefined
        detail = `dsh-mywork: scheduler is not armed: the runtime observation is incomplete (missing sources: ${missing.join(', ')})`
        note('not-armed', `scheduler not armed (incomplete-observation): missing sources: ${missing.join(', ')}`)
        return snapshot()
      }

      // Step 2b: a deployment that runs attempts with a partial launch would
      // claim work it cannot start. Refused the same way, before the catalog.
      const unbuilt = readSeams()
      if (unbuilt.length > 0) {
        committed = false
        reason = 'missing-seams'
        lastRefreshError = undefined
        detail = seamsDetail(unbuilt)
        note('not-armed', `scheduler not armed (missing-seams): ${unbuilt.join(', ')}`)
        return snapshot()
      }

      // Step 3: §16.1 observes the catalog before the first tick. A refusal is
      // recorded and the arming continues: an unobserved catalog is a partial
      // observation the tick's own decision handles, not a reason to lose the
      // whole scheduler (У1).
      try {
        await catalog.refresh()
        lastRefreshError = undefined
      } catch (error) {
        lastRefreshError = messageOf(error)
      }

      // Step 4: commit, then start. A refused startup tick does not disarm: the
      // tick is the series' first failure, and the runtime retires its own timer
      // at the consecutive-failure limit if the cause is permanent (У1).
      committed = true
      reason = undefined
      // The refresh refusal is stated in `lastRefreshError` *and* in the detail:
      // an armed deployment whose catalog was never observed is armed with a
      // known gap, and the gap must be readable without knowing which field to
      // look at.
      let text = lastRefreshError === undefined
        ? undefined
        : `dsh-mywork: the catalog observation was refused: ${lastRefreshError}`
      let started = `scheduler armed at ${clock.now()}`
      try {
        await scheduler.start()
      } catch (error) {
        const failed = `the startup tick failed: ${messageOf(error)}; the timer keeps ticking and retires itself at the runtime's failure limit`
        text = text === undefined ? `dsh-mywork: ${failed}` : `${text}; ${failed}`
        started = `scheduler armed at ${clock.now()} but its startup tick failed: ${messageOf(error)}`
      }
      detail = text
      note('armed', started)

      // Step 5.
      return snapshot()
    } catch (error) {
      // `arm()` runs inside a mount path: an exception here would take the whole
      // row down. The refusal is recorded instead.
      const failed = messageOf(error)
      detail = `dsh-mywork: arming failed: ${failed}`
      note('not-armed', `scheduler not armed (arming failed): ${failed}`)
      return snapshot()
    }
  }

  /** {@inheritDoc SchedulerArming.disarm} */
  async function disarm(nextReason: SchedulerDisarmReason, nextDetail?: string): Promise<void> {
    committed = false
    reason = nextReason
    let text = nextDetail
    try {
      // The runtime's own stop is idempotent, so this call is too.
      await scheduler.stop()
    } catch (error) {
      const failed = `the scheduler could not be stopped: ${messageOf(error)}`
      text = text === undefined ? `dsh-mywork: ${failed}` : `${text}; ${failed}`
    }
    detail = text
    const suffix = text === undefined ? '' : `: ${text}`
    note(nextReason === 'stopped' ? 'disarmed' : 'not-armed', `scheduler disarmed (${nextReason})${suffix} at ${clock.now()}`)
  }

  /** {@inheritDoc SchedulerSafetyPort.reconcile} */
  async function reconcile(): Promise<void> {
    safety.passes += 1

    // A resolver that refuses is a failure of the compensation, never of the
    // tick that asked for it.
    let store: InstanceBindingStore | undefined
    try {
      store = bindings()
    } catch (error) {
      safety.failures += 1
      safety.lastError = messageOf(error)
      return
    }
    if (store === undefined) {
      safety.skipped += 1
      return
    }

    let port: AgentLivenessPort | undefined
    try {
      port = liveness()
    } catch (error) {
      safety.failures += 1
      safety.lastError = messageOf(error)
      return
    }
    if (port === undefined) {
      safety.skipped += 1
      return
    }

    let live: readonly SessionId[] | undefined
    try {
      live = port.liveSessions()
    } catch (error) {
      safety.failures += 1
      safety.lastError = messageOf(error)
      return
    }
    // "The registry cannot enumerate" is not "nobody is live": reconciling
    // against a roster that is known to be incomplete would close the bindings
    // of instances that are running right now.
    if (live === undefined) {
      safety.unknownLiveness += 1
      return
    }

    try {
      const result = await store.reconcile({ liveSessions: live, meta: SAFETY_RECONCILE_META })
      if (!result.ok) {
        safety.failures += 1
        safety.lastError = result.error.message
        return
      }
      safety.closed += result.value.length
    } catch (error) {
      safety.failures += 1
      safety.lastError = messageOf(error)
    }
  }

  return Object.freeze({
    safety: Object.freeze({ reconcile }),
    arm,
    disarm,
    snapshot,
  })
}

/** Message of a thrown value, without assuming it is an `Error`. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The refusal text of the missing-seams guard. */
function seamsDetail(unbuilt: readonly string[]): string {
  return `dsh-mywork: scheduler is not armed: attempts run without the launch seams ${unbuilt.join(', ')}, so an admitted decision would be claimed and never started`
}
