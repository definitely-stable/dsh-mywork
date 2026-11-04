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
 *   session preset, a task the graph cannot read. Claiming first and refusing
 *   afterwards would hold the task's only lease slot until the §49 reaper lapsed
 *   it, and would escalate work that never started (`A4` of the design
 *   falsification).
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

import {
  ATTEMPT_TERMINAL_STATES,
  type ArtifactRef,
  type AttemptId,
  type AttemptRecord,
  type AttemptRunOutcomeKind,
  type ClockPort,
  type EpochMs,
  type FrozenRevisions,
  type OperationMeta,
  type Revision,
  type SchedulerAdmission,
  type SchedulerAgent,
  type SchedulerEventType,
  type SchedulerWorkspaceState,
  type TaskGraphPort,
  type TaskId,
} from '@dsh-mywork/contracts'
import { defineOperationMeta, isWithinRoot } from '@dsh-mywork/core'
import {
  ATTEMPT_END_UNKNOWN,
  readAttempt,
  readAttemptWorktree,
  type StallEscalator,
  type Worker,
  type WorkerAdmission,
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
   * Hand one composed admission to the worker and record what became of it.
   *
   * Shared by both entry points on purpose: an ordinary launch and a continuation
   * differ in *which* attempt is named and where its identity came from — never in
   * what happens once the admission exists. The completion, the settlement, the
   * refusal of a worker, the instance binding and the §16.2 event are one shape, so
   * a continuation cannot quietly become a second kind of run with its own rules.
   *
   * The mark in `inFlight` is released here, because every path that reaches an
   * admission has taken it.
   * @param runner - the worker, already resolved.
   * @param handle - the open store, already resolved: the settlement of a refused
   *   worker is re-read through the handle this call started with, never a fresh one.
   * @param admission - the frozen admission of the attempt.
   * @param attempt - the attempt the admission names.
   * @param meta - operation identity the admission carries.
   * @param base - the identity every record of this call carries.
   * @returns the record of the run.
   */
  async function execute(
    runner: Worker,
    handle: MyWorkStore,
    admission: WorkerAdmission,
    attempt: AttemptRecord,
    meta: OperationMeta,
    base: LaunchRecordBase,
  ): Promise<AttemptLaunchRecord> {
    try {
      const ran = await runner.runAttempt(admission)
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

      try {
        await graph.get(admission.taskId)
      } catch (error) {
        const code = 'TASK_NOT_FOUND'
        const reason = `the task could not be read, so no attempt is claimed for it: ${describe(error)}`
        record({ ...base, outcome: 'refused', code, reason })
        return { ok: false, code, reason }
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

      let task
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
        baseSha: worktreeBaseSha,
        scope: Object.freeze({ agentPreset: preset }),
        frozen: frozenRevisionsOf(identity),
        instructions: buildAttemptInstructions(task.title, task.description),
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

      let task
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
        baseSha: worktreeBaseSha,
        scope: Object.freeze({ agentPreset: preset }),
        frozen: frozenRevisionsOf(identity),
        instructions: buildAttemptInstructions(task.title, task.description),
        meta,
      })

      return await execute(runner, handle, admission, attempt, meta, base)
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

/** One-line description of a thrown value, for the record. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
