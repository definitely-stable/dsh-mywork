/**
 * The launch of one attempt: the seam between an admission decision and the
 * worker that executes it (§9, §16.2, §21.7, §22).
 *
 * Step 4 ended at the claim: a decision became an `attempt` row and a lease, and
 * nothing ran it. This module is the missing caller. It is deliberately *not*
 * inside the routing sink: the sink runs inside a tick, and an attempt takes
 * minutes, so the sink hands the decision over and the launch runs as tracked
 * work the lifecycle waits for at shutdown
 * ({@link MyWorkApplication.trackWork}, `app.ts`).
 *
 * Four rules give the module its shape, and each of them is a refusal rather
 * than a fallback:
 *
 * - **Ask before taking a lease.** {@link AttemptLaunch.precheck} runs before the
 *   §9 claim and refuses a decision this deployment cannot execute — an unknown
 *   session preset, a task the graph cannot read, and a task whose work type
 *   cannot be read or whose plan this deployment cannot run (ADR028, full T09:
 *   every declared type is runnable, and the refused decision mints no attempt and
 *   cuts no worktree). Claiming first would hold the task's only lease slot until
 *   the §49 reaper lapsed it, escalating work that never started.
 * - **The right to run is re-read, not inherited.** `admitting()` is called
 *   before the worker is resolved and before any port is touched, in both entry
 *   points: a controller that lost its lease between the claim and the launch must
 *   not send work. {@link AttemptLaunch.launch} reads it *first*, before any read at
 *   all, because a claim stands right behind it — claiming first and refusing
 *   afterwards would hold the task's only lease slot for work that never starts
 *   (`A4` of the design falsification). {@link AttemptLaunch.resume} reads its own
 *   attempt row first instead: a continuation names an attempt rather than a
 *   decision, so the row is what says which task the record is about, and reading
 *   it takes no lease and writes nothing.
 * - **A continuation names an attempt, not a decision.** {@link AttemptLaunch.resume}
 *   is the caller the successor a rejected review registered durably needs (`R-81`):
 *   the admission it builds carries `attemptId`, so the worker's own §9 claim
 *   *adopts* that very attempt instead of minting a second one, and its operation
 *   key is the attempt's own — a key minted here would name no claim saga, and the
 *   settlement of the run would find nothing to settle (`K1`/`K2` of the
 *   falsification).
 * - **An end nobody observed is escalated, not settled.** When the worker answers
 *   that the run's end is unknown (`ATTEMPT_END_UNKNOWN`, T05-B), the attempt is
 *   still live and keeps its lease; the launch moves the task to
 *   `needs-attention` with the reason `attempt-end-unknown`, so a human decides
 *   instead of the next tick.
 * - **A refused launch is not a failed attempt.** A missing worktree (the §9 saga
 *   is the only thing that pins a base commit, `service.ts:711-766`) means the
 *   deployment cannot run *this* attempt; the row is left exactly as the claim
 *   left it, for the §49 reaper to reclaim. Only a run that actually started is
 *   settled, and it is settled by the worker, never here.
 * - **One launch per attempt, twice over.** A repeated admission answers with a
 *   record and does not touch a port (this module's in-flight set), and a worker
 *   handed a settled attempt answers `reused` without touching one either
 *   (`worker.ts`). Two mechanisms, because a double session is the failure this
 *   seam exists to prevent.
 *
 * The instance binding written after a completed run is what makes the §16.2
 * `agent.idle` transition real: the session the run reported is recorded as the
 * instance it holds, in the resource state that means "mounted and waiting"
 * (§15). That record is a statement about the session's owner, not a second
 * scheduler.
 *
 * **What this module does not do**, stated here because a reader will look for it: it
 * does not freeze the attempt's revisions from a plan (the durable `attempt` row
 * carries none — §35's freeze is `E-09`'s, and the falsification of this step's design
 * found the row is not the shape the first draft assumed). It freezes what the
 * deployment declares *now*, at launch, and says so in {@link frozenRevisionsOf}; the
 * plan-side families (`workflow`, `config`) have no source here and are left to the context fabric.
 * @module
 */

import { parse as parsePath, resolve as resolvePath } from 'node:path'

import {
  ATTEMPT_TERMINAL_STATES,
  attemptRunId,
  isWorkType,
  resolveWorkTypePlan,
  type ArtifactRef,
  type AttemptId,
  type AttemptRecord,
  type AttemptRunOutcomeKind,
  type AttemptRunStopAnswer,
  type AttemptRunStopRequest,
  type ClockPort,
  type EpochMs,
  type FrozenRevisions,
  type MyWorkErrorShape,
  type OperationMeta,
  type Result,
  type Revision,
  type SchedulerAdmission,
  type SchedulerAgent,
  type SchedulerEventType,
  type SchedulerWorkspaceState,
  type SessionId,
  type TaskGraphPort,
  type TaskId,
  type WorkTypePlan,
} from '@dsh-mywork/contracts'
import {
  defineOperationMeta, fail,
  isWithinRoot, MyWorkError, ok,
  requiresWorktree,
  workTypePlanMismatch,
  workTypePlanRefusal,
} from '@dsh-mywork/core'
import {
  ATTEMPT_END_UNKNOWN,
  buildAttemptPrompt,
  isAttemptWaitReport,
  readAttempt,
  readAttemptWorktree,
  type AttemptRunReport,
  type AttemptWaitStore,
  type StallEscalator,
  type Worker,
  type WorkerAdmission,
  type WorkerResumeRequest,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { isDeclaredAbsolutePath } from './attempt-isolation.ts'
import type { InstanceBindingStore } from './instance-binding.ts'

/**
 * The §16.2 event each terminal outcome of a launched attempt produces.
 *
 * A completed run leaves its session mounted and waiting — the transition
 * `agent.idle` names — and a run that failed is the transition `agent.failed`
 * names. The record of a launch carries the event beside the outcome, so an
 * operator reading the surface sees which §16.2 transition the launch produced
 * rather than having to infer it.
 */
export const LAUNCH_EVENT_BY_OUTCOME: Readonly<Record<AttemptRunOutcomeKind, SchedulerEventType>> =
  Object.freeze({
    completed: 'agent.idle',
    failed: 'agent.failed',
    cancelled: 'agent.failed',
  })

/** Correlation every line of one launch carries. */
export const ATTEMPT_LAUNCH_CORRELATION_ID = 'attempt-launch'

/** What became of one launch. */
export type AttemptLaunchOutcome =
  /** The worker ran the attempt and settled it. */
  | 'launched'
  /** Nothing was launched: the attempt was already settled or already launching. */
  | 'reused'
  /** The right to run was not held: the gate was closed before anything was read. */
  | 'deferred'
  /** The deployment cannot run this attempt; the row is untouched. */
  | 'refused'
  /** The launch itself threw, or the worker refused after the attempt existed. */
  | 'failed'

/** One launch, as the surface records it. */
export interface AttemptLaunchRecord {
  /** Clock reading of the record. */
  readonly at: EpochMs
  /**
   * Task the decision named.
   *
   * Empty on a continuation ({@link AttemptLaunch.resume}) whose attempt row could
   * not be read: a continuation names an attempt rather than a decision, and the
   * refusals it reaches before the row is in hand have no task to name — an empty
   * field says that, where the attempt's id in its place would read as a task.
   */
  readonly taskId: TaskId
  /** Attempt the launch was for; absent on a pre-check, which never reached a claim. */
  readonly attemptId?: AttemptId
  /**
   * Decision a run yielded to, when the launch ended in a wait (T08-C).
   *
   * Present exactly when the attempt is `waiting-human`: the run stopped at a
   * confirmed boundary because its agent asked a person, and the record names the
   * question so a caller can follow the wait it created.
   */
  readonly decisionId?: string
  /** What became of it. */
  readonly outcome: AttemptLaunchOutcome
  /** Machine-readable reason. */
  readonly code?: string
  /** Human-readable reason. */
  readonly reason: string
  /** §16.2 event the settlement produced, when the run reached a terminal state. */
  readonly event?: SchedulerEventType
  /**
   * The artifacts the run produced, verbatim (`R-74`).
   *
   * `AttemptRunReport.artifactRefs` (`contracts/src/attempt-run.ts:118`) as the
   * worker assembled it — the frozen context snapshot, the `gate-result` records,
   * and the worker's own report (`worker.ts:1018`, `:1028`). Carried by reference
   * and neither filtered nor extended, because the defect this field closes is that
   * a run's own evidence was unreachable outside the run: a second place that
   * decided which of it mattered would be a second producer of the same fact, and
   * the review path would be assembling a package out of that place rather than out
   * of what happened.
   *
   * Absent when no report was reached — a launch that was refused, deferred or
   * reused holds no references and says so by carrying none: an empty set would read
   * as "the run produced nothing", which is a different statement from "nothing ran
   * here". A report that carried none answers `[]`, and the review path treats both
   * as "no references" and refuses rather than assembling a package from nothing
   * (`review-launch.ts`, D6).
   */
  readonly artifactRefs?: readonly ArtifactRef[]
}

/** Whether this deployment could run the attempt a decision would create. */
export type AttemptLaunchPrecheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly reason: string }

/**
 * What a plan revalidation observed, when it passed (full T09; plan 28 §B4).
 *
 * The durable plan is the authority: `workType` and `plan` are read from the
 * attempt row, and the revalidation has already proved they still agree with the
 * plan the task graph declares now. Callers use this to *gate* a resume before it
 * moves anything — the primary check lives in `human-wait.ts`
 * (`createWaitContinuation.resume`, before `resumeFromHuman`), and
 * {@link AttemptLaunch.resumeWaiting} runs the same revalidation as
 * defense-in-depth before it hands the attempt to a worker.
 */
export interface AttemptWorkTypeRevalidation {
  /** Attempt whose durable plan was revalidated. */
  readonly attemptId: AttemptId
  /** Task the attempt belongs to. */
  readonly taskId: TaskId
  /** Work type the attempt's plan was fixed with (absent ⇒ `code`, resolved). */
  readonly workType: WorkTypePlan['workType']
  /** The durable plan, as the contract declares it. */
  readonly plan: WorkTypePlan
}

/**
 * The three fields every record of one launch carries, whatever became of it.
 *
 * Named rather than written inline so both entry points build the same record
 * shape and the shared tail can be handed one value instead of three.
 */
interface LaunchRecordBase {
  /** Clock reading of the call. */
  readonly at: EpochMs
  /** Task the call was about, or `''` when no attempt row was read. */
  readonly taskId: TaskId
  /** Attempt the call was about. */
  readonly attemptId: AttemptId
}

/** Counters over every launch this controller performed, evictions included. */
export interface AttemptLaunchStats {
  /** Launches that ran an attempt. */
  readonly launched: number
  /** Repeats that touched no port. */
  readonly reused: number
  /** Launches stopped by a closed gate. */
  readonly deferred: number
  /** Launches the deployment could not perform. */
  readonly refused: number
  /** Launches that threw. */
  readonly failed: number
  /** Records the ring still holds. */
  readonly retained: number
  /** Records later ones evicted; not launches that were lost. */
  readonly evicted: number
  /** Every code ever recorded, counted. */
  readonly byCode: Readonly<Record<string, number>>
}

/** What the sink hands one launch. */
export interface AttemptLaunchRequest {
  /** The decision the tick made. */
  readonly admission: SchedulerAdmission
  /** Attempt the claim created for it. */
  readonly attemptId: AttemptId
  /** Operation key the claim was minted under; the launch reuses it. */
  readonly operationId: string
}

/**
 * What a continuation hands one resume (`R-81`).
 *
 * Deliberately not an {@link AttemptLaunchRequest}: a continuation is not a
 * decision of a tick. The attempt already exists — the review queue registered it
 * durably in the transaction that rejected the review — and it carries everything
 * the admission needs: the agent that performs it, the operation key its claim saga
 * will settle under, and the checkout row §19 bound to it. Nothing about the
 * decision that happened to notice it takes part, which is why this request names
 * no admission and no operation key.
 */
export interface AttemptResumeRequest {
  /** The live attempt the reject registered; it carries its own worktree row. */
  readonly attemptId: AttemptId
}

/**
 * What a continuation of a **waiting** attempt hands this surface (T08-C/D).
 *
 * The answer's delivery has already admitted the continuation prompt into the
 * attempt's session and moved the attempt `waiting-human → running`; this request
 * names what that continuation is, so the launch can start the observer that
 * settles it. It carries no admission and no operation key: the attempt's own
 * saga operation is the one the settlement must find, exactly as `resume` does.
 */
export interface AttemptWaitResumeRequest {
  /** Attempt the answer continued; it is `running` when this is called. */
  readonly attemptId: AttemptId
  /** Session from the wait checkpoint; a mismatch refuses (no create-on-resume). */
  readonly sessionId: SessionId
  /** Decision the continuation answers. */
  readonly decisionId: string
  /** Revision of the answered decision. */
  readonly decisionRevision: Revision
}

/** What became of one attempt stop, as the stopping command reads it (T08-C seam). */
export type AttemptStopRecord =
  /** The in-flight launch it stopped settled; the record is that launch's. */
  | { readonly outcome: 'settled'; readonly record: AttemptLaunchRecord; readonly stop: AttemptRunStopAnswer }
  /** No launch of this attempt is in flight here; the caller settles or escalates. */
  | { readonly outcome: 'detached'; readonly stop: AttemptRunStopAnswer }
  /** The stop could not be asked: the caller keeps capacity and escalates. */
  | { readonly outcome: 'refused'; readonly code: string; readonly reason: string }

/** Everything a launch drives. */
export interface AttemptLaunchDeps {
  /**
   * The worker that executes one attempt, resolved per launch.
   *
   * A resolver rather than an instance because the worker is bound to the store
   * the controller holds while it leads: the surface this module publishes
   * outlives one leadership, and a captured worker would keep settling through a
   * database the next leadership already closed.
   */
  readonly worker: () => Worker | undefined
  /** The open controller store, resolved per launch: it exists only while this controller leads. */
  readonly store: () => MyWorkStore | undefined
  /** The task graph, read for the revision and the instructions. */
  readonly graph: TaskGraphPort
  /**
   * Declared identities, read for the preset and the revisions of the attempt.
   *
   * The caller-owned projection source wins over the durable table, because the
   * scheduler read its decision from that same source: a launch that resolved the
   * identity from somewhere else could compose a session the admission never named.
   */
  readonly agents: () => Promise<readonly SchedulerAgent[] | undefined>
  /**
   * The shared checkout every attempt's worktree is cut from, when the
   * deployment isolates attempts.
   *
   * With it, a decision is claimed only for a workspace whose declared root is
   * that checkout or lies inside it: an attempt cut from one repository for a
   * workspace that declared another would do its work, pass its gates and land
   * in a repository nobody assigned it.
   */
  readonly repository?: string
  /** Declared workspaces, read for the root the repository is checked against; same precedence as {@link AttemptLaunchDeps.agents}. */
  readonly workspaces?: () => Promise<readonly SchedulerWorkspaceState[] | undefined>
  /** Whether work may be admitted right now (ADR020 hold, leasing, shutdown). */
  readonly admitting: () => boolean
  /** The durable instance bindings; absent before the first activation. */
  readonly bindings: () => InstanceBindingStore | undefined
  /** Attempt lease window, in milliseconds. */
  readonly leaseMs: number
  /** Time source. */
  readonly clock: ClockPort
  /** Write one line per record to stderr. Default false. */
  readonly diagnostics?: boolean
  /**
   * The §50 escalator a run whose end is unknown is handed to. Absent records the
   * launch and says that nothing escalated it.
   */
  readonly escalator?: StallEscalator
  /**
   * The run port's stop, for an attempt that is executing in this process
   * (T08-C seam). Absent means this launch cannot ask an owner to stop, and
   * {@link AttemptLaunch.stop} answers `refused` so the caller keeps ownership
   * and escalates instead of pretending the run is gone.
   */
  readonly stopOwner?: (request: AttemptRunStopRequest, meta: OperationMeta) => Promise<Result<AttemptRunStopAnswer>>
  /**
   * Durable human waits (T08-C); needed to continue a waiting attempt. Absent
   * means this surface cannot observe an answer's continuation, and
   * {@link AttemptLaunch.resumeWaiting} refuses.
   */
  readonly waits?: () => AttemptWaitStore | undefined
}

/** Code of a launch whose run ended without a known end; the attempt stays live. */
export const ATTEMPT_LAUNCH_END_UNKNOWN_CODE = 'ATTEMPT_END_UNKNOWN'

/** The launch surface: what it would do, what it did, and what it recorded. */
export interface AttemptLaunch {
  /**
   * Whether the decision may be claimed at all. Called **before** the §9 claim.
   * @param admission - the decision the tick made.
   * @returns `ok` when this deployment can execute the attempt; a typed refusal
   *   otherwise, already recorded on the surface.
   */
  precheck(admission: SchedulerAdmission): Promise<AttemptLaunchPrecheck>
  /**
   * Run one admitted attempt. Never rejects.
   * @param request - the decision, the attempt the claim created, and its operation key.
   * @returns the record of what became of the launch.
   */
  launch(request: AttemptLaunchRequest): Promise<AttemptLaunchRecord>
  /**
   * Run an attempt that is already registered durably — the continuation of a
   * rejected review (`R-81`). Never rejects.
   *
   * The admission is built the way {@link AttemptLaunch.launch} builds it, with two
   * differences that are the whole point of the verb: the identity is resolved by
   * the **attempt's own** `agentId` (the decision that noticed the task names
   * another identity, and a session must not be composed from a blueprint the
   * attempt never had), and the operation key is the **attempt's own**
   * `operationId` — the key the review queue wrote, for which the claim saga's
   * intent exists, so the run's settlement has a saga to find.
   * @param request - the attempt the reject registered.
   * @returns the record of what became of the launch, in the same ring and under
   *   the same counters as {@link AttemptLaunch.launch}.
   */
  resume(request: AttemptResumeRequest): Promise<AttemptLaunchRecord>
  /**
   * Continue one **waiting** attempt whose answer was delivered (T08-C/D).
   *
   * The delivery has already admitted the continuation prompt and moved the
   * attempt `waiting-human → running`; this call starts the observer that settles
   * the continued turn. It never claims, never mints an attempt, and never
   * prompts: the attempt and its session are the ones the wait recorded, and a
   * session that differs from the checkpoint is refused rather than re-created
   * (plan §T08 `:412`, no hidden create-on-resume).
   * @param request - the attempt, its session, and the answered decision.
   * @returns the record of what became of the continuation, or a typed refusal.
   */
  resumeWaiting(request: AttemptWaitResumeRequest): Promise<Result<AttemptLaunchRecord>>
  /**
   * Revalidate one attempt's **durable** work-type plan against the task's current
   * one, without moving or settling anything (full T09; plan 28 §B4).
   *
   * This is the read-only gate the waiting-human continuation calls **before**
   * `resumeFromHuman`: a mismatch or an unreadable work type on either side is the
   * core's typed `CAPABILITY_UNSUPPORTED` (`details.reason` is
   * `work-type-plan-mismatch` or `work-type-unreadable`), and the caller can then
   * leave the attempt `waiting-human`, the wait `open` and the delivery `unknown`
   * — the honest state, instead of a resumed attempt running under a plan the task
   * no longer declares. It reads the attempt and the task and writes nothing.
   * @param attemptId - attempt whose recorded plan is revalidated.
   * @returns the durable plan when it still agrees with the task; a typed refusal otherwise.
   */
  revalidateWorkType(attemptId: AttemptId): Promise<Result<AttemptWorkTypeRevalidation>>
  /**
   * Stop one attempt's run and say what the caller still owes (T08-C seam).
   *
   * An attempt executing in this process is stopped through the run port, then
   * this surface waits for the launch it did not perform to settle it; the result
   * is `settled` only when the attempt row is terminal. An attempt with no launch
   * here is `detached` — the caller settles or escalates it — and a stop that
   * cannot be asked is `refused` with capacity retained.
   * @param attemptId - the attempt whose run should stop.
   */
  stop(attemptId: AttemptId): Promise<AttemptStopRecord>
  /** Attempts currently executing in this process; used to reserve whole-run capacity. */
  activeAttemptIds(): readonly AttemptId[]
  /** The retained records, oldest first. */
  entries(): readonly AttemptLaunchRecord[]
  /** A frozen snapshot of the counters. */
  stats(): AttemptLaunchStats
}

/** Size of the retained window; the same bound the routing ring uses. */
export const ATTEMPT_LAUNCH_CAPACITY = 64

/**
 * The instructions one attempt hands its agent.
 *
 * The task's own text, and nothing else: the worker adds the identity lines
 * (`buildAttemptPrompt`, `worker.ts:414`), and a launch that composed the prompt
 * here would be a second place the prompt is decided.
 * @param title - task title.
 * @param description - task description.
 * @returns the instruction text, and `''` for a task that states nothing.
 */
export function buildAttemptInstructions(title: string, description: string): string {
  const head = title.trim()
  const body = description.trim()
  if (head === '') return body
  if (body === '') return head
  return `${head}\n${body}`
}

/**
 * The revisions this launch freezes for the attempt.
 *
 * Three families have a source at launch time, and they are the ones the
 * identity's own declaration carries: the role contract, the role strategy, and
 * the blueprint. They are frozen **here**, at launch, and not at admission — the
 * durable `attempt` row stores no revisions (the falsification of this step's
 * design established that), so a later launch cannot recover a set that was
 * frozen earlier, and pretending otherwise would be the more expensive lie.
 *
 * The plan-side families (`workflow`, `config`) have no source in this
 * composition at all: they are left absent, which is what `FrozenRevisions`
 * means by an absent family, and the context fabric decides what to do about it.
 * @param agent - the declared identity the admission named, when it was found.
 * @returns the frozen set, possibly empty.
 */
export function frozenRevisionsOf(agent: SchedulerAgent | undefined): FrozenRevisions {
  if (agent === undefined) return Object.freeze({})
  return Object.freeze({
    role: agent.role.contractRevision,
    'role-strategy': agent.role.strategyRevision,
    'agent-blueprint': agent.blueprint.revision,
  })
}

/**
 * Create the launch of one attempt.
 * @param deps - worker, store, graph, identities, gate, bindings, clock.
 * @returns the launch surface.
 * @throws {TypeError} when a dependency is missing or not a function — a
 *   composition mistake must not become a launch that quietly does nothing.
 */
export function createAttemptLaunch(deps: AttemptLaunchDeps): AttemptLaunch {
  const { worker, store, graph, agents, admitting, bindings, leaseMs, clock } = deps
  if (typeof admitting !== 'function') {
    throw new TypeError('dsh-mywork: an attempt launch needs an admitting() resolver')
  }
  if (typeof store !== 'function' || typeof graph?.get !== 'function') {
    throw new TypeError('dsh-mywork: an attempt launch needs a store resolver and a task graph')
  }

  const ring: AttemptLaunchRecord[] = []
  const inFlight = new Set<AttemptId>()
  /**
   * Launches in flight, by attempt.
   *
   * Not a capacity source (the durable attempt row is, T08-C): it exists so a
   * stop can await the settlement it did not perform, and answer `settled` only
   * when the worker that owned the run has actually recorded it.
   */
  const running = new Map<AttemptId, Promise<AttemptLaunchRecord>>()
  const counters = { launched: 0, reused: 0, deferred: 0, refused: 0, failed: 0, evicted: 0 }
  const byCode = new Map<string, number>()

  /** Record one outcome: the ring, the counters, and — when asked for — one line. */
  function record(entry: AttemptLaunchRecord): AttemptLaunchRecord {
    const frozen = Object.freeze(entry)
    ring.push(frozen)
    if (ring.length > ATTEMPT_LAUNCH_CAPACITY) {
      ring.shift()
      counters.evicted += 1
    }
    counters[frozen.outcome] += 1
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    if (deps.diagnostics === true) {
      process.stderr.write(
        `dsh-mywork: attempt launch ${frozen.outcome} ${frozen.attemptId ?? frozen.taskId} ${frozen.reason}\n`,
      )
    }
    return frozen
  }

  /** Read and validate a declared workspace root when `no-worktree` runs outside a repo checkout. */
  async function resolveNoWorktreeRoot(
    workspaceId: string,
  ): Promise<{ readonly ok: true; readonly root: string } | { readonly ok: false; readonly reason: string }> {
    let declared: readonly SchedulerWorkspaceState[] | undefined
    try {
      declared = await deps.workspaces?.()
    } catch {
      declared = undefined
    }
    const workspace = declared?.find(entry => entry.workspaceId === workspaceId)
    if (workspace === undefined) {
      return {
        ok: false,
        reason: `the declared root of workspace "${workspaceId}" could not be read for no-worktree execution`,
      }
    }
    if (!isDeclaredAbsolutePath(workspace.root)) {
      return {
        ok: false,
        reason: `workspace "${workspaceId}" declares root "${workspace.root}", which is not an explicit absolute directory for no-worktree execution`,
      }
    }
    const resolved = resolvePath(workspace.root)
    if (parsePath(resolved).root === resolved) {
      return {
        ok: false,
        reason: `workspace "${workspaceId}" declares filesystem root "${workspace.root}", which cannot be used directly for no-worktree execution`,
      }
    }
    return { ok: true, root: workspace.root }
  }

  /**
   * Escalate the task of an attempt whose end is unknown, and say what happened.
   * Never throws: the record is written whatever the graph answered.
   */
  async function escalateUnknownEnd(attempt: AttemptRecord, detail: string): Promise<string> {
    const escalator = deps.escalator
    if (escalator === undefined) return 'no escalator is composed, so the task was not moved to needs-attention'
    try {
      const [outcome] = await escalator.escalate([{
        taskId: attempt.taskId,
        attemptId: attempt.id,
        reason: ATTEMPT_END_UNKNOWN,
        detail,
      }])
      if (outcome === undefined) return 'the escalator answered nothing, so the task was not moved'
      if (outcome.outcome === 'escalated') return 'the task was moved to needs-attention'
      if (outcome.outcome === 'already') return 'the task was already in needs-attention'
      return `the escalation was not written: ${outcome.detail}`
    } catch (error) {
      return `the escalation threw: ${describe(error)}`
    }
  }

  /** The declared identities, from the source the scheduler read; a source that refuses answers "none". */
  async function declaredAgents(): Promise<readonly SchedulerAgent[] | undefined> {
    try {
      return await agents()
    } catch {
      // A source that is not composed refuses to answer; "no identity" is the
      // honest reading of that, and the caller says so instead of guessing one.
      return undefined
    }
  }

  /** The declared identity the admission names, from the source the scheduler read. */
  async function identityOf(admission: SchedulerAdmission): Promise<SchedulerAgent | undefined> {
    const declared = await declaredAgents()
    if (declared === undefined) return undefined
    return declared.find(agent => agent.identity.id === admission.agentId && agent.blueprint.id === admission.blueprintId)
  }

  /**
   * The declared identity an attempt records, for the continuation path (`R-81`).
   *
   * Looked up by `attempt.agentId` alone, never by a blueprint: the attempt was
   * admitted by an earlier decision and its agent is a durable fact about it, so a
   * decision that noticed the task later must not lend the attempt its own
   * identity's blueprint (`§2.8`).
   */
  async function identityByAgentId(agentId: string): Promise<SchedulerAgent | undefined> {
    const declared = await declaredAgents()
    if (declared === undefined) return undefined
    return declared.find(agent => agent.identity.id === agentId)
  }

  /**
   * Revalidate one attempt's durable work-type plan against the plan its task
   * declares now (full T09; plan 28 §B4). Reads only; never moves, settles or
   * writes anything.
   *
   * Three answers, in order:
   *
   * 1. the **durable** plan's execution must be one this deployment runs
   *    ({@link workTypePlanRefusal}) — a plan a later contract appends is refused
   *    even when both sides name it;
   * 2. the task must be readable — an unreadable graph is the absence of an
   *    observation, and §49 forbids acting on one;
   * 3. the two sides must resolve to the same plan ({@link workTypePlanMismatch}):
   *    absent ⇒ `code` on both sides, a changed plan is
   *    `work-type-plan-mismatch`, and an unreadable value on either side is
   *    `work-type-unreadable`.
   *
   * The returned task is the same read the caller would otherwise repeat, so the
   * revalidation and the continuation use one observation instead of racing two.
   * @param attempt - attempt whose recorded plan is revalidated.
   * @param meta - operation identity a refusal answers with.
   */
  async function revalidateWorkTypeAgainstTask(
    attempt: AttemptRecord,
    meta: OperationMeta,
  ): Promise<Result<{ readonly task: GraphTask; readonly plan: WorkTypePlan }>> {
    const planRefusal = workTypePlanRefusal(attempt.workType)
    if (planRefusal !== undefined) {
      return fail(
        new MyWorkError(planRefusal.code, planRefusal.message, {
          details: { ...planRefusal.details, attemptId: attempt.id, taskId: attempt.taskId },
        }),
        meta,
      )
    }
    let task: GraphTask
    try {
      task = await graph.get(attempt.taskId)
    } catch (error) {
      return fail(
        new MyWorkError(
          'CONTRACT_MISMATCH',
          `the task of attempt "${attempt.id}" could not be read, so its work-type plan cannot be revalidated: ${describe(error)}`,
          { details: { attemptId: attempt.id, taskId: attempt.taskId, reason: 'task-unreadable' } },
        ),
        meta,
      )
    }
    const mismatch = workTypePlanMismatch(attempt.workType, undefined, task.workType, task.workTypeProblem)
    if (mismatch !== undefined) {
      return fail(
        new MyWorkError(mismatch.code, mismatch.message, {
          details: { ...mismatch.details, attemptId: attempt.id, taskId: attempt.taskId },
        }),
        meta,
      )
    }
    return ok(Object.freeze({ task, plan: resolveWorkTypePlan(attempt.workType) }), meta)
  }

  /** The preset a session is composed under, from the identity's blueprint. */
  function presetOf(agent: SchedulerAgent | undefined): string | undefined {
    const preset = agent?.blueprint.preset
    return typeof preset === 'string' && preset.trim() !== '' ? preset : undefined
  }

  /** The operations key of a launch: the claim's own, with the launch's correlation. */
  function metaOf(operationId: string, attempt: AttemptRecord, expectedRevision: Revision): OperationMeta {
    return defineOperationMeta({
      operationId,
      correlationId: ATTEMPT_LAUNCH_CORRELATION_ID,
      expectedRevision,
      controllerEpoch: attempt.controllerEpoch,
    })
  }

  /**
   * Record the session of a yielded attempt as waiting for a person (T08-C).
   *
   * A binding that already exists (the run bound it as `model-active` at start,
   * or the safety reconcile adopted it) is moved rather than duplicated; both
   * calls are best-effort, because the durable attempt row — not the inventory —
   * is the capacity and ownership truth (§7.4, D-24). The failure, if any, is
   * reported in the record's reason and never turned into a settlement.
   */
  function bindWaiting(sessionId: string, attempt: AttemptRecord, meta: OperationMeta): string | undefined {
    const bindingStore = bindings()
    if (bindingStore === undefined) return 'no instance-binding store is composed'
    const bound = bindingStore.bind({
      sessionId,
      agentId: attempt.agentId,
      workspaceId: attempt.workspaceId,
      attemptId: attempt.id,
      resource: 'waiting-human',
      producer: 'human-decision',
      meta,
    })
    if (bound.ok) return undefined
    const moved = bindingStore.transition({
      sessionId,
      resource: 'waiting-human',
      producer: 'human-decision',
      meta,
    })
    return moved.ok ? undefined : `${bound.error.code}: ${bound.error.message}`
  }

  /**
   * Record the instance the completed run reported, as §15's "mounted and
   * waiting".
   *
   * A binding that could not be written does not change what the attempt did: it
   * is reported in the record's reason instead, because losing the explanation is
   * worse than losing the row — and the safety reconcile owns a session that
   * disappears without one.
   */
  function bindSession(sessionId: string, attempt: AttemptRecord, meta: OperationMeta): string | undefined {
    const bindingStore = bindings()
    if (bindingStore === undefined) return 'no instance-binding store is composed'
    const bound = bindingStore.bind({
      sessionId,
      agentId: attempt.agentId,
      workspaceId: attempt.workspaceId,
      attemptId: attempt.id,
      resource: 'idle',
      producer: 'instance-lifecycle',
      meta,
    })
    return bound.ok ? undefined : `${bound.error.code}: ${bound.error.message}`
  }

  /**
   * Run one worker call and record what became of it.
   *
   * Shared by every entry point on purpose: an ordinary launch, a continuation
   * and an answered wait differ in *which* attempt is named and how the worker is
   * asked — never in what happens once the answer exists. The completion, the
   * settlement, the refusal of a worker, the instance binding, the §16.2 event and
   * the wait record are one shape, so a continuation cannot quietly become a
   * second kind of run with its own rules.
   *
   * The mark in `inFlight` is released here, because every path that reaches an
   * admission has taken it.
   * @param handle - the open store, already resolved: the settlement of a refused
   *   worker is re-read through the handle this call started with, never a fresh one.
   * @param attempt - the attempt the call is about.
   * @param meta - operation identity the call carries.
   * @param base - the identity every record of this call carries.
   * @param run - the worker call itself, already bound to its request.
   * @returns the record of the run.
   */
  async function finish(
    handle: MyWorkStore,
    attempt: AttemptRecord,
    meta: OperationMeta,
    base: LaunchRecordBase,
    run: () => Promise<Result<AttemptRunReport>>,
  ): Promise<AttemptLaunchRecord> {
    try {
      const ran = await run()
      if (!ran.ok) {
        // The worker settles an attempt it refuses (`refuse` → `settle`), so a
        // refusal that reached the row *is* the `failed` transition. The row is
        // re-read rather than assumed: an attempt still live after a refusal was
        // not settled by it, and no event is claimed for it.
        const settled = handle.transaction(tx => readAttempt(tx, attempt.id))
        const produced = settled !== undefined && ATTEMPT_TERMINAL_STATES.includes(settled.state)
        if (!produced && ran.error.details?.['reason'] === ATTEMPT_END_UNKNOWN) {
          // The worker left the attempt live on purpose: its session may still hold
          // the turn. A human decides; no event is claimed and no reference travels,
          // because nothing was settled for the review path to read.
          const escalated = await escalateUnknownEnd(attempt, ran.error.message)
          return record({
            ...base,
            outcome: 'failed',
            code: ATTEMPT_LAUNCH_END_UNKNOWN_CODE,
            reason: `the run's end is unknown, so the attempt was left live: ${ran.error.message}; ${escalated}`,
          })
        }
        return record({
          ...base,
          outcome: 'failed',
          code: ran.error.code,
          reason: `the worker refused the attempt: ${ran.error.message}`,
          ...(produced ? { event: LAUNCH_EVENT_BY_OUTCOME.failed } : {}),
        })
      }
      const report = ran.value
      // A yield is not a settlement (T08-C): the attempt is `waiting-human` and
      // keeps its task and lease, so no §16.2 event is claimed, no head or gate is
      // read, and the record names the decision that continues it. The instance
      // binding is best-effort inventory; the durable attempt row stays the truth.
      if (isAttemptWaitReport(report)) {
        const bound = bindWaiting(report.sessionId, attempt, meta)
        return record({
          ...base,
          outcome: 'launched',
          decisionId: report.decisionId,
          reason: `the attempt yielded to decision "${report.decisionId}"${bound === undefined
            ? '; its session is recorded as waiting for a person'
            : `; the instance binding was not moved: ${bound}`}`,
          artifactRefs: report.artifactRefs,
        })
      }
      // `agent.idle` names the *binding* transition, so the record claims it only
      // when the transition happened: a completed run that reported no session, or
      // whose binding could not be written, produced no idle instance — and a
      // record that said otherwise would be the one place the inventory's producer
      // verdict is not true (F6 of the step's review).
      let event: SchedulerEventType | undefined = LAUNCH_EVENT_BY_OUTCOME[report.outcome]
      let reason = `the attempt ran and settled as "${report.attemptState}" (${report.outcome})`
      if (report.outcome === 'completed') {
        if (report.sessionId === undefined) {
          event = undefined
          reason = `${reason}; the runtime reported no session, so no instance was bound`
        } else {
          const failure = bindSession(report.sessionId, attempt, meta)
          if (failure === undefined) {
            reason = `${reason}; its session is recorded as an idle instance`
          } else {
            event = undefined
            reason = `${reason}; the instance binding was not written: ${failure}`
          }
        }
      }
      if (report.reason !== undefined) reason = `${reason}: ${report.reason}`
      // The references travel out of the run as they came out of it: this record
      // is the only way they reach the deployment's review path (R-74).
      return record({
        ...base,
        outcome: 'launched',
        reason,
        ...(event === undefined ? {} : { event }),
        artifactRefs: report.artifactRefs,
      })
    } catch (error) {
      return record({
        ...base,
        outcome: 'failed',
        code: 'LAUNCH_FAILED',
        reason: `the launch threw: ${describe(error)}`,
      })
    } finally {
      inFlight.delete(attempt.id)
    }
  }

  /**
   * Run one composed admission through the worker, tracking it so a stop can
   * await the settlement it did not perform.
   */
  async function execute(
    runner: Worker,
    handle: MyWorkStore,
    admission: WorkerAdmission,
    attempt: AttemptRecord,
    meta: OperationMeta,
    base: LaunchRecordBase,
  ): Promise<AttemptLaunchRecord> {
    const pending = finish(handle, attempt, meta, base, () => runner.runAttempt(admission))
    running.set(attempt.id, pending)
    try {
      return await pending
    } finally {
      running.delete(attempt.id)
    }
  }

  return {
    activeAttemptIds(): readonly AttemptId[] {
      return Object.freeze([...inFlight])
    },
    async precheck(admission: SchedulerAdmission): Promise<AttemptLaunchPrecheck> {
      const at = clock.now()
      const base = { at, taskId: admission.taskId }
      // The gate is read first and a closed one is not this check's business:
      // the routing owns the deferral, and stealing it would record the same
      // decision twice under two different names.
      let open: boolean
      try {
        open = admitting()
      } catch {
        return { ok: true }
      }
      if (!open) return { ok: true }
      // The launch runs *worker* attempts. A review decision keeps step 4's own
      // path, which records its own typed shape (`unrouted`): pre-checking it here
      // could replace that record with a refusal about a session that was never
      // going to be composed (F5 of the step's review).
      if (admission.kind !== 'worker') return { ok: true }

      const identity = await identityOf(admission)
      if (presetOf(identity) === undefined) {
        const code = 'AGENT_PRESET_UNKNOWN'
        const reason =
          `no declared identity names the blueprint "${admission.blueprintId}" (agent `
          + `"${admission.agentId}"), so the session preset is unknown — a session must not be composed `
          + 'under a guessed preset (MW-001, §6.1); the decision is not claimed'
        record({ ...base, outcome: 'refused', code, reason })
        return { ok: false, code, reason }
      }

      let task: GraphTask
      try {
        task = await graph.get(admission.taskId)
      } catch (error) {
        const code = 'TASK_NOT_FOUND'
        const reason = `the task could not be read, so no attempt is claimed for it: ${describe(error)}`
        record({ ...base, outcome: 'refused', code, reason })
        return { ok: false, code, reason }
      }
      // T09 (ADR028; plan 26 §B3): the work type is decided **before** the
      // routing's §9 claim. Full T09 makes every declared type runnable, so what
      // this refusal still catches is a task whose reserved metadata key is
      // unreadable (review F2) or a plan this deployment cannot execute — refused
      // here, so no attempt row is inserted, no worktree or branch is cut, and the
      // task is not moved to `assigned`.
      const workTypeRefusal = workTypeClaimRefusal(task)
      if (workTypeRefusal !== undefined) {
        record({ ...base, outcome: 'refused', code: workTypeRefusal.code, reason: workTypeRefusal.message })
        return { ok: false, code: workTypeRefusal.code, reason: workTypeRefusal.message }
      }

      const plan = resolveWorkTypePlan(task.workType)
      if (requiresWorktree(plan)) {
        if (deps.repository !== undefined) {
          const repository = deps.repository
          let declared: readonly SchedulerWorkspaceState[] | undefined
          try {
            declared = await deps.workspaces?.()
          } catch {
            declared = undefined
          }
          const workspace = declared?.find(entry => entry.workspaceId === admission.workspaceId)
          // A relative root would be resolved against the repository and always pass.
          if (workspace === undefined || !isDeclaredAbsolutePath(workspace.root) || !isWithinRoot(repository, workspace.root)) {
            const code = 'WORKSPACE_OUTSIDE_REPOSITORY'
            const reason = workspace === undefined
              ? `the root of workspace "${admission.workspaceId}" could not be read, so it cannot be checked against the repository "${repository}"; the decision is not claimed`
              : `workspace "${admission.workspaceId}" declares the root "${workspace.root}", which is not the repository "${repository}" its attempts are cut from; the decision is not claimed`
            record({ ...base, outcome: 'refused', code, reason })
            return { ok: false, code, reason }
          }
        }
      } else {
        const rootCheck = await resolveNoWorktreeRoot(admission.workspaceId)
        if (!rootCheck.ok) {
          const code = 'WORKSPACE_ROOT_INVALID'
          record({ ...base, outcome: 'refused', code, reason: rootCheck.reason })
          return { ok: false, code, reason: rootCheck.reason }
        }
      }
      return { ok: true }
    },

    async launch(request: AttemptLaunchRequest): Promise<AttemptLaunchRecord> {
      const at = clock.now()
      const base = { at, taskId: request.admission.taskId, attemptId: request.attemptId }

      // Rule: the right to run is read first, before any read or write.
      let open: boolean
      try {
        open = admitting()
      } catch (error) {
        return record({
          ...base,
          outcome: 'deferred',
          code: 'ADMISSION_UNREADABLE',
          reason: `the admission gate could not be read: ${describe(error)}`,
        })
      }
      if (!open) {
        return record({
          ...base,
          outcome: 'deferred',
          code: 'ADMISSION_CLOSED',
          reason: 'the controller does not hold the right to admit work (hold, lost lease, or shutdown)',
        })
      }
      if (inFlight.has(request.attemptId)) {
        return record({
          ...base,
          outcome: 'reused',
          code: 'ALREADY_LAUNCHED',
          reason: 'this attempt is already launching in this process; the second call touched no port',
        })
      }
      // The mark is claimed **before the first await**, and every path that gives up
      // releases it through `abandon`: a call that resolved the identity or the task
      // while a second call passed the check above would run one attempt twice —
      // and the live platform runtime rejects a duplicate `runId` only if it is
      // asked twice with the same one, which is exactly what a second session in
      // the same worktree would be (F1 of the step's review).
      inFlight.add(request.attemptId)
      /** Record a launch that will not run, releasing the mark a concurrent call must respect. */
      function abandon(entry: AttemptLaunchRecord): AttemptLaunchRecord {
        inFlight.delete(request.attemptId)
        return record(entry)
      }

      const handle = store()
      if (handle === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'STORE_UNAVAILABLE',
          reason: 'the controller store is not open, so no attempt can be read',
        })
      }
      const runner = worker()
      if (runner === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'WORKER_UNAVAILABLE',
          reason: 'the attempt worker is not composed in this controller',
        })
      }

      let attempt: AttemptRecord | undefined
      let worktreeBaseSha: string | undefined
      try {
        handle.transaction(tx => {
          attempt = readAttempt(tx, request.attemptId)
          worktreeBaseSha = readAttemptWorktree(tx, request.attemptId)?.baseSha
        })
      } catch (error) {
        return abandon({
          ...base,
          outcome: 'failed',
          code: 'ATTEMPT_UNREADABLE',
          reason: `the attempt row could not be read: ${describe(error)}`,
        })
      }
      if (attempt === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'ATTEMPT_NOT_FOUND',
          reason: `no attempt "${request.attemptId}" exists to run`,
        })
      }
      if (ATTEMPT_TERMINAL_STATES.includes(attempt.state)) {
        return abandon({
          ...base,
          outcome: 'reused',
          code: 'ATTEMPT_TERMINAL',
          reason: `the attempt is already settled as "${attempt.state}"; no port was touched`,
        })
      }
      const plan = resolveWorkTypePlan(attempt.workType)
      const needsWorktree = requiresWorktree(plan)
      let admissionTarget: { readonly baseSha: string } | { readonly workspaceRoot: string }
      if (needsWorktree) {
        if (worktreeBaseSha === undefined) {
          return abandon({
            ...base,
            outcome: 'refused',
            code: 'NO_WORKTREE',
            reason:
              'the attempt holds no worktree row, so no base commit is pinned: §19 isolation is not '
              + 'configured for it. The row is left as the claim left it for the §49 reaper — it never '
              + 'started, and this launch does not settle work it did not run',
          })
        }
        admissionTarget = { baseSha: worktreeBaseSha }
      } else {
        if (worktreeBaseSha !== undefined) {
          return abandon({
            ...base,
            outcome: 'refused',
            code: 'CONTRACT_MISMATCH',
            reason: `attempt "${attempt.id}" has plan "${plan.execution}" and must not carry an attempt_worktree row`,
          })
        }
        const resolvedRoot = await resolveNoWorktreeRoot(attempt.workspaceId)
        if (!resolvedRoot.ok) {
          return abandon({
            ...base,
            outcome: 'refused',
            code: 'CONTRACT_MISMATCH',
            reason: resolvedRoot.reason,
          })
        }
        admissionTarget = { workspaceRoot: resolvedRoot.root }
      }

      let task: GraphTask
      try {
        task = await graph.get(attempt.taskId)
      } catch (error) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'TASK_NOT_FOUND',
          reason: `the task could not be read: ${describe(error)}`,
        })
      }
      // T09 review F1/F2 (race): the reserved metadata may have moved between the
      // precheck and the claim. The attempt the saga minted is left for the §49
      // reaper rather than run under a work plan nobody declared; no session is
      // composed and the worker is never asked.
      const raced = workTypeClaimRefusal(task)
      if (raced !== undefined) {
        return abandon({ ...base, outcome: 'refused', code: raced.code, reason: raced.message })
      }
      const identity = await identityOf(request.admission)
      const preset = presetOf(identity)
      if (preset === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'AGENT_PRESET_UNKNOWN',
          reason:
            `no declared identity names the blueprint "${request.admission.blueprintId}" (agent `
            + `"${request.admission.agentId}"), so the session preset is unknown — a session must not be `
            + 'composed under a guessed preset (MW-001, §6.1)',
        })
      }

      const meta = metaOf(request.operationId, attempt, task.revision)
      const admission: WorkerAdmission = Object.freeze({
        taskId: attempt.taskId,
        workspaceId: attempt.workspaceId,
        claimant: attempt.agentId,
        agentId: attempt.agentId,
        expectedRevision: task.revision,
        leaseMs,
        ...admissionTarget,
        scope: Object.freeze({ agentPreset: preset }),
        frozen: frozenRevisionsOf(identity),
        instructions: buildAttemptInstructions(task.title, task.description),
        // T09 (ADR028; plan 26 §B3, full T09 plan 28 §B3): the graph's own
        // per-task work type travels on the admission so the worker can compare it
        // with the plan the claim fixed on the attempt **before** any session. The
        // durable row is the authority; this value is the launch's observation.
        // Absent keeps `code` — the documented back-compatibility of every
        // pre-T09 task.
        ...(task.workType === undefined ? {} : { workType: task.workType }),
        meta,
      })

      return await execute(runner, handle, admission, attempt, meta, base)
    },

    /**
     * The continuation (`R-81`). The order differs from `launch` in exactly one
     * place, and on purpose: the attempt row is read before the gate, because a
     * continuation names an attempt rather than a decision, so the row is the only
     * thing that can say which task the record is about. The read takes no lease and
     * writes nothing; the gate is still read before the worker is resolved and
     * before any port is touched, so a closed gate still sends no work.
     */
    async resume(request: AttemptResumeRequest): Promise<AttemptLaunchRecord> {
      const at = clock.now()

      const handle = store()
      if (handle === undefined) {
        return record({
          at,
          taskId: '',
          attemptId: request.attemptId,
          outcome: 'refused',
          code: 'STORE_UNAVAILABLE',
          reason:
            `the controller store is not open, so attempt "${request.attemptId}" cannot be read and the `
            + 'continuation is not launched',
        })
      }

      let attempt: AttemptRecord | undefined
      let worktreeBaseSha: string | undefined
      try {
        handle.transaction(tx => {
          attempt = readAttempt(tx, request.attemptId)
          worktreeBaseSha = readAttemptWorktree(tx, request.attemptId)?.baseSha
        })
      } catch (error) {
        return record({
          at,
          taskId: '',
          attemptId: request.attemptId,
          outcome: 'failed',
          code: 'ATTEMPT_UNREADABLE',
          reason: `the attempt row could not be read: ${describe(error)}`,
        })
      }
      if (attempt === undefined) {
        return record({
          at,
          taskId: '',
          attemptId: request.attemptId,
          outcome: 'refused',
          code: 'ATTEMPT_NOT_FOUND',
          reason: `no attempt "${request.attemptId}" exists to run`,
        })
      }
      const base: LaunchRecordBase = { at, taskId: attempt.taskId, attemptId: request.attemptId }

      // Rule: the right to run is re-read before the worker is resolved and before
      // any port is touched. Here it comes after the row read and not before, for
      // the reason stated on this entry point.
      let open: boolean
      try {
        open = admitting()
      } catch (error) {
        return record({
          ...base,
          outcome: 'deferred',
          code: 'ADMISSION_UNREADABLE',
          reason: `the admission gate could not be read: ${describe(error)}`,
        })
      }
      if (!open) {
        return record({
          ...base,
          outcome: 'deferred',
          code: 'ADMISSION_CLOSED',
          reason: 'the controller does not hold the right to admit work (hold, lost lease, or shutdown)',
        })
      }
      if (inFlight.has(request.attemptId)) {
        return record({
          ...base,
          outcome: 'reused',
          code: 'ALREADY_LAUNCHED',
          reason: 'this attempt is already launching in this process; the second call touched no port',
        })
      }
      // The mark is claimed before the first await, exactly as `launch` claims it:
      // the row read above is synchronous, so no second call can pass the check
      // between reading the attempt and marking it.
      inFlight.add(request.attemptId)
      /** Record a resume that will not run, releasing the mark a concurrent call must respect. */
      function abandon(entry: AttemptLaunchRecord): AttemptLaunchRecord {
        inFlight.delete(request.attemptId)
        return record(entry)
      }

      const runner = worker()
      if (runner === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'WORKER_UNAVAILABLE',
          reason: 'the attempt worker is not composed in this controller',
        })
      }
      if (ATTEMPT_TERMINAL_STATES.includes(attempt.state)) {
        return abandon({
          ...base,
          outcome: 'reused',
          code: 'ATTEMPT_TERMINAL',
          reason: `the attempt is already settled as "${attempt.state}"; no port was touched`,
        })
      }
      const resumePlan = resolveWorkTypePlan(attempt.workType)
      const needsWorktree = requiresWorktree(resumePlan)
      let admissionTarget: { readonly baseSha: string } | { readonly workspaceRoot: string }
      if (needsWorktree) {
        if (worktreeBaseSha === undefined) {
          return abandon({
            ...base,
            outcome: 'refused',
            code: 'NO_WORKTREE',
            reason:
              'the attempt holds no worktree row, so no base commit is pinned: §19 isolation is not '
              + 'configured for it. The row is left as the claim left it for the §49 reaper — it never '
              + 'started, and this launch does not settle work it did not run',
          })
        }
        admissionTarget = { baseSha: worktreeBaseSha }
      } else {
        if (worktreeBaseSha !== undefined) {
          return abandon({
            ...base,
            outcome: 'refused',
            code: 'CONTRACT_MISMATCH',
            reason: `attempt "${attempt.id}" has plan "${resumePlan.execution}" and must not carry an attempt_worktree row`,
          })
        }
        const resolvedRoot = await resolveNoWorktreeRoot(attempt.workspaceId)
        if (!resolvedRoot.ok) {
          return abandon({
            ...base,
            outcome: 'refused',
            code: 'CONTRACT_MISMATCH',
            reason: resolvedRoot.reason,
          })
        }
        admissionTarget = { workspaceRoot: resolvedRoot.root }
      }

      let task: GraphTask
      try {
        task = await graph.get(attempt.taskId)
      } catch (error) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'TASK_NOT_FOUND',
          reason: `the task could not be read: ${describe(error)}`,
        })
      }
      // T09 review F1/F2 (race): the same second-line refusal as `launch`, for a
      // continuation whose task metadata moved after its admission. Full T09: the
      // worker compares the admission's observed type with the attempt's durable
      // plan, so a changed plan is refused there; this line refuses an unreadable
      // type or an unrunnable plan before the worker is even built. The registered
      // attempt is not settled here (the worker owns settlement); it stays for the
      // §49 reaper, and no session is composed.
      const raced = workTypeClaimRefusal(task)
      if (raced !== undefined) {
        return abandon({ ...base, outcome: 'refused', code: raced.code, reason: raced.message })
      }
      // The identity is resolved by the attempt's own agent and by nothing else
      // (`§2.8`): the decision that noticed the task names an identity of its own,
      // and composing the session from that blueprint would run the successor as an
      // agent the attempt never had.
      const identity = await identityByAgentId(attempt.agentId)
      if (identity === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'AGENT_IDENTITY_UNKNOWN',
          reason:
            `no declared identity has the id "${attempt.agentId}" that attempt "${attempt.id}" records, so the `
            + 'session preset of the continuation is unknown — a session must not be composed under a guessed '
            + 'preset (MW-001, §6.1), and this one is not launched',
        })
      }
      const preset = presetOf(identity)
      if (preset === undefined) {
        return abandon({
          ...base,
          outcome: 'refused',
          code: 'AGENT_PRESET_UNKNOWN',
          reason:
            `the identity "${attempt.agentId}" of attempt "${attempt.id}" declares no session preset, so the `
            + 'session it would run under is unknown — a session must not be composed under a guessed preset '
            + '(MW-001, §6.1)',
        })
      }

      // The attempt's **own** operation key, never a new one (`§2.8`): it is the key
      // the review queue registered the attempt under, so the claim saga the worker
      // runs finds the intent that names this attempt, adopts it, and can settle it.
      const meta = metaOf(attempt.operationId, attempt, task.revision)
      const admission: WorkerAdmission = Object.freeze({
        // R-81: the worker's own §9 claim adopts this attempt instead of minting a
        // second one, which is the whole reason `WorkerAdmission` carries an
        // `attemptId` at all (K2 of the design falsification: without it the saga
        // would supersede this successor as `stale` and create its own).
        attemptId: attempt.id,
        taskId: attempt.taskId,
        workspaceId: attempt.workspaceId,
        claimant: attempt.agentId,
        agentId: attempt.agentId,
        expectedRevision: task.revision,
        leaseMs,
        ...admissionTarget,
        scope: Object.freeze({ agentPreset: preset }),
        frozen: frozenRevisionsOf(identity),
        instructions: buildAttemptInstructions(task.title, task.description),
        // T09 (ADR028; plan 26 §B3, full T09 plan 28 §B3): the continuation carries
        // the task's current work type exactly like the ordinary launch, and the
        // worker compares it with the plan the attempt recorded durably before it
        // claims anything — a plan that moved is refused there, an unreadable one
        // here. Absent keeps `code`.
        ...(task.workType === undefined ? {} : { workType: task.workType }),
        meta,
      })

      return await execute(runner, handle, admission, attempt, meta, base)
    },

    async revalidateWorkType(attemptId: AttemptId): Promise<Result<AttemptWorkTypeRevalidation>> {
      const meta = defineOperationMeta({
        operationId: `attempt-work-type:${attemptId}`,
        correlationId: ATTEMPT_LAUNCH_CORRELATION_ID,
      })
      const handle = store()
      if (handle === undefined) {
        return fail(
          new MyWorkError('ADAPTER_UNAVAILABLE', `the controller store is not open, so attempt "${attemptId}" cannot be revalidated`),
          meta,
        )
      }
      let attempt: AttemptRecord | undefined
      try {
        handle.transaction(tx => { attempt = readAttempt(tx, attemptId) })
      } catch (error) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', `the attempt row could not be read: ${describe(error)}`), meta)
      }
      if (attempt === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `no attempt "${attemptId}" exists to revalidate`), meta)
      }
      const checked = await revalidateWorkTypeAgainstTask(attempt, meta)
      if (!checked.ok) return checked
      return ok(
        Object.freeze({
          attemptId: attempt.id,
          taskId: attempt.taskId,
          workType: checked.value.plan.workType,
          plan: checked.value.plan,
        }),
        meta,
      )
    },

    /**
     * Continue one waiting attempt whose answer was delivered (`T08-C`/`T08-D`).
     *
     * The order this call depends on is the delivery's: the continuation prompt was
     * admitted into the attempt's own session **and** the attempt was moved
     * `waiting-human → running` — and its wait closed — before this starts. So the
     * observer this call starts is a normal `resumeAttempt`: it adopts the same
     * session, never prompts, and the settlement path the worker already owns is
     * reachable. A wait that is still `open`, a session that differs from the
     * checkpoint, or an attempt that is not `running` is refused rather than
     * repaired: creating a session here would be the hidden create-on-resume
     * plan §T08 `:412` forbids.
     *
     * Full T09 (plan 28 §B4) adds the **defense-in-depth** work-type revalidation
     * this entry point owes: before the worker is resolved and before the checkout
     * is required, the attempt's durable plan is compared with the plan its task
     * declares now. The primary check is
     * `createWaitContinuation.resume` in `human-wait.ts`, which runs before
     * `resumeFromHuman` and therefore leaves the attempt `waiting-human`; a
     * mismatch here is the narrower race where the task metadata moved between the
     * two, and is refused with the core's typed `CAPABILITY_UNSUPPORTED` without
     * settling the attempt or moving the task.
     */
    async resumeWaiting(request: AttemptWaitResumeRequest): Promise<Result<AttemptLaunchRecord>> {
      const at = clock.now()
      const handle = store()
      const refusalMeta = defineOperationMeta({
        operationId: `attempt-wait-resume:${request.attemptId}`,
        correlationId: ATTEMPT_LAUNCH_CORRELATION_ID,
      })
      if (handle === undefined) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'the controller store is not open, so the waiting attempt cannot be continued'), refusalMeta)
      }
      let attempt: AttemptRecord | undefined
      let worktreeBaseSha: string | undefined
      let registration: { readonly path: string; readonly branch: string; readonly baseSha: string } | undefined
      try {
        handle.transaction(tx => {
          attempt = readAttempt(tx, request.attemptId)
          const row = readAttemptWorktree(tx, request.attemptId)
          worktreeBaseSha = row?.baseSha
          registration = row === undefined ? undefined : { path: row.path, branch: row.branch, baseSha: row.baseSha }
        })
      } catch (error) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', `the attempt row could not be read: ${describe(error)}`), refusalMeta)
      }
      if (attempt === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `no attempt "${request.attemptId}" exists to continue`), refusalMeta)
      }
      if (ATTEMPT_TERMINAL_STATES.includes(attempt.state)) {
        return fail(new MyWorkError('TASK_CONFLICT', `attempt "${attempt.id}" is already settled as "${attempt.state}"`, {
          details: { attemptId: attempt.id, state: attempt.state, reason: 'attempt-terminal' },
        }), refusalMeta)
      }
      if (attempt.state !== 'running') {
        return fail(new MyWorkError('TASK_CONFLICT', `attempt "${attempt.id}" is "${attempt.state}", not "running": the answer's delivery must move it before it is observed`, {
          details: { attemptId: attempt.id, state: attempt.state, reason: 'attempt-not-resumed' },
        }), refusalMeta)
      }
      // Full T09 (plan 28 §B4; defense-in-depth): revalidate the durable plan
      // **before** the worker is resolved, before the checkout is required and
      // before any port is called. The primary check is
      // `createWaitContinuation.resume` in `human-wait.ts`, which runs it before
      // `resumeFromHuman`; this second line covers the narrow race where the task's
      // metadata moves between that check and this call. The task read is moved
      // here from below the worktree check on purpose: an attempt whose plan cannot
      // be compared must be refused for that reason, not masked by `no-worktree` —
      // the mismatch is the fact that decides whether this attempt may run at all.
      const revalidated = await revalidateWorkTypeAgainstTask(attempt, refusalMeta)
      if (!revalidated.ok) return revalidated
      const task = revalidated.value.task
      const waits = deps.waits?.()
      if (waits === undefined) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'no human-wait store is composed, so the continuation has no wait to verify'), refusalMeta)
      }
      const wait = waits.waitOf(attempt.id)
      if (wait === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `attempt "${attempt.id}" has no recorded wait for decision "${request.decisionId}"`, {
          details: { attemptId: attempt.id, decisionId: request.decisionId, reason: 'wait-not-found' },
        }), refusalMeta)
      }
      if (wait.state !== 'resumed') {
        return fail(new MyWorkError('TASK_CONFLICT', `the wait of attempt "${attempt.id}" is "${wait.state}", not "resumed"`, {
          details: { attemptId: attempt.id, state: wait.state, reason: 'wait-not-resumed' },
        }), refusalMeta)
      }
      if (wait.sessionId !== request.sessionId) {
        return fail(new MyWorkError('TASK_CONFLICT', `the recorded wait of attempt "${attempt.id}" names session "${wait.sessionId}", not "${request.sessionId}"`, {
          details: { attemptId: attempt.id, expected: wait.sessionId, received: request.sessionId, reason: 'session-mismatch' },
        }), refusalMeta)
      }
      if (wait.decisionId !== request.decisionId) {
        return fail(new MyWorkError('TASK_CONFLICT', `the recorded wait of attempt "${attempt.id}" names decision "${wait.decisionId}", not "${request.decisionId}"`, {
          details: { attemptId: attempt.id, expected: wait.decisionId, received: request.decisionId, reason: 'decision-mismatch' },
        }), refusalMeta)
      }
      const runner = worker()
      if (runner === undefined) {
        return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'the attempt worker is not composed in this controller'), refusalMeta)
      }
      const waitPlan = resolveWorkTypePlan(attempt.workType)
      const needsWorktree = requiresWorktree(waitPlan)
      let workspaceRoot: string | undefined
      if (needsWorktree) {
        if (registration === undefined || worktreeBaseSha === undefined) {
          return fail(new MyWorkError('CONTRACT_MISMATCH', `attempt "${attempt.id}" holds no worktree row, so its continuation has no checkout`, {
            details: { attemptId: attempt.id, reason: 'no-worktree' },
          }), refusalMeta)
        }
      } else {
        if (registration !== undefined || worktreeBaseSha !== undefined) {
          return fail(new MyWorkError('CONTRACT_MISMATCH', `attempt "${attempt.id}" has plan "${waitPlan.execution}" and must not carry an attempt_worktree row`, {
            details: { attemptId: attempt.id, reason: 'unexpected-worktree-for-no-worktree-plan' },
          }), refusalMeta)
        }
        const resolvedRoot = await resolveNoWorktreeRoot(attempt.workspaceId)
        if (!resolvedRoot.ok) {
          return fail(new MyWorkError('CONTRACT_MISMATCH', resolvedRoot.reason, {
            details: { attemptId: attempt.id, workspaceId: attempt.workspaceId, reason: 'workspace-root-invalid' },
          }), refusalMeta)
        }
        workspaceRoot = resolvedRoot.root
      }
      const identity = await identityByAgentId(attempt.agentId)
      const preset = presetOf(identity)
      if (identity === undefined || preset === undefined) {
        return fail(new MyWorkError('CONTRACT_MISMATCH', `the identity "${attempt.agentId}" of attempt "${attempt.id}" names no session preset`, {
          details: { attemptId: attempt.id, agentId: attempt.agentId, reason: 'agent-preset-unknown' },
        }), refusalMeta)
      }
      if (inFlight.has(attempt.id)) {
        return ok(record({
          at,
          taskId: attempt.taskId,
          attemptId: attempt.id,
          outcome: 'reused',
          code: 'ALREADY_LAUNCHED',
          reason: 'this attempt is already observed in this process; the second call touched no port',
        }), refusalMeta)
      }
      const meta = metaOf(attempt.operationId, attempt, task.revision)
      const worktree = registration === undefined
        ? undefined
        : Object.freeze({
            path: registration.path,
            branch: registration.branch,
            baseSha: registration.baseSha,
            headSha: registration.baseSha,
          })
      const resumeRequest: WorkerResumeRequest = Object.freeze({
        attemptId: attempt.id,
        scope: Object.freeze({ agentPreset: preset }),
        frozen: frozenRevisionsOf(identity),
        prompt: buildAttemptPrompt(
          { taskId: attempt.taskId, attemptId: attempt.id, instructions: buildAttemptInstructions(task.title, task.description) },
          worktree,
          workspaceRoot,
        ),
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        meta,
      })
      const base: LaunchRecordBase = { at, taskId: attempt.taskId, attemptId: attempt.id }
      inFlight.add(attempt.id)
      const pending = finish(handle, attempt, meta, base, () => runner.resumeAttempt(resumeRequest))
      running.set(attempt.id, pending)
      try {
        return ok(await pending, meta)
      } finally {
        running.delete(attempt.id)
      }
    },

    /**
     * Stop one attempt's run and say what the caller still owes.
     *
     * The stop itself is the run port's (`AttemptRunPort.stop`): it owns a
     * cleanup signal distinct from the run's observation signal and answers
     * `confirmed` only for an observed end above the turn floor. This surface adds
     * the one fact the port cannot know — whether a launch of that attempt is in
     * flight **here** — and, when it is, waits for that launch's own settlement so
     * the caller can tell `settled` from `detached`. It never writes attempt state:
     * the worker settles, or the caller does.
     */
    async stop(attemptId: AttemptId): Promise<AttemptStopRecord> {
      const handle = store()
      if (handle === undefined) {
        return { outcome: 'refused', code: 'STORE_UNAVAILABLE', reason: 'the controller store is not open, so no attempt can be read' }
      }
      let attempt: AttemptRecord | undefined
      try {
        handle.transaction(tx => { attempt = readAttempt(tx, attemptId) })
      } catch (error) {
        return { outcome: 'refused', code: 'ATTEMPT_UNREADABLE', reason: `the attempt row could not be read: ${describe(error)}` }
      }
      if (attempt === undefined) {
        return { outcome: 'refused', code: 'ATTEMPT_NOT_FOUND', reason: `no attempt "${attemptId}" exists to stop` }
      }
      if (ATTEMPT_TERMINAL_STATES.includes(attempt.state)) {
        return { outcome: 'refused', code: 'ATTEMPT_TERMINAL', reason: `the attempt is already settled as "${attempt.state}"` }
      }
      const stopOwner = deps.stopOwner
      if (stopOwner === undefined) {
        return {
          outcome: 'refused',
          code: 'STOP_UNAVAILABLE',
          reason: 'this launch surface has no run port stop composed, so nothing can be asked to stop and no capacity is released',
        }
      }
      const meta = defineOperationMeta({
        operationId: `attempt-stop:${attemptId}`,
        correlationId: ATTEMPT_LAUNCH_CORRELATION_ID,
        expectedRevision: attempt.revision,
        controllerEpoch: attempt.controllerEpoch,
      })
      let answered: Result<AttemptRunStopAnswer>
      try {
        answered = await stopOwner({ runId: attemptRunId(attemptId), attemptId }, meta)
      } catch (error) {
        return { outcome: 'refused', code: 'STOP_THREW', reason: `the stop threw: ${describe(error)}` }
      }
      if (!answered.ok) {
        return { outcome: 'refused', code: answered.error.code, reason: answered.error.message }
      }
      const pending = running.get(attemptId)
      if (pending === undefined) return { outcome: 'detached', stop: answered.value }
      const settled = await pending
      const row = handle.transaction(tx => readAttempt(tx, attemptId))
      if (row !== undefined && ATTEMPT_TERMINAL_STATES.includes(row.state)) {
        return { outcome: 'settled', record: settled, stop: answered.value }
      }
      return { outcome: 'detached', stop: answered.value }
    },

    entries(): readonly AttemptLaunchRecord[] {
      return Object.freeze([...ring])
    },

    stats(): AttemptLaunchStats {
      return Object.freeze({
        ...counters,
        retained: ring.length,
        byCode: Object.freeze(Object.fromEntries(byCode)),
      })
    },
  }
}

/** One task as the graph reports it, for the pre-launch work-type decision. */
type GraphTask = Awaited<ReturnType<TaskGraphPort['get']>>

/**
 * The typed refusal a task's work-type facts earn before an attempt is claimed or
 * launched (full T09; ADR028; plan 28 §B3).
 *
 * One answer from the plan vocabulary, resolved from the task the caller already
 * read. Two cases, in order:
 *
 * - the task's reserved metadata key could not be read — the projection's
 *   {@link GraphTask.workTypeProblem} marker, or a value outside the closed six
 *   that a port answered without a marker. There is no plan to compare, so this is
 *   `CAPABILITY_UNSUPPORTED` with `details.reason: 'work-type-unreadable'` (the
 *   core's {@link workTypePlanMismatch} shape);
 * - the declared type's plan is one this deployment cannot execute
 *   ({@link workTypePlanRefusal}). No currently declared plan is refused; the
 *   guard is real for a plan a later contract appends.
 *
 * `precheck` calls it before the §9 claim, so a refused decision leaves no attempt
 * row, no worktree and no graph transition; `launch`/`resume` call it again for
 * the narrow race where the backend metadata moves between the precheck's read and
 * the claim, and refuse the run rather than execute a plan the task does not
 * declare. The worker's own admission/durable-plan cross-check stays the last line.
 * @param task - the task as the graph currently reports it.
 * @returns the typed refusal, or `undefined` when this deployment can plan the run.
 */
function workTypeClaimRefusal(task: GraphTask): MyWorkErrorShape | undefined {
  const malformed = task.workType !== undefined && !isWorkType(task.workType)
  if (task.workTypeProblem !== undefined || malformed) {
    // The projection's own marker is the authority; a malformed value a port
    // answered without one is described here so the refusal still names what was
    // unreadable instead of inventing a plan for it.
    const problem = task.workTypeProblem
      ?? `work type ${JSON.stringify(task.workType)} is not one of the six ADR028 work types`
    const unreadable = workTypePlanMismatch(undefined, undefined, undefined, problem)
    if (unreadable === undefined) return undefined
    // Keep the task's identity in the refusal (slice-B review finding F5): the
    // precheck/launch records carry only `code` + `reason`, so the message must name
    // the card an operator has to repair, and `details` (where a caller can carry
    // it) repeats it — the shape the pre-plan refusal had (`details.taskId`,
    // `details.workTypeProblem`).
    return Object.freeze({
      code: unreadable.code,
      message: `dsh-mywork: task "${task.id}" carries an unreadable work type, so no attempt is run for it: ${problem}`,
      details: Object.freeze({ ...unreadable.details, taskId: task.id, workTypeProblem: problem }),
    })
  }
  const planRefusal = workTypePlanRefusal(task.workType)
  if (planRefusal === undefined) return undefined
  // Same task-scoped detail on the plan-unrunnable path, so both refusals answer
  // "which card" the same way.
  return Object.freeze({
    code: planRefusal.code,
    message: planRefusal.message,
    details: Object.freeze({ ...planRefusal.details, taskId: task.id }),
  })
}

/** One-line description of a thrown value, for the record. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
