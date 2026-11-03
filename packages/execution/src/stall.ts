/**
 * Stall detection (§50) — the cheap half of "stuck work is noticed".
 *
 * The detector is a pure function of observations and the clock, and that is a
 * requirement rather than a style: a health check that calls a model, spends a
 * budget, or writes while it looks is itself a source of load, and §50 asks for
 * a detector that finds *deadlock, livelock, review loops, repeated failures,
 * budget loops, provider outages, stuck tasks and orphan attempts* without
 * becoming one of them.
 *
 * What the tree can observe today: the live attempts and, per attempt, the
 * newest audit activity. That second half matters, because an attempt that is
 * quietly working produces audit milestones while one whose runtime died nakedly
 * does not — reading only `created_at` would escalate every long build.
 *
 * The detector decides nothing durable. It returns findings; the escalator
 * below turns a request into a `needs-attention` transition, and what keeps a
 * repeated pass from writing twice is that escalator's own fresh read of the
 * task — not the graph's edge table, which the production adapter never
 * consults (a task already in the target state is reported `already` and
 * nothing is written).
 * @module
 */

import { ATTEMPT_ACTIVE_STATES } from '@dsh-mywork/contracts'
import type {
  AttemptRecord,
  ClockPort,
  NeedsAttentionReason,
  OperationMeta,
  Task,
  TaskGraphPort,
} from '@dsh-mywork/contracts'
import type { AttemptActivity } from '@dsh-mywork/evidence'

/** The catalogue value a stalled attempt escalates with (`contracts/src/board.ts`). */
export const STALL_REASON: NeedsAttentionReason = 'attempt-stalled'

/** How long an attempt may be silent before a human is asked, unless configured. */
export const DEFAULT_STALL_AFTER_MS = 30 * 60 * 1000

/**
 * The states in which an attempt still counts as live.
 *
 * Read from the catalogue rather than spelled here: "is this attempt still
 * work?" is `contracts/src/attempt.ts`'s answer to give, and a second copy of
 * it would be the copy that goes stale the next time §18.2 grows a state.
 */
const ACTIVE_ATTEMPT_STATES: ReadonlySet<string> = new Set<string>(ATTEMPT_ACTIVE_STATES)

/**
 * A live state whose silence is not a stall: an attempt waiting for a person
 * runs no model and is expected to be quiet for as long as the decision is
 * open. Its deadline belongs to the decision, which expires it (ADR-034,
 * plan 24 §7.4) — this detector escalating it would turn an open question into
 * `attempt-stalled`.
 */
const SILENT_BY_DESIGN: ReadonlySet<string> = new Set<string>(['waiting-human'])

/**
 * State one stalled task is escalated to.
 *
 * A constant rather than a parameter, because both escalations of §49/§50 end
 * here. It carries no deduplication of its own: the production adapter's
 * `transition` guards on the revision and on `--if-status` and reads no
 * transition table, so it would happily write the same status twice. What makes
 * a repeated pass harmless is the caller's own read — a task already in this
 * state is reported `already` and nothing is written — together with the
 * revision CAS, which turns a task that moved in between into a typed refusal
 * (§4.2; §14.8).
 */
const STALL_STATE = 'needs-attention' as const

/** One live attempt as the detector sees it. */
export interface StallAttemptObservation {
  /** Attempt id. */
  readonly attemptId: string
  /** Task the attempt works on. */
  readonly taskId: string
  /** Workspace the task belongs to (§52). */
  readonly workspaceId: string
  /** Agent the attempt was granted to. */
  readonly agentId: string
  /** Attempt state, as the store reports it. */
  readonly state: string
  /** When the attempt was created. */
  readonly createdAt: number
  /** When its lease lapses; a statement about authority, not a timer. */
  readonly leaseExpiresAt: number
}

/** One finding: a live attempt that went quiet past the threshold. */
export interface StallFinding {
  /** Silent attempt. */
  readonly attemptId: string
  /** Task to escalate. */
  readonly taskId: string
  /** Workspace of that task. */
  readonly workspaceId: string
  /** Agent that held the attempt. */
  readonly agentId: string
  /** Always {@link STALL_REASON}: the catalogue value, not a literal at the call site. */
  readonly reason: NeedsAttentionReason
  /** Newest activity the detector could see. */
  readonly lastActivityAt: number
  /** `now - lastActivityAt`. */
  readonly silentForMs: number
  /** Whether the attempt's lease had also lapsed at `now`. */
  readonly leaseExpired: boolean
}

/** Everything the pure detector is allowed to look at. */
export interface StallInput {
  /** Reading of the injected clock. */
  readonly now: number
  /** Live attempts of the scope. */
  readonly attempts: readonly StallAttemptObservation[]
  /** Newest audit activity per attempt; attempts without a row fall back to `createdAt`. */
  readonly activity: readonly AttemptActivity[]
  /** Override of {@link DEFAULT_STALL_AFTER_MS}. */
  readonly stallAfterMs?: number
}

/**
 * The live attempts of a store reading, as the detector sees them.
 *
 * Two ways an attempt stops being live, and both are dropped: it was settled —
 * `settled_at` is what frees the task's lease slot, so a settled attempt is one
 * the saga has already accounted for — or its state is terminal, which is the
 * case a store read from before a settlement races through. The store's own
 * `listLiveAttempts` already filters on `settled_at`; this mapper repeats the
 * check because it also accepts rows a caller assembled from anywhere.
 *
 * Order is the caller's: the detector sorts its own findings, and a mapper that
 * reordered here would make the two disagree about what "the same input" means.
 * @param attempts - attempt rows, as `store.ts` reads them.
 * @returns the live ones, in the order they were given.
 */
export function liveStallAttempts(attempts: readonly AttemptRecord[]): readonly StallAttemptObservation[] {
  const live: StallAttemptObservation[] = []
  for (const attempt of attempts) {
    if (attempt.settledAt !== undefined) continue
    if (!ACTIVE_ATTEMPT_STATES.has(attempt.state)) continue
    live.push(
      Object.freeze({
        attemptId: attempt.id,
        taskId: attempt.taskId,
        workspaceId: attempt.workspaceId,
        agentId: attempt.agentId,
        state: attempt.state,
        createdAt: attempt.createdAt,
        leaseExpiresAt: attempt.leaseExpiresAt,
      }),
    )
  }
  return Object.freeze(live)
}

/**
 * Newest activity per attempt, keyed for one pass over the observations.
 *
 * `MAX` is taken here as well as in the query that produced the rows, because a
 * caller may hand in activity from more than one source; taking the newest is
 * the only reading under which a stale row cannot escalate an attempt that has
 * since written a milestone.
 */
function newestActivityByAttempt(activity: readonly AttemptActivity[]): ReadonlyMap<string, number> {
  const newest = new Map<string, number>()
  for (const row of activity) {
    const seen = newest.get(row.attemptId)
    if (seen === undefined || row.lastEventAt > seen) newest.set(row.attemptId, row.lastEventAt)
  }
  return newest
}

/**
 * Find the live attempts that went silent past the threshold.
 *
 * Pure: the same input always yields the same output, sorted by attempt id, and
 * no port is consulted. A fresh attempt, an attempt whose newest event is inside
 * the window, and an attempt that is not live yield nothing.
 *
 * The silence is measured from `lastEventAt ?? createdAt` and must be **strictly
 * greater** than the threshold, so "exactly at the threshold" is still work in
 * progress rather than a finding. `leaseExpired` is reported and never used as
 * a condition: an attempt whose lease lapsed is §49's business (the reconciler
 * revokes it), not this detector's, and escalating on it here would make two
 * subsystems race for the same task.
 * @param input - clock reading, attempts, activity, and threshold.
 * @returns the findings, sorted by `attemptId`.
 */
export function detectStalls(input: StallInput): readonly StallFinding[] {
  const stallAfterMs = input.stallAfterMs ?? DEFAULT_STALL_AFTER_MS
  const newest = newestActivityByAttempt(input.activity)
  const findings: StallFinding[] = []
  for (const attempt of input.attempts) {
    if (!ACTIVE_ATTEMPT_STATES.has(attempt.state) || SILENT_BY_DESIGN.has(attempt.state)) continue
    const lastActivityAt = newest.get(attempt.attemptId) ?? attempt.createdAt
    const silentForMs = input.now - lastActivityAt
    if (!(silentForMs > stallAfterMs)) continue
    findings.push(
      Object.freeze({
        attemptId: attempt.attemptId,
        taskId: attempt.taskId,
        workspaceId: attempt.workspaceId,
        agentId: attempt.agentId,
        reason: STALL_REASON,
        lastActivityAt,
        silentForMs,
        leaseExpired: attempt.leaseExpiresAt <= input.now,
      }),
    )
  }
  // Compared by code unit rather than by locale: the order is part of the
  // output of a pure function, so it may not depend on the host's collation.
  findings.sort((left, right) => (left.attemptId < right.attemptId ? -1 : left.attemptId > right.attemptId ? 1 : 0))
  return Object.freeze(findings)
}

/**
 * The minimum one escalation needs, whatever produced it.
 *
 * Two subsystems ask for the same human look at the same task — the detector
 * here (`attempt-stalled`) and the §49 reconciler
 * (`lease-lost-without-successor`) — and only one of them has an attempt with
 * observations attached. This shape is what they share: the reasons each of
 * their findings carries, and the one line a human reads. It is deliberately
 * structural rather than derived from {@link StallFinding}, because the
 * reconciler's request has no `lastActivityAt` to invent and must not have to.
 */
export interface StallEscalationRequest {
  /** Task to move to `needs-attention`. */
  readonly taskId: string
  /** Attempt the escalation is about, when the caller knows one. */
  readonly attemptId?: string
  /** Reason from the closed catalogue (`contracts/src/board.ts`). */
  readonly reason: NeedsAttentionReason
  /** One line for the operator and the event log. */
  readonly detail: string
}

/**
 * A detector finding as an escalation request: the adapter between the pure
 * half of §50 and the shared escalator.
 * @param finding - finding the detector produced.
 * @returns the request that escalates it.
 */
export function stallEscalationRequest(finding: StallFinding): StallEscalationRequest {
  return Object.freeze({
    taskId: finding.taskId,
    attemptId: finding.attemptId,
    reason: finding.reason,
    detail: stallDetail(finding),
  })
}

/** What one escalation attempt did. */
export interface StallEscalationOutcome {
  /** Attempt the request named, when it named one. */
  readonly attemptId?: string
  /** Task the request named. */
  readonly taskId: string
  /** `escalated` wrote the transition; `already` found the task there; `refused`/`unavailable` did not. */
  readonly outcome: 'escalated' | 'already' | 'refused' | 'unavailable'
  /** Failure code from the graph, when it refused. */
  readonly code?: string
  /** Detail for the operator. */
  readonly detail: string
}

/** Turns escalation requests into `needs-attention` transitions (§50, §49). */
export interface StallEscalator {
  /** Escalate each request once; a repeated run reports `already`, not a second effect. */
  escalate(requests: readonly StallEscalationRequest[]): Promise<readonly StallEscalationOutcome[]>
}

/** Everything the escalator writes through. */
export interface StallEscalatorDeps {
  /** Task graph, resolved by the caller through the adapter registry. */
  readonly graph: TaskGraphPort
  /** Time source of the transition's metadata. */
  readonly clock: ClockPort
}

/**
 * The transition metadata one escalation carries.
 *
 * `OperationMeta` is the §9 identity every mutation needs; the extra fields are
 * what makes the transition readable after the fact — which catalogue reason
 * produced it, which attempt the request named, and the line the requester wrote
 * for a human. The reason is the request's own value rather than a literal here,
 * so the two subsystems that escalate name their trigger once, in the catalogue,
 * and this module never has to know which of them it is serving.
 */
interface StallTransitionMeta extends OperationMeta {
  /** Catalogue reason of the escalation. */
  readonly reason: NeedsAttentionReason
  /** Attempt the request named, when it named one. */
  readonly attemptId?: string
  /** One line for the event log: what the requester saw. */
  readonly detail: string
}

/** Human-readable message of anything thrown by a port. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/**
 * The §42 code of a refusal, when the graph answered with one.
 *
 * A `TaskGraphPort` reports an ordinary domain failure as a thrown value
 * carrying a canonical code — that is the contract's half of "policy never
 * parses adapter text" — so an error without one is not a refusal that can be
 * named, and the caller gets `unavailable` instead.
 */
function refusalCodeOf(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | undefined)?.code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

/** The sentence a transition's `detail` carries for one finding. */
function stallDetail(finding: StallFinding): string {
  const lease = finding.leaseExpired ? 'its lease had also lapsed' : 'its lease was still current'
  return `attempt "${finding.attemptId}" of task "${finding.taskId}" produced no activity for ${finding.silentForMs} ms and ${lease}`
}

/**
 * Create the escalator that turns escalation requests into durable state.
 *
 * One request, one fresh read, at most one write: the task is read for its
 * current revision, and the transition carries that revision as
 * `expectedRevision`, so a task that moved between the read and the write is a
 * typed refusal rather than a lost update. A task already in `needs-attention`
 * is `already` and writes nothing — that read is the whole deduplication, and it
 * is why a second pass over the same dead attempt produces no second effect.
 *
 * The read has to carry that weight, because the graph cannot: the production
 * adapter's `transition` checks the revision and `--if-status` and consults no
 * transition table, so it would accept a second write of the same status rather
 * than refuse it. This escalator therefore never asks for one.
 *
 * The escalator is deliberately ignorant of *why* it was asked: the reason and
 * the line a human reads come from the request, and this module only owns the
 * mechanics of the move. That is what lets the §49 reconciler and the §50
 * detector share it with a different catalogue value each, and what keeps a
 * refusal code from the graph the only thing it judges.
 *
 * Nothing throws out of `escalate`: an unreachable graph, an adapter that
 * answers without a code, and a task the state machine refuses all come back as
 * outcomes, because the caller is a periodic tick and a tick that throws stops
 * being periodic.
 * @param deps - graph and clock.
 * @returns the escalator; it writes nothing until `escalate` is called.
 */
export function createStallEscalator(deps: StallEscalatorDeps): StallEscalator {
  /** Read the task, reporting an unreachable graph instead of throwing. */
  async function readTask(taskId: string): Promise<Task | undefined> {
    try {
      return await deps.graph.get(taskId)
    } catch {
      return undefined
    }
  }

  /** Escalate one request; every path out of here is an outcome. */
  async function escalateOne(request: StallEscalationRequest): Promise<StallEscalationOutcome> {
    const base = {
      taskId: request.taskId,
      ...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
    } as const
    try {
      const current = await readTask(request.taskId)
      if (current === undefined) {
        return Object.freeze({
          ...base,
          outcome: 'unavailable' as const,
          detail: `the task graph could not be read for task "${request.taskId}"; the escalation was not written`,
        })
      }
      if (current.state === STALL_STATE) {
        return Object.freeze({
          ...base,
          outcome: 'already' as const,
          detail: `task "${request.taskId}" is already in ${STALL_STATE}; no second transition was written`,
        })
      }
      const meta: StallTransitionMeta = Object.freeze({
        operationId: `escalation:${request.reason}:${request.taskId}:${request.attemptId ?? 'no-attempt'}`,
        correlationId: `escalation:${request.taskId}`,
        reason: request.reason,
        detail: request.detail,
        ...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
      })
      try {
        await deps.graph.transition({
          id: request.taskId,
          to: STALL_STATE,
          meta,
          expectedRevision: current.revision,
        })
      } catch (error) {
        const code = refusalCodeOf(error)
        if (code === undefined) {
          return Object.freeze({
            ...base,
            outcome: 'unavailable' as const,
            detail: `the task graph did not answer with a refusal code for task "${request.taskId}": ${messageOf(error)}`,
          })
        }
        return Object.freeze({
          ...base,
          outcome: 'refused' as const,
          code,
          detail: `the task graph refused the transition of task "${request.taskId}" (${code}): ${messageOf(error)}`,
        })
      }
      return Object.freeze({
        ...base,
        outcome: 'escalated' as const,
        detail: `task "${request.taskId}" moved to ${STALL_STATE} at ${deps.clock.now()}`,
      })
    } catch (error) {
      // No dependency is allowed to reach the tick through this call.
      return Object.freeze({
        ...base,
        outcome: 'unavailable' as const,
        detail: `the escalation of task "${request.taskId}" failed without a typed outcome: ${messageOf(error)}`,
      })
    }
  }

  return {
    async escalate(requests: readonly StallEscalationRequest[]): Promise<readonly StallEscalationOutcome[]> {
      const outcomes: StallEscalationOutcome[] = []
      for (const request of requests) outcomes.push(await escalateOne(request))
      return Object.freeze(outcomes)
    },
  }
}
