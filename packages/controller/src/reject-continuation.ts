/**
 * The continuation of a rejected review: the redirect that keeps a rejection down
 * to exactly one new attempt (§9, §18.3, `E-24`, `R-81`).
 *
 * A rejected review leaves a *registered* successor: the review queue, in the same
 * transaction that rejected the review, writes the attempt the next cycle runs —
 * with its own durable worktree row, copied from the attempt that was wrapped up —
 * and moves the task back to `ready`. The task is therefore visible to the
 * scheduler again, and that is exactly the danger this module exists for: a tick
 * that saw the `ready` task would hand it to §9's saga, the saga would find the
 * registered attempt **live**, supersede it as `stale`, and mint an attempt of its
 * own. One rejection would produce two attempts and two charges against the loop
 * limit, and the checkout §19 bound to the successor would be abandoned
 * (`R-81`, `F12` of the design).
 *
 * So the admission sink asks this surface first, between the launch pre-check and
 * the routing: {@link RejectContinuation.admit} answers `undefined` for a decision
 * that is none of its business — and the routing then does what it always did — or
 * it takes the decision over and drives the successor itself.
 *
 * **Recognition is durable and single.** The only thing that makes a decision this
 * module's business is the durable state of the task it names: a **live** attempt
 * (`settled_at IS NULL`) whose operation id begins with
 * {@link REJECT_OPERATION_PREFIX}, and a worktree row for that attempt. Nothing
 * else is a signal — not a state, not a timestamp, not a field of the decision —
 * because every one of those is a statement about something that was true at some
 * other moment, and the consequence of a false positive is a second attempt while
 * the consequence of a false negative is a minted attempt that supersedes a live
 * one.
 *
 * **The guard is the review path's, and it is deliberately narrow.** A decision of
 * kind `review` falls through untouched even when the task holds a successor: the
 * review path owns review decisions, and step 4 froze that (`criterion 7`) long
 * before this module existed. Intercepting one would take the review away from
 * `ReviewQueue.claimReview` and hand it to a worker continuation.
 *
 * **What the continuation does, in order** (`§2.9`, corrected by the stage-4
 * end-to-end gate):
 *
 * 1. the guard above;
 * 2. `AttemptLaunch.resume({ attemptId })` — the verb `R-81` added, which hands the
 *    worker the registered attempt instead of a decision. The worker's own claim is
 *    what adopts the attempt, projects the task into `assigned`, and binds the
 *    attempt to it;
 * 3. on `outcome === 'launched'` — `ReviewLaunch.afterSettle(...)`, the same call
 *    the admission sink makes (`app.ts:1511`), so the second cycle reaches its own
 *    review.
 *
 * **The projection and the binding are not this module's, and that is a
 * correction.** §9's saga owns both (`R-76`, ADR-035): the worker's `runAttempt`
 * performs its own `saga.claim` (`worker.ts:1016-1026`), and the saga's step 4 is
 * what moves the task and writes the binding (`service.ts:1005`, `:1049`). A
 * continuation that projected first would therefore be a **second writer of the same
 * two facts** — and the second writer loses, because the saga guards its projection
 * with `intent.baseRevision`, which the first projection has already moved. The
 * stage-4 end-to-end gate caught exactly that: the successor's launch refused
 * `TASK_CONFLICT`, the attempt stayed `created`, the worker never ran, and the second
 * review was never requested. So this surface drives the launch and writes nothing
 * itself: every write the continuation needs is §9's, performed through the claim the
 * worker makes under the attempt's own operation key.
 *
 * **A refusal is named, and the task is left where it was.** Because nothing here
 * moves the task, a `resume` that refuses leaves it in `ready` with its live
 * successor, and the next decision asks again: the record carries
 * `outcome: 'failed'` with the code of the refusal and says so in words. A refusal
 * that repeats on every tick is a deployment fault made visible rather than a task
 * stranded in `assigned` — the hazard the projection used to create. Only a launch
 * that actually ran is remembered, and a repeat of *that* is answered `skipped`
 * instead of launching a second time.
 *
 * The ring and the counters are the neighbours' shape: a bounded window, oldest
 * first, evictions counted rather than hidden, every snapshot frozen, and
 * diagnostics one line per record behind an opt-in flag with a prefix of its own
 * (`dsh-mywork: reject continuation `), which collides with no family
 * `scripts/smoke.mjs` classifies.
 * @module
 */

import type {
  AttemptId,
  AttemptRecord,
  ClockPort,
  EpochMs,
  Result,
  SchedulerAdmission,
  TaskGraphPort,
  TaskId,
} from '@dsh-mywork/contracts'
import { defineOperationMeta, requiresWorktree } from '@dsh-mywork/core'
import { readAttemptWorktree, readLiveAttempt } from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type { AttemptLaunch, AttemptLaunchRecord } from './attempt-launch.ts'
import type { ReviewLaunch, ReviewLaunchRecord } from './review-launch.ts'

/**
 * The operation prefix the review queue writes on the attempt it registers when it
 * rejects a review (`review-reject:<reviewId>`).
 *
 * A literal rather than an import, because the queue and this module are separate
 * layers and neither owns the other; it is the same reason `admission-routing.ts`
 * spells its own prefixes out. The two are pinned together by
 * `tests/review-reject-continuation.test.mjs` on the queue's side and by this
 * module's suite on this side. It is also the key the worker's claim is made under,
 * which is what makes the run settleable at all (`§2.8`).
 */
export const REJECT_OPERATION_PREFIX = 'review-reject:'

/**
 * The operation prefix a continuation's **own** write would carry, when it has one.
 *
 * Deterministic from the rejected review, exactly as `§2.3` froze it. No step of
 * this module mints one today: the projection and the binding belong to §9's saga,
 * the launch runs under the attempt's own key (`§2.8`) and the review request under
 * the sink's formula. The prefix stays declared because the composition surface and
 * the barrel name it, and because the first write this surface ever performs must
 * carry a deterministic key rather than an invented one — it is named here so that
 * key is chosen once.
 */
export const CONTINUATION_OPERATION_PREFIX = 'review-continue:'

/**
 * Correlation of every step a continuation performs.
 *
 * Declared for the same reason as {@link CONTINUATION_OPERATION_PREFIX}: the
 * continuation performs no write of its own today, and a record of what it did is
 * correlated by the attempt it was about rather than by an operation it minted.
 */
export const REJECT_CONTINUATION_CORRELATION_ID = 'review-continuation'

/** Size of the retained window; the same bound the neighbour surfaces use. */
export const REJECT_CONTINUATION_CAPACITY = 64

/**
 * The codes this module names itself.
 *
 * A record may also carry a code it received from a port verbatim — the refusal of
 * `resume`, or the refusal of `afterSettle` — and
 * {@link RejectContinuationStats.byCode} counts whatever was recorded, which is the
 * honest list of what happened rather than the list of what this module expected.
 */
export const REJECT_CONTINUATION_CODES: readonly string[] = Object.freeze([
  'STORE_UNAVAILABLE',
  'ATTEMPT_UNREADABLE',
  'NO_WORKTREE',
  'ATTEMPT_LAUNCH_UNAVAILABLE',
  'CONTINUATION_FAILED',
  'REVIEW_PATH_UNAVAILABLE',
  'REVIEW_NOT_QUEUED',
  'ALREADY_CONTINUED',
])

/** What became of one decision this surface looked at. */
export type RejectContinuationOutcome =
  /** The registered successor was launched and its review was queued. */
  | 'continued'
  /** A decision this surface already answered: the second call launched nothing. */
  | 'skipped'
  /** Recognized, and declined before anything ran: the task is untouched. */
  | 'refused'
  /** The continuation took the decision over and did not complete it. */
  | 'failed'

/** One decision, as this surface recorded it. */
export interface RejectContinuationRecord {
  /** What became of the decision. */
  readonly outcome: RejectContinuationOutcome
  /** Task the decision named. */
  readonly taskId: TaskId
  /** The registered successor, when one was recognized. */
  readonly attemptId?: AttemptId
  /** Machine-readable reason; a code from §42 or one of {@link REJECT_CONTINUATION_CODES}. */
  readonly code?: string
  /** Human-readable reason. */
  readonly reason?: string
  /** Clock reading of the record. */
  readonly at: EpochMs
}

/** Counters over every decision this surface looked at, evictions included. */
export interface RejectContinuationStats {
  /** Continuations that ran their successor and reached a review. */
  readonly continued: number
  /** Repeats answered without launching anything. */
  readonly skipped: number
  /** Decisions declined before anything ran. */
  readonly refused: number
  /** Continuations that took the decision over and did not complete it. */
  readonly failed: number
  /** Every code ever recorded, counted across evictions, not only inside the window. */
  readonly byCode: Readonly<Record<string, number>>
  /** Records the ring still holds. */
  readonly retained: number
  /** Records later ones evicted; not decisions that were lost. */
  readonly evicted: number
  /** Size of the retained window. */
  readonly capacity: number
}

/** The continuation surface: what it took over, and what it recorded. */
export interface RejectContinuation {
  /**
   * Take over a decision whose task holds a registered successor.
   *
   * Never rejects, and never throws: every outcome a deployment can produce is a
   * record, because the caller is a tick's admission sink and a sink that throws
   * would fail the whole plan rather than one decision.
   * @param admission - the decision the tick made.
   * @returns `undefined` when the decision is not this surface's business — the
   *   routing then handles it exactly as it did before this module existed — or the
   *   record of what the continuation did.
   */
  admit(admission: SchedulerAdmission): Promise<RejectContinuationRecord | undefined>
  /** The retained records, oldest first, as a fresh frozen array of frozen records. */
  entries(): readonly RejectContinuationRecord[]
  /** A frozen snapshot of the counters. */
  stats(): RejectContinuationStats
}

/** Everything a continuation drives. */
export interface RejectContinuationDeps {
  /** The open controller store, resolved per decision: it exists only while this controller leads. */
  readonly store: () => MyWorkStore | undefined
  /**
   * The task graph of the deployment.
   *
   * Declared because the composition surface names it and the mount hands it, and
   * deliberately **not called**: the projection `ready → assigned` and the attempt
   * binding are §9's (`R-76`, ADR-035), performed by the worker's own claim, and a
   * second writer of them is what made the stage-4 gate fail with `TASK_CONFLICT`.
   * The field stays so the surface does not change shape under the composition root.
   */
  readonly graph: TaskGraphPort
  /** The launch surface, resolved per decision (`R-81`). */
  readonly attempts: () => AttemptLaunch | undefined
  /** The review path, resolved per decision: the successor's own review is queued through it. */
  readonly review: () => ReviewLaunch | undefined
  /** Time source: the only clock this module reads. */
  readonly clock: ClockPort
  /** Write one line per record to stderr. Default false. */
  readonly diagnostics?: boolean
}

/** Prefix of every diagnostic line; none of the families `scripts/smoke.mjs` classifies. */
const DIAGNOSTIC_PREFIX = 'dsh-mywork: reject continuation '

/**
 * The review path's correlation, the literal `app.ts:229` uses.
 *
 * Spelled here rather than imported because the module that owns it is the
 * composition root and this module must not reach into it; the review request a
 * continuation makes is the review path's own operation, so it carries the review
 * path's correlation.
 */
const REVIEW_PATH_CORRELATION_ID = 'review-path'

/** The operation key of a review request for one attempt: the sink's own formula (`app.ts:1523`). */
const REVIEW_REQUEST_PREFIX = 'review-request:'

/**
 * Create the continuation of a rejected review.
 * @param deps - store, launch surface, review path, clock.
 * @returns the continuation surface.
 * @throws {TypeError} when a resolver this surface calls is missing — a composition
 *   mistake must not become a surface that quietly declines everything. The graph is
 *   deliberately not checked: this surface never calls it (see
 *   {@link RejectContinuationDeps.graph}).
 */
export function createRejectContinuation(deps: RejectContinuationDeps): RejectContinuation {
  const { store, attempts, review, clock } = deps
  if (typeof store !== 'function' || typeof attempts !== 'function' || typeof review !== 'function') {
    throw new TypeError(
      'dsh-mywork: a reject continuation needs a store resolver, an attempt-launch resolver, and a review resolver',
    )
  }

  const ring: RejectContinuationRecord[] = []
  /**
   * Tasks whose successor this process actually ran.
   *
   * Claimed **only after a launch that ran** — a refusal leaves the task in `ready`
   * with its live successor, so the next decision asks again rather than being
   * answered `skipped` out of a memory of a failure. Once the successor has run, a
   * repeat is a repeat: the attempt is settled, a second launch could only be a
   * second attempt, and the honest answer is `skipped`. The memory is not durable:
   * after a restart the durable state decides again, which is the only authority this
   * module trusts.
   */
  const takenOver = new Set<TaskId>()
  const counters = { continued: 0, skipped: 0, refused: 0, failed: 0, evicted: 0 }
  const byCode = new Map<string, number>()

  /** Record one outcome: the ring, the counters, and — when asked for — one line. */
  function record(entry: RejectContinuationRecord): RejectContinuationRecord {
    const frozen = Object.freeze(entry)
    ring.push(frozen)
    if (ring.length > REJECT_CONTINUATION_CAPACITY) {
      ring.shift()
      counters.evicted += 1
    }
    counters[frozen.outcome] += 1
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    if (deps.diagnostics === true) {
      process.stderr.write(
        `${DIAGNOSTIC_PREFIX}${frozen.outcome} ${frozen.attemptId ?? frozen.taskId} ${frozen.reason ?? ''}\n`,
      )
    }
    return frozen
  }

  return {
    async admit(admission: SchedulerAdmission): Promise<RejectContinuationRecord | undefined> {
      const at = clock.now()
      const handle = store()
      // No store, no observation: whether the task holds a successor is a durable
      // question, and a surface that answered "no" without looking would be the
      // silence this module exists to refuse. The routing owns the decision — and a
      // §9 saga that could not read the same database could not claim either.
      if (handle === undefined) return undefined

      let live: AttemptRecord | undefined
      let registered = false
      try {
        handle.transaction(tx => {
          const found = readLiveAttempt(tx, admission.taskId)
          live = found
          registered = found !== undefined && readAttemptWorktree(tx, found.id) !== undefined
        })
      } catch (error) {
        // The task may or may not hold a successor and this module cannot tell, so
        // it takes the decision over rather than letting the routing mint an attempt
        // that could supersede one it never saw.
        return record({
          at,
          taskId: admission.taskId,
          outcome: 'failed',
          code: 'ATTEMPT_UNREADABLE',
          reason: `the live attempt of the task could not be read: ${describe(error)}`,
        })
      }
      const attempt = live
      if (attempt === undefined) return undefined
      if (!attempt.operationId.startsWith(REJECT_OPERATION_PREFIX)) return undefined

      // Step 1 of `§2.9`, and step 4's frozen criterion 7: a decision about a review
      // belongs to the review path. It falls through untouched **even here**, where the
      // task does hold a successor — the review of a task is not the continuation of
      // one — and the guard therefore stands before every *refusal* this surface
      // records, the `NO_WORKTREE` one below included (review finding F3).
      //
      // It does **not** stand before the `ATTEMPT_UNREADABLE` record above: that one is
      // written when the durable state cannot be read at all, before this surface knows
      // what kind of decision it is holding, and a review decision in that window is
      // still swallowed (delta-verification finding N2). Reading the state first is
      // deliberate — an unreadable store is reported, not guessed at — and closing that
      // window would need a decision-kind guard above the read.
      if (admission.kind !== 'worker') return undefined

      const needsWorktree = requiresWorktree(attempt.workType)
      if (needsWorktree && !registered) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'refused',
          code: 'NO_WORKTREE',
          reason:
            `the live attempt "${attempt.id}" is a reject successor, but it holds no worktree row, so §19 has `
            + 'bound no checkout to it and it must not be run in one that belongs to nobody. The task is not '
            + 'moved: the routing is not asked either, because the successor is live and a §9 claim would '
            + 'supersede it',
        })
      }
      if (!needsWorktree && registered) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'refused',
          code: 'CONTRACT_MISMATCH',
          reason: `the live no-worktree successor "${attempt.id}" unexpectedly holds a worktree row`,
        })
      }

      if (takenOver.has(admission.taskId)) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'skipped',
          code: 'ALREADY_CONTINUED',
          reason:
            `the successor "${attempt.id}" was already run by this process; a repeat launches nothing, because `
            + 'the successor is one attempt and one decision owns it',
        })
      }

      // The launch, and nothing before it.
      //
      // The projection `ready → assigned` and the attempt binding are **not** written
      // here. §9's saga owns both (`R-76`, ADR-035): the worker's own `runAttempt`
      // performs its own `saga.claim` (`worker.ts:1016-1026`), and the saga's step 4 is
      // what moves the task and binds the attempt (`service.ts:1005`, `:1049`). A
      // continuation that projected first would be a second writer of the same two
      // facts, and the second writer loses: the saga guards its projection with
      // `intent.baseRevision`, which the first projection has already moved. The
      // stage-4 end-to-end gate caught exactly that — the successor's launch refused
      // `TASK_CONFLICT`, the attempt stayed `created`, the worker never ran, and the
      // second review was never requested. So this surface drives the launch and lets
      // the saga write.
      const launches = attempts()
      if (launches === undefined) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'failed',
          code: 'ATTEMPT_LAUNCH_UNAVAILABLE',
          reason:
            `the attempt launcher is not composed, so the registered successor "${attempt.id}" is not run. `
            + 'The task was not moved by this surface: it stands in "ready" with its live successor, and the '
            + 'next decision asks again',
        })
      }
      let launched: AttemptLaunchRecord
      try {
        launched = await launches.resume({ attemptId: attempt.id })
      } catch (error) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'failed',
          code: 'CONTINUATION_FAILED',
          reason:
            `the launch of the registered successor threw: ${describe(error)}. The task was not moved by this `
            + 'surface: it stands in "ready" with its live successor, and the next decision asks again',
        })
      }
      if (launched.outcome !== 'launched') {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'failed',
          code: launched.code ?? 'CONTINUATION_FAILED',
          reason:
            `the registered successor was not launched (${launched.outcome}): ${launched.reason}. The task was `
            + 'not moved by this surface: it stands in "ready" with its live successor, and the next decision '
            + 'asks again — a refusal that repeats on every tick is a deployment fault made visible, not a task '
            + 'stranded in "assigned"',
        })
      }
      // The successor ran, so the task is this process's to remember: a repeat of a
      // continuation that happened is a repeat, while a repeat of one that refused is
      // the retry the paragraph above promises.
      takenOver.add(admission.taskId)

      // The successor's own review, through the same call the admission sink makes, so
      // the second cycle ends where every cycle ends.
      const reviewPath = review()
      if (reviewPath === undefined) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'failed',
          code: 'REVIEW_PATH_UNAVAILABLE',
          reason:
            `the successor ran (${launched.reason}), but the review path is not composed, so no review of it `
            + 'will ever be queued and the cycle does not close. The task stands in "assigned" with a settled '
            + 'attempt',
        })
      }
      let verdict: Result<ReviewLaunchRecord>
      try {
        verdict = await reviewPath.afterSettle({
          taskId: admission.taskId,
          attemptId: attempt.id,
          workspaceId: attempt.workspaceId,
          // `R-74`: the references travel from the run that produced them into the
          // evidence seam, verbatim and never rebuilt — the same spread the sink
          // makes (`app.ts:1521`), where "the run produced none" is the absence of
          // the field rather than an empty list.
          ...(launched.artifactRefs === undefined ? {} : { artifactRefs: launched.artifactRefs }),
          meta: defineOperationMeta({
            operationId: `${REVIEW_REQUEST_PREFIX}${admission.taskId}:${attempt.id}`,
            correlationId: REVIEW_PATH_CORRELATION_ID,
          }),
        })
      } catch (error) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'failed',
          code: 'REVIEW_NOT_QUEUED',
          reason:
            `the successor ran, but the review path threw while queuing its review: ${describe(error)}. The `
            + 'cycle does not close and the task stands in "assigned" with a settled attempt',
        })
      }
      if (!verdict.ok) {
        return record({
          at,
          taskId: admission.taskId,
          attemptId: attempt.id,
          outcome: 'failed',
          code: verdict.error.code,
          reason:
            `the successor ran, but no review was queued: ${verdict.error.message}. The cycle does not close `
            + 'and the task stands in "assigned" with a settled attempt',
        })
      }

      const queued = verdict.value.reviewId
      return record({
        at,
        taskId: admission.taskId,
        attemptId: attempt.id,
        outcome: 'continued',
        reason:
          `the registered successor ran (${launched.reason}) and its review was queued`
          + `${queued === undefined ? '' : ` as "${queued}"`}`,
      })
    },

    entries(): readonly RejectContinuationRecord[] {
      return Object.freeze([...ring])
    },

    stats(): RejectContinuationStats {
      return Object.freeze({
        ...counters,
        byCode: Object.freeze(Object.fromEntries(byCode)),
        retained: ring.length,
        capacity: REJECT_CONTINUATION_CAPACITY,
      })
    },
  }
}

/** One-line description of a thrown value, for the record. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
