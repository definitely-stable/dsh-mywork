/**
 * The review path of a deployment (W-REVIEW): a settled attempt becomes a queued
 * review, and a deployment verdict becomes a decision (§14, §18.3, §19, §28).
 *
 * `ReviewQueue` (`packages/execution/src/review-queue.ts:646-692`) is complete and
 * was reached by tests alone: nothing in `packages/**` requested a review, claimed
 * one, or ruled on one. This module is that caller, and it is deliberately shaped
 * by four refusals rather than by fallbacks.
 *
 * - **The trigger is durable state, never a launch outcome.** A caller who saw
 *   `AttemptLaunchRecord.outcome === 'launched'` learned only that the worker ran — not
 *   that the attempt settled in `completed`: `attempt-launch.ts:572-589` returns
 *   `launched` for `failed`/`cancelled` too (`packages/contracts/src/attempt-run.ts:31-37`).
 *   {@link ReviewLaunch.afterSettle} therefore re-reads the attempt row through
 *   the store and requires `state === 'completed'`; anything else is a typed
 *   `deferred`, because a review queued for an attempt that never finished would
 *   strand its task in `awaiting-review` with no way out (the gates of an
 *   unfinished attempt do not exist — `worker.ts:866`).
 * - **`awaiting-review` is two hops away, and only this layer walks them.**
 *   `assigned → executing` is produced by no line of `packages/**` (every writer of
 *   `graph.transition` targets `assigned`: `service.ts:782,1233`), and
 *   `awaiting-review` is reachable only from `executing`
 *   (`packages/core/src/task.ts:54-55`). The walk is the one
 *   `tests/worker-no-done.test.mjs:244-256` describes: the pure machine decides the
 *   edge and the graph applies it against the revision it holds. **`done` is never
 *   written here, on any hop.**
 * - **The task is a second aggregate, and every verdict walks it *into* the
 *   review.** `rule` moves the task `awaiting-review → reviewing` before the claim
 *   is taken, for all three verdicts, because `reviewing` alone has an edge to each
 *   state a verdict leads to (`reviewing → approved`/`changes-requested`/
 *   `needs-attention`), while `awaiting-review → changes-requested` does not exist
 *   (`packages/core/src/task.ts:56-57`). An approval walks it on to `approved`
 *   (the integrator reads that state off the *task*, `integrator.ts:699-706`); the
 *   move **out** of `reviewing` for `reject`/`escalate` is the queue's own.
 * - **What cannot be assembled is refused, not invented.** The references of an attempt are produced by its run
 *   and by nothing else: no line of `packages/**` writes a `diff` artifact, the `attempt` table has no reference
 *   columns, and they exist outside the run only because `AttemptLaunchRecord.artifactRefs` carries them here
 *   (`R-74`, D6). A settle that names none is refused **before the seam is asked**, because this module
 *   reconstructs nothing from durable state and fabricates no bytes; the references it holds reach the deployment
 *   through {@link ReviewEvidencePort}, a seam in the shape of step 6's `attemptContext`, and the one artifact no
 *   run produces — the `diff` — is the deployment's statement, refused rather than invented (design §6.4).
 *
 * A repeat is answered, not repeated: `afterSettle` remembers the review it queued
 * per `(attemptId, headSha)` and a second call for the same pair returns the same
 * review without walking the graph again, while the queue's own `requestReview`
 * idempotency (`review-queue.ts:1692-1711`) covers a second process. `rule` is
 * revision-guarded like every queue command: each step is applied against the
 * revision the queue holds, so a caller that re-reads after `STALE_REVISION`
 * resumes exactly where the previous attempt stopped.
 *
 * The verdict itself is the deployment's: no review session is started here, no
 * model is asked, and `ReviewRunScope`/`scopeOf` (`review-queue.ts:608-637`,
 * `:1497-1518`) keep the production consumer they had — none (D6, E-21).
 * @module
 */

import {
  HUMAN_GATES,
  MYWORK_ERROR_CODES,
  NEEDS_ATTENTION_REASONS, resolveWorkTypePlan,
  type ArtifactRef,
  type AttemptId,
  type AttemptRecord,
  type BudgetLimits,
  type ClockPort,
  type ControllerEpoch,
  type EpochMs,
  type HumanGate,
  type MyWorkErrorCode,
  type MyWorkErrorShape,
  type NeedsAttentionReason,
  type OperationMeta,
  type Result,
  type ReviewFindings,
  type ReviewId,
  type ReviewState,
  type Revision,
  type SchedulerEventType,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type TaskState, type WorkType,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, isCounter, ok, requiresWorktree, transitionTask } from '@dsh-mywork/core'
import {
  readAttempt, type ApproveReviewCommand, type RejectReviewCommand,
  type ReviewActor,
  type ReviewApprovalOutcome,
  type ReviewEscalationOutcome,
  type ReviewEvidenceInput,
  type ReviewProgress,
  type ReviewQueue,
  type ReviewRejectionOutcome,
  type ReviewRequestOutcome,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

/**
 * The §16.2 events the review path produces.
 *
 * Each literal sits on a line of its own because that line is the anchor the
 * producer inventory names (`tests/scheduler-events.test.mjs:350-361`): an anchor
 * has to carry the literal **in code**, so a documentation line quoting the event
 * would not satisfy it. `review.requested` is produced by the transition into
 * `awaiting-review`, whose domain event the pure machine appends
 * (`packages/core/src/task.ts:378-385`); `review.rejected` is produced by the
 * reject flow of {@link ReviewLaunch.rule}. Neither is `.kick`ed here: this module
 * performs the transitions and records the event beside the outcome, and the
 * scheduler's own delivery stays where it was (§16.2).
 */
export const REVIEW_EVENT_BY_OUTCOME: Readonly<Record<'requested' | 'rejected', SchedulerEventType>> =
  Object.freeze({
    requested: 'review.requested',
    rejected: 'review.rejected',
  })

/** What became of one step of the review path. */
export type ReviewLaunchOutcome =
  /** A review was queued for a completed attempt (or already was: the repeat answers with it). */
  | 'requested'
  /** A verdict was ruled and the task and the review moved with it. */
  | 'ruled'
  /** Nothing was done and the caller may ask again: the attempt has not settled as `completed`. */
  | 'deferred'
  /** This deployment cannot perform the step; nothing was written. */
  | 'refused'
  /** The step threw while it was being applied. */
  | 'failed'

/** One step of the review path, as the surface records it. */
export interface ReviewLaunchRecord {
  /** Clock reading of the record. */
  readonly at: EpochMs
  /** Task the step was about. */
  readonly taskId: TaskId
  /** Attempt the step was about. */
  readonly attemptId: AttemptId
  /** What became of it. */
  readonly outcome: ReviewLaunchOutcome
  /** Machine-readable reason; a code from §42 whenever the step was refused or deferred. */
  readonly code?: string
  /** Human-readable reason. */
  readonly reason: string
  /** Review the step queued or ruled, when it reached one. */
  readonly reviewId?: ReviewId
  /** §16.2 event the step produced, when the transition that produces it happened here. */
  readonly event?: SchedulerEventType
}

/** Counters over every step this launch performed, evictions included. */
export interface ReviewLaunchStats {
  /** Steps that queued a review (a repeat of one included). */
  readonly requested: number
  /** Steps that ruled a verdict. */
  readonly ruled: number
  /** Steps held back by durable state. */
  readonly deferred: number
  /** Steps this deployment could not perform. */
  readonly refused: number
  /** Steps that threw. */
  readonly failed: number
  /** Records the ring still holds. */
  readonly records: number
  /** Records later ones evicted; not steps that were lost. */
  readonly evicted: number
  /** Every code ever recorded, counted. */
  readonly byCode: Readonly<Record<string, number>>
}

/**
 * What one settled attempt hands the review path.
 *
 * The task, the attempt, and the workspace are what a review of the attempt is
 * about; the meta is the operation identity every hop and every queue command
 * carries, so one settle is one correlatable operation (§9); the references are
 * what the run produced, and they are the only place this module can get them.
 */
export interface ReviewSettleRequest {
  /** Task the attempt worked on. */
  readonly taskId: TaskId
  /** Attempt that settled. */
  readonly attemptId: AttemptId
  /** Workspace the attempt belongs to. */
  readonly workspaceId: WorkspaceId
  /** Operation identity of the settle. */
  readonly meta: OperationMeta
  /**
   * The artifacts the attempt's run produced, as
   * {@link AttemptLaunchRecord.artifactRefs} carried them out of the worker (D6).
   *
   * Optional in the type, and deliberately: a settle is also made by callers that
   * never ran an attempt (a retry of a queue step, a deployment tool), and a
   * required field would turn "this caller holds no references" into a composition
   * that does not compile instead of into the typed refusal it is. What is *not*
   * optional is the consequence — with no references (absent, empty, or not a list)
   * `afterSettle` queues nothing and says so, because this module reconstructs
   * none from durable state and fabricates none.
   */
  readonly artifactRefs?: readonly ArtifactRef[]
}

/**
 * What the evidence seam is asked for.
 *
 * Structurally the settle request plus the references the run produced. The seam is
 * the deployment's own, so it knows its store, its workspace, and where its
 * artifacts live — but *which* artifacts an attempt produced is a fact only the run
 * holds, and one this module refuses to re-derive (R-74, D6).
 */
export interface ReviewEvidenceRequest {
  /** Task the attempt worked on. */
  readonly taskId: TaskId
  /** Attempt the evidence is about. */
  readonly attemptId: AttemptId
  /** Workspace the attempt belongs to. */
  readonly workspaceId: WorkspaceId
  /** Operation identity of the assemble. */
  readonly meta: OperationMeta
  /**
   * The artifacts the run produced, exactly as {@link AttemptLaunchRecord.artifactRefs}
   * carried them out of the worker.
   *
   * Required here, unlike the settle request's copy: `afterSettle` asks a seam only
   * when it holds a non-empty set, so a seam that is asked at all is asked with the
   * run's own references. Turning them into the queue's `ReviewEvidenceInput`
   * (`review-queue.ts:313-326`) is the seam's work: the `context-snapshot`, the
   * `worker-report`, and the `gate-result[]` of the run are among them, and the
   * `diff` — which no line of `packages/**` produces (design §6.4) — is the
   * deployment's statement, made by the seam or refused by it, never invented here.
   */
  readonly artifactRefs: readonly ArtifactRef[]
  /** Durable work type of the attempt, when resolved (used to select Git vs non-diff review assembly). */
  readonly workType?: WorkType
}

/**
 * The deployment's side of the evidence door (§19, §32, R-74).
 *
 * `ReviewEvidenceInput` (`review-queue.ts:313-326`) requires the diff, the worker's
 * own report, and the frozen context snapshot as artifact references, plus the
 * `gate-result` records the run was judged by. The run's references now reach this
 * seam — {@link ReviewEvidenceRequest.artifactRefs} carries them unmodified (D6) —
 * so nothing here has to be re-read from durable state to find them. What is still
 * produced by nothing in `packages/**` is the `diff`, and the `attempt` table still
 * carries no reference columns (`packages/execution/src/schema.ts:120-133`), so the
 * composition injects this seam, exactly as step 6 injected `AttemptContextPort`: a
 * deployment that can state the missing artifact states it, and one that cannot
 * refuses instead of inventing bytes (design §6.4). A `Result` rather than a bare
 * value, so a seam that cannot answer says why instead of returning a package full
 * of holes.
 */
export interface ReviewEvidencePort {
  /**
   * Assemble the artifact references of one attempt's review.
   * @param request - the task, the attempt, the workspace, and the operation identity.
   * @returns the queue's own evidence input, or a typed refusal.
   */
  assemble(request: ReviewEvidenceRequest): Promise<Result<ReviewEvidenceInput>>
}

/**
 * One deployment verdict over a queued review.
 *
 * The first eight members are the frozen surface; the five after them are the
 * inputs the queue's own reject and escalate commands require and the frozen shape
 * does not spell out. Each is named here rather than derived, because guessing one
 * would be exactly the invention this module refuses: a verdict whose inputs are
 * absent is answered with `CONTRACT_MISMATCH`, never with a default.
 *
 * `worktree` is spelled as the queue's own command field
 * (`ApproveReviewCommand['worktree']`, `ReviewWorktree` in
 * `packages/execution/src/review-queue.ts:303-310`) rather than as a look-alike
 * declared here: it is the type the queue will compare against its claim.
 */
export interface ReviewRuleRequest {
  /** Review to decide. */
  readonly reviewId: ReviewId
  /** Revision the caller observed; a mismatch is `STALE_REVISION`. */
  readonly expectedRevision: Revision
  /** What the deployment decided. */
  readonly verdict: 'approve' | 'reject' | 'escalate'
  /** Who is deciding, with its provenance; the queue judges its independence (§13.4, §31). */
  readonly actor: ReviewActor
  /** Findings of a rejection; the review machine refuses a rejection without them (§18.3). */
  readonly findings?: ReviewFindings
  /** The checkout the artifact is re-read from before an approval (§19). */
  readonly worktree?: ApproveReviewCommand['worktree']
  /** One line of human context, recorded in the launch record and shown to a human. */
  readonly reason?: string
  /** Operation identity of the verdict. */
  readonly meta: OperationMeta
  /** §28 gate a human decides; required by `escalate`. */
  readonly gate?: HumanGate
  /** Why the task needs attention, from the closed catalogue; required by `reject` and `escalate`. */
  readonly attentionReason?: NeedsAttentionReason
  /** What the human is being asked, in one line; `escalate` defaults to {@link ReviewRuleRequest.reason}. */
  readonly detail?: string
  /** Controller epoch the new attempt of a rejection belongs to (§17). */
  readonly controllerEpoch?: ControllerEpoch
  /** Lease window of the new attempt of a rejection, in milliseconds. */
  readonly leaseMs?: number
  /** The task's §30 limits; `maxAttempts` bounds the review loops a rejection may consume. */
  readonly budget?: BudgetLimits
}

/** Everything the review path drives. */
export interface ReviewLaunchDeps {
  /** The open controller store, resolved per call: it exists only while this controller leads. */
  readonly store: () => MyWorkStore | undefined
  /** The task graph, read for the revision and moved through the pure machine. */
  readonly graph: TaskGraphPort
  /** The review queue, resolved per call; absent means this deployment queues no review. */
  readonly queue: () => ReviewQueue | undefined
  /** The evidence seam; absent means this deployment assembles no package (R-74). */
  readonly evidence: () => ReviewEvidencePort | undefined
  /** Time source. */
  readonly clock: ClockPort
  /** Write one line per record to stderr. Default false. */
  readonly diagnostics?: boolean
}

/** The review path: what it queued, what it ruled, and what it recorded. */
export interface ReviewLaunch {
  /**
   * Queue a review for an attempt that settled, after walking its task to
   * `awaiting-review`. Never rejects.
   * @param request - the task, the attempt, the workspace, and the operation identity.
   * @returns the record of what became of the step, or the typed refusal it stands for.
   */
  afterSettle(request: ReviewSettleRequest): Promise<Result<ReviewLaunchRecord>>
  /**
   * Rule on a queued review on behalf of the deployment, moving the task where the
   * verdict requires it. Never rejects.
   * @param request - the review, the revision observed, the verdict, and its inputs.
   * @returns the record of what became of the step, or the typed refusal it stands for.
   */
  rule(request: ReviewRuleRequest): Promise<Result<ReviewLaunchRecord>>
  /** The retained records, oldest first. */
  entries(): readonly ReviewLaunchRecord[]
  /** A frozen snapshot of the counters. */
  stats(): ReviewLaunchStats
}

/** Size of the retained window; the same bound the attempt launch uses. */
export const REVIEW_LAUNCH_CAPACITY = 64

/** Why one hop of the walk could not be applied. */
interface WalkRefusal {
  readonly ok: false
  /** `deferred` is reserved for durable state that may change; everything else is `refused`. */
  readonly outcome: 'refused' | 'failed'
  readonly code: MyWorkErrorCode
  readonly reason: string
  readonly details: Readonly<Record<string, unknown>>
}

/**
 * One hop's answer: the task the graph now holds, whether this call moved it, or why
 * it does not hold it.
 */
type HopAnswer = { readonly ok: true; readonly task: Task; readonly moved: boolean } | WalkRefusal

/** The two-hop walk's answer: whether this call performed any of it. */
type WalkAnswer = { readonly ok: true; readonly moved: boolean } | WalkRefusal

/**
 * Create the review path of one deployment.
 * @param deps - store, graph, queue, evidence seam, and clock.
 * @returns the review path.
 * @throws {TypeError} when a dependency is missing or not the shape it declares — a
 *   composition mistake must fail here rather than become a review that quietly
 *   does nothing.
 */
export function createReviewLaunch(deps: ReviewLaunchDeps): ReviewLaunch {
  const { store, graph, queue, evidence, clock } = deps
  if (typeof store !== 'function' || typeof queue !== 'function' || typeof evidence !== 'function') {
    throw new TypeError('dsh-mywork: a review launch needs store(), queue() and evidence() resolvers')
  }
  if (typeof graph?.get !== 'function' || typeof graph?.transition !== 'function') {
    throw new TypeError('dsh-mywork: a review launch needs a task graph with get() and transition()')
  }
  if (clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: a review launch needs a clock with now()')
  }

  const ring: ReviewLaunchRecord[] = []
  const counters = { requested: 0, ruled: 0, deferred: 0, refused: 0, failed: 0, evicted: 0 }
  const byCode = new Map<string, number>()
  /**
   * The review this launch queued per `(attemptId, headSha)`.
   *
   * The head is part of the key because the queue's own idempotency is per pair
   * (`review-queue.ts:1687-1691`): a second settle of the same attempt at another
   * head is a different artifact, and this map must not answer it with the first
   * review. Bounded like the ring, so a long-lived controller does not hold one
   * entry per attempt forever.
   */
  const queued = new Map<string, ReviewLaunchRecord>()

  /** Record one outcome: the ring, the counters, and — when asked for — one line. */
  function record(entry: ReviewLaunchRecord): ReviewLaunchRecord {
    const frozen = Object.freeze(entry)
    ring.push(frozen)
    if (ring.length > REVIEW_LAUNCH_CAPACITY) {
      ring.shift()
      counters.evicted += 1
    }
    counters[frozen.outcome] += 1
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    if (deps.diagnostics === true) {
      process.stderr.write(
        `dsh-mywork: review launch ${frozen.outcome} ${frozen.attemptId || frozen.taskId} ${frozen.reason}\n`,
      )
    }
    return frozen
  }

  /**
   * Record one failure and answer with the typed `Result` it stands for.
   *
   * Both halves are deliberate: the ring is what an operator reads after the fact,
   * and the failed `Result` is what the caller branches on. A refusal that was only
   * recorded would be silence to the caller; one that was only returned would be
   * invisible on the surface the composition publishes.
   */
  function refuse(
    base: { readonly at: EpochMs; readonly taskId: TaskId; readonly attemptId: AttemptId; readonly reviewId?: ReviewId },
    outcome: 'deferred' | 'refused' | 'failed',
    code: MyWorkErrorCode,
    reason: string,
    meta: OperationMeta,
    details?: Readonly<Record<string, unknown>>,
  ): Result<ReviewLaunchRecord> {
    record({ ...base, outcome, code, reason })
    return fail(new MyWorkError(code, reason, details === undefined ? {} : { details }), meta)
  }

  /** One hop through the graph, carrying the graph's own refusal instead of a throw. */
  async function hopTo(
    taskId: TaskId,
    to: TaskState,
    expectedRevision: Revision,
    meta: OperationMeta,
  ): Promise<HopAnswer> {
    try {
      const moved = await graph.transition({ id: taskId, to, meta, expectedRevision })
      return { ok: true, task: moved, moved: true }
    } catch (error) {
      const refusal = refusalShape(error)
      if (refusal !== undefined) {
        return {
          ok: false,
          outcome: 'refused',
          code: refusal.code,
          reason: `dsh-mywork: task "${taskId}" could not be moved to "${to}": ${refusal.message}`,
          details: { taskId, to, expectedRevision, refusal: refusal.code },
        }
      }
      // A graph that throws something other than a domain refusal broke mid-walk:
      // the hop is not known to have been applied, so the step is `failed` rather
      // than a refusal a caller might read as "nothing happened".
      return {
        ok: false,
        outcome: 'failed',
        code: 'ADAPTER_UNAVAILABLE',
        reason: `dsh-mywork: the task graph threw while moving "${taskId}" to "${to}": ${describe(error)}`,
        details: { taskId, to },
      }
    }
  }

  /** The refusal the pure machine gives for one edge, in the walk's own words. */
  function machineRefusal(taskId: TaskId, from: TaskState, to: TaskState, error: MyWorkErrorShape): WalkRefusal {
    return {
      ok: false,
      outcome: 'refused',
      code: error.code,
      reason: `dsh-mywork: task "${taskId}" cannot move from "${from}" to "${to}": ${error.message}`,
      details: { taskId, from, to },
    }
  }

  /** Read the task the walk starts from, or the typed refusal that replaces a throw. */
  async function readTask(taskId: TaskId): Promise<{ readonly ok: true; readonly task: Task } | WalkRefusal> {
    try {
      return { ok: true, task: await graph.get(taskId) }
    } catch (error) {
      // A graph that refuses the read with a §42 code is carried through as itself:
      // the walk is about to decide on a task this deployment could not read, and
      // answering `ADAPTER_UNAVAILABLE` would replace the port's own word with a
      // vaguer one this layer owns.
      const refusal = refusalShape(error)
      if (refusal !== undefined) {
        return {
          ok: false,
          outcome: 'refused',
          code: refusal.code,
          reason: `dsh-mywork: the task graph refused to read "${taskId}": ${refusal.message}`,
          details: { taskId, refusal: refusal.code },
        }
      }
      return {
        ok: false,
        outcome: 'refused',
        code: 'ADAPTER_UNAVAILABLE',
        reason: `dsh-mywork: the task graph could not answer about "${taskId}": ${describe(error)}`,
        details: { taskId },
      }
    }
  }

  /**
   * Walk one task to `awaiting-review` through the main line this layer owns.
   *
   * `assigned → executing` carries the attempt the caller ran — the identity is the
   * caller's knowledge, and the pure machine refuses a swap for a different one
   * (`packages/core/src/task.ts:343-350`). `executing → awaiting-review` passes no
   * binding at all: `awaiting-review` holds no attempt, and `resolveAttemptBinding`
   * drops the holder on the way out (`:331-341`). A task already `executing` skips
   * the first hop; one already `awaiting-review` is a no-op, which is what makes a
   * repeat of the whole step harmless.
   * @param taskId - task to walk.
   * @param attemptId - attempt that settled and owns the walk.
   * @param at - clock reading of the hops.
   * @param meta - operation identity.
   * @returns whether the walk happened, or why it could not.
   */
  async function walkToAwaitingReview(
    taskId: TaskId,
    attemptId: AttemptId,
    at: EpochMs,
    meta: OperationMeta,
  ): Promise<WalkAnswer> {
    const read = await readTask(taskId)
    if (!read.ok) return read
    let current = read.task
    let moved = false

    if (current.state === 'assigned') {
      const pure = transitionTask(current, { to: 'executing', activeAttemptId: attemptId, at }, meta)
      if (!pure.ok) return machineRefusal(taskId, current.state, 'executing', pure.error)
      const hop = await hopTo(taskId, 'executing', current.revision, meta)
      if (!hop.ok) return hop
      current = hop.task
      moved = true
    }

    if (current.state === 'executing') {
      const pure = transitionTask(current, { to: 'awaiting-review', at }, meta)
      if (!pure.ok) return machineRefusal(taskId, current.state, 'awaiting-review', pure.error)
      const hop = await hopTo(taskId, 'awaiting-review', current.revision, meta)
      if (!hop.ok) return hop
      current = hop.task
      moved = true
    }

    if (current.state !== 'awaiting-review') {
      return {
        ok: false,
        outcome: 'refused',
        code: 'TASK_CONFLICT',
        reason:
          `dsh-mywork: task "${taskId}" is "${current.state}"; a review is requested from "awaiting-review" `
          + 'and this walk does not drag a task out of another state into it',
        details: { taskId, state: current.state },
      }
    }
    return { ok: true, moved }
  }

  /**
   * Move one task one edge along the review line it is expected to be on.
   *
   * A task already at the target is answered as it is: the walk of a retried step
   * must be able to run over a task the previous attempt already moved. Every other
   * predecessor is refused by the pure machine itself, so this helper never widens
   * the §18.1 main line.
   * @param taskId - task to move.
   * @param to - target state (`reviewing` or `approved`).
   * @param at - clock reading of the hop.
   * @param meta - operation identity.
   * @returns the task as the graph holds it now, or why it could not be moved.
   */
  async function moveAlong(
    taskId: TaskId,
    to: 'reviewing' | 'approved',
    at: EpochMs,
    meta: OperationMeta,
  ): Promise<HopAnswer> {
    const read = await readTask(taskId)
    if (!read.ok) return read
    if (read.task.state === to) return { ok: true, task: read.task, moved: false }
    const pure = transitionTask(read.task, { to, at }, meta)
    if (!pure.ok) return machineRefusal(taskId, read.task.state, to, pure.error)
    return hopTo(taskId, to, read.task.revision, meta)
  }

  /** The queue, or the refusal of a deployment that composes none. */
  function resolveQueue(): ReviewQueue | undefined {
    const resolved = queue()
    return resolved !== undefined && typeof resolved.reviewOf === 'function' ? resolved : undefined
  }

  /** Read the durable work type recorded on an attempt row, when the store is open. */
  function attemptWorkTypeOf(attemptId: AttemptId): WorkType | undefined {
    try {
      const opened = store()
      return opened?.transaction(tx => readAttempt(tx, attemptId)?.workType)
    } catch {
      return undefined
    }
  }

  return {
    async afterSettle(request: ReviewSettleRequest): Promise<Result<ReviewLaunchRecord>> {
      const at = clock.now()
      const meta = requireMeta(request?.meta)
      const taskId = textOf(request?.taskId) ?? ''
      const attemptId = textOf(request?.attemptId) ?? ''
      const workspaceId = textOf(request?.workspaceId)
      const base = { at, taskId, attemptId }

      if (taskId === '' || attemptId === '' || workspaceId === undefined) {
        return refuse(
          base,
          'refused',
          'CONTRACT_MISMATCH',
          `dsh-mywork: a review request needs a task, an attempt, and a workspace; this one named task `
            + `"${taskId}", attempt "${attemptId}", workspace "${workspaceId ?? ''}"`,
          meta,
          { taskId, attemptId, workspaceId: workspaceId ?? null },
        )
      }

      const handle = store()
      if (handle === undefined) {
        return refuse(
          base,
          'refused',
          'ADAPTER_UNAVAILABLE',
          'dsh-mywork: the controller store is not open, so the attempt that settled cannot be read and no review is queued',
          meta,
          { attemptId },
        )
      }

      let attempt: AttemptRecord | undefined
      try {
        attempt = handle.transaction(tx => readAttempt(tx, attemptId))
      } catch (error) {
        return refuse(
          base,
          'failed',
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the attempt row of "${attemptId}" could not be read: ${describe(error)}`,
          meta,
          { attemptId },
        )
      }
      if (attempt === undefined) {
        return refuse(
          base,
          'refused',
          'TASK_CONFLICT',
          `dsh-mywork: no attempt "${attemptId}" exists, so there is nothing to review`,
          meta,
          { attemptId },
        )
      }
      if (attempt.taskId !== taskId) {
        return refuse(
          base,
          'refused',
          'CONTRACT_MISMATCH',
          `dsh-mywork: attempt "${attemptId}" belongs to task "${attempt.taskId}", not to "${taskId}"`,
          meta,
          { attemptId, taskId, attemptTaskId: attempt.taskId },
        )
      }
      // The falsification delta A1b: the trigger is the durable state of the
      // attempt, read here, and never the outcome a launch reported.
      if (attempt.state !== 'completed') {
        return refuse(
          base,
          'deferred',
          'TASK_CONFLICT',
          `dsh-mywork: attempt "${attemptId}" is "${attempt.state}", not "completed"; a review is requested only `
            + 'for a fully successful attempt, because an attempt without a settled result has no gate set and its '
            + 'task would wait in "awaiting-review" with no way out',
          meta,
          { attemptId, state: attempt.state },
        )
      }

      // R-74, D6: the references a run produced are the only ones a review may be
      // assembled from, and this module re-derives none from durable state and
      // invents none. A settle that names none is refused *here*, before the seam is
      // resolved: a deployment whose witness is composed and a caller who handed it
      // nothing must be told about the caller, not about the deployment.
      const refs = artifactRefsOf(request?.artifactRefs)
      if (refs === undefined) {
        return refuse(
          base,
          'refused',
          'CONTRACT_MISMATCH',
          `dsh-mywork: the settle of attempt "${attemptId}" names no artifact references (absent, empty, or not a `
            + 'list), and the references a run produced are not recoverable from durable state (R-74): no review is '
            + 'queued rather than one assembled from a package this module would have to invent. They travel in '
            + 'AttemptLaunchRecord.artifactRefs, from the report of the run that produced them',
          meta,
          { attemptId, artifactRefs: Array.isArray(request?.artifactRefs) ? request.artifactRefs.length : null },
        )
      }

      const seam = evidence()
      if (seam === undefined || typeof seam.assemble !== 'function') {
        return refuse(
          base,
          'refused',
          'ADAPTER_UNAVAILABLE',
          'dsh-mywork: this deployment composes no review-evidence seam, and the artifact references of an attempt '
            + 'are not recoverable from durable state (R-74), so no review is queued rather than one assembled from '
            + 'a package this module would have to invent',
          meta,
          { attemptId },
        )
      }

      let assembled: Result<ReviewEvidenceInput>
      const workType = attemptWorkTypeOf(attemptId)
      try {
        assembled = await seam.assemble({
          taskId,
          attemptId,
          workspaceId,
          meta,
          artifactRefs: refs,
          ...(workType === undefined ? {} : { workType }),
        })
      } catch (error) {
        return refuse(
          base,
          'failed',
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the review-evidence seam threw while assembling the package of attempt "${attemptId}": ${describe(error)}`,
          meta,
          { attemptId },
        )
      }
      if (assembled === null || typeof assembled !== 'object' || typeof assembled.ok !== 'boolean') {
        return refuse(
          base,
          'refused',
          'CONTRACT_MISMATCH',
          `dsh-mywork: the review-evidence seam answered attempt "${attemptId}" without a Result`,
          meta,
          { attemptId, answer: typeof assembled },
        )
      }
      if (!assembled.ok) {
        return refuse(
          base,
          'refused',
          assembled.error.code,
          `dsh-mywork: the review-evidence seam refused the package of attempt "${attemptId}": ${assembled.error.message}`,
          meta,
          { attemptId, refusal: assembled.error.code },
        )
      }
      const headSha = textOf(assembled.value?.reviewed?.headSha)
      if (headSha === undefined) {
        return refuse(
          base,
          'refused',
          'CONTRACT_MISMATCH',
          `dsh-mywork: the evidence package of attempt "${attemptId}" names no reviewed head, so there is no artifact `
            + 'identity a review could be queued against (§19)',
          meta,
          { attemptId },
        )
      }

      // A repeat of the same settle, answered with the review it queued: the queue's
      // own idempotency would answer the same way, and not walking the graph again is
      // what keeps a retry from producing a second round of transitions (F-A5).
      const key = settleKey(attemptId, headSha)
      const prior = queued.get(key)
      if (prior !== undefined) {
        return ok(
          record({
            ...base,
            outcome: 'requested',
            reason:
              `attempt "${attemptId}" at head ${headSha} was already queued for review as "${String(prior.reviewId)}"; `
              + 'the repeat walked no transition and asked the queue for nothing new',
            ...(prior.reviewId === undefined ? {} : { reviewId: prior.reviewId }),
          }),
          meta,
        )
      }

      // The queue is resolved before the walk: a deployment that queues no review
      // must not move the task into a state whose only exit is a review.
      const reviews = resolveQueue()
      if (reviews === undefined) {
        return refuse(
          base,
          'refused',
          'ADAPTER_UNAVAILABLE',
          'dsh-mywork: the review queue is not composed in this controller, so no review is queued and the task is not walked',
          meta,
          { attemptId },
        )
      }

      const walked = await walkToAwaitingReview(taskId, attemptId, at, meta)
      if (!walked.ok) return refuse(base, walked.outcome, walked.code, walked.reason, meta, walked.details)

      let requested: Result<ReviewRequestOutcome>
      try {
        requested = await reviews.requestReview({ attemptId, evidence: assembled.value, meta })
      } catch (error) {
        return refuse(
          base,
          'failed',
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the review queue threw while queueing attempt "${attemptId}": ${describe(error)}`,
          meta,
          { attemptId },
        )
      }
      if (!requested.ok) {
        // The queue's own gates are the authority (`REVIEW_GATES_MISSING` among
        // them) and are carried through rather than duplicated or softened here.
        return refuse(
          base,
          'refused',
          requested.error.code,
          `dsh-mywork: the review of attempt "${attemptId}" was refused by the queue (${refusalOf(requested.error)}): `
            + requested.error.message,
          meta,
          { attemptId, headSha, refusal: refusalOf(requested.error) },
        )
      }

      const entry = record({
        ...base,
        outcome: 'requested',
        reviewId: requested.value.claim.reviewId,
        reason: requested.value.created
          ? `attempt "${attemptId}" is completed and its task reached "awaiting-review"; review `
            + `"${requested.value.claim.reviewId}" is queued for head ${headSha}`
          : `attempt "${attemptId}" is completed and its task reached "awaiting-review"; the review for head ${headSha} `
            + `was already queued as "${requested.value.claim.reviewId}"`,
        // The §16.2 transition is claimed only when this call performed it: a walk
        // that found the task already `awaiting-review` produced no event here.
        ...(walked.moved ? { event: REVIEW_EVENT_BY_OUTCOME.requested } : {}),
      })
      queued.set(key, entry)
      if (queued.size > REVIEW_LAUNCH_CAPACITY) {
        const oldest = queued.keys().next()
        if (oldest.done !== true) queued.delete(oldest.value)
      }
      return ok(entry, meta)
    },

    async rule(request: ReviewRuleRequest): Promise<Result<ReviewLaunchRecord>> {
      const at = clock.now()
      const meta = requireMeta(request?.meta)
      const reviewId = textOf(request?.reviewId) ?? ''
      const named = { at, taskId: '', attemptId: '', reviewId }

      const verdict = request?.verdict
      if (verdict !== 'approve' && verdict !== 'reject' && verdict !== 'escalate') {
        return refuse(
          named,
          'refused',
          'CONTRACT_MISMATCH',
          `dsh-mywork: "${String(verdict)}" is not a review verdict; the three a deployment may rule are `
            + '"approve", "reject", and "escalate"',
          meta,
          { reviewId, verdict: typeof verdict === 'string' ? verdict : null },
        )
      }
      if (reviewId === '') {
        return refuse(
          named,
          'refused',
          'CONTRACT_MISMATCH',
          'dsh-mywork: a verdict needs the review it is about',
          meta,
          { reviewId: null },
        )
      }

      const reviews = resolveQueue()
      if (reviews === undefined) {
        return refuse(
          named,
          'refused',
          'ADAPTER_UNAVAILABLE',
          'dsh-mywork: the review queue is not composed in this controller, so no verdict can be ruled',
          meta,
          { reviewId },
        )
      }

      let claim
      try {
        claim = reviews.reviewOf(reviewId)
      } catch (error) {
        return refuse(
          named,
          'failed',
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the review queue could not answer about "${reviewId}": ${describe(error)}`,
          meta,
          { reviewId },
        )
      }
      if (claim === undefined) {
        return refuse(
          named,
          'refused',
          'TASK_CONFLICT',
          `dsh-mywork: no review "${reviewId}" exists`,
          meta,
          { reviewId },
        )
      }
      const base = { at, taskId: claim.taskId, attemptId: claim.attemptId, reviewId: claim.reviewId }

      if (request.expectedRevision !== claim.revision) {
        return refuse(
          base,
          'refused',
          'STALE_REVISION',
          `dsh-mywork: review "${reviewId}" is at revision ${claim.revision} in state "${claim.state}", not at the `
            + `revision ${String(request.expectedRevision)} the caller observed; re-read it and rule again`,
          meta,
          { reviewId, expectedRevision: request.expectedRevision, currentRevision: claim.revision, currentState: claim.state },
        )
      }

      // A review that already settled is answered with what it settled as. A second
      // ruling of the same verdict is a no-op rather than a conflict, because that is
      // what a retry of a step whose answer was lost looks like; a different verdict
      // is a conflict, because the review is terminal.
      const settledAs = SETTLED_VERDICT[claim.state]
      if (settledAs !== undefined) {
        if (settledAs !== verdict) {
          return refuse(
            base,
            'refused',
            'TASK_CONFLICT',
            `dsh-mywork: review "${reviewId}" is "${claim.state}" (settled by a "${settledAs}"), so a "${verdict}" cannot be ruled on it`,
            meta,
            { reviewId, state: claim.state, settledAs, verdict },
          )
        }
        // A repeat of the same verdict finishes what a previous attempt left undone.
        // Only an approval can have left anything: it is the one verdict that writes
        // two aggregates — the claim first, the task second — so an attempt that died
        // between the two leaves a terminal claim beside a task still in `reviewing`.
        // Answering "nothing changed" there would wedge the task for good, because no
        // other writer reaches `approved` and a reject or an escalate of a terminal
        // review is refused above.
        //
        // The catch-up is driven **only from the review line**: a task that already
        // left it — `approved`, then the integrator's own `integrating` and `done`
        // (`packages/core/src/task.ts:58-59`) — has nothing to catch up on, and asking
        // the graph to move it back would refuse where there is nothing to do. Any
        // other state is left to the pure machine, which refuses the illegal edge as
        // itself rather than being answered on its behalf.
        if (verdict === 'approve') {
          const current = await readTask(claim.taskId)
          if (!current.ok) return refuse(base, current.outcome, current.code, current.reason, meta, current.details)
          if (REVIEW_LINE_AFTER_APPROVAL.includes(current.task.state)) {
            return ok(
              record({
                ...base,
                outcome: 'ruled',
                reason: `review "${reviewId}" is already "approved" and task "${claim.taskId}" is already `
                  + `"${current.task.state}"; the review line is behind it and the hops above it are the integrator's, `
                  + 'so the repeat changed nothing',
              }),
              meta,
            )
          }
          const finished = await moveAlong(claim.taskId, 'approved', at, meta)
          if (!finished.ok) return refuse(base, finished.outcome, finished.code, finished.reason, meta, finished.details)
          return ok(
            record({
              ...base,
              outcome: 'ruled',
              reason: finished.moved
                ? `review "${reviewId}" was already "approved"; the repeat brought task "${claim.taskId}" to "approved", `
                  + 'which the interrupted first attempt had left in "reviewing"'
                : `review "${reviewId}" is already "approved" and task "${claim.taskId}" is already "approved"; the repeat changed nothing`,
            }),
            meta,
          )
        }
        return ok(
          record({
            ...base,
            outcome: 'ruled',
            reason: `review "${reviewId}" is already "${claim.state}"; the repeated ${verdict} changed nothing`,
          }),
          meta,
        )
      }
      if (claim.state === 'cancelled') {
        return refuse(
          base,
          'refused',
          'TASK_CONFLICT',
          `dsh-mywork: review "${reviewId}" is cancelled, so no verdict can be ruled on it`,
          meta,
          { reviewId, state: claim.state },
        )
      }

      // The inputs of the verdict, read **before** anything moves: a decision this
      // deployment cannot execute in full must leave the review, the task, and the
      // claim exactly as it found them, or a refusal would be a half-applied step
      // wearing a code (the same rule `AttemptLaunch.precheck` follows for a lease).
      const attemptPlan = resolveWorkTypePlan(attemptWorkTypeOf(claim.attemptId))
      const answer = readRuleInputs(request, { allowNonDiffApprove: attemptPlan.integration !== 'git-merge', allowNoWorktreeReject: !requiresWorktree(attemptPlan) })
      if (!answer.ok) return refuse(base, 'refused', answer.code, answer.reason, meta, answer.details)
      const inputs = answer.inputs

      // The task aggregate, and every verdict walks it in. `reviewing` is the only
      // predecessor of the three states a verdict leads to, so this hop is what makes
      // the queue's own move out of the review a legal domain edge for all of them:
      // `reviewing → approved`, `reviewing → changes-requested`, and
      // `reviewing → needs-attention` all exist, while `awaiting-review` has no edge
      // to `changes-requested` at all (`packages/core/src/task.ts:56-57`). Only an
      // approval walks it on to `approved` here — the integrator reads `approved` off
      // the *task* (`packages/execution/src/integrator.ts:699-706`) and no other
      // writer produces that state — and for reject and escalate the move *out* of
      // `reviewing` is the queue's own (`review-queue.ts:2137-2138`, `:2236-2238`),
      // which this module must not write a second time.
      const entered = await moveAlong(claim.taskId, 'reviewing', at, meta)
      if (!entered.ok) return refuse(base, entered.outcome, entered.code, entered.reason, meta, entered.details)

      // The claim aggregate: `queued → claimed → reviewing`, driven from the state
      // the row is in rather than from the state the caller assumed, so a caller that
      // re-read after a `STALE_REVISION` resumes where the previous attempt stopped.
      let revision: Revision = claim.revision
      let state: ReviewState = claim.state
      if (state === 'queued') {
        let claimed: Result<ReviewProgress>
        try {
          claimed = reviews.claimReview({ reviewId, expectedRevision: revision, actor: request.actor, meta })
        } catch (error) {
          return refuse(
            base,
            'failed',
            'ADAPTER_UNAVAILABLE',
            `dsh-mywork: the review queue threw while claiming "${reviewId}": ${describe(error)}`,
            meta,
            { reviewId },
          )
        }
        if (!claimed.ok) {
          return refuse(
            base,
            'refused',
            claimed.error.code,
            `dsh-mywork: review "${reviewId}" could not be claimed (${refusalOf(claimed.error)}): ${claimed.error.message}`,
            meta,
            { reviewId, refusal: refusalOf(claimed.error) },
          )
        }
        revision = claimed.value.claim.revision
        state = claimed.value.claim.state
      }
      if (state === 'claimed' || state === 'needs-evidence') {
        let began: Result<ReviewProgress>
        try {
          began = reviews.beginReviewing({ reviewId, expectedRevision: revision, meta })
        } catch (error) {
          return refuse(
            base,
            'failed',
            'ADAPTER_UNAVAILABLE',
            `dsh-mywork: the review queue threw while starting "${reviewId}": ${describe(error)}`,
            meta,
            { reviewId },
          )
        }
        if (!began.ok) {
          return refuse(
            base,
            'refused',
            began.error.code,
            `dsh-mywork: review "${reviewId}" could not start (${refusalOf(began.error)}): ${began.error.message}`,
            meta,
            { reviewId, refusal: refusalOf(began.error) },
          )
        }
        revision = began.value.claim.revision
        state = began.value.claim.state
      }
      if (state !== 'reviewing') {
        return refuse(
          base,
          'refused',
          'TASK_CONFLICT',
          `dsh-mywork: review "${reviewId}" is "${state}" and not under way, so no verdict can be ruled on it`,
          meta,
          { reviewId, state },
        )
      }

      if (inputs.verdict === 'approve') {
        let approved: Result<ReviewApprovalOutcome>
        try {
          approved = await reviews.approveReview({
            reviewId,
            expectedRevision: revision,
            actor: request.actor,
            ...(inputs.worktree === undefined ? {} : { worktree: inputs.worktree }),
            meta,
          })
        } catch (error) {
          return refuse(
            base,
            'failed',
            'ADAPTER_UNAVAILABLE',
            `dsh-mywork: the review queue threw while approving "${reviewId}": ${describe(error)}`,
            meta,
            { reviewId },
          )
        }
        if (!approved.ok) {
          // `STALE_APPROVAL` lives here: the checkout moved past the claimed head, and
          // this module neither re-pins it nor approves a second artifact.
          return refuse(
            base,
            'refused',
            approved.error.code,
            `dsh-mywork: review "${reviewId}" was not approved (${refusalOf(approved.error)}): ${approved.error.message}`,
            meta,
            { reviewId, refusal: refusalOf(approved.error) },
          )
        }
        const moved = await moveAlong(claim.taskId, 'approved', at, meta)
        if (!moved.ok) return refuse(base, moved.outcome, moved.code, moved.reason, meta, moved.details)
        return ok(
          record({
            ...base,
            outcome: 'ruled',
            reason:
              `review "${reviewId}" is approved for head ${approved.value.artifact.headSha}; task "${claim.taskId}" `
              + 'is "approved", which is the state the integrator reads',
          }),
          meta,
        )
      }

      if (inputs.verdict === 'reject') {
        let rejected: Result<ReviewRejectionOutcome>
        try {
          rejected = await reviews.rejectReview({
            reviewId,
            expectedRevision: revision,
            actor: request.actor,
            findings: inputs.findings,
            ...(inputs.worktree === undefined ? {} : { worktree: inputs.worktree }),
            controllerEpoch: inputs.controllerEpoch,
            leaseMs: inputs.leaseMs,
            ...(inputs.attentionReason === undefined ? {} : { attentionReason: inputs.attentionReason }),
            ...(inputs.budget === undefined ? {} : { budget: inputs.budget }),
            meta,
          })
        } catch (error) {
          return refuse(
            base,
            'failed',
            'ADAPTER_UNAVAILABLE',
            `dsh-mywork: the review queue threw while rejecting "${reviewId}": ${describe(error)}`,
            meta,
            { reviewId },
          )
        }
        if (!rejected.ok) {
          return refuse(
            base,
            'refused',
            rejected.error.code,
            `dsh-mywork: review "${reviewId}" was not rejected (${refusalOf(rejected.error)}): ${rejected.error.message}`,
            meta,
            { reviewId, refusal: refusalOf(rejected.error) },
          )
        }
        return ok(
          record({
            ...base,
            outcome: 'ruled',
            event: REVIEW_EVENT_BY_OUTCOME.rejected,
            reason:
              `review "${reviewId}" rejected the attempt and the queue moved task "${claim.taskId}" to `
              + `"${rejected.value.taskState}"`
              + (request.reason === undefined ? '' : `: ${request.reason}`),
          }),
          meta,
        )
      }

      // The remaining verdict is `escalate`: the queue moves the task to
      // `needs-attention` and records the §28 request; this module supplied the gate,
      // the catalogue reason, and the line the human is asked.
      let escalated: Result<ReviewEscalationOutcome>
      try {
        escalated = await reviews.escalateReview({
          reviewId,
          expectedRevision: revision,
          gate: inputs.gate,
          reason: inputs.reason,
          detail: inputs.detail,
          meta,
        })
      } catch (error) {
        return refuse(
          base,
          'failed',
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the review queue threw while escalating "${reviewId}": ${describe(error)}`,
          meta,
          { reviewId },
        )
      }
      if (!escalated.ok) {
        return refuse(
          base,
          'refused',
          escalated.error.code,
          `dsh-mywork: review "${reviewId}" was not escalated (${refusalOf(escalated.error)}): ${escalated.error.message}`,
          meta,
          { reviewId, refusal: refusalOf(escalated.error) },
        )
      }
      return ok(
        record({
          ...base,
          outcome: 'ruled',
          reason:
            `review "${reviewId}" is escalated on gate "${inputs.gate}" and the queue moved task "${escalated.value.attention.taskId}" `
            + `to "needs-attention" for reason "${escalated.value.attention.reason}"`,
        }),
        meta,
      )
    },

    entries(): readonly ReviewLaunchRecord[] {
      return Object.freeze([...ring])
    },

    stats(): ReviewLaunchStats {
      return Object.freeze({
        ...counters,
        records: ring.length,
        byCode: Object.freeze(Object.fromEntries(byCode)),
      })
    },
  }
}

/** The verdict a settled review state answers with; absent while it is still live. */
const SETTLED_VERDICT: Readonly<Partial<Record<string, 'approve' | 'reject' | 'escalate'>>> = Object.freeze({
  approved: 'approve',
  rejected: 'reject',
  escalated: 'escalate',
})

/**
 * The states the review line reaches *after* an approval.
 *
 * `approved` is where this module leaves a task; `integrating` and `done` are the
 * integrator's own hops (`packages/core/src/task.ts:58-59`), and it is the only
 * writer of them. A task in one of these states is past the review, so a repeat of an
 * approval has nothing to catch up and must not ask the graph to move it back: the
 * refusal that would earn is an answer about a hop nobody asked for.
 */
const REVIEW_LINE_AFTER_APPROVAL: readonly TaskState[] = Object.freeze(['approved', 'integrating', 'done'])

/**
 * The validated inputs of one verdict.
 *
 * `verdict` is the discriminant rather than a copy of the request's field: the
 * validation is what decides which member exists, and the dispatch below reads the
 * member instead of re-checking the request.
 */
type RuleInputs =
  | { readonly verdict: 'approve'; readonly worktree: ApproveReviewCommand['worktree'] | undefined }
  | {
      readonly verdict: 'reject'
      readonly findings: ReviewFindings
      readonly worktree: RejectReviewCommand['worktree'] | undefined
      readonly controllerEpoch: ControllerEpoch
      readonly leaseMs: number
      readonly attentionReason?: NeedsAttentionReason
      readonly budget?: BudgetLimits
    }
  | {
      readonly verdict: 'escalate'
      readonly gate: HumanGate
      readonly reason: NeedsAttentionReason
      readonly detail: string
    }

/** One verdict's inputs, or the typed refusal the request earns. */
type RuleInputAnswer =
  | { readonly ok: true; readonly inputs: RuleInputs }
  | {
      readonly ok: false
      readonly code: MyWorkErrorCode
      readonly reason: string
      readonly details: Readonly<Record<string, unknown>>
    }

/**
 * Read what one verdict asks the queue for, and refuse a request that does not
 * carry it.
 *
 * Nothing is derived here. The reject flow opens an attempt, so its epoch and lease
 * window are the deployment's to state (§17); an escalation needs a §28 gate and a
 * reason of the closed catalogue (`packages/contracts/src/board.ts:375-384`,
 * `security.ts:171-190`), because `ReviewQueue.escalateReview` throws a `TypeError`
 * on a reason outside it (`review-queue.ts:2228-2230`) and this surface answers with
 * a code rather than an exception; an approval needs the checkout its artifact is
 * re-read from, or the queue would approve on the caller's word (`:2000-2004`).
 * @param request - the deployment's verdict.
 * @returns the inputs, or the refusal the request earns.
 */
function readRuleInputs(
  request: ReviewRuleRequest,
  policy: { readonly allowNonDiffApprove?: boolean; readonly allowNoWorktreeReject?: boolean } = {},
): RuleInputAnswer {
  const reviewId = request.reviewId
  const verdict = request.verdict

  if (verdict === 'approve') {
    if (!isWorktree(request.worktree)) {
      if (policy.allowNonDiffApprove === true) {
        return { ok: true, inputs: { verdict: 'approve', worktree: undefined } }
      }
      return {
        ok: false,
        code: 'CONTRACT_MISMATCH',
        reason:
          `dsh-mywork: approving review "${reviewId}" needs the checkout the artifact is re-read from, because the `
          + 'approval is bound to the head it finds there rather than to the word of its caller (§19)',
        details: { reviewId },
      }
    }
    return { ok: true, inputs: { verdict: 'approve', worktree: request.worktree } }
  }

  if (verdict === 'reject') {
    const findings = request.findings
    if (!isFindings(findings)) {
      return {
        ok: false,
        code: 'CONTRACT_MISMATCH',
        reason:
          `dsh-mywork: rejecting review "${reviewId}" needs findings; the review machine refuses a rejection without them (§18.3)`,
        details: { reviewId },
      }
    }
    const worktree = isWorktree(request.worktree) ? request.worktree : undefined
    const controllerEpoch = isCounter(request.controllerEpoch) ? request.controllerEpoch : undefined
    const leaseMs = isCounter(request.leaseMs) ? request.leaseMs : undefined
    if ((policy.allowNoWorktreeReject !== true && worktree === undefined) || controllerEpoch === undefined || leaseMs === undefined) {
      return {
        ok: false,
        code: 'CONTRACT_MISMATCH',
        reason:
          `dsh-mywork: rejecting review "${reviewId}" opens a new attempt, so it needs the checkout that attempt `
          + 'reuses, the controller epoch it belongs to, and its lease window — none of them is guessed here (§17)',
        details: {
          reviewId,
          worktree: worktree !== undefined ? worktree.worktreeId : null,
          controllerEpoch: controllerEpoch ?? null,
          leaseMs: leaseMs ?? null,
        },
      }
    }
    const attentionReason = request.attentionReason
    if (attentionReason !== undefined && !isAttentionReason(attentionReason)) {
      return {
        ok: false,
        code: 'CONTRACT_MISMATCH',
        reason: `dsh-mywork: "${String(attentionReason)}" is not a needs-attention reason of the closed catalogue (v0.2 §5.7)`,
        details: { reviewId, attentionReason: String(attentionReason) },
      }
    }
    return {
      ok: true,
      inputs: {
        verdict: 'reject',
        findings,
        worktree,
        controllerEpoch,
        leaseMs,
        ...(attentionReason === undefined ? {} : { attentionReason }),
        ...(request.budget === undefined ? {} : { budget: request.budget }),
      },
    }
  }

  const gate = request.gate
  if (gate === undefined || !HUMAN_GATES.includes(gate)) {
    return {
      ok: false,
      code: 'CONTRACT_MISMATCH',
      reason:
        `dsh-mywork: escalating review "${reviewId}" needs one of the §28 gates (${HUMAN_GATES.join(', ')}); `
        + `"${String(gate)}" is not one of them`,
      details: { reviewId, gate: typeof gate === 'string' ? gate : null },
    }
  }
  const reason = request.attentionReason
  if (reason === undefined || !isAttentionReason(reason)) {
    return {
      ok: false,
      code: 'CONTRACT_MISMATCH',
      reason:
        `dsh-mywork: escalating review "${reviewId}" needs a needs-attention reason of the closed catalogue; `
        + `"${String(reason)}" is not one of them (v0.2 §5.7)`,
      details: { reviewId, attentionReason: reason === undefined ? null : String(reason) },
    }
  }
  return {
    ok: true,
    inputs: {
      verdict: 'escalate',
      gate,
      reason,
      detail: textOf(request.detail) ?? textOf(request.reason) ?? `review "${reviewId}" needs a human decision`,
    },
  }
}

/** The key one `(attemptId, headSha)` pair is remembered under. */
function settleKey(attemptId: AttemptId, headSha: string): string {
  return `${attemptId}\u0000${headSha}`
}

/** A non-empty string, or `undefined`. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Whether a value is a reason of the closed needs-attention catalogue. */
function isAttentionReason(value: unknown): value is NeedsAttentionReason {
  return typeof value === 'string' && (NEEDS_ATTENTION_REASONS as readonly string[]).includes(value)
}

/** Whether a value carries the fields of the queue's `ReviewFindings`. */
function isFindings(value: unknown): value is ReviewFindings {
  const candidate = value as { readonly summary?: unknown } | null | undefined
  return candidate !== null && typeof candidate === 'object' && textOf(candidate.summary) !== undefined
}

/** Whether a value carries the fields of the queue's own `ReviewWorktree` (E-04, §17). */
function isWorktree(value: unknown): value is RejectReviewCommand['worktree'] {
  const candidate = value as { readonly worktreeId?: unknown; readonly cwd?: unknown; readonly baseSha?: unknown } | null | undefined
  return (
    candidate !== null
    && typeof candidate === 'object'
    && textOf(candidate.worktreeId) !== undefined
    && textOf(candidate.cwd) !== undefined
    && textOf(candidate.baseSha) !== undefined
  )
}

/**
 * The queue's own refusal vocabulary inside a typed failure, when it carries one.
 *
 * `assertGatesSatisfied` reports a missing gate set as a `TASK_CONFLICT` whose
 * `details.refusal` is `REVIEW_ADMISSION_REFUSAL` (`gates-admission.ts:314-325`),
 * and §19's operator needs that word rather than only the §42 code. The failure's
 * code still travels as itself; this names the reason carried inside it, and falls
 * back to the code when the failure carries none.
 * @param error - the queue's typed failure.
 * @returns the refusal reason, or the failure's own code.
 */
function refusalOf(error: MyWorkErrorShape): string {
  const named = error.details['refusal']
  return typeof named === 'string' && named.trim() !== '' ? named : error.code
}

/**
 * The §42 shape of a thrown value, when it carries a code of the closed catalogue.
 *
 * The check reads `code` structurally rather than through `instanceof`, because the
 * graph port arrives from a package that carries its own copy of the error class —
 * a workspace package is bundled into this one, and the adapter's `TASK_CONFLICT`
 * or `STALE_REVISION` would fail an `instanceof MyWorkError` and be reported as a
 * broken adapter instead of as the refusal it is. `integrator.ts:505-507` states
 * the same rule, and `integration.ts:332-348` is the same reader.
 *
 * The gap this closes is real but invisible to a test that shares one module
 * instance with its fake: such a test's `instanceof` is true, while a deployment's
 * is not.
 * @param error - value thrown by a port.
 * @returns the shape, or `undefined` when the value carries no catalogue code.
 */
function refusalShape(error: unknown): MyWorkErrorShape | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, message, details } = error as {
    readonly code?: unknown
    readonly message?: unknown
    readonly details?: unknown
  }
  if (typeof code !== 'string' || !(MYWORK_ERROR_CODES as readonly string[]).includes(code)) return undefined
  return Object.freeze({
    code: code as MyWorkErrorCode,
    message: typeof message === 'string' ? message : `dsh-mywork: a port refused with ${code}`,
    details:
      typeof details === 'object' && details !== null
        ? (details as Readonly<Record<string, unknown>>)
        : Object.freeze({ code }),
  })
}

/**
 * The operation identity of one step, or a `TypeError`.
 *
 * A missing identity is a composition mistake, not a runtime condition: no store
 * and no queue may be touched with an operation that cannot be correlated
 * (`packages/core/src/guards.ts:35-43`), and a `Result` cannot carry a failure
 * without one — `fail` is keyed by the meta it belongs to.
 * @param meta - the identity the caller passed.
 * @returns the identity, unchanged.
 * @throws {TypeError} when it is not an operation identity.
 */
function requireMeta(meta: OperationMeta | undefined): OperationMeta {
  if (meta === null || typeof meta !== 'object' || textOf(meta.operationId) === undefined || textOf(meta.correlationId) === undefined) {
    throw new TypeError('dsh-mywork: a review launch step needs an operation identity (meta.operationId and meta.correlationId)')
  }
  return meta
}

/** One-line description of a thrown value, for the record. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/**
 * The run's artifact references a settle request carries, or `undefined` when it
 * carries none.
 *
 * A non-empty array is the only answer that counts, and it is passed on **as it
 * arrived**: the shape of each reference is the queue's own business
 * (`readArtifactRef`, `review-queue.ts:753-765`), which refuses a malformed one when
 * the package is assembled, and a second form check here would be a second authority
 * over the same fact. What this function refuses to do is choose: an absent field, an
 * empty list, and a value that is not a list at all mean the same thing — this settle
 * named no references — and `afterSettle` answers that as the typed refusal it is.
 * @param value - the settle request's `artifactRefs`, as it arrived.
 * @returns the references, or `undefined` when there are none to pass on.
 */
function artifactRefsOf(value: unknown): readonly ArtifactRef[] | undefined {
  return Array.isArray(value) && value.length > 0 ? (value as readonly ArtifactRef[]) : undefined
}
