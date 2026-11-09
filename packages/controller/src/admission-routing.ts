/**
 * §9 routing of a scheduler decision, behind the ADR020 admission gate (step 4).
 *
 * A tick decides, and a decision is a **proposal**: the scheduler derives it from
 * the state it reads and never reads the event payload
 * (`packages/scheduler/src/service.ts:9-11`), so an unchanged state yields the
 * same decision on the next tick. This module is the one place where such a
 * decision stops being a proposal and becomes work: it reads the gate, reads the
 * revision the claim is guarded by, mints the operation identity of the claim, and
 * hands the whole thing to §9's saga. The decision itself stays observable where
 * it was — `admission-journal.ts` still records every admission — and this module
 * records what became of it.
 *
 * **The order is the contract, and the gate is first.** `admitting()` is read
 * before anything else is resolved, read, or written, so a closed gate (a durable
 * hold, a lost lease, a shutdown) costs exactly one call and produces exactly one
 * recorded outcome — no saga lookup, no revision read, no `claim`. A gate that
 * cannot be read at all is *not* an open gate: the routing fails closed and
 * records `CLAIM_FAILED`.
 *
 * **Nothing a deployment can produce is thrown.** A closed gate, a `review`
 * decision, an uncomposed claim path, a graph that refuses, a graph that answers a
 * malformed task, a saga that refuses with a typed `Result`, and a saga that
 * throws are all *outcomes*: each becomes one {@link AdmissionRouteEntry} and
 * `admit` returns normally. Throwing would fail the tick
 * (`packages/scheduler/src/service.ts:410-429`) and a tick that fails for one bad
 * decision never sends the rest of its plan — so the failure mode here is a
 * counter (`stats().byCode`), never an exception. That includes the recording
 * path itself: a clock, a ring, or a diagnostic stream that fails after the claim
 * has already happened costs at most **that one outcome's record** — a lost line
 * when only the stream is gone, the whole record when the clock or the ring is —
 * and nothing else: the tick stays healthy, because a rejected sink would stop
 * work the saga has already claimed. Only a dependency that cannot work at all is
 * a `TypeError`, and it is raised at **composition** time, before a single
 * decision is routed.
 *
 * **`review` is unrouted, not claimed.** §9's saga moves a *task*
 * (`execution/src/service.ts:918`) and creates an attempt holding a lease, which
 * is mutually exclusive with a live review. The path that does exist —
 * `ReviewQueue.claimReview` — takes a review revision and a review actor a
 * `SchedulerAdmission` does not carry (design §6), so a review decision is
 * recorded `unrouted` with `CLAIM_UNROUTED_KIND` rather than silently dropped.
 *
 * **The operation key is a function of the decision, never of the tick.** It is
 * `scheduler-claim:<taskId>:r<expectedRevision>:<agentId>`
 * ({@link schedulerClaimOperationId}), so two ticks that derive the same decision
 * mint the same `operationId` and the saga answers the second call with the
 * outcome it already recorded instead of starting a second attempt — while a
 * revision that moved mints a new key, which is what supersedes the previous
 * attempt rather than stranding it (design §7). No counter, clock, or random
 * value takes part.
 *
 * The ring retains the last {@link ADMISSION_ROUTING_CAPACITY} outcomes of a
 * controller's life, oldest first, and counts what the window evicted — a decision
 * that falls out of it is not work that was lost, exactly as in the journal.
 * Diagnostics (opt-in) write one line per recorded outcome, with the prefix
 * `dsh-mywork: admission routing `, which collides with none of the families
 * `scripts/smoke.mjs:233-262` pins.
 *
 * Frozen interface (§10.1): the constants, the entry and stats shapes, the narrow
 * claim port, the dependency shape, the factory, and the operation key are fixed
 * by the step-4 design.
 * @module
 */

import type {
  AgentId,
  AttemptId,
  ClaimCommand,
  ClaimOutcome,
  ClockPort,
  EpochMs,
  FenceToken,
  OperationId,
  OperationMeta,
  Result,
  ReviewId,
  Revision,
  SchedulerAdmission,
  SchedulerKick,
  SchedulerPlan,
  SchedulerWorkKind,
  TaskGraphPort,
  TaskId,
  WorkspaceId,
  WorkType,
} from '@dsh-mywork/contracts'
import { isWorkType } from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'
import type { SchedulerAdmitPort } from '@dsh-mywork/scheduler'

/** Outcomes the routing ring retains when the caller names no capacity. */
export const ADMISSION_ROUTING_CAPACITY = 64

/** Default attempt lease window (15 minutes); nothing expires it today (design §4/§8). */
export const DEFAULT_ATTEMPT_LEASE_MS = 900_000

/** What became of one decision. */
export type AdmissionRouteOutcome = 'routed' | 'deferred' | 'refused' | 'unrouted'

/**
 * The codes this module names itself, in the frozen §10.1 order.
 *
 * A refusal carries one of these, a canonical §42 code this module raises for an
 * answer it cannot use (`CONTRACT_MISMATCH`), or the saga's own `error.code`
 * verbatim — {@link AdmissionRoutingStats.byCode} counts whatever was recorded,
 * which is the honest list of what happened.
 */
export const ADMISSION_ROUTING_CODES: readonly string[] = Object.freeze([
  'ADAPTER_UNAVAILABLE',
  'CLAIM_PATH_UNAVAILABLE',
  'CLAIM_FAILED',
  'CLAIM_UNROUTED_KIND',
])

/** One recorded outcome: the decision, the key it was routed under, and what happened. */
export interface AdmissionRouteEntry {
  /** The routing's clock reading at the moment of recording. */
  readonly at: EpochMs
  /** What asked for the tick the decision belongs to. */
  readonly kick: SchedulerKick
  /** Kind of work the decision carried. */
  readonly kind: SchedulerWorkKind
  /** Workspace the decision named. */
  readonly workspaceId: WorkspaceId
  /** Task the decision named. */
  readonly taskId: TaskId
  /** Review the decision named; present on review admissions only. */
  readonly reviewId?: ReviewId
  /** Identity the decision assigned the work to. */
  readonly agentId: AgentId
  /** Operation key the claim was minted under; absent before one was minted. */
  readonly operationId?: OperationId
  /** What became of the decision. */
  readonly outcome: AdmissionRouteOutcome
  /** Why it was refused or unrouted; absent on a routed or deferred outcome. */
  readonly code?: string
  /** Why exactly this outcome, human-readable. */
  readonly reason: string
  /** Attempt the saga created, when it created one. */
  readonly attemptId?: AttemptId
  /** Fence token of that attempt. */
  readonly fence?: FenceToken
}

/** Everything the routing has seen: the outcome counters and what the window evicted. */
export interface AdmissionRoutingStats {
  /** Decisions a §9 claim accepted. */
  readonly routed: number
  /** Decisions the gate held: no saga was resolved and no revision was read. */
  readonly deferred: number
  /** Decisions refused, whatever the code: the graph, the contract, the path, or the saga. */
  readonly refused: number
  /** Decisions left unrouted: `kind:'review'`, whose path belongs to `ReviewQueue.claimReview`
   * rather than to the §9 saga (a claim would move the task against a live worker attempt). */
  readonly unrouted: number
  /** Decisions the ADR020 gate held. Equal to `deferred` while the gate is its only source. */
  readonly heldByGate: number
  /** Every code ever recorded, counted across evictions, not only inside the window. */
  readonly byCode: Readonly<Record<string, number>>
  /** Outcomes the ring still holds: `min(recorded, capacity)`. */
  readonly retained: number
  /** Outcomes later ones evicted: `recorded - retained`; not work that was lost. */
  readonly dropped: number
  /** Size of the retained window. */
  readonly capacity: number
}

/** The narrow §9 port the router needs: `claim`, and nothing else of the saga. */
export interface SchedulerClaimPort {
  /** {@inheritDoc ClaimSaga.claim} */
  claim(command: ClaimCommand): Promise<Result<ClaimOutcome>>
}

/** What {@link createAdmissionRouting} needs. */
export interface AdmissionRoutingDeps {
  /** The §9 saga; lazy, because a passive controller has none at all. */
  readonly claims: () => SchedulerClaimPort | undefined
  /** The task graph — the source of `expectedRevision`; the same lazy proxy a tick reads. */
  readonly graph: TaskGraphPort
  /** Whether work may be admitted right now (ADR020 hold, leasing, shutdown). */
  readonly admitting: () => boolean
  /** Controller epoch, when the deployment has one. */
  readonly epoch?: () => number | undefined
  /** Attempt lease window; defaults to {@link DEFAULT_ATTEMPT_LEASE_MS}. */
  readonly leaseMs?: number
  /** Time source: the only clock this module reads. */
  readonly clock: ClockPort
  /** Write one line per recorded outcome to stderr. Default false. */
  readonly diagnostics?: boolean
}

/** The routing of one controller epoch. */
export interface AdmissionRouting {
  /** The sink a tick hands its decisions to; it never rejects. */
  readonly admit: SchedulerAdmitPort
  /** The retained outcomes, oldest first, as a fresh frozen array of frozen entries. */
  entries(): readonly AdmissionRouteEntry[]
  /** A frozen snapshot of the counters. */
  stats(): AdmissionRoutingStats
}

/** Code recorded when the task graph cannot answer at all. */
const CODE_ADAPTER_UNAVAILABLE = 'ADAPTER_UNAVAILABLE'

/** Code recorded when no §9 saga is composed: a passive controller routes nothing. */
const CODE_CLAIM_PATH_UNAVAILABLE = 'CLAIM_PATH_UNAVAILABLE'

/** Code recorded when the routing itself, or the saga it called, failed by throwing. */
const CODE_CLAIM_FAILED = 'CLAIM_FAILED'

/** Code recorded for a decision left unrouted: `kind:'review'`, which is
 * `ReviewQueue.claimReview`'s work, not the §9 saga's — a claim would move the task
 * against a live worker attempt. */
const CODE_CLAIM_UNROUTED_KIND = 'CLAIM_UNROUTED_KIND'

/** Canonical §42 code recorded when the graph answered a task this router cannot use. */
const CODE_CONTRACT_MISMATCH = 'CONTRACT_MISMATCH'

/** Reason recorded when the gate is closed. */
const REASON_ADMISSION_HELD = 'admission-held'

/**
 * Reason recorded for a review decision: the review path is composed, and it belongs to
 * `ReviewQueue.claimReview` rather than to the §9 saga — a claim would take the task away
 * from a live worker, since a live attempt and a live review of one task are mutually
 * exclusive (`packages/execution/src/review-queue.ts:1780-1791`).
 */
const REASON_REVIEW_NOT_CLAIMED_THROUGH_SAGA = 'review-not-claimed-through-saga'

/** Reason recorded when the saga accepted the claim. */
const REASON_CLAIM_ACCEPTED = 'claim-accepted'

/** Correlation of every routed claim: one workflow, one correlation (design §3). */
const CLAIM_CORRELATION_ID = 'scheduler-claim'

/** Prefix of every diagnostic line; none of the six families `scripts/smoke.mjs` pins. */
const DIAGNOSTIC_PREFIX = 'dsh-mywork: admission routing '

/** What one decision became, before it is recorded. */
interface RoutingDecision {
  /** The outcome. */
  readonly outcome: AdmissionRouteOutcome
  /** Why it was refused or unrouted. */
  readonly code?: string
  /** Why exactly this outcome. */
  readonly reason: string
  /** Operation key, present once one was minted. */
  readonly operationId?: OperationId
  /** Attempt the saga created. */
  readonly attemptId?: AttemptId
  /** Fence of that attempt. */
  readonly fence?: FenceToken
}

/**
 * Operation key of one decision (design §7): `scheduler-claim:<taskId>:r<revision>:<agentId>`.
 *
 * A pure function of the decision, so a repeated tick that derives the same
 * decision reaches the same saga. A counter, a clock reading, or a random value
 * here would start a second saga and strand the first attempt (design §7), which
 * is exactly the defect the key exists to prevent.
 * @param input - the task, the revision observed for it, and the agent that would work it.
 * @returns the operation id the claim is minted under.
 */
export function schedulerClaimOperationId(input: {
  readonly taskId: TaskId
  readonly expectedRevision: number
  readonly agentId: AgentId
}): OperationId {
  return `scheduler-claim:${input.taskId}:r${input.expectedRevision}:${input.agentId}`
}

/** One refusal, carrying the operation key when one was already minted. */
function refused(code: string, reason: string, operationId?: OperationId): RoutingDecision {
  return {
    outcome: 'refused',
    code,
    reason,
    ...(operationId === undefined ? {} : { operationId }),
  }
}

/** Message of a thrown value, without assuming it is an `Error`. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What a non-object answer looks like in a reason. */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return `a ${typeof value}`
}

/** The revision a graph answer carries, or the reason it cannot be used. */
type ObservedRevision =
  | { readonly valid: true; readonly revision: Revision }
  | { readonly valid: false; readonly reason: string }

/**
 * Read the revision out of the task the graph answered with.
 *
 * The graph is a boundary: a task that is not a task, a task about another id, or
 * a revision that is not a revision is `CONTRACT_MISMATCH`, never a key built out
 * of `undefined`.
 * @param answer - what `graph.get(taskId)` answered.
 * @param taskId - the task the answer must be about.
 */
function revisionOf(answer: unknown, taskId: TaskId): ObservedRevision {
  if (answer === null || typeof answer !== 'object') {
    return { valid: false, reason: `the task graph answered ${describe(answer)} instead of a task` }
  }
  const task = answer as { readonly id?: unknown; readonly revision?: unknown }
  if (typeof task.id !== 'string' || task.id.length === 0) {
    return { valid: false, reason: `the task graph answered the task "${taskId}" without an id` }
  }
  if (task.id !== taskId) {
    return { valid: false, reason: `the task graph answered about "${task.id}" instead of "${taskId}"` }
  }
  if (typeof task.revision !== 'number' || !Number.isSafeInteger(task.revision) || task.revision < 0) {
    return {
      valid: false,
      reason: `the task graph answered revision ${String(task.revision)} for "${taskId}"`,
    }
  }
  return { valid: true, revision: task.revision }
}

/**
 * Read the work type out of the task the graph answered with (full T09; plan 28
 * §B2).
 *
 * This route is where the §9 claim that **creates the attempt** is issued, so the
 * plan has to be decided from the task this route already read and carried on the
 * `ClaimCommand`; otherwise the attempt row records no plan and every non-`code`
 * launch would mismatch the row it was minted from. Only a readable value is
 * passed:
 *
 * - the projection's per-card `workTypeProblem` marker means the reserved metadata
 *   key is unreadable, and the composed sink's launch precheck refuses that
 *   decision before the routing runs — this route does not invent a plan for it;
 * - absent stays absent, the documented `absent ⇒ code` rule every pre-T09 task
 *   relies on.
 * @param answer - what `graph.get(taskId)` answered.
 * @returns the readable work type, or `undefined` when there is none to pass.
 */
function workTypeOf(answer: unknown): WorkType | undefined {
  if (answer === null || typeof answer !== 'object') return undefined
  const task = answer as { readonly workType?: unknown; readonly workTypeProblem?: unknown }
  if (task.workTypeProblem !== undefined) return undefined
  return isWorkType(task.workType) ? task.workType : undefined
}

/**
 * Read the saga's answer.
 *
 * The port is typed, but it is still a boundary: an answer this module cannot read
 * is recorded as a refusal, never thrown at the tick, and the operation key is
 * kept on every branch so a saga that wrote an intent before failing stays
 * findable.
 * @param answer - what `claim()` answered.
 * @param operationId - the key the answer belongs to.
 */
function outcomeOf(answer: unknown, operationId: OperationId): RoutingDecision {
  const reply = answer as { readonly ok?: unknown; readonly value?: unknown; readonly error?: unknown } | null
  if (reply !== null && typeof reply === 'object' && reply.ok === true && typeof reply.value === 'object' && reply.value !== null) {
    const value = reply.value as ClaimOutcome
    return {
      outcome: 'routed',
      reason: REASON_CLAIM_ACCEPTED,
      operationId,
      ...(value.attemptId === undefined ? {} : { attemptId: value.attemptId }),
      ...(value.fence === undefined ? {} : { fence: value.fence }),
    }
  }
  if (reply !== null && typeof reply === 'object' && reply.ok === false) {
    const failure = (reply.error ?? undefined) as { readonly code?: unknown; readonly message?: unknown } | undefined
    return {
      outcome: 'refused',
      code: typeof failure?.code === 'string' && failure.code.length > 0 ? failure.code : CODE_CLAIM_FAILED,
      reason: typeof failure?.message === 'string' && failure.message.length > 0
        ? failure.message
        : 'the claim saga refused without a message',
      operationId,
    }
  }
  return refused(CODE_CLAIM_FAILED, 'the claim path answered neither an outcome nor a refusal', operationId)
}

/** Collapse a message onto one line, so a diagnostic is one line per outcome. */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, '\\n')
}

/** The diagnostic line of one recorded outcome. */
function lineOf(entry: AdmissionRouteEntry): string {
  return [
    entry.outcome,
    `kind=${entry.kind}`,
    `workspace=${entry.workspaceId}`,
    `task=${entry.taskId}`,
    ...(entry.reviewId === undefined ? [] : [`review=${entry.reviewId}`]),
    `agent=${entry.agentId}`,
    ...(entry.operationId === undefined ? [] : [`operation=${entry.operationId}`]),
    ...(entry.attemptId === undefined ? [] : [`attempt=${entry.attemptId}`]),
    ...(entry.fence === undefined ? [] : [`fence=${entry.fence}`]),
    ...(entry.code === undefined ? [] : [`code=${entry.code}`]),
    `reason=${oneLine(entry.reason)}`,
  ].join(' ')
}

/**
 * Build the §9 routing of one controller's decisions.
 *
 * Every runtime failure is an outcome recorded in the ring; nothing here throws
 * for a decision, however bad it is.
 * @param deps - the gate, the saga, the graph, the clock, and the attempt lease.
 * @returns the routing, frozen.
 * @throws {TypeError} when a dependency is malformed: a `leaseMs` that is not a
 *   positive safe integer, a graph without `get`, an `admitting` or `claims` that
 *   is not a function, an `epoch` that is not a function, or a clock without
 *   `now`. All are composition mistakes with no domain outcome, so none is a
 *   status the caller could inspect.
 */
export function createAdmissionRouting(deps: AdmissionRoutingDeps): AdmissionRouting {
  if (deps === null || typeof deps !== 'object') {
    throw new TypeError('dsh-mywork: admission routing needs its dependencies')
  }
  const { claims, graph, admitting, clock } = deps
  if (typeof admitting !== 'function') {
    throw new TypeError('dsh-mywork: admission routing needs an admitting() resolver')
  }
  if (typeof claims !== 'function') {
    throw new TypeError('dsh-mywork: admission routing needs a lazy claims resolver')
  }
  if (graph === null || typeof graph !== 'object' || typeof graph.get !== 'function') {
    throw new TypeError('dsh-mywork: admission routing needs a task graph exposing get()')
  }
  if (clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: admission routing needs a clock exposing now()')
  }
  if (deps.epoch !== undefined && typeof deps.epoch !== 'function') {
    throw new TypeError('dsh-mywork: admission routing needs epoch to be a resolver when one is given')
  }
  const leaseMs = deps.leaseMs ?? DEFAULT_ATTEMPT_LEASE_MS
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
    throw new TypeError(
      `dsh-mywork: an attempt lease must be a positive safe integer of milliseconds, received ${String(leaseMs)}`,
    )
  }
  const diagnostics = deps.diagnostics === true

  // The ring holds only the outcomes actually retained: it grows with them, not
  // with `capacity`, so no window is allocated before it is used. `next` is the
  // slot the next outcome takes, which is also the oldest retained slot once the
  // ring has wrapped.
  const ring: (AdmissionRouteEntry | undefined)[] = []
  let next = 0
  let recorded = 0
  let routed = 0
  let deferred = 0
  let refusedCount = 0
  let unrouted = 0
  let heldByGate = 0
  const byCode = new Map<string, number>()

  /** Outcomes the window still holds; `recorded` until the ring wraps. */
  function retainedCount(): number {
    return recorded < ADMISSION_ROUTING_CAPACITY ? recorded : ADMISSION_ROUTING_CAPACITY
  }

  function entries(): readonly AdmissionRouteEntry[] {
    const held = retainedCount()
    const oldest = recorded > ADMISSION_ROUTING_CAPACITY ? next : 0
    const ordered: AdmissionRouteEntry[] = []
    for (let offset = 0; offset < held; offset += 1) {
      const entry = ring[(oldest + offset) % ADMISSION_ROUTING_CAPACITY]
      // Every slot inside the retained window was written by `record`; this guard
      // is what `noUncheckedIndexedAccess` requires, not a reachable state.
      if (entry !== undefined) ordered.push(entry)
    }
    return Object.freeze(ordered)
  }

  function stats(): AdmissionRoutingStats {
    const retained = retainedCount()
    return Object.freeze({
      routed,
      deferred,
      refused: refusedCount,
      unrouted,
      heldByGate,
      byCode: Object.freeze(Object.fromEntries(byCode)),
      retained,
      dropped: recorded - retained,
      capacity: ADMISSION_ROUTING_CAPACITY,
    })
  }

  /**
   * Decide one admission, reading every input from the source the design names.
   *
   * The order is the design's order and is observable: a closed gate returns
   * before the saga is resolved, and a decision without a saga returns before the
   * graph is read.
   * @param admission - the decision.
   */
  async function route(admission: SchedulerAdmission): Promise<RoutingDecision> {
    // Step 1: the gate, alone and first. A gate that cannot be read is not an open
    // gate: the routing fails closed, and no saga, graph, or revision is touched.
    let open: boolean
    try {
      open = admitting()
    } catch (error) {
      return refused(CODE_CLAIM_FAILED, `the admission gate could not be read: ${messageOf(error)}`)
    }
    if (!open) return { outcome: 'deferred', reason: REASON_ADMISSION_HELD }

    // Step 2: only worker work is routed through the §9 saga in this slice (design §6). A
    // review is stated as unrouted rather than pushed through a claim that would move the
    // task and hold a lease against a live worker attempt — the review path is composed and
    // owned by `ReviewQueue.claimReview` (`packages/execution/src/review-queue.ts:1780-1791`).
    if (admission.kind !== 'worker') {
      return {
        outcome: 'unrouted',
        code: CODE_CLAIM_UNROUTED_KIND,
        reason: REASON_REVIEW_NOT_CLAIMED_THROUGH_SAGA,
      }
    }

    // Step 3: the §9 saga, resolved lazily — a passive controller has none, and
    // that costs nothing: no graph read, no write.
    let claimPath: SchedulerClaimPort | undefined
    try {
      claimPath = claims()
    } catch (error) {
      return refused(CODE_CLAIM_FAILED, `the claim path could not be resolved: ${messageOf(error)}`)
    }
    if (claimPath === undefined) {
      return refused(CODE_CLAIM_PATH_UNAVAILABLE, 'the claim path is not composed in this controller')
    }

    // Step 4: the revision the claim is guarded by. The tick observed one before
    // handing the decision over and the pure scheduler drops it
    // (`core/src/scheduler.ts:405-420`), so it is re-read here — and a revision
    // that moved between the tick and this read is what the saga reports as
    // `STALE_REVISION`, which is the correct outcome rather than a race to hide.
    let answer: unknown
    try {
      answer = await graph.get(admission.taskId)
    } catch (error) {
      return refused(CODE_ADAPTER_UNAVAILABLE, messageOf(error))
    }
    const observed = revisionOf(answer, admission.taskId)
    if (!observed.valid) return refused(CODE_CONTRACT_MISMATCH, observed.reason)
    // Full T09 (plan 28 §B2): the plan is decided from the same task read this
    // route already paid for, and travels on the claim so the attempt row records
    // it durably. Unreadable stays unpassed: the composed precheck refuses that
    // decision before this route is reached.
    const workType = workTypeOf(answer)

    // Step 5: mint. The key is the decision (§7); the epoch is the deployment's,
    // and an absent epoch is an absent field — the saga records its own zero.
    const operationId = schedulerClaimOperationId({
      taskId: admission.taskId,
      expectedRevision: observed.revision,
      agentId: admission.agentId,
    })
    let meta: OperationMeta
    try {
      const epoch = deps.epoch?.()
      meta = defineOperationMeta({
        operationId,
        correlationId: CLAIM_CORRELATION_ID,
        expectedRevision: observed.revision,
        ...(typeof epoch === 'number' ? { controllerEpoch: epoch } : {}),
      })
    } catch (error) {
      return refused(
        CODE_CLAIM_FAILED,
        `the operation identity could not be minted: ${messageOf(error)}`,
        operationId,
      )
    }

    // Step 6: claim. Every input here is named by the design and read from a
    // source, never invented: the decision names the task, the workspace, and the
    // agent — `claimant` is that agent, because the graph's assignee, the attempt's
    // `agent_id`, and `reconcileClaim` all name one identity (design §3).
    const command: ClaimCommand = {
      taskId: admission.taskId,
      workspaceId: admission.workspaceId,
      claimant: admission.agentId,
      expectedRevision: observed.revision,
      agentId: admission.agentId,
      leaseMs,
      // Full T09 (plan 28 §B2): the durable plan of the attempt this claim creates
      // (absent ⇒ `code`, the pre-T09 rule). The saga writes it in the same INSERT
      // that mints the attempt, so launch/resume compare a recorded plan instead of
      // re-deriving one from mutable task metadata.
      ...(workType === undefined ? {} : { workType }),
      meta,
    }
    let reply: Result<ClaimOutcome>
    try {
      reply = await claimPath.claim(command)
    } catch (error) {
      // A saga that threw may still have written an intent; the key is recorded so
      // the row it left behind is findable (design §6).
      return refused(CODE_CLAIM_FAILED, messageOf(error), operationId)
    }

    // Step 7.
    return outcomeOf(reply, operationId)
  }

  /** Record one outcome: the ring, the counters, and — when asked for — one line. */
  function record(admission: SchedulerAdmission, plan: SchedulerPlan, decision: RoutingDecision): void {
    const entry: AdmissionRouteEntry = Object.freeze({
      at: clock.now(),
      kick: plan.kick,
      kind: admission.kind,
      workspaceId: admission.workspaceId,
      taskId: admission.taskId,
      ...(admission.reviewId === undefined ? {} : { reviewId: admission.reviewId }),
      agentId: admission.agentId,
      ...(decision.operationId === undefined ? {} : { operationId: decision.operationId }),
      outcome: decision.outcome,
      ...(decision.code === undefined ? {} : { code: decision.code }),
      reason: decision.reason,
      ...(decision.attemptId === undefined ? {} : { attemptId: decision.attemptId }),
      ...(decision.fence === undefined ? {} : { fence: decision.fence }),
    })
    ring[next] = entry
    next = (next + 1) % ADMISSION_ROUTING_CAPACITY
    recorded += 1
    if (decision.outcome === 'routed') {
      routed += 1
    } else if (decision.outcome === 'deferred') {
      deferred += 1
      if (decision.reason === REASON_ADMISSION_HELD) heldByGate += 1
    } else if (decision.outcome === 'refused') {
      refusedCount += 1
    } else {
      unrouted += 1
    }
    // Codes are counted outside the window on purpose: the window evicts entries,
    // not facts, and `byCode` is how a code a controller hit an hour ago is still
    // visible after 64 later outcomes.
    if (decision.code !== undefined) byCode.set(decision.code, (byCode.get(decision.code) ?? 0) + 1)
    if (diagnostics) process.stderr.write(`${DIAGNOSTIC_PREFIX}${lineOf(entry)}\n`)
  }

  const admit: SchedulerAdmitPort = {
    /** {@inheritDoc SchedulerAdmitPort.admit} */
    async admit(admission: SchedulerAdmission, plan: SchedulerPlan): Promise<void> {
      let decision: RoutingDecision
      try {
        decision = await route(admission)
      } catch (error) {
        // Last resort: `route` already turns every outcome a deployment can
        // produce into a decision, so arriving here means the routing module
        // itself failed. That is recorded, never rethrown (§8).
        decision = refused(CODE_CLAIM_FAILED, messageOf(error))
      }
      // Recording has a guard of its own, and it is not the same guard: by the
      // time it runs the claim has already happened. **How much is lost depends on
      // where the failure lands**, and the two cases are not one:
      //
      // - a **clock** that refuses to read (the entry carries `at`) or a **ring or
      //   counter** write that throws loses the record entirely — the outcome is
      //   in no `entries()`, in no `stats()`, and on no stream;
      // - a **diagnostic stream** that is gone (EPIPE) loses only the line: `record`
      //   writes the ring and the counters before it writes the line, so that
      //   outcome stays observable — which is what the stream test asserts.
      //
      // Either way the cost is bounded to this one decision and the tick stays
      // healthy. Letting the failure out instead would reject `admit`, and
      // `runTick` counts a rejected sink as a failed tick, rethrows, and never
      // sends the rest of that plan (`packages/scheduler/src/service.ts:410-429`):
      // one unwritable record would stop work that the saga has already claimed.
      // A record may be lost; a tick is not, and that trade is stated here rather
      // than swallowed in silence.
      try {
        record(admission, plan, decision)
      } catch {
        // Deliberately empty: see the comment above. There is nothing left to
        // write to — the failure may be the stream itself.
      }
    },
  }

  return Object.freeze({ admit, entries, stats })
}
