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
 * Since `R-80` the pass also **finishes** one thing, and the distinction is the
 * whole of why that is not a violation of the rule above: a binding whose attempt
 * already settled, and whose process stopped before the head write, is closed with
 * the head a witness says was read. Nothing is started — the settlement is durable
 * before the pass looks at it, the timestamp is the settlement's own, and the
 * statement is the same `settleAttemptWorktree` the worker would have made. What
 * separates the two is that the pass may not *observe* the head itself: without a
 * witness that says one was read it writes nothing and counts the binding in
 * `headsUnwitnessed`.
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
 * 3. **Unsettled bindings of settled attempts** (`listUnsettledHeads`) are closed
 *    through `settleAttemptWorktree` when a witness says a head was read, and
 *    counted otherwise. This step runs last because it is the only one that
 *    depends on what the two before it left behind: an attempt this same pass
 *    settled is part of the population it considers.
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
 * `epoch-unavailable`, or — `R-80` — `head-unwitnessed` /
 * `head-witness-unreadable` for a binding it could not repair, and
 * `head-already-settled` for one another activation repaired first.
 * `recovered` — the saga answered `ok`; for the binding step (`R-80`) the pass
 * itself finished the completion and `why` is `head-restored`.
 * `refused` — the saga answered `Result` with `ok: false`, or the call itself
 * threw (the second exception below); `why` is its error code — or `claim-threw`
 * when the throw carried none — and the pass carries on rather than raising.
 *
 * A thrown error is **not** a typed refusal: `ok: false` is an answer, a throw
 * is a call that did not complete, and inventing an entry for a fact the pass
 * did not observe is exactly what this module exists not to do. A throw
 * therefore propagates, and the activation that called the pass fails closed.
 *
 * There are two deliberate exceptions, and neither is a hole in that rule. The
 * first is a throw from the **witness reader** (`heads`), absorbed per binding.
 * That call does not decide anything — its whole meaning is "a witness says a head
 * was read" — and its failure is a fact the pass can state truthfully: no witness
 * spoke. The alternative, failing the activation, would turn a report artifact
 * that aged out of retention (or a reader whose evidence is unreadable) into an
 * outage that also blocks the revocations of step 1, which have nothing to do with
 * it. The pass writes nothing on that answer, and it is not silent: the binding
 * lands in `headsUnwitnessed` and in `entries`.
 *
 * The second is a throw from a **saga mutation** (`recover`, `revoke`, or `settle`),
 * absorbed per intent or attempt. The rule above is what makes the exception necessary
 * rather than merely convenient: a throw leaves the intent open, so the next
 * activation meets the same intent and throws in the same place — a pass that
 * propagated would not fail once, it would keep the controller from ever
 * activating again. One intent's refusal also has no business stopping the lease
 * revocations or the other intents, which owe nothing to it. What is absorbed is
 * exactly that one call, and any throw it raises — including an infrastructure
 * refusal such as a closed store or a transaction that could not begin — while
 * everything outside it keeps the rule: a throw from `openIntents`, from the
 * reads or from the head-healing step below still rejects
 * the pass. Nothing is invented and nothing is hidden: the entry names the code
 * the throw carried (`claim-threw` when it carried none), `operations` does not
 * grow, the intent stays open, and this pass writes nothing durable on that path.
 * A refusal does not stay inside the report either (`R-89`): it earns an
 * `attention` record as well, which the controller escalates to `needs-attention`
 * under the catalogue value `claim-recovery-refused`. That write is the escalator's,
 * not this pass's — the pass owes the request, and a pass that swallowed a refusal
 * *and* named nobody would leave the poisoned intent for every later activation to
 * meet in silence. `entries` still never leave this layer; the request does.
 *
 * `operations` counts the sagas this pass settled, `leases` the attempts it had
 * revoked, `headsHealed` the bindings it finished, `headsUnwitnessed` the ones it
 * could not; all four are zero on a second pass over unchanged state. `entries`
 * and `attention` stay in this layer — the controller's lifecycle only ever sees
 * the numbers.
 * @module
 */

import type {
  AttemptId,
  AttemptRecord,
  ClaimOutcome,
  ClaimRecoveryAction,
  ClockPort,
  ControllerEpoch,
  EpochMs,
  NeedsAttentionReason,
  PlanDecision,
  Result,
  WorkspaceId,
} from '@dsh-mywork/contracts'
import { ATTEMPT_WAIT_LEASE_MS, GIT_SHA_LENGTH } from '@dsh-mywork/contracts'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type { ClaimSaga } from './service.ts'
import { readAttempt } from './store.ts'
import type { AttemptWaitStore } from './wait-store.ts'
import { listUnsettledHeads, settleAttemptWorktree } from './worktree-store.ts'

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
  /** Saga the escalation is about: the attempt taken away, or the refused intent. */
  readonly operationId: string
  /** Attempt the record names, when the pass knows one: revoked, or the intent's own. */
  readonly attemptId?: string
  /** Reason from the closed catalogue (`contracts/src/board.ts`). */
  readonly reason: NeedsAttentionReason
  /** Human-readable detail of the trigger. */
  readonly detail: string
}

/**
 * Result of one pass.
 *
 * `operations` and `leases` are the two numbers the controller's lifecycle
 * publishes and the only shape an activation report may carry; the entries and
 * the attention list stay in this layer.
 *
 * `headsHealed` and `headsUnwitnessed` are the two numbers `R-80` adds, and they
 * are additive: a caller that reads only the first two is unaffected. They are
 * both here — and not just the first — because a pass that cannot repair a binding
 * has to be able to say so: silence about a window is the one outcome the design
 * forbids.
 */
export interface RecoveryOutcome {
  /** Unfinished sagas this pass settled. */
  readonly operations: number
  /** Live attempts this pass revoked. */
  readonly leases: number
  /** Bindings this pass finished by writing the head a witness had read. */
  readonly headsHealed: number
  /**
   * Bindings the pass could not repair because no witness said a head was read.
   *
   * Counted, never written: §49 may not invent a head, and the negative control of
   * `R-80` is exactly a deployment whose attempts settle without one.
   */
  readonly headsUnwitnessed: number
  /** One entry per saga or attempt the pass considered. */
  readonly entries: readonly RecoveryEntry[]
  /** Tasks the pass wants escalated. */
  readonly attention: readonly RecoveryAttention[]
}

/**
 * Reader of the head a witness says was **read** for one attempt (`R-80`).
 *
 * A resolver in the same form as `gate-runner`'s `HeadReader`: an async function
 * from an identifier to the reading, not an object with a method. It exists
 * because the answer is not derivable from the state this module reads — the
 * report of the attempt (`worker-report-<attemptId>`, whose body carries
 * `worktree.headShaRead` exactly when a reader answered) is evidence, and reading
 * evidence is the composition's business, not the pass's.
 *
 * An answer of `undefined` is the statement "no witness says a head was read" —
 * the ordinary case of a deployment that mounts no head reader — and the pass
 * repairs nothing on it. A reader that throws, or that answers something which is
 * not a git object name, is **not** a crash of the pass: an unreadable witness is
 * a witness that does not speak, so the binding is counted in
 * `headsUnwitnessed` and named in `entries` instead (see `witnessFor`). The
 * direction of that choice is deliberate — the pass refuses to write on doubt —
 * and the count is what keeps it from being silent.
 */
export type ReconcileHeadReader = (attemptId: AttemptId) => Promise<string | undefined>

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
  /**
   * Resolver of the store the bindings are read and written through (`R-80`).
   *
   * Optional and additive, resolved per pass for the same reason `epoch` is a
   * function: the composition opens its store with the activation, so a value
   * captured when the reconciler was built could name a store that is no longer
   * the one this pass may write to. A pass composed without it has no population
   * to observe and counts no heads — that is the pre-`R-80` pass, not a silent one.
   */
  readonly store?: () => MyWorkStore | undefined
  /**
   * Reader of the witnessed head (`R-80`); absent means this deployment has no
   * witness seam mounted and every unsettled binding is counted as unwitnessed.
   */
  readonly heads?: ReconcileHeadReader
  /**
   * Durable human waits (T08-C, plan 24 §7.4). When composed, each pass renews
   * the lease of every open wait — or adopts it under a newer epoch — before it
   * considers leases, so the reaper below never finds a lapsed question.
   */
  readonly waits?: AttemptWaitStore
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
 * Token a thrown `recover` earns when the throw carries no usable code.
 *
 * Deliberately not a code from the contract's closed set: the pass did not observe
 * a typed refusal, and dressing one up as a refusal the saga never produced is the
 * fabrication this module exists not to commit.
 */
const CLAIM_THREW = 'claim-threw'

/**
 * The catalogue value a refused claim intent escalates with (`R-89`).
 *
 * A named constant rather than a literal at the call site, in the form
 * `STALL_REASON` uses (`stall.ts:37`): the value belongs to the contract, so a
 * rename in the catalogue breaks this annotation instead of escalating a reason
 * no reader of the board knows.
 */
const RECOVERY_REFUSAL_REASON: NeedsAttentionReason = 'claim-recovery-refused'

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

/**
 * A git object name — the same reading of "a head" the worker makes, so a witness
 * that answers anything else is not mistaken for one.
 */
const HEAD_SHA_PATTERN = new RegExp(`^[0-9a-f]{${GIT_SHA_LENGTH}}$`)

/**
 * What a witness says about one binding (`R-80`).
 *
 * `head` is present exactly when a usable reading exists, and `why` is the stable
 * token the binding's entry carries either way — the step has no answer that is
 * not reported.
 */
interface HeadWitness {
  /** Head to write, as the witness answered it. */
  readonly head?: string
  /** Token of the entry this binding earns. */
  readonly why: 'head-restored' | 'head-unwitnessed' | 'head-witness-unreadable'
}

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
 * The code a value thrown by `recover` carries, or {@link CLAIM_THREW} when it
 * carries none.
 *
 * The read is structural rather than `instanceof`, for the same reason
 * `refusalShape` in `service.ts` is: every package here bundles its own
 * dependencies, so an error raised inside the saga's bundle is not an instance of
 * the class this module imported, and an `instanceof` test would report a named
 * refusal as anonymous. A value that is not an object, or whose `code` is not a
 * non-empty string, is named by the fallback token instead of a code this module
 * guessed.
 * @param error - value thrown by the saga's `recover`.
 * @returns the code to record on the intent's entry.
 */
function thrownCode(error: unknown, fallback = CLAIM_THREW): string {
  if (typeof error === 'object' && error !== null) {
    const { code } = error as { readonly code?: unknown }
    if (typeof code === 'string' && code.length > 0) return code
  }
  return fallback
}

/**
 * The escalation request one refused intent earns, beside its `entries` record
 * (`R-89`).
 *
 * The two refusal branches of the recovery loop below differ only in where the
 * token comes from — a throw, or a `Result` — and the record a human reads must
 * not differ with them, so both build it here: the same task, the same operation,
 * the attempt only when the intent has one, and the same token the entry carries
 * (`why` there, `detail` here). An intent the pass could not settle is exactly the
 * fact a human has to see, and `entries` never leave this layer.
 * @param intent - the intent whose recovery was refused.
 * @param code - the refusal token: `thrownCode(error)`, or `result.error.code`.
 * @returns the frozen request the controller's escalator carries.
 */
function refusalAttention(
  intent: { readonly operationId: string; readonly taskId: string; readonly attemptId?: string },
  code: string,
  reason: NeedsAttentionReason = RECOVERY_REFUSAL_REASON,
): RecoveryAttention {
  return Object.freeze({
    taskId: intent.taskId,
    operationId: intent.operationId,
    // Absent, not empty: an intent that never reached §9 step 3 has no attempt to
    // name, and the escalator's own metadata omits the field for the same reason.
    ...(intent.attemptId === undefined ? {} : { attemptId: intent.attemptId }),
    reason,
    detail: `the recovery of "${intent.operationId}" was refused with ${code}`,
  })
}

/** Counters of one waiting-lease pass (T08-C). */
export interface WaitingLeasePass {
  /** Waits whose lease was extended. */
  readonly renewed: number
  /** Waits transferred to a newer controller epoch. */
  readonly adopted: number
}

/** What {@link renewWaitingAttempts} reads. */
export interface WaitingLeaseInput {
  /** The durable waits. */
  readonly waits: AttemptWaitStore
  /** Clock reading of the pass. */
  readonly at: EpochMs
  /** Epoch of the controller holding the lease; absent means nobody may adopt. */
  readonly currentEpoch?: ControllerEpoch
  /** Lease window to extend to; the contract default when absent. */
  readonly leaseMs?: number
  /** Restrict the pass to one workspace; absent means every workspace. */
  readonly workspaceId?: WorkspaceId
}

/**
 * Renew the leases of open human waits, and adopt those left by an earlier epoch
 * (T08-C, plan 24 §7.4).
 *
 * A wait is bounded by its decision's deadline, not by a model lease: the
 * controller that holds leadership keeps the wait's lease ahead of the reaper, so
 * a human question can stay open for days without the attempt being revoked as
 * stalled. A wait recorded under an older epoch is transferred to the current one
 * first — renewal under a stale epoch changes nothing, because every write is
 * compare-and-set on the epoch — and the adoption itself renews the lease.
 *
 * Renewal is only due in the last third of the lease window, so a repeated pass
 * does not write on unchanged state (`wait > lease interval` stays cheap). Both
 * operations are the store's own compare-and-set; a row that moved is skipped,
 * never forced.
 * @param input - the waits, the clock reading, the leadership, and the bounds.
 * @returns how many waits were renewed and how many adopted.
 */
export function renewWaitingAttempts(input: WaitingLeaseInput): WaitingLeasePass {
  const leaseMs = input.leaseMs ?? ATTEMPT_WAIT_LEASE_MS
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) return Object.freeze({ renewed: 0, adopted: 0 })
  const renewBefore = input.at + Math.floor(leaseMs / 3)
  const epoch = input.currentEpoch
  let renewed = 0
  let adopted = 0
  for (const wait of input.waits.openWaits(input.workspaceId)) {
    if (epoch !== undefined && wait.controllerEpoch !== epoch) {
      // Only a strictly newer epoch may take a wait over; an older one has lost
      // leadership and must not renew what it no longer owns.
      if (epoch > wait.controllerEpoch && input.waits.adopt({
        attemptId: wait.attemptId,
        fromEpoch: wait.controllerEpoch,
        toEpoch: epoch,
        at: input.at,
        leaseMs,
      })) {
        adopted += 1
      }
      continue
    }
    if (wait.leaseExpiresAt >= renewBefore) continue
    if (input.waits.renew({
      attemptId: wait.attemptId,
      fence: wait.fence,
      controllerEpoch: wait.controllerEpoch,
      at: input.at,
      leaseMs,
    })) renewed += 1
  }
  return Object.freeze({ renewed, adopted })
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
    // A human question is bounded by its decision's deadline, not by a model
    // lease: the reaper must never revoke a wait, or a person taking a day to
    // answer would silently kill the attempt §7.4 promises to continue. An
    // expired wait is closed by the human-wait lifecycle, which settles the
    // attempt as `timed-out` with the catalogue reason in one ordered pass.
    if (attempt.state === 'waiting-human') {
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'skipped', 'waiting-human'))
      return 0
    }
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
    try {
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

    } catch (error) {
      const code = thrownCode(error, 'attempt-threw')
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'refused', code))
      attention.push(refusalAttention({ ...attempt, attemptId: attempt.id }, code, 'attempt-recovery-refused'))
      return 0
    }
    if (!result.ok) {
      // A typed refusal is an answer about this attempt, not a reason to stop
      // looking at the others.
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'refused', result.error.code))
      attention.push(refusalAttention({ ...attempt, attemptId: attempt.id }, result.error.code, 'attempt-recovery-refused'))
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

  /**
   * The head a witness says was read for one attempt (`R-80`).
   *
   * Three answers, and the difference between them is the whole gate: a head, or
   * the reason no head may be written. `undefined` is the *silence* of a deployment
   * that mounts no witness — an answer, not a failure — and it is counted apart from
   * a reader that threw or answered something which is not a git object name. The
   * reader is asked once per binding and outside any transaction:
   * `MyWorkStore.transaction` takes a synchronous body, and reading evidence is I/O
   * this pass does not own.
   *
   * Neither of the two failures is allowed to become an exception of the pass: see
   * the module comment for why the direction is "count it" rather than "fail
   * closed" here. They are distinguished in the report because "this deployment
   * mounts no witness" and "this witness could not be read" are different
   * operational facts.
   * @param attemptId - attempt whose binding is being repaired.
   * @returns the head to write, or the token naming why none may be.
   */
  async function witnessFor(attemptId: AttemptId): Promise<HeadWitness> {
    const reader = deps.heads
    // No reader mounted is the same statement to this step as a reader that
    // answers nothing: no witness says a head was read.
    if (reader === undefined) return Object.freeze({ why: 'head-unwitnessed' })
    let answered: unknown
    try {
      answered = await reader(attemptId)
    } catch {
      return Object.freeze({ why: 'head-witness-unreadable' })
    }
    // Silence is the ordinary answer of a deployment with no head reader: no
    // witness says a head was read. It is a statement, not a failure.
    if (answered === undefined) return Object.freeze({ why: 'head-unwitnessed' })
    // Anything else that is not a git object name is a reader that did not answer
    // the question it was asked.
    if (typeof answered !== 'string' || !HEAD_SHA_PATTERN.test(answered)) {
      return Object.freeze({ why: 'head-witness-unreadable' })
    }
    return Object.freeze({ head: answered, why: 'head-restored' })
  }

  /**
   * Finish every binding whose attempt settled without a written head (`R-80`).
   *
   * The population is `listUnsettledHeads`, and the write is the same statement
   * the worker's own settlement makes, so a repaired binding is
   * indistinguishable from one written in the moment: `settleAttemptWorktree`
   * decides whether it is the first writer (its `settled_at IS NULL` guard), and
   * the stamp is `attempt.settled_at` — the settlement's own reading, never the
   * pass's clock. A repeated pass therefore finds an empty population and changes
   * nothing.
   *
   * The two refusals are what the step owes the reader of its report: a binding
   * nobody witnessed and one another activation finished first are counted and
   * named, because the pass may not repair either one silently.
   * @param store - the store the pass resolved for this activation.
   * @param entries - report being built.
   * @returns how many bindings were finished, and how many could not be.
   */
  async function healUnsettledHeads(
    store: MyWorkStore,
    entries: RecoveryEntry[],
  ): Promise<{ readonly healed: number; readonly unwitnessed: number }> {
    const population = store.transaction(tx => listUnsettledHeads(tx, deps.workspaceId))
    let healed = 0
    let unwitnessed = 0
    for (const row of population) {
      // The attempt is read first because it answers two questions at once: it
      // names the entry, and its settlement stamp is what the binding is finished
      // with. The join in the population query already proved that a row exists —
      // an attempt that vanished under it is not a state this pass may repair, and
      // there is nothing to name in a report either.
      const attempt = store.transaction(tx => readAttempt(tx, row.attemptId))
      const settledAt = attempt?.settledAt
      if (attempt === undefined || settledAt === undefined) continue
      const witness = await witnessFor(row.attemptId)
      const head = witness.head
      if (head === undefined) {
        unwitnessed += 1
        entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'skipped', witness.why))
        continue
      }
      // The guarded statement is the compare-and-set: `false` means the binding is
      // no longer unsettled — another activation reached it between the population
      // read and this write — and the pass did not do the work it is counting.
      const written = store.transaction(tx => settleAttemptWorktree(tx, row.attemptId, head, settledAt))
      if (!written) {
        entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'skipped', 'head-already-settled'))
        continue
      }
      healed += 1
      entries.push(entry('attempt', attempt.operationId, attempt.taskId, 'recovered', witness.why))
    }
    return Object.freeze({ healed, unwitnessed })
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

      // A durable human wait is renewed — or adopted under the new epoch — before
      // the lease pass, so the loop below finds no lapsed question to revoke and a
      // leader change cannot strand one (T08-C, plan 24 §7.4). This is bookkeeping,
      // not state change: no entry is recorded for it.
      if (deps.waits !== undefined) {
        renewWaitingAttempts({
          waits: deps.waits,
          at,
          ...(epoch === undefined ? {} : { currentEpoch: epoch }),
          ...(deps.workspaceId === undefined ? {} : { workspaceId: deps.workspaceId }),
        })
      }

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
        // A saga mutation whose failure is absorbed instead of
        // propagated — the second deliberate exception of the module comment. The
        // catch is deliberately this narrow: a throw from the read above or from the
        // healing step below still rejects the pass.
        let result: Result<ClaimOutcome>
        try {
          result = await deps.saga.recover({
            operationId: intent.operationId,
            action: RECOVER,
            decision: decision(at, RECOVER_REASON),
          })
        } catch (error) {
          // The saga left this intent open, and the pass may not finish it. The
          // refusal is named, counted as nothing, and the remaining intents — and
          // the revocations that already ran — are not held hostage by it. It is
          // also escalated (see the module comment): the entry states the refusal
          // for this layer, the request carries it to a human.
          const code = thrownCode(error)
          entries.push(entry('claim', intent.operationId, intent.taskId, 'refused', code))
          attention.push(refusalAttention(intent, code))
          continue
        }
        if (!result.ok) {
          entries.push(entry('claim', intent.operationId, intent.taskId, 'refused', result.error.code))
          attention.push(refusalAttention(intent, result.error.code))
          continue
        }
        operations += 1
        entries.push(entry('claim', intent.operationId, intent.taskId, 'recovered', result.value.state))
      }

      // Last, the bindings of attempts that already ended (`R-80`). This step
      // starts nothing: the settlement it completes is durable before the pass
      // looks, and it is read after the two steps above so an attempt this very
      // pass settled is part of the population it considers rather than a window
      // left for the next activation.
      const store = deps.store?.()
      let headsHealed = 0
      let headsUnwitnessed = 0
      if (store !== undefined) {
        const heads = await healUnsettledHeads(store, entries)
        headsHealed = heads.healed
        headsUnwitnessed = heads.unwitnessed
      }

      return Object.freeze({
        operations,
        leases,
        headsHealed,
        headsUnwitnessed,
        entries: Object.freeze(entries),
        attention: Object.freeze(attention),
      })
    },
  }
}
