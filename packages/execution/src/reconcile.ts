/**
 * Recovery of unfinished work (§49, §50).
 *
 * The saga already knows how to *finish* an unfinished claim (`recover`) and how
 * to *take one away* (`revoke`); what was missing was something that decides
 * when either is due. That is all this module is: one pass over the live state
 * of this workspace, driven by the injected clock and by nothing else.
 *
 * Two rules are the whole design:
 *
 * 1. **A lease that lapsed is not a licence to guess.** The attempt lease is a
 *    durable statement, never renewed, so an expired one means "nobody is
 *    authorized to settle this any more" — the pass revokes it, which is the only
 *    thing that frees the task's slot (`attempt_task_live_lease` is released by
 *    `settled_at` alone).
 * 2. **Unknown liveness is not dead liveness.** A pass that cannot tell whether
 *    an agent still exists leaves the attempt alone and says so in the report.
 *
 * The pass never starts work: it revokes and it reports. A task it touched is
 * escalated to `needs-attention` by the caller, and a human decides what happens
 * next — no second attempt is created here.
 *
 * ## What one pass does, in order
 *
 * 1. **Live attempts** (`saga.liveAttempts`) are considered against two facts and
 *    no others: the clock, and the liveness predicate. A lease that has not
 *    lapsed is left alone (`skipped` / `lease-live`); a lapsed lease whose agent
 *    cannot be classified is left alone (`skipped` / `liveness-unknown`, §5
 *    decision 2); a lapsed lease with a known verdict is taken away, and the task
 *    is escalated with `lease-lost-without-successor`.
 * 2. **Open sagas** (`saga.openIntents`) are finished through `saga.recover`,
 *    which chooses its own branch (`complete` / `create-attempt` /
 *    `revoke-claim` / `abandon-intent`) from what it observes. The pass never
 *    makes that choice itself and never reads the graph.
 *
 * The order is not cosmetic, and it is the one thing here that had to be probed
 * rather than reasoned about. `revoke` refuses a saga that is already terminal
 * (`claim-settled`), so a pass that recovered first would find every leftover
 * attempt of an open saga sitting behind a terminal intent: `recover` advances
 * `attempted → recovered` while leaving the attempt live, and the revocation that
 * follows is refused — the slot stays held and no escalation is ever raised. A
 * probe over the real saga shows exactly that (`recover: recovered`, then
 * `revoke: TASK_CONFLICT / claim-settled`, one live attempt left). Taking the
 * lease away first is also the honest order: the lease is the authority window,
 * and an authority that lapsed outranks an optimistic attempt to finish the saga
 * it belonged to. What remains for `recover` is then §49's own case — **a claim
 * without an attempt** — which is the one population the recovery path is for.
 *
 * ## Two ways to take a lapsed lease away, and why there are two
 *
 * The saga's state decides the mechanism, because `revoke` cannot serve both
 * populations:
 *
 * - **The saga is still open** (its operation is in `openIntents`) — the ordinary
 *   §49 leftover of a claim that stopped halfway. `saga.revoke` settles the
 *   attempt and closes the saga in one decision.
 * - **The saga already reached a terminal state** — the *mass* case: a normally
 *   claimed task whose worker died after §9 step 5, leaving a `completed` saga
 *   and a live attempt that `openIntents` no longer reports. `revoke` answers
 *   `TASK_CONFLICT` / `claim-settled` here and never reaches `settleAttempt`, so
 *   the lease is closed through `saga.settle` with `to: 'timed-out'` instead —
 *   the attempt's authority window lapsed with no successor, which is a timeout,
 *   not a failure.
 *
 * The settlement path needs a live controller epoch (`deps.epoch`), because
 * `settle` is the authoritative callback of a running attempt rather than a
 * decision about a saga. Without one the pass settles nothing and records
 * `skipped` / `epoch-unavailable`: an epoch it does not have is not an epoch it
 * may invent.
 *
 * One subtlety of that call is worth stating where it is made rather than only in
 * a report: `settle`'s ownership guard compares `meta.controllerEpoch` with the
 * attempt's recorded epoch by **equality** (`assertControllerEpoch`,
 * `core/src/guards.ts`), so a leftover from an earlier epoch is refused
 * `LEASE_LOST` when the *current* epoch is presented. A probe over the real saga
 * shows it: current epoch in the meta → `LEASE_LOST`, one live attempt left;
 * the attempt's own epoch in the meta → settled, `state: 'timed-out'`,
 * `settled_at` written. The pass therefore names the live leadership in
 * `authority.controllerEpoch` — that is who is acting — and the attempt's own
 * epoch in the operation identity, which is the only value the guard accepts.
 * The fence in `authority.expectedFence` remains the guard that actually protects
 * a task another worker has taken over: it is compared against the *task's*
 * current fence, and a moved task is refused `STALE_FENCE` before anything is
 * written.
 *
 * One clock reading and one epoch reading are taken for the whole pass, so every
 * entry and every decision cites the same instant and the same leadership.
 *
 * ## Typed outcomes (§6)
 *
 * `recovered` — `recover` returned `ok`; `why` is the terminal intent state it
 * reached (`completed`, `recovered`, `abandoned`, `revoked`), which is how a
 * caller can tell *which* branch settled the saga.
 * `revoked` — a lapsed lease was taken away; `why` is `lease-expired` (the agent
 * still exists) or `agent-gone` (it does not). The durable attempt row says which
 * mechanism ran: `revoked` for an open saga, `timed-out` for a terminal one.
 * `skipped` — the pass deliberately did nothing: `lease-live`, `liveness-unknown`,
 * or `epoch-unavailable`.
 * `refused` — the saga answered `Result` with `ok: false`; `why` is its error
 * code, and the pass carries on rather than raising.
 *
 * A thrown error is **not** a typed refusal: `ok: false` is an answer, a throw
 * is a call that did not complete, and inventing an entry for a fact the pass
 * did not observe is exactly what this module exists not to do. A throw
 * therefore propagates, and the activation that called the pass fails closed.
 *
 * `operations` counts the sagas this pass settled, `leases` the attempts it had
 * revoked; both are zero on a second pass over unchanged state. `entries` and
 * `attention` stay in this layer — the controller's lifecycle only ever sees the
 * two numbers.
 * @module
 */

import type {
  AttemptRecord,
  ClaimRecoveryAction,
  ClockPort,
  PlanDecision,
  WorkspaceId,
} from '@dsh-mywork/contracts'
import type { ClaimSaga } from './service.ts'

/** What one pass decided about one saga or one attempt. */
export interface RecoveryEntry {
  /** Whether the pass looked at an unfinished saga or at a live attempt. */
  readonly kind: 'claim' | 'attempt'
  /** Saga the decision belongs to. */
  readonly operationId: string
  /** Task the saga is about. */
  readonly taskId: string
  /** What the pass did. */
  readonly action: 'recovered' | 'revoked' | 'skipped' | 'refused'
  /** Why — a stable token, not prose, so a test can key off it. */
  readonly why: string
}

/** A task the pass wants a human to look at; never a new attempt. */
export interface RecoveryAttention {
  /** Task to escalate. */
  readonly taskId: string
  /** Saga whose attempt was taken away. */
  readonly operationId: string
  /** Attempt that was revoked, when the pass revoked one. */
  readonly attemptId?: string
  /** Reason from the closed catalogue (`contracts/src/board.ts`). */
  readonly reason: 'lease-lost-without-successor'
  /** Human-readable detail of the trigger. */
  readonly detail: string
}

/**
 * Result of one pass.
 *
 * `operations` and `leases` are the two numbers the controller's lifecycle
 * publishes and the only shape an activation report may carry; the entries and
 * the attention list stay in this layer.
 */
export interface RecoveryOutcome {
  /** Unfinished sagas this pass settled. */
  readonly operations: number
  /** Live attempts this pass revoked. */
  readonly leases: number
  /** One entry per saga or attempt the pass considered. */
  readonly entries: readonly RecoveryEntry[]
  /** Tasks the pass wants escalated. */
  readonly attention: readonly RecoveryAttention[]
}

/** Everything one pass reads or writes through. */
export interface ReconcilerDeps {
  /** The §9 saga façade: the only writer of claim state. */
  readonly saga: ClaimSaga
  /** Time source; a fake clock makes the pass deterministic in tests. */
  readonly clock: ClockPort
  /** Who decided, recorded on the revocation of a live attempt. */
  readonly decidedBy?: string
  /**
   * Whether the agent of an attempt still exists: `true` alive, `false` gone,
   * `undefined` unknown. Unknown means the pass leaves the attempt alone.
   */
  readonly liveness?: (agentId: string) => boolean | undefined
  /**
   * Current controller epoch; absent means the pass cannot authorize a
   * settlement. A lapsed lease of a saga that already reached a terminal state is
   * closed through `saga.settle`, which only a controller holding an epoch may
   * ask for — and a value the pass does not have is not a value it may invent.
   */
  readonly epoch?: () => number | undefined
  /** Restrict the pass to one workspace; absent means every workspace. */
  readonly workspaceId?: WorkspaceId
}

/** One recovery pass. */
export interface ClaimReconciler {
  /** Run the pass once. Repeating it on unchanged state changes nothing. */
  reconcile(): Promise<RecoveryOutcome>
}

/**
 * The `recover` literal of `ClaimRecoveryAction` (`contracts/src/claim.ts`).
 *
 * Kept as a typed constant rather than inlined so the value the pass sends is
 * the contract's, not a string this module invented: a rename in the contract
 * breaks the annotation here instead of silently sending an unknown action.
 */
const RECOVER: ClaimRecoveryAction = 'recover'

/** The `revoke` literal of `ClaimRecoveryAction` (`contracts/src/claim.ts`). */
const REVOKE: ClaimRecoveryAction = 'revoke'

/** Actor a pass that was not told otherwise records on its decisions. */
const DEFAULT_DECIDED_BY = 'reconciler'

/** Why the pass finishes an unfinished saga (recorded on the intent). */
const RECOVER_REASON = 'a claim left open by an earlier activation'

/** Why the pass takes a lapsed lease away while its agent still exists. */
const ALIVE_REASON = 'the attempt lease expired with no successor and the agent still exists'

/** Why the pass takes a lapsed lease away from an agent that is gone. */
const GONE_REASON = 'the attempt lease expired with no successor and the agent no longer exists'

/**
 * Correlation the pass records on a settlement of its own.
 *
 * A terminal saga is not in `openIntents`, and no method of the saga façade
 * exposes a terminal intent, so the pass never observed the correlation the
 * original claim carried. Naming its own — labelled as the recovery pass's — is
 * the honest answer; passing the operation id off as a correlation it read would
 * not be.
 */
const SETTLEMENT_CORRELATION_PREFIX = 'recovery:'

/** One entry, frozen so a caller cannot rewrite the pass's own report. */
function entry(
  kind: 'claim' | 'attempt',
  operationId: string,
  taskId: string,
  action: RecoveryEntry['action'],
  why: string,
): RecoveryEntry {
  return Object.freeze({ kind, operationId, taskId, action, why })
}

/**
 * Create the §49 recovery pass.
 * @param deps - saga, clock, liveness predicate, and scope.
 * @returns the pass; it writes nothing until `reconcile` is called.
 */
export function createReconciler(deps: ReconcilerDeps): ClaimReconciler {
  const decidedBy = deps.decidedBy ?? DEFAULT_DECIDED_BY

  /** One decision identity per call, citing the pass's single clock reading. */
  function decision(at: number, reason: string): PlanDecision {
    return Object.freeze({ decidedBy, reason, at })
  }

  /**
   * Consider one live attempt and take its lease away when both facts allow.
   *
   * The order of the tests is the design: the clock is asked first, so a healthy
   * lease never even consults the liveness predicate, and only a lapsed lease
   * reaches the "unknown ≠ dead" rule.
   * @param attempt - the live attempt as the pass observed it.
   * @param at - the pass's clock reading.
   * @param epoch - the pass's leadership reading, `undefined` when it has none.
   * @param open - operations whose saga is still open, as the pass observed them.
   * @param entries - report being built.
   * @param attention - escalations being built.
   * @returns `1` when this attempt was taken away, `0` otherwise.
   */
  async function considerAttempt(
    attempt: AttemptRecord,
    at: number,
    epoch: number | undefined,
    open: ReadonlySet<string>,
    entries: RecoveryEntry[],
    attention: RecoveryAttention[],
  ): Promise<number> {
    if (attempt.leaseExpiresAt > at) {
      // Still inside its window: a worker may legitimately hold this, and the
      // pass has no business asking whether it is alive.
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'skipped', 'lease-live'))
      return 0
    }

    const verdict = deps.liveness?.(attempt.agentId)
    if (verdict === undefined) {
      // §5 decision 2: unknown liveness is not dead liveness. The attempt is
      // left exactly as it is and the report says so, rather than the pass
      // choosing between two mistakes.
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'skipped', 'liveness-unknown'))
      return 0
    }

    const gone = verdict === false
    const why = gone ? 'agent-gone' : 'lease-expired'
    const reason = gone ? GONE_REASON : ALIVE_REASON

    // The saga's state picks the mechanism. `revoke` is the decision path for a
    // saga that still owes work; a saga that already ended cannot be revoked at
    // all (`claim-settled`, and it never reaches `settleAttempt`), so its leftover
    // lease is closed through the settlement callback instead.
    const stillOpen = open.has(attempt.operationId)
    let result
    if (stillOpen) {
      result = await deps.saga.revoke({
        operationId: attempt.operationId,
        action: REVOKE,
        decision: decision(at, reason),
      })
    } else {
      if (epoch === undefined) {
        // A settlement is an act of the live leadership, and an epoch the pass
        // does not have is not one it may invent.
        entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'skipped', 'epoch-unavailable'))
        return 0
      }
      result = await deps.saga.settle({
        authority: {
          attemptId: attempt.id,
          expectedRevision: attempt.revision,
          // Who is acting: the leadership the pass runs under.
          controllerEpoch: epoch,
          // What actually guards the task: `settle` compares this with the
          // *task's* current fence, so a task another worker has taken over is
          // refused `STALE_FENCE` before anything is written.
          expectedFence: attempt.fence,
          at,
        },
        // The authority window lapsed with no successor: that is a timeout, not
        // a failure of the work.
        to: 'timed-out',
        meta: Object.freeze({
          operationId: attempt.operationId,
          correlationId: `${SETTLEMENT_CORRELATION_PREFIX}${attempt.operationId}`,
          // The attempt's own epoch, which is the only value `settle`'s ownership
          // guard accepts — see the module comment.
          controllerEpoch: attempt.controllerEpoch,
        }),
      })
    }

    if (!result.ok) {
      // A typed refusal is an answer about this attempt, not a reason to stop
      // looking at the others.
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'refused', result.error.code))
      return 0
    }
    entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'revoked', why))
    attention.push(
      Object.freeze({
        taskId: attempt.taskId,
        operationId: attempt.operationId,
        attemptId: attempt.id,
        reason: 'lease-lost-without-successor',
        detail: `attempt ${attempt.id} held a lease that lapsed at ${attempt.leaseExpiresAt}; it was `
          + `${stillOpen ? 'revoked' : 'settled as timed-out'} `
          + `(agent ${attempt.agentId} ${gone ? 'no longer exists' : 'still exists'})`,
      }),
    )
    return 1
  }

  return {
    async reconcile(): Promise<RecoveryOutcome> {
      // One reading of the clock and one of the leadership for the whole pass:
      // every decision below cites the same instant and the same epoch, so the
      // report describes one observation of the world rather than a sequence of
      // them, and a fake clock makes the pass repeatable.
      const at = deps.clock.now()
      const epoch = deps.epoch?.()
      const entries: RecoveryEntry[] = []
      const attention: RecoveryAttention[] = []
      let operations = 0
      let leases = 0

      // The sagas that still owe work, read before the leases so the pass can tell
      // a leftover whose saga is still open from one whose saga already ended —
      // the two need different mechanisms.
      const open = new Set(deps.saga.openIntents(deps.workspaceId).map(intent => intent.operationId))

      // Leases first: a lapsed authority is taken away before anything tries to
      // finish the saga it belonged to, because a saga that reached a terminal
      // state can no longer be revoked (`claim-settled`) and its slot would stay
      // held. See the module comment for the probe behind this order.
      for (const attempt of deps.saga.liveAttempts(deps.workspaceId)) {
        leases += await considerAttempt(attempt, at, epoch, open, entries, attention)
      }

      // Then the sagas still open — §49's "claim without an attempt", which
      // `recover` finishes through its own branch, and which is read fresh so the
      // sagas the lease pass just took away are no longer in it.
      for (const intent of deps.saga.openIntents(deps.workspaceId)) {
        const result = await deps.saga.recover({
          operationId: intent.operationId,
          action: RECOVER,
          decision: decision(at, RECOVER_REASON),
        })
        if (!result.ok) {
          entries.push(entry('claim', intent.operationId, intent.taskId, 'refused', result.error.code))
          continue
        }
        operations += 1
        entries.push(entry('claim', intent.operationId, intent.taskId, 'recovered', result.value.state))
      }

      return Object.freeze({
        operations,
        leases,
        entries: Object.freeze(entries),
        attention: Object.freeze(attention),
      })
    },
  }
}
