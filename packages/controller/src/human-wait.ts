/**
 * The waiting-human lifecycle surface: renew, adopt, expire, deliver and resume
 * (T08-C; ADR-034, plan 24 §7.4).
 *
 * One attempt may stop its turn and ask a person. T08-C gives that wait its
 * durable form (the `attempt_wait` row and the `waiting-human` state) and this
 * module the passes that keep it alive and finish it:
 *
 * - {@link HumanWaitSurface.reconcile} is the leader's safety-tick pass. It
 *   renews the lease of every open wait — or adopts a wait left by an earlier
 *   leader — and, for every decision the expiry sweep just closed, it closes the
 *   wait, settles the attempt as `timed-out` and moves the task to
 *   `needs-attention` with the catalogue reason `human-gate-deadline-exceeded`.
 *   The order is the design's: the decision's own expiry commits first, then the
 *   wait, then the attempt, then the task — a crash between any two leaves a
 *   state the next pass can finish.
 * - {@link HumanWaitSurface.deliver} is the T08-D delivery pass. It is a
 *   delegation, not a second implementation: the delivery module owns the
 *   `decision_delivery` state machine, and this surface is what the tick calls so
 *   the two halves of §7.4 ride one caller.
 * - {@link createWaitContinuation} is the seam T08-D calls after it admitted the
 *   answer's continuation: it revalidates the attempt's durable work-type plan
 *   against the task's current plan (full T09; plan 28 §B4) **while the attempt is
 *   still `waiting-human` and the wait still `open`**, then moves the attempt
 *   `waiting-human → running` (the only such path, and the wait row's close
 *   evidence), and only then starts the worker observation that settles the
 *   continued turn.
 * - {@link createAttemptRunYieldProbe} is the durable read the run port consults
 *   to tell a yield from a completion (MASTER D-19): pending decisions of one
 *   attempt, keyed by the existing `human_decision.attempt_id` column and bounded
 *   to questions asked after the attempt was created.
 *
 * No transaction here spans a port call: the store writes are the wait store's
 * and the saga's own local transactions, and the graph/owner calls happen between
 * them (§10.5).
 * @module
 */

import type {
  AttemptId,
  AttemptRecord,
  AttemptRunYieldProbe,
  ClockPort,
  ControllerEpoch,
  EpochMs,
  HumanDecision,
  NeedsAttentionReason,
  OperationMeta,
  Result,
  TaskGraphPort,
  TaskId,
} from '@dsh-mywork/contracts'
import { MyWorkError, attemptResumeRefusal, defineOperationMeta, fail, ok } from '@dsh-mywork/core'
import {
  readAttempt,
  renewWaitingAttempts,
  type AttemptWaitStore,
  type ClaimSaga,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type {
  DecisionDeliveryPass,
  DecisionDeliverySurface,
  DecisionDeliveryWaitContinuation,
  DecisionDeliveryWaitRequest,
} from './decision-delivery.ts'
import { HUMAN_DECISION_TABLE } from './human-decision-schema.ts'
import type { AttemptLaunch, AttemptWaitResumeRequest } from './attempt-launch.ts'

/** Correlation every write of this surface carries. */
export const HUMAN_WAIT_CORRELATION_ID = 'human-wait'

/**
 * The catalogue reason an expired decision escalates with (plan §7.4, §T08).
 *
 * A named constant so a catalogue rename breaks this annotation instead of
 * escalating a value no board reader knows.
 */
export const HUMAN_GATE_DEADLINE_REASON: NeedsAttentionReason = 'human-gate-deadline-exceeded'

/** What one expired wait did in a pass. */
export interface HumanWaitExpiryRecord {
  /** Clock reading of the pass. */
  readonly at: EpochMs
  /** Attempt the wait belonged to. */
  readonly attemptId: AttemptId
  /** Decision whose deadline closed the wait. */
  readonly decisionId: string
  /** Task the attempt served. */
  readonly taskId: TaskId
  /**
   * How far the record got: the whole chain, or the step that refused.
   *
   * `timed-out` — the decision expired and the wait was closed through the full
   * chain; `cancelled` — the wait was withdrawn (its attempt already terminal, or
   * its decision cancelled); `skipped` — nothing was due; `refused` — a durable
   * step refused and the next pass retries it.
   */
  readonly outcome: 'timed-out' | 'cancelled' | 'skipped' | 'refused'
  /** Stable token: `wait-closed`, `wait-store-unavailable`, `settle-refused:*`, `task-move-refused:*`, … */
  readonly reason: string
}

/** The record of one waiting-human reconciliation pass. */
export interface HumanWaitPass {
  /** Clock reading the pass ran at. */
  readonly at: EpochMs
  /** Waits whose lease was extended. */
  readonly renewed: number
  /** Waits adopted under the current epoch. */
  readonly adopted: number
  /** Waits closed by this pass: expired ones through the full chain, withdrawn ones as `cancelled`. */
  readonly closed: number
  /** Attempts settled as `timed-out` by this pass. */
  readonly settled: number
  /** Tasks moved to `needs-attention` by this pass. */
  readonly escalated: number
  /** One record per wait this pass finished, recovered, or refused. */
  readonly records: readonly HumanWaitExpiryRecord[]
}

/**
 * The application surface of the human wait (MASTER row 37).
 *
 * Two callers, one implementation: the safety tick and the tests call the same
 * methods, so what a test proves is what the tick runs.
 */
export interface HumanWaitSurface {
  /**
   * Renew leases, adopt orphaned epochs, and finish the waits whose decision
   * expired.
   * @param meta - operation identity of the pass.
   * @param expired - decisions the expiry sweep closed in this very pass.
   */
  reconcile(meta: OperationMeta, expired?: readonly HumanDecision[]): Promise<HumanWaitPass>
  /**
   * Deliver the answers that are owed a continuation, and resume the attempts
   * they continue (T08-D owns the pass; this call delegates to it).
   * @param meta - operation identity of the pass.
   */
  deliver(meta: OperationMeta): Promise<DecisionDeliveryPass>
}

/** Everything the human-wait surface reads or drives. */
export interface HumanWaitDeps {
  /** The open controller store; only present while this controller leads. */
  readonly store: () => MyWorkStore | undefined
  /** The durable waits (T08-C owner of `attempt_wait`). */
  readonly waits: () => AttemptWaitStore | undefined
  /** The claim saga, for the one settlement an expiry performs. */
  readonly saga: () => ClaimSaga | undefined
  /** Task graph, for the `executing → needs-attention` move and the retry-safe re-read. */
  readonly graph: () => TaskGraphPort | undefined
  /** Epoch of the controller holding the lease now; `undefined` when none does. */
  readonly controllerEpoch: () => ControllerEpoch | undefined
  /** Time source. */
  readonly clock: ClockPort
  /**
   * Reads of stored decisions (T08-C durable recovery). The passed `expired` list
   * only says what this tick's sweep closed; a crash between the decision's expiry
   * and the wait's close leaves an open wait whose question is already terminal,
   * and this reader is how the pass finds it. Absent means only the sweep's list
   * is honoured — the pre-recovery behaviour, never a guess.
   */
  readonly decisions?: () => HumanDecisionReader | undefined
  /** The T08-D delivery surface; absent means delivery is not composed. */
  readonly deliveryPass?: () => DecisionDeliverySurface | undefined
}

/** An empty delivery pass, for a deployment that composed no delivery surface. */
function emptyDeliveryPass(at: EpochMs): DecisionDeliveryPass {
  return Object.freeze({
    at,
    admitting: false,
    recovered: 0,
    claimed: 0,
    probed: 0,
    accepted: 0,
    queued: 0,
    delivered: 0,
    unknown: 0,
    failed: 0,
    deferred: 0,
    records: Object.freeze([]),
  })
}

/**
 * Create the waiting-human surface.
 * @param deps - store, waits, saga, graph, epoch, clock, and the delivery surface.
 * @returns the surface, frozen.
 */
export function createHumanWait(deps: HumanWaitDeps): HumanWaitSurface {
  if (typeof deps?.store !== 'function' || typeof deps.waits !== 'function') {
    throw new TypeError('dsh-mywork: the human-wait surface needs store() and waits() resolvers')
  }

  /** One pass record, frozen so a caller cannot rewrite the pass's own report. */
  function expiryRecord(input: HumanWaitExpiryRecord): HumanWaitExpiryRecord {
    return Object.freeze(input)
  }

  return Object.freeze({
    async reconcile(_meta: OperationMeta, expired: readonly HumanDecision[] = []): Promise<HumanWaitPass> {
      const at = deps.clock.now()
      const epoch = deps.controllerEpoch()
      const waits = deps.waits()
      const records: HumanWaitExpiryRecord[] = []
      let renewed = 0
      let adopted = 0
      if (waits === undefined) {
        return Object.freeze({
          at,
          renewed: 0,
          adopted: 0,
          closed: 0,
          settled: 0,
          escalated: 0,
          records: Object.freeze(expired.map(decision => expiryRecord({
            at,
            attemptId: decision.bindings.attemptId ?? '',
            decisionId: decision.decisionId,
            taskId: decision.bindings.taskId,
            outcome: 'refused' as const,
            reason: 'wait-store-unavailable',
          }))),
        })
      }
      // 1. Keep every open wait ahead of the reaper and transfer it to this
      //    leadership: bookkeeping, not a state change (plan §7.4).
      const renewal = renewWaitingAttempts({
        waits,
        at,
        ...(epoch === undefined ? {} : { currentEpoch: epoch }),
      })
      renewed = renewal.renewed
      adopted = renewal.adopted
      let closed = 0
      let settled = 0
      let escalated = 0
      const store = deps.store()
      const saga = deps.saga()
      const graph = deps.graph()
      const decisions = deps.decisions?.()

      /**
       * Read one attempt by id: a recovery decision is about a durable row, never
       * about the in-memory launches of this process.
       */
      const attemptOf = (attemptId: AttemptId): AttemptRecord | undefined => {
        if (store === undefined) return undefined
        return store.transaction(tx => readAttempt(tx, attemptId))
      }

      /**
       * Finish one open wait, in the order that makes a crash between any two steps
       * recoverable: settle the attempt first (idempotent), move the task second
       * (only for an expired question), close the wait **last**. A refused step
       * leaves the wait open for the next pass; the reverse order would close the
       * wait and lose the rest of the chain — the hole a crash after the decision's
       * expiry used to leave behind, with the reaper then skipping the wait forever.
       */
      const finish = async (input: { readonly attemptId: AttemptId; readonly decisionId: string; readonly decision?: HumanDecision }): Promise<void> => {
        const wait = waits.waitOf(input.attemptId)
        if (wait === undefined || wait.state !== 'open' || wait.decisionId !== input.decisionId) return
        const note = (outcome: HumanWaitExpiryRecord['outcome'], reason: string): void => {
          records.push(expiryRecord({
            at,
            attemptId: input.attemptId,
            decisionId: input.decisionId,
            taskId: wait.taskId,
            outcome,
            reason,
          }))
        }
        if (store === undefined) { note('refused', 'store-unavailable'); return }
        if (saga === undefined) { note('refused', 'saga-unavailable'); return }
        const before = attemptOf(input.attemptId)
        if (before === undefined) { note('refused', 'attempt-not-found'); return }
        // The decision's own state is the authority. The sweep's list only names
        // what it closed in this tick, and that is exactly what a crash loses — so
        // a wait is also finished from its decision's durable state (T08-C durable
        // recovery), independent of the list.
        const decision = input.decision ?? decisions?.getDecision(input.decisionId)
        if (decision === undefined && before.settledAt === undefined) { note('skipped', 'decision-unreadable'); return }
        const state = decision?.state
        if (state === 'pending' || state === 'answered') return
        if (before.settledAt === undefined) {
          // Settle the live attempt first. The settlement's own replay answers the
          // next pass after a crash, so this is the idempotent step of the chain.
          const to = state === 'cancelled' ? 'cancelled' : 'timed-out'
          let settledResult: Result<unknown>
          try {
            settledResult = await saga.settle({
              authority: {
                attemptId: input.attemptId,
                expectedRevision: before.revision,
                // The attempt's own epoch is the only value its ownership guard
                // accepts; the current leadership is what authorizes the call.
                controllerEpoch: before.controllerEpoch,
                expectedFence: before.fence,
                at,
              },
              to,
              meta: defineOperationMeta({
                operationId: `human-wait:${to}:${input.decisionId}`,
                correlationId: HUMAN_WAIT_CORRELATION_ID,
                controllerEpoch: before.controllerEpoch,
              }),
            })
          } catch (error) {
            note('refused', `settle-threw: ${describe(error)}`)
            return
          }
          if (!settledResult.ok) {
            note('refused', `settle-refused: ${settledResult.error.code}`)
            return
          }
          settled += 1
        }
        const after = attemptOf(input.attemptId)
        if (after === undefined) { note('refused', 'attempt-not-found'); return }
        if (state === 'expired' && after.state === 'timed-out') {
          // The task move is retry-safe: it runs only while the task is still
          // `executing`, and a refusal leaves the wait open so the next pass retries
          // instead of closing a chain that never finished (plan §7.4).
          if (graph === undefined) { note('refused', 'graph-unavailable'); return }
          try {
            const task = await graph.get(wait.taskId)
            if (task.state === 'executing') {
              await graph.transition({
                id: wait.taskId,
                to: 'needs-attention',
                meta: defineOperationMeta({
                  operationId: `human-wait:expire-task:${input.decisionId}`,
                  correlationId: HUMAN_WAIT_CORRELATION_ID,
                  ...(epoch === undefined ? { controllerEpoch: after.controllerEpoch } : { controllerEpoch: epoch }),
                }),
                expectedRevision: task.revision,
              })
              escalated += 1
            }
          } catch (error) {
            note('refused', `task-move-refused: ${describe(error)}`)
            return
          }
          if (waits.close({ attemptId: input.attemptId, state: 'timed-out', closeReason: HUMAN_GATE_DEADLINE_REASON })) closed += 1
          note('timed-out', HUMAN_GATE_DEADLINE_REASON)
          return
        }
        // Everything here is a withdrawal: the question cannot be answered any more
        // (cancelled, or expired without a timed-out attempt), or the attempt ended
        // by another route — an operator stop settles the attempt, and its wait is
        // closed here. That is what keeps the contract's `cancelled` wait state
        // alive instead of leaving the row open forever.
        if (waits.close({ attemptId: input.attemptId, state: 'cancelled', closeReason: 'attempt-ended' })) closed += 1
        note('cancelled', 'attempt-ended')
      }

      // 2. The candidates: what the sweep just expired, plus — durably — every wait
      //    still open. The second set is the recovery: a crash between the
      //    decision's expiry and the wait's close leaves exactly that row, and
      //    without reading it the wait would be renewed forever while the reaper
      //    skipped it (plan §7.4, T08-C durable recovery).
      const candidates = new Map<AttemptId, { readonly attemptId: AttemptId; readonly decisionId: string; readonly decision?: HumanDecision }>()
      for (const decision of expired) {
        const attemptId = decision.bindings.attemptId
        if (attemptId === undefined) continue
        candidates.set(attemptId, { attemptId, decisionId: decision.decisionId, decision })
      }
      for (const wait of waits.openWaits()) {
        if (candidates.has(wait.attemptId)) continue
        const decision = decisions?.getDecision(wait.decisionId)
        candidates.set(wait.attemptId, {
          attemptId: wait.attemptId,
          decisionId: wait.decisionId,
          ...(decision === undefined ? {} : { decision }),
        })
      }
      for (const candidate of candidates.values()) await finish(candidate)

      return Object.freeze({
        at,
        renewed,
        adopted,
        closed,
        settled,
        escalated,
        records: Object.freeze(records),
      })
    },

    async deliver(_meta: OperationMeta): Promise<DecisionDeliveryPass> {
      const delivery = deps.deliveryPass?.()
      if (delivery === undefined) return emptyDeliveryPass(deps.clock.now())
      return await delivery.reconcile()
    },
  })
}

/** A read of one stored decision, as the continuation needs it. */
export interface HumanDecisionReader {
  getDecision(decisionId: string): HumanDecision | undefined
}

/** What the wait-continuation seam needs. */
export interface WaitContinuationDeps {
  /** The open controller store, resolved per call. */
  readonly store: () => MyWorkStore | undefined
  /** The durable waits. */
  readonly waits: () => AttemptWaitStore | undefined
  /** Decision reads. */
  readonly decisions: () => HumanDecisionReader | undefined
  /** The launch surface that starts the observer. */
  readonly launch: () => AttemptLaunch | undefined
  /** Time source. */
  readonly clock: ClockPort
  /**
   * Start one long-running observation as tracked work (the application's own
   * `trackWork`). Absent waits for it inline, which is what the tests do; a tick
   * must always pass it, or the delivery pass would block until the continued
   * turn ends.
   */
  readonly trackWork?: (work: Promise<unknown>) => void
}

/**
 * The T08-D continuation seam: move the attempt out of the wait, then observe it.
 *
 * The order is the whole point. A `waiting-human` attempt cannot be settled
 * (`service.ts` refuses it), so an observer started first would watch a turn it
 * could never finish. The transition is written **before** the observer starts,
 * and a turn that ends in the window between the two is not lost: its end stays
 * in the session log and the observer reads it above the run's floor.
 *
 * A refused transition answers with the typed refusal and delivers nothing; the
 * delivery pass then records `unknown` — the admitted message cannot be recalled,
 * and pretending otherwise would be the blind resend §T08 `:412` forbids.
 * @param deps - store, waits, decisions, launch, clock.
 */
export function createWaitContinuation(deps: WaitContinuationDeps): DecisionDeliveryWaitContinuation {
  return Object.freeze({
    async resume(request: DecisionDeliveryWaitRequest): Promise<Result<unknown>> {
      const store = deps.store()
      const waits = deps.waits()
      const launch = deps.launch()
      const meta: OperationMeta = defineOperationMeta({
        operationId: `human-wait:resume:${request.decisionId}:${request.decisionRevision}`,
        correlationId: HUMAN_WAIT_CORRELATION_ID,
      })
      if (store === undefined || waits === undefined || launch === undefined) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'the waiting-human lifecycle is not composed, so the answer cannot be continued'), meta)
      }
      const wait = waits.waitOf(request.attemptId)
      if (wait === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `attempt "${request.attemptId}" has no recorded wait`, {
          details: { attemptId: request.attemptId, reason: 'wait-not-found' },
        }), meta)
      }
      if (wait.decisionId !== request.decisionId) {
        return fail(new MyWorkError('TASK_CONFLICT', `the wait of attempt "${request.attemptId}" names decision "${wait.decisionId}", not "${request.decisionId}"`, {
          details: { attemptId: request.attemptId, expected: wait.decisionId, received: request.decisionId, reason: 'wrong-decision' },
        }), meta)
      }
      if (wait.sessionId !== request.sessionId) {
        return fail(new MyWorkError('TASK_CONFLICT', `the wait of attempt "${request.attemptId}" names session "${wait.sessionId}", not "${request.sessionId}"`, {
          details: { attemptId: request.attemptId, expected: wait.sessionId, received: request.sessionId, reason: 'session-mismatch' },
        }), meta)
      }
      let attempt: AttemptRecord | undefined
      try {
        attempt = store.transaction(tx => readAttempt(tx, request.attemptId))
      } catch (error) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', `the attempt row could not be read: ${describe(error)}`), meta)
      }
      if (attempt === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `no attempt "${request.attemptId}" exists to continue`), meta)
      }
      const decision = deps.decisions()?.getDecision(request.decisionId)
      if (decision === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `decision "${request.decisionId}" cannot be read`), meta)
      }
      // The pure guard is the same decision the delivery already made, re-read
      // durably: the wait is open, the decision answered at the revision the
      // delivery recorded, and both name each other and this attempt.
      const refusal = attemptResumeRefusal({
        attempt,
        wait,
        decision,
        decisionRevision: request.decisionRevision,
      })
      if (refusal !== undefined) {
        return fail(new MyWorkError('TASK_CONFLICT', `attempt "${request.attemptId}" may not resume: ${refusal}`, {
          details: { attemptId: request.attemptId, decisionId: request.decisionId, reason: refusal },
        }), meta)
      }
      // Full T09 (plan 28 §B4): revalidate the attempt's durable work-type plan
      // against the plan its task declares now, **before** `resumeFromHuman` moves
      // anything. This is the primary check, and its placement is the point: it is
      // the only moment the attempt is still `waiting-human` and the wait still
      // `open`, so a refusal leaves both exactly as they were — no settlement, no
      // task move, no new attention reason. The delivery pass records the answer's
      // delivery as `unknown` through its existing path (the admitted message
      // cannot be recalled) with the existing `decision-delivery-unknown` artifact.
      // The read is delegated to the launch surface, which owns the task graph; a
      // launch surface that cannot answer refuses the resume rather than resuming
      // blind.
      let revalidated: Awaited<ReturnType<AttemptLaunch['revalidateWorkType']>>
      try {
        revalidated = await launch.revalidateWorkType(attempt.id)
      } catch (error) {
        return fail(
          new MyWorkError('ADAPTER_UNAVAILABLE', `the work-type plan of attempt "${attempt.id}" could not be revalidated: ${describe(error)}`),
          meta,
        )
      }
      if (!revalidated.ok) return fail(revalidated.error, meta)
      const at = deps.clock.now()
      const moved = waits.resumeFromHuman({
        attemptId: request.attemptId,
        authority: {
          attemptId: request.attemptId,
          expectedRevision: attempt.revision,
          controllerEpoch: attempt.controllerEpoch,
          expectedFence: attempt.fence,
          at,
        },
        decisionRevision: request.decisionRevision,
        meta,
      })
      if (!moved.ok) return fail(moved.error, meta)
      if (moved.value !== 'resumed' && moved.value !== 'already-running') {
        return fail(new MyWorkError('TASK_CONFLICT', `the wait of attempt "${request.attemptId}" answered "${moved.value}" instead of resuming`, {
          details: { attemptId: request.attemptId, outcome: moved.value, reason: 'wait-not-resumed' },
        }), meta)
      }
      // Only now is the attempt `running`: the observer can settle what it sees.
      // A tick must not block on the continued turn, so the observation is handed
      // to `trackWork`; without a tracker (tests) it is awaited and its answer
      // returned, which is the same code path one level down.
      const resumed: AttemptWaitResumeRequest = Object.freeze({
        attemptId: request.attemptId,
        sessionId: request.sessionId,
        decisionId: request.decisionId,
        decisionRevision: request.decisionRevision,
      })
      const observation = launch.resumeWaiting(resumed)
      const tracked = deps.trackWork
      if (tracked === undefined) {
        const observed = await observation
        return observed.ok ? ok(observed.value, meta) : fail(observed.error, meta)
      }
      try {
        tracked(observation)
      } catch (error) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', `the continuation observation could not be tracked: ${describe(error)}`), meta)
      }
      return ok(Object.freeze({ tracked: true, attemptId: request.attemptId, decisionId: request.decisionId }), meta)
    },
  })
}

/** What the durable yield probe reads. */
export interface AttemptRunYieldProbeDeps {
  /** The open controller store; the probe is a read and takes no transaction. */
  readonly store: () => MyWorkStore | undefined
}

/**
 * The durable probe the run port consults to tell a yield from a completion.
 *
 * MASTER D-19: the binding is the attempt, read from the existing
 * `human_decision.attempt_id` column — no new migration, no duplicated run/turn
 * checkpoint. The decision must have been created at or after the attempt row's
 * creation, which is the strongest floor left once the request-turn binding was
 * dropped: a question older than the attempt cannot be the one this run asked.
 *
 * The read refuses (throws) when no store is open, because the port maps a throw
 * to `state-unknown` — and a probe that answered "no decision" instead would turn
 * a broken composition into a settled attempt.
 * @param deps - the store resolver.
 * @returns the probe, frozen.
 */
export function createAttemptRunYieldProbe(deps: AttemptRunYieldProbeDeps): AttemptRunYieldProbe {
  if (typeof deps?.store !== 'function') throw new TypeError('dsh-mywork: the yield probe needs a store() resolver')
  return Object.freeze({
    async pendingForAttempt(attemptId: AttemptId): Promise<{ readonly decisionId: string; readonly createdAt: EpochMs } | undefined> {
      const store = deps.store()
      if (store === undefined) throw new Error('dsh-mywork: the attempt-run yield probe has no open store')
      return store.read(reader => {
        const row = reader.get(
          `SELECT decision.decision_id AS decision_id, decision.created_at AS created_at
             FROM ${HUMAN_DECISION_TABLE} AS decision
             JOIN attempt AS attempt ON attempt.attempt_id = decision.attempt_id
            WHERE decision.attempt_id = ? AND decision.state = 'pending' AND decision.created_at >= attempt.created_at
            ORDER BY decision.created_at DESC, decision.decision_id ASC
            LIMIT 1`,
          attemptId,
        )
        if (row === undefined) return undefined
        return Object.freeze({
          decisionId: String(row['decision_id']),
          createdAt: Number(row['created_at']),
        })
      })
    },
  })
}

/** One-line description of a thrown value. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
