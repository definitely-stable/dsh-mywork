/**
 * Bounded journal of the admissions one scheduler tick decided (§7, §10.3, §16.3).
 *
 * A tick hands every admission to a `SchedulerAdmitPort` and claims nothing
 * itself: §9's saga owns the claim, and routing the decision into it is a later
 * card. Until that routing exists the decisions are recorded here — but a
 * **bounded** number of them, because the array this module replaces grew without
 * limit (`.work/plan-v0.3/evidence/foundation-30-subsystems.md:40`).
 *
 * **A decision is a proposal, not a commitment.** A tick derives its decisions
 * from the state it reads and never reads the event payload
 * (`packages/scheduler/src/service.ts:9-11`), so the next tick derives the same
 * decision again while that state has not moved. This journal is therefore
 * observability, **not a queue**: an entry that falls out of the ring is not
 * work that was lost, and {@link AdmissionJournalStats.dropped} counts evictions
 * from this window — never decisions the runtime failed to act on. Reading
 * `dropped > 0` as "work was dropped" is the misreading this module exists to
 * prevent.
 *
 * The module owns no timer, no store, and no routing: it reads the clock once
 * per decision, keeps the last `capacity` of them, and counts the rest.
 *
 * Frozen interface (§10.3): the capacity constant, the entry and stats shapes,
 * the port-typed sink, and the factory signature are fixed by the step-3 design.
 * @module
 */

import type { ClockPort, EpochMs, SchedulerAdmission, SchedulerKick, SchedulerPlan } from '@dsh-mywork/contracts'
import type { SchedulerAdmitPort } from '@dsh-mywork/scheduler'

/** Decisions the journal retains when the caller names no capacity. */
export const ADMISSION_JOURNAL_CAPACITY = 64

/** One recorded decision: when it was recorded, what asked for the tick, and the decision. */
export interface AdmissionJournalEntry {
  /**
   * The journal's clock reading at the moment of recording. The tick's own
   * reading stays in the plan it handed over; this field is the journal's.
   */
  readonly at: EpochMs
  /** What asked for the tick the decision belongs to. */
  readonly kick: SchedulerKick
  /** The decision itself, exactly as the tick handed it over. */
  readonly admission: SchedulerAdmission
}

/** Everything the journal has seen: what it admitted, what it still holds, and what the window evicted. */
export interface AdmissionJournalStats {
  /** Decisions recorded since the journal was created. */
  readonly admitted: number
  /** Decisions the ring still holds: `min(admitted, capacity)`. */
  readonly retained: number
  /** Decisions later ones evicted: `admitted - retained`; not work that was lost. */
  readonly dropped: number
  /** Size of the retained window. */
  readonly capacity: number
}

/** The journal: a bounded window of decisions plus the counters the window cannot show. */
export interface AdmissionJournal {
  /**
   * The sink a tick hands its decisions to: two arguments, synchronous, exactly
   * the port. It is not deduplicating — an admission handed over twice is the
   * claim path's problem, per the port's own contract.
   */
  readonly admit: SchedulerAdmitPort
  /** The retained decisions, oldest first, as a fresh frozen array of frozen entries. */
  entries(): readonly AdmissionJournalEntry[]
  /** A frozen snapshot of the counters. */
  stats(): AdmissionJournalStats
}

/**
 * Create the journal.
 *
 * @param options - the clock read once per recorded decision, and the size of
 *   the retained window (`capacity`, defaulting to
 *   {@link ADMISSION_JOURNAL_CAPACITY}). Only `now()` is used: the journal never
 *   sleeps, and it never waits for the claim path.
 * @returns the journal, frozen.
 * @throws {TypeError} when the clock cannot read time, or `capacity` is not a
 *   positive safe integer — both are composition mistakes with no domain
 *   outcome, so neither is a status a caller could inspect.
 */
export function createAdmissionJournal(options: { clock: ClockPort; capacity?: number }): AdmissionJournal {
  const clock = options?.clock
  if (clock === undefined || clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: the admission journal needs a clock exposing now()')
  }
  const capacity = options.capacity ?? ADMISSION_JOURNAL_CAPACITY
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new TypeError(
      `dsh-mywork: an admission journal capacity must be a positive safe integer, received ${String(capacity)}`,
    )
  }

  // The ring holds only the decisions actually retained: it grows with them, not
  // with `capacity`, so naming a large window allocates nothing up front. `next`
  // is the slot the next decision takes, which is also the oldest retained slot
  // once the ring has wrapped.
  const ring: (AdmissionJournalEntry | undefined)[] = []
  let next = 0
  let admitted = 0

  /** Decisions the window still holds; `admitted` until the ring wraps. */
  function retainedCount(): number {
    return admitted < capacity ? admitted : capacity
  }

  function entries(): readonly AdmissionJournalEntry[] {
    const held = retainedCount()
    const oldest = admitted > capacity ? next : 0
    const ordered: AdmissionJournalEntry[] = []
    for (let offset = 0; offset < held; offset += 1) {
      const entry = ring[(oldest + offset) % capacity]
      // Every slot inside the retained window was written by `admit`; this guard
      // is what `noUncheckedIndexedAccess` requires, not a reachable state.
      if (entry !== undefined) ordered.push(entry)
    }
    return Object.freeze(ordered)
  }

  function stats(): AdmissionJournalStats {
    const retained = retainedCount()
    return Object.freeze({ admitted, retained, dropped: admitted - retained, capacity })
  }

  const admit: SchedulerAdmitPort = {
    /** {@inheritDoc SchedulerAdmitPort.admit} */
    admit(admission: SchedulerAdmission, plan: SchedulerPlan): void {
      const entry: AdmissionJournalEntry = Object.freeze({ at: clock.now(), kick: plan.kick, admission })
      ring[next] = entry
      next = (next + 1) % capacity
      admitted += 1
    },
  }

  return Object.freeze({ admit, entries, stats })
}
