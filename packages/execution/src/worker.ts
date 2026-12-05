/**
 * The worker orchestrator: admission → claim → worktree → frozen context →
 * session → settle (architecture §9, §17, §19, §21.7, §22, §35, §36, §39;
 * MW-022, E-08…E-12).
 *
 * §22 puts a session under an attempt and §9 makes the claim a saga, so the order
 * of the hops is part of the design rather than an implementation detail: the
 * attempt is claimed — and its revisions frozen — **before** anything is
 * materialized, the worktree is prepared before a session is started, and the
 * attempt is settled exactly once however the run ended. {@link createWorker}
 * expresses that order over injected ports, so the whole path is exercisable on
 * fakes with no model call, no git, and no DSH row.
 *
 * Three rules shape the code here.
 *
 * - **The worker owns no authority over the task.** It never moves the task
 *   graph: a finished run is a report plus a settled attempt, and the layer that
 *   owns the graph — the integrator (`E-28`) — decides what an attempt means.
 *   That is why this module never names the graph's terminal state: the string
 *   `done` appears nowhere as a target, and `tests/worker-no-done.test.mjs` pins
 *   the boundary.
 * - **Every exit settles.** A refusal from a port is not a reason to leave an
 *   attempt live: the report artifact is written first, then the attempt reaches
 *   a terminal state, and only then is the caller told what went wrong. §17's
 *   settlement is also where a late result is rejected, so the worker asks the
 *   saga even when the attempt already looks settled — the owner of the fence
 *   decides, not this layer. The one exception is a run whose end nobody
 *   observed ({@link ATTEMPT_END_UNKNOWN}): the session may still hold work, so
 *   settling it as failed would release a slot a live turn still uses. Such an
 *   attempt is left live, writes no report, and the caller escalates it.
 * - **A repeat answers, it does not re-run.** `runId` is derived from the attempt
 *   ({@link attemptRunId}), and an attempt that already settled is reported from
 *   its record plus a read-only observation of the run's session identity: no
 *   worktree, no snapshot, and no second session are ever started (§22, §36).
 * @module
 */

import type {
  AgentRunScope,
  Artifact,
  ArtifactRef,
  AttemptGatePort,
  AttemptId,
  AttemptRecord,
  AttemptRunAnswer,
  AttemptRunOutcome,
  AttemptRunOutcomeKind,
  AttemptRunStateUnknown,
  AttemptRunPort,
  AttemptRunYielded,
  AttemptState,
  AttemptWaitCheckpoint,
  ClockPort,
  ContextSnapshot,
  EpochMs,
  FrozenRevisions,
  HumanDecision,
  MyWorkErrorCode,
  MyWorkErrorShape,
  OperationId,
  OperationMeta,
  Result,
  Revision,
  SessionId,
  TaskId,
  WorktreePort,
  WorktreeRef,
  WorktreeRegistration,
  WorkspaceId,
  WorkType,
} from '@dsh-mywork/contracts'
import {
  ATTEMPT_RUN_STATE_UNKNOWN,
  ATTEMPT_WAIT_LEASE_MS,
  ATTEMPT_WAIT_SCHEMA,
  attemptRunId,
  GIT_SHA_LENGTH,
  isAttemptRunStateUnknown,
  isAttemptRunYielded,
  isWorkType,
  MYWORK_ERROR_CODES,
  resolveWorkTypePlan,
  resolveWorktreeRefusal,
} from '@dsh-mywork/contracts'
import {
  attemptYieldRefusal,
  fail,
  MyWorkError,
  ok,
  requiresWorktree,
  workTypePlanMismatch,
  workTypePlanRefusal,
} from '@dsh-mywork/core'
import type { ArtifactStore } from '@dsh-mywork/evidence'
import type { MyWorkStore } from '@dsh-mywork/storage'

import {
  composeAttemptPrompt,
  renderContextSnapshot,
  textDigest,
  type ContextPayloadRecord,
  type RenderedContext,
} from './context-payload.ts'
import { ExecutionError } from './errors.ts'
import { evidenceIdentifier, sha256Hex } from '@dsh-mywork/evidence'
import { assertGatesSatisfied, REVIEW_ADMISSION_REFUSAL, type GateAdmission } from './gates-admission.ts'
import type { ClaimSaga } from './service.ts'
import { readAttempt, requireCounter, requireObject, requireText } from './store.ts'
import type { AttemptWaitStore, AttemptWaitWriteOutcome } from './wait-store.ts'
import { readAttemptWorktree, settleAttemptWorktree } from './worktree-store.ts'
import { ATTEMPT_WORKTREE_TABLE } from './worktree-schema.ts'

/** Identifier prefix of the context snapshot one attempt owns. */
export const CONTEXT_SNAPSHOT_ARTIFACT_PREFIX = 'context-snapshot-'

/** Identifier prefix of the report one attempt owns; derived, never minted. */
export const WORKER_REPORT_ARTIFACT_PREFIX = 'worker-report-'

/** Identifier prefix of the gate verdicts one attempt owns; derived per gate. */
export const GATE_RESULT_ARTIFACT_PREFIX = 'gate-result-'

/** Schema identifier carried by every worker report. */
export const WORKER_REPORT_SCHEMA = 'mywork.worker-report/v1'

/** Media type of the JSON evidence this layer writes. */
const JSON_CONTENT_TYPE = 'application/json'

/** The shape of a git object name, as the contracts state its length (`R-73`). */
const HEAD_SHA_PATTERN = new RegExp(`^[0-9a-f]{${GIT_SHA_LENGTH}}$`)

/**
 * `details.reason` of the refusal a worker answers when the run's end is unknown.
 *
 * The attempt was not settled: no report, no head, no gate verdicts. The value
 * is the needs-attention reason the caller escalates the task with.
 */
export const ATTEMPT_END_UNKNOWN = 'attempt-end-unknown'

/** The attempt state one run outcome settles into (§18.2). */
const TERMINAL_STATE_FOR: Readonly<Record<AttemptRunOutcomeKind, 'completed' | 'failed' | 'cancelled'>> =
  Object.freeze({
    completed: 'completed',
    failed: 'failed',
    cancelled: 'cancelled',
  })

/**
 * Identity of the context snapshot artifact of one attempt.
 * @param attemptId - attempt the snapshot was frozen for.
 */
export function contextSnapshotArtifactId(attemptId: AttemptId): string {
  return evidenceIdentifier(`${CONTEXT_SNAPSHOT_ARTIFACT_PREFIX}${attemptId}`)
}

/**
 * Identity of the report artifact of one attempt.
 * @param attemptId - attempt the report describes.
 */
export function workerReportArtifactId(attemptId: AttemptId): string {
  return evidenceIdentifier(`${WORKER_REPORT_ARTIFACT_PREFIX}${attemptId}`)
}

/**
 * Identity of the verdict artifact of one gate of one attempt.
 *
 * Derived rather than minted, for the same reason the snapshot's is: a second
 * verdict of the same gate for the same attempt is the same record re-stated, and
 * an identity that changed per call would turn that into a second revision of one
 * attempt's verification. The gate id is the policy's own identifier, so two
 * gates of one policy cannot collide.
 * @param attemptId - attempt the verdict belongs to.
 * @param gateId - identifier of the gate inside its policy.
 */
export function gateResultArtifactId(attemptId: AttemptId, gateId: string): string {
  return evidenceIdentifier(`${GATE_RESULT_ARTIFACT_PREFIX}${attemptId}-${gateId}`)
}

/** What one attempt asks the context fabric to freeze (§21.7, §35). */
export interface AttemptContextRequest {
  /** Attempt the snapshot belongs to; it is the snapshot's identity too. */
  readonly attemptId: AttemptId
  /** Task the attempt works on. */
  readonly taskId: TaskId
  /** Workspace the attempt runs in. */
  readonly workspaceId: WorkspaceId
  /** Directory the attempt works in; the fabric reads its context from there. */
  readonly worktreePath: string
  /** Revisions frozen when the attempt was admitted (§35). */
  readonly frozen: FrozenRevisions
}

/**
 * The context seam of the worker: one frozen snapshot per attempt.
 *
 * The port is deliberately narrower than the context fabric: the worker asks for
 * a snapshot of one attempt and nowhere else. The fabric's discovery, ranking,
 * and budget decisions happen behind it, and §21.1 holds because a snapshot is
 * the only thing that can reach a prompt.
 *
 * Determinism is a property of the port, not a nicety: the snapshot is stored
 * under an identity derived from the attempt, so a second materialization of the
 * same attempt that answers differently would be an artifact conflict rather
 * than a silently new revision — which is exactly the alarm §35 wants.
 */
export interface AttemptContextPort {
  /**
   * Materialize the frozen context of one attempt.
   * @param request - attempt, workspace, worktree, and the revisions to freeze.
   * @param meta - operation identity carried by the result.
   * @param options - caller-owned cancellation.
   */
  materialize(
    request: AttemptContextRequest,
    meta: OperationMeta,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Result<ContextSnapshot>>
}

/**
 * One unit of admitted work (§9 "scheduler → claim").
 *
 * The values are the scheduler's decision, not the worker's: which task, which
 * agent, how long the lease lasts, which base commit, which scope, and which
 * revisions were frozen. The worker adds nothing to that list, because inventing
 * any of it here would put a second authority next to the scheduler.
 */
export interface WorkerAdmission {
  /** Task to work on. */
  readonly taskId: TaskId
  /** Workspace the task belongs to. */
  readonly workspaceId: WorkspaceId
  /** Identity claiming the task in the graph (§9). */
  readonly claimant: string
  /** Agent the attempt is created for (§17). */
  readonly agentId: string
  /**
   * Attempt this run executes, when it is already registered by a durable row
   * (R-81: the continuation of a rejected review, whose attempt the review queue
   * recorded before any worker was asked to run it).
   *
   * Absent on the ordinary path — then §9's claim saga mints the attempt itself.
   * When it is present the identity is forwarded to the saga, which continues
   * that attempt instead of superseding it, so the durable `operationId` the
   * queue wrote on the attempt keeps naming the saga that settles it.
   */
  readonly attemptId?: AttemptId
  /** Task revision the caller observed when it decided to admit. */
  readonly expectedRevision: Revision
  /** Lease window asked for, in milliseconds. */
  readonly leaseMs: number
  /** Exact base commit the attempt's worktree is cut from (§19); required for `isolated-session`. */
  readonly baseSha?: string
  /** Declared workspace directory when running without a worktree (`no-worktree`). */
  readonly workspaceRoot?: string
  /** Scope the session is composed under: preset, route, permission policy. */
  readonly scope: AgentRunScope
  /** Revisions frozen when the attempt was admitted (§35). */
  readonly frozen: FrozenRevisions
  /** Task text handed to the agent; the worker adds the identity lines. */
  readonly instructions: string
  /**
   * Work type of the task the admission is about (ADR028, full T09; plan 28 §B3).
   *
   * The scheduler's decision carries the graph's own per-task type here so the
   * worker can validate the *plan* before the claim and before any worktree
   * exists. Absent means `code`, the pre-T09 behaviour: every accepted slice
   * admitted work without this field, so a composition that does not write it
   * keeps running the code path unchanged.
   *
   * The admission's value is an **observation**, not the authority: the plan this
   * build executes is fixed on the attempt row by the claim (`attempt.work_type`,
   * plan 28 §B2) and the worker cross-checks the two after the claim and before any
   * session — a disagreement is a typed `CAPABILITY_UNSUPPORTED` refusal, never a
   * silent run under a plan the task no longer declares. Every declared plan is
   * runnable in this deployment (`isolated-session`); a plan a later contract
   * appends is refused by {@link workTypePlanRefusal} until this deployment
   * declares it.
   */
  readonly workType?: WorkType
  /** Operation identity of the whole admission (§9). */
  readonly meta: OperationMeta
}

/**
 * What a process rebuilt after a crash hands the worker to adopt one attempt.
 *
 * `scope`, `frozen`, and `prompt` are re-asserted rather than assumed: a resumed
 * attempt that silently lost its preset, permission policy, or frozen revisions
 * would be a different attempt, and §39 makes restart a first-class path rather
 * than a special case of `run`.
 */
export interface WorkerResumeRequest {
  /** Attempt the process adopts; its session identity is durable. */
  readonly attemptId: AttemptId
  /** Scope to re-assert on the adopted session. */
  readonly scope: AgentRunScope
  /** Revisions the attempt was admitted with; used when its session never started. */
  readonly frozen: FrozenRevisions
  /** Prompt returned by `buildAttemptPrompt`, without the frozen context. */
  readonly prompt: string
  /** Declared workspace directory when adopting a `no-worktree` attempt whose session never started. */
  readonly workspaceRoot?: string
  /** Operation identity of the recovery. */
  readonly meta: OperationMeta
}

/** Caller-owned controls of one worker call. */
export interface WorkerRunOptions {
  /** Cancellation owned by the caller; an aborted signal ends the run as `cancelled`. */
  readonly signal?: AbortSignal
}

/** Discriminant of a settled report. */
export const ATTEMPT_SETTLED_REPORT = 'settled'

/** Discriminant of a wait report (T08-C). */
export const ATTEMPT_WAIT_REPORT = 'waiting'

/** What one settled attempt run produced, as the caller reads it. */
export interface AttemptSettledReport {
  /** Discriminant: the attempt settled; a wait report is the other kind. */
  readonly report: typeof ATTEMPT_SETTLED_REPORT
  /** Operation the attempt belongs to. */
  readonly operationId: OperationId
  /** Task the attempt worked on. */
  readonly taskId: TaskId
  /** Attempt that ran. */
  readonly attemptId: AttemptId
  /** Run identifier the session was opened under; derived from the attempt. */
  readonly runId: string
  /** How the run ended. */
  readonly outcome: AttemptRunOutcomeKind
  /** Terminal attempt state recorded by the settlement. */
  readonly attemptState: AttemptState
  /** Real session identity the run executed in, when the runtime reported one. */
  readonly sessionId?: SessionId
  /** Revisions the attempt was frozen with (§35). */
  readonly frozen: FrozenRevisions
  /** Worktree the attempt ran in; absent when nothing was prepared. */
  readonly worktree?: WorktreeRef
  /** Evidence the attempt produced, in the order it was written. */
  readonly artifactRefs: readonly ArtifactRef[]
  /** Why a `failed` or `cancelled` run ended that way. */
  readonly reason?: string
  /** Why the report artifact could not be written, when it could not. */
  readonly evidenceFailure?: string
  /** True when the attempt had already settled and no port was touched. */
  readonly reused: boolean
}

/**
 * A run that yielded to a person (T08-C, plan 24 §7.4).
 *
 * Nothing settled and nothing escalated: the attempt keeps its task and its
 * lease and is `waiting-human`, the durable wait is written, and the person's
 * answer continues the same attempt. A caller that reads only `outcome` must
 * therefore narrow on {@link isAttemptWaitReport} first — there is no outcome
 * here, and reporting one would settle an attempt that is still owned.
 */
export interface AttemptWaitReport {
  /** Discriminant: this report is a wait, not a settlement. */
  readonly report: typeof ATTEMPT_WAIT_REPORT
  /** Operation the attempt belongs to. */
  readonly operationId: OperationId
  /** Task the attempt worked on. */
  readonly taskId: TaskId
  /** Attempt that yielded. */
  readonly attemptId: AttemptId
  /** Run identifier the session was opened under. */
  readonly runId: string
  /** The pending decision the run asked; the answer continues this attempt. */
  readonly decisionId: string
  /** The decision's own deadline; the wait's real bound. */
  readonly decisionDeadlineAt: EpochMs
  /** The attempt state this report leaves behind; never terminal. */
  readonly attemptState: 'waiting-human'
  /** Real session identity the run executed in; the answer continues it. */
  readonly sessionId: SessionId
  /** Revisions the attempt was frozen with (§35). */
  readonly frozen: FrozenRevisions
  /** Evidence the attempt produced, in the order it was written. */
  readonly artifactRefs: readonly ArtifactRef[]
  /** A yield never reports a reuse: a settled attempt cannot yield. */
  readonly reused: false
}

/** What one worker call answers: a settlement or a wait. */
export type AttemptRunReport = AttemptSettledReport | AttemptWaitReport

/**
 * Whether a worker answer is a wait rather than a settlement.
 * @param value - the report to test.
 */
export function isAttemptWaitReport(value: AttemptRunReport): value is AttemptWaitReport {
  return (value as { readonly report?: unknown }).report === ATTEMPT_WAIT_REPORT
}

/** Everything the worker drives; every one of them is injected. */
export interface WorkerDeps {
  /** Store the attempt records are read through. */
  readonly store: MyWorkStore
  /**
   * The claim saga. Reused rather than duplicated: the saga already owns §9's
   * idempotency and §17's authority checks, and a second implementation of
   * "claim exactly once" is where a double attempt would come from.
   */
  readonly saga: ClaimSaga
  /** Worktree isolation port (§19); required for `isolated-session`, optional for pure `no-worktree` compositions. */
  readonly worktrees?: WorktreePort
  /** Context fabric port: the attempt's frozen snapshot (§21.7). */
  readonly context: AttemptContextPort
  /** Attempt run port: the session of one attempt (§22, §36). */
  readonly runtime: AttemptRunPort
  /**
   * Gate port: the verdicts the attempt must show before it may be reviewed
   * (§19, E-17).
   *
   * Optional, and its absence is **not** a pass: without `gate-result` records the
   * review queue refuses admission with `REVIEW_GATES_MISSING`
   * (`gates-admission.ts`), so a deployment that injects no runner reads as
   * "verification was not run" rather than as a green light. It is a port rather
   * than an import because `packages/execution` may not spawn a process — its
   * built bundle imports `node:crypto` and nothing else — so the runner lives in
   * its own package and is injected here.
   */
  readonly gates?: AttemptGatePort
  /**
   * Reader of the head the attempt's checkout stands on when the gates are asked
   * (`R-73`, §19).
   *
   * Optional and **structural**: no package is imported for it, so the bundle's
   * imports are unchanged, and a deployment that mounts none keeps the pin it had
   * before this seam existed — `registration.headSha ?? registration.baseSha`, as
   * {@link worktreeRefOf} derives it. When it *is* mounted, the head it answers
   * with becomes the pin of the gate run **and** the head the attempt settles with:
   * one reading serves both, so a verdict and the durable head cannot drift apart.
   *
   * It is mounted as the composition mounts `gateHeadReader` on the gate port —
   * with the same git read — and it is read after the session answered and before
   * `gates.run`, which is the only moment at which "the head the work ended on" is
   * knowable. `packages/worktree-adapter` cannot supply it: `resolve` answers from
   * its own registry and knows no head.
   */
  readonly readHead?: (cwd: string) => Promise<string>
  /** Artifact store the attempt's evidence is written to (§32). */
  readonly evidence: ArtifactStore
  /**
   * Durable human waits (T08-C, plan 24 §7.4), resolved per yield like every
   * store-bound seam: the store exists only while this controller leads, so a
   * captured instance would be a handle to a database a later leadership already
   * closed. Optional: a composition whose run port never recognises a yield keeps
   * the pre-wait behaviour exactly, and a yield this worker cannot persist is
   * refused rather than settled.
   */
  readonly waits?: () => AttemptWaitStore | undefined
  /**
   * Read one human decision by identity, so a yield persists the question's own
   * deadline instead of inventing a bound (T08-C). Composed from the controller's
   * decision store.
   */
  readonly readDecision?: (decisionId: string) => HumanDecision | undefined
  /** Time source; a fake clock keeps the worker deterministic in tests. */
  readonly clock: ClockPort
}

/**
 * The worker's surface: run one admitted attempt, or adopt one that a restart
 * left behind.
 */
export interface Worker {
  /**
   * Run one admitted attempt end to end.
   * @param admission - the scheduler's decision for one attempt.
   * @param options - caller-owned cancellation.
   * @returns the report of the settled attempt, or the typed refusal that stopped it.
   */
  runAttempt(
    admission: WorkerAdmission,
    options?: WorkerRunOptions,
  ): Promise<Result<AttemptRunReport>>
  /**
   * Adopt an attempt whose process is gone and drive it to a terminal state.
   * @param request - attempt, scope, frozen revisions, prompt, and operation identity.
   * @param options - caller-owned cancellation.
   */
  resumeAttempt(
    request: WorkerResumeRequest,
    options?: WorkerRunOptions,
  ): Promise<Result<AttemptRunReport>>
}

/** One-line description of a thrown value, for the report. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/**
 * The refusal a thrown value carries, as the typed shape a caller branches on.
 *
 * The check reads `code` structurally instead of using `instanceof`: every
 * package here bundles its dependencies, so a port that throws carries its own
 * copy of the error class. A thrown value that names no MyWork code is reported
 * as a conflict with the thrown text in `details`, because a port that throws
 * instead of answering has broken its contract and the caller must still get a
 * code rather than an exception.
 * @param error - value thrown by a port or a store.
 * @param meta - operation identity of the call that threw.
 * @param what - the call, named for the report.
 */
function refusalOf(error: unknown, meta: OperationMeta, what: string): MyWorkErrorShape {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as {
      readonly code?: unknown
      readonly message?: unknown
      readonly details?: unknown
    }
    if (typeof candidate.code === 'string' && (MYWORK_ERROR_CODES as readonly string[]).includes(candidate.code)) {
      return {
        code: candidate.code as MyWorkErrorCode,
        message:
          typeof candidate.message === 'string' ? candidate.message : `dsh-mywork: ${what} refused without a message`,
        details:
          typeof candidate.details === 'object' && candidate.details !== null
            ? (candidate.details as Readonly<Record<string, unknown>>)
            : Object.freeze({ reason: what, operationId: meta.operationId }),
      }
    }
  }
  return {
    code: 'TASK_CONFLICT',
    message: `dsh-mywork: ${what} failed without a typed refusal: ${describe(error)}`,
    details: Object.freeze({ reason: what, operationId: meta.operationId, thrown: describe(error) }),
  }
}

/** Call a port, turning a throw into the typed refusal a caller can branch on. */
async function call<T>(
  what: string,
  meta: OperationMeta,
  body: () => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    return await body()
  } catch (error) {
    return fail(refusalOf(error, meta, what), meta)
  }
}

/** The attempt state a settled attempt's record answers with, for a repeated call. */
function outcomeOfState(state: AttemptState): AttemptRunOutcomeKind | undefined {
  if (state === 'completed') return 'completed'
  if (state === 'cancelled' || state === 'revoked' || state === 'stale') return 'cancelled'
  if (state === 'failed' || state === 'timed-out') return 'failed'
  // A live state never reaches the reuse path: it is only asked about an
  // attempt whose `settledAt` is already written.
  return undefined
}

/**
 * The worktree as the `worker-report` body states it, with the head that was read
 * (`R-80`).
 *
 * The `worktree` reference is **derived**: {@link worktreeRefOf} answers `headSha`
 * as `registration.headSha ?? registration.baseSha`, so inside it a deployment
 * that mounted no head reader and one that read a head that happens to be the base
 * are the same document. `R-80` needs them apart: the reconciliation pass may
 * write a head into `attempt_worktree` only when a witness says one was *read*,
 * and this body is where that witness lives.
 *
 * `headShaRead` is therefore its own field, present exactly when `readHead`
 * answered, and it carries the same SHA that the settlement hands
 * `settleAttemptWorktree` — one reading, two statements that cannot drift. It is
 * added to the **report body only**: the report a caller receives keeps the
 * `WorktreeRef` shape (`AttemptRunReport.worktree`), because the pin and the
 * reading are one value there and naming the seam twice would invite them to
 * disagree.
 * @param worktree - the attempt's worktree, as the pin states it.
 * @param headSha - the head the reader answered; absent when none was read.
 */
function reportWorktree(
  worktree: WorktreeRef,
  headSha: string | undefined,
): WorktreeRef & { readonly headShaRead?: string } {
  if (headSha === undefined) return worktree
  return Object.freeze({ ...worktree, headShaRead: headSha })
}

/** The worktree as the run request states it. */
function worktreeRefOf(registration: WorktreeRegistration): WorktreeRef {
  return Object.freeze({
    path: registration.path,
    branch: registration.branch,
    baseSha: registration.baseSha,
    // Until the attempt settles, the head of its worktree *is* its base: there
    // is no other commit it can be on, and an absent head must not travel as a
    // guess about work that has not happened yet.
    headSha: registration.headSha ?? registration.baseSha,
  })
}

/** The cancellation one port call carries; absent when the caller stated none. */
function callOptions(options: WorkerRunOptions): { readonly signal: AbortSignal } | undefined {
  return options.signal === undefined ? undefined : { signal: options.signal }
}

/**
 * The prompt one attempt is admitted with.
 *
 * The prompt is built from the admission alone — task identity, attempt
 * identity, and the worktree the attempt owns — and never from the workspace's
 * shared checkout: §19 keeps the shared checkout out of an attempt's world, so
 * nothing this layer could read from it belongs in a prompt. The session itself
 * receives this text followed by the attempt's frozen context
 * (`composeAttemptPrompt`, `context-payload.ts`).
 * @param admission - task identity and the task text handed in.
 * @param worktree - the attempt's worktree.
 */
export function buildAttemptPrompt(
  admission: { readonly taskId: TaskId; readonly attemptId: AttemptId; readonly instructions: string },
  worktree?: Pick<WorktreeRef, 'path' | 'branch' | 'baseSha'>,
  workspaceRoot?: string,
): string {
  const lines = [
    admission.instructions.trim(),
    '',
    `task: ${admission.taskId}`,
    `attempt: ${admission.attemptId}`,
  ]
  if (worktree !== undefined) {
    lines.push(`worktree: ${worktree.path}`, `branch: ${worktree.branch}`, `base: ${worktree.baseSha}`)
  } else if (workspaceRoot !== undefined && workspaceRoot.trim() !== '') {
    lines.push(`workspace: ${workspaceRoot}`)
  }
  return lines.join('\n')
}

/** Reject a malformed admission before the saga is touched. */
function requireAdmission(admission: WorkerAdmission): void {
  const input = requireObject(admission, 'a worker admission')
  requireText(input['taskId'], 'taskId')
  requireText(input['workspaceId'], 'workspaceId')
  requireText(input['claimant'], 'claimant')
  requireText(input['agentId'], 'agentId')
  requireCounter(input['expectedRevision'], 'expectedRevision')
  requireCounter(input['leaseMs'], 'leaseMs')
  requireText(input['instructions'], 'instructions')
  // T09: a present work type must be one of the closed six. Absent is `code`, so
  // no accepted admission changes meaning; a value the contract does not carry is
  // a malformed admission, not a type the worker may guess at.
  if (input['workType'] !== undefined && !isWorkType(input['workType'])) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: worker admission workType ${JSON.stringify(input['workType'])} is not one of the six work types (ADR028)`,
    )
  }
  const plan = resolveWorkTypePlan(input['workType'])
  if (requiresWorktree(plan)) {
    requireText(input['baseSha'], 'baseSha')
    if (typeof input['baseSha'] !== 'string' || !new RegExp(`^[0-9a-f]{${GIT_SHA_LENGTH}}$`).test(input['baseSha'])) {
      throw new ExecutionError('invalid-input', `dsh-mywork: baseSha must be ${GIT_SHA_LENGTH} lowercase hex characters`)
    }
  } else {
    requireText(input['workspaceRoot'], 'workspaceRoot')
    if (input['baseSha'] !== undefined) {
      throw new ExecutionError(
        'invalid-input',
        `dsh-mywork: worker admission for "${plan.execution}" work must not supply baseSha`,
      )
    }
  }
  const scope = requireObject(input['scope'], 'the run scope')
  requireText(scope['agentPreset'], 'scope.agentPreset')
  requireObject(input['frozen'], 'the frozen revisions')
  requireMeta(input['meta'])
}

/** Reject a malformed resume request before the store is read. */
function requireResume(request: WorkerResumeRequest): void {
  const input = requireObject(request, 'a resume request')
  requireText(input['attemptId'], 'attemptId')
  requireText(input['prompt'], 'prompt')
  const scope = requireObject(input['scope'], 'the run scope')
  requireText(scope['agentPreset'], 'scope.agentPreset')
  requireObject(input['frozen'], 'the frozen revisions')
  requireMeta(input['meta'])
}

/**
 * Reject an operation identity a settlement cannot work with.
 *
 * The controller epoch is required rather than defaulted: §17's ownership check
 * needs it to tell "your controller lost leadership" from "your attempt was
 * superseded", and a settlement issued without one cannot be authorised at all.
 * @param value - the identity as the caller supplied it.
 */
function requireMeta(value: unknown): void {
  const meta = requireObject(value, 'the operation identity')
  requireText(meta['operationId'], 'meta.operationId')
  requireText(meta['correlationId'], 'meta.correlationId')
  requireCounter(meta['controllerEpoch'], 'meta.controllerEpoch')
}

/** Everything one settlement needs, gathered as the flow reaches its exit. */
interface SettlementInput {
  readonly attemptId: AttemptId
  readonly meta: OperationMeta
  readonly runId: string
  readonly frozen: FrozenRevisions
  readonly artifactRefs: readonly ArtifactRef[]
  readonly outcome: AttemptRunOutcomeKind
  readonly reused: boolean
  readonly worktree?: WorktreeRef
  /**
   * Head the attempt's work stands on, as {@link readHead} answered it (`R-73`).
   *
   * Absent when no reader is mounted or none answered: a head nobody read is not a
   * head to write down, and the binding of such an attempt is left as the claim
   * left it.
   */
  readonly headSha?: string
  readonly sessionId?: SessionId
  readonly reason?: string
  /**
   * The context this run read and, when it prompted a session, the prompt it
   * handed it (§21.7: what the model was shown is on record). Absent when the run
   * stopped before a snapshot was read.
   */
  readonly contextPayload?: ContextPayloadRecord
}

/** The attempt's frozen context: the stored artifact and the snapshot its bytes hold. */
interface FrozenContext {
  /** Reference of the stored `context-snapshot` artifact. */
  readonly ref: ArtifactRef
  /** The snapshot, parsed from the stored bytes — never from a provider's answer. */
  readonly snapshot: ContextSnapshot
}

/**
 * The record of one rendering.
 * @param frozen - the stored snapshot the rendering was made from.
 * @param context - the rendering.
 * @param prompt - the whole text handed to a session, when one was handed.
 */
function payloadRecord(frozen: FrozenContext, context: RenderedContext, prompt?: string): ContextPayloadRecord {
  const handed = prompt === undefined ? undefined : textDigest(prompt)
  return Object.freeze({
    snapshot: frozen.ref,
    contextSha256: context.sha256,
    contextBytes: context.bytes,
    ...(handed === undefined ? {} : { promptSha256: handed.sha256, promptBytes: handed.bytes }),
  })
}

/**
 * The refusal of a stored snapshot that cannot be used.
 * @param attemptId - attempt whose snapshot was read.
 * @param reason - `context-snapshot-missing`, `-tampered`, `-unreadable`, or `-mismatch`.
 * @param detail - what was wrong, for the message.
 * @param extra - additional details.
 */
function snapshotRefusal(
  attemptId: AttemptId,
  reason: string,
  detail: string,
  extra: Readonly<Record<string, unknown>> = {},
): MyWorkError {
  return new MyWorkError(
    'CONTRACT_MISMATCH',
    `dsh-mywork: the frozen context of attempt "${attemptId}" cannot be used (${detail}); `
      + 'the attempt is not run against any other context',
    { details: { attemptId, artifactId: contextSnapshotArtifactId(attemptId), reason, ...extra } },
  )
}

/**
 * The first identity field a snapshot or its artifact names differently from the
 * attempt, or `undefined` when every one it names is the attempt's.
 * @param attempt - the attempt the context must belong to.
 * @param named - attempt, workspace, and task the evidence names; an absent task is not compared.
 */
function foreignIdentity(
  attempt: AttemptRecord,
  named: { readonly attemptId?: unknown; readonly workspaceId?: unknown; readonly taskId?: unknown },
): { readonly field: string; readonly expected: string; readonly found: unknown } | undefined {
  if (named.attemptId !== attempt.id) return { field: 'attemptId', expected: attempt.id, found: named.attemptId }
  if (named.workspaceId !== attempt.workspaceId) {
    return { field: 'workspaceId', expected: attempt.workspaceId, found: named.workspaceId }
  }
  if (named.taskId !== undefined && named.taskId !== attempt.taskId) {
    return { field: 'taskId', expected: attempt.taskId, found: named.taskId }
  }
  return undefined
}

/**
 * Parse the bytes of a snapshot into the snapshot they hold.
 *
 * Called on the bytes a first run is about to store as well as on the bytes a
 * resume read back, so a fabric that answers with another attempt's, workspace's
 * or task's snapshot is refused before anything is written under this attempt's
 * identity, and a stored one is refused before anything is shown.
 * @param attempt - attempt the snapshot must belong to.
 * @param bytes - the bytes of the snapshot.
 * @throws {MyWorkError} `CONTRACT_MISMATCH` when the bytes are not this attempt's snapshot.
 */
function parseStoredSnapshot(attempt: AttemptRecord, bytes: Uint8Array): ContextSnapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch (error) {
    throw snapshotRefusal(attempt.id, 'context-snapshot-unreadable', `its bytes are not JSON: ${describe(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { items?: unknown }).items)) {
    throw snapshotRefusal(attempt.id, 'context-snapshot-unreadable', 'its bytes hold no snapshot items')
  }
  const snapshot = parsed as ContextSnapshot
  // The snapshot's task is required by the contract, so it is compared even when absent.
  const foreign = foreignIdentity(attempt, { ...snapshot, taskId: snapshot.taskId ?? null })
  if (foreign !== undefined) {
    throw snapshotRefusal(
      attempt.id,
      'context-snapshot-mismatch',
      `it was frozen for ${foreign.field} "${String(foreign.found)}", not "${foreign.expected}"`,
      { field: foreign.field, expected: foreign.expected, found: foreign.found },
    )
  }
  return snapshot
}

/**
 * Check that a stored artifact is this attempt's context snapshot by its own
 * description, before its bytes are read.
 * @param attempt - attempt the artifact must belong to.
 * @param artifact - the artifact the store answered.
 * @throws {MyWorkError} `CONTRACT_MISMATCH` (`context-snapshot-mismatch`) otherwise.
 */
function assertSnapshotArtifact(attempt: AttemptRecord, artifact: Artifact): void {
  const { metadata } = artifact
  if (metadata.kind !== 'context-snapshot') {
    throw snapshotRefusal(attempt.id, 'context-snapshot-mismatch', `it is stored as a "${metadata.kind}" artifact`, {
      field: 'kind',
      expected: 'context-snapshot',
      found: metadata.kind,
    })
  }
  const foreign = foreignIdentity(attempt, metadata)
  if (foreign !== undefined) {
    throw snapshotRefusal(
      attempt.id,
      'context-snapshot-mismatch',
      `its artifact is described for ${foreign.field} "${String(foreign.found)}", not "${foreign.expected}"`,
      { field: foreign.field, expected: foreign.expected, found: foreign.found },
    )
  }
}

/**
 * Whether a thrown read failure says the stored evidence itself is wrong — its
 * bytes no longer hash to their identity, or a stored column is not a value the
 * schema accepts — rather than that the store could not answer. Read by name and
 * code, not `instanceof`, for the bundling reason {@link refusalOf} states.
 * @param error - value thrown by the artifact store.
 */
function isStoredEvidenceFault(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { readonly name?: unknown; readonly code?: unknown }
  return candidate.name === 'EvidenceError' && (candidate.code === 'hash-mismatch' || candidate.code === 'invalid-input')
}

/**
 * Build the worker over one saga, one worktree port, one context fabric, one
 * attempt runtime, one artifact store, and one clock.
 * @param deps - the injected ports and the store attempt records are read through.
 */
export function createWorker(deps: WorkerDeps): Worker {
  const { store, saga, worktrees, context, runtime, gates, readHead, evidence, clock } = deps
  const now = (): EpochMs => clock.now()

  /** Read one attempt straight from the store, so the settlement sees the current row. */
  function attemptById(attemptId: AttemptId): AttemptRecord | undefined {
    return store.transaction(tx => readAttempt(tx, attemptId))
  }

  /**
   * The session identity a settled run executed in, as its owner reports it.
   *
   * §22 makes a session outlive the process that started it, so a repeated call
   * can name the session without re-running anything. The identity is optional
   * evidence: a runtime that cannot answer must not turn a durable settlement
   * into a failure, and the report simply stays without one.
   */
  async function observeSession(
    runId: string,
    meta: OperationMeta,
    options: WorkerRunOptions,
  ): Promise<SessionId | undefined> {
    const status = await call('runtime.status', meta, () => runtime.status(runId, meta, callOptions(options)))
    return status.ok ? status.value.sessionId : undefined
  }

  /**
   * Write the report of one attempt.
   *
   * A report that could not be written is not a reason to keep the attempt live:
   * the failure is carried back to the caller and into the settlement's reason
   * instead, because losing the explanation is worse than losing the report.
   *
   * The body is also the durable witness of `R-80`: it is written **before** the
   * settlement, so a process that stops between the settlement and the head write
   * leaves the head it read in an artifact addressed by the attempt. See
   * {@link reportWorktree} for why that reading needs a field of its own.
   */
  function writeReport(
    input: SettlementInput,
    attempt: AttemptRecord,
  ): { readonly ref?: ArtifactRef; readonly failure?: string } {
    // Full T09 (plan 28 §B3): the report carries the work type and the plan the
    // attempt ran under, read from the **durable** attempt row — the same authority
    // the gates and the settlement use, and the same value a reviewer or a receipt
    // consumer needs to read the report without consulting mutable task metadata.
    const plan = resolveWorkTypePlan(attempt.workType)
    const body = {
      schema: WORKER_REPORT_SCHEMA,
      attemptId: attempt.id,
      taskId: attempt.taskId,
      runId: input.runId,
      workType: plan.workType,
      plan,
      outcome: input.outcome,
      settledAs: TERMINAL_STATE_FOR[input.outcome],
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      frozen: input.frozen,
      ...(input.worktree === undefined ? {} : { worktree: reportWorktree(input.worktree, input.headSha) }),
      ...(input.contextPayload === undefined ? {} : { contextPayload: input.contextPayload }),
      artifactRefs: input.artifactRefs,
    }
    try {
      const stored = evidence.put({
        artifactId: workerReportArtifactId(attempt.id),
        kind: 'worker-report',
        workspaceId: attempt.workspaceId,
        correlationId: input.meta.correlationId,
        contentType: JSON_CONTENT_TYPE,
        bytes: new TextEncoder().encode(JSON.stringify(body)),
        taskId: attempt.taskId,
        attemptId: attempt.id,
      })
      return Object.freeze({ ref: stored.ref })
    } catch (error) {
      return Object.freeze({ failure: describe(error) })
    }
  }

  /** The single exit of every path: evidence first, then one authoritative settlement. */
  async function settle(input: SettlementInput): Promise<Result<AttemptRunReport>> {
    const attempt = attemptById(input.attemptId)
    if (attempt === undefined) {
      return fail(
        new MyWorkError('TASK_CONFLICT', `dsh-mywork: no attempt "${input.attemptId}" to settle`, {
          details: { attemptId: input.attemptId, reason: 'attempt-not-found' },
        }),
        input.meta,
      )
    }
    // A repeated call must not rewrite the evidence of a settled attempt, and it
    // must not re-decide what the attempt's outcome was.
    const written: { readonly ref?: ArtifactRef; readonly failure?: string } = input.reused
      ? Object.freeze({})
      : writeReport(input, attempt)
    const artifactRefs: readonly ArtifactRef[] = Object.freeze([
      ...input.artifactRefs,
      ...(written.ref === undefined ? [] : [written.ref]),
    ])
    let settled: Result<unknown>
    const at = now()
    try {
      settled = await saga.settle({
        authority: {
          attemptId: attempt.id,
          expectedRevision: attempt.revision,
          controllerEpoch: attempt.controllerEpoch,
          expectedFence: attempt.fence,
          at,
        },
        to: TERMINAL_STATE_FOR[input.outcome],
        meta: input.meta,
      })
    } catch (error) {
      return fail(refusalOf(error, input.meta, 'the settlement'), input.meta)
    }
    // The saga decides whether this result may still be applied: a superseded
    // attempt is refused with `STALE_FENCE` here and not by a check of ours.
    if (!settled.ok) return fail(settled.error, input.meta)
    // §19, `R-73` (D5): the head read before the gates is written where the binding
    // says it belongs — and **only** here, once the attempt has actually reached a
    // terminal state. The statement is its own guard (`settled_at IS NULL`), so a
    // second settlement of the same attempt changes nothing instead of overwriting
    // a recorded head; a store that holds no binding row for the attempt is left
    // alone rather than being invented. A store that cannot write at all throws:
    // the head is the §19 fact this whole path reads it for, and a silent failure
    // would leave exactly the gap `R-73` names.
    const head = input.headSha
    if (head !== undefined) {
      store.transaction(tx => settleAttemptWorktree(tx, attempt.id, head, at))
    }
    const observed = attemptById(attempt.id) ?? attempt
    return ok(
      Object.freeze({
        report: ATTEMPT_SETTLED_REPORT,
        operationId: input.meta.operationId,
        taskId: observed.taskId,
        attemptId: observed.id,
        runId: input.runId,
        outcome: input.outcome,
        attemptState: observed.state,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        frozen: input.frozen,
        ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
        artifactRefs,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(written.failure === undefined ? {} : { evidenceFailure: written.failure }),
        reused: input.reused,
      }),
      input.meta,
    )
  }

  /**
   * Settle one attempt as failed and answer with the refusal that caused it.
   *
   * The order matters: the attempt reaches a terminal state *before* the caller
   * is told, so a caller that retries cannot find the attempt still holding the
   * task's only lease slot.
   */
  async function refuse(
    base: Omit<SettlementInput, 'outcome' | 'reused'>,
    error: MyWorkErrorShape,
  ): Promise<Result<AttemptRunReport>> {
    const settled = await settle({
      ...base,
      outcome: 'failed',
      reused: false,
      reason: `${error.code}: ${error.message}`,
    })
    if (!settled.ok) return settled
    return fail(error, base.meta)
  }

  /**
   * The registration of one attempt, from its durable binding (`R-81г`, §19).
   *
   * **One attempt owns exactly one directory**, and the `attempt_worktree` row is
   * the statement of which one: it is written after the checkout exists and before
   * any work is handed to a worker (`worktree-store.ts`). A row that disagrees with
   * the admission's base is therefore not a case with a preferred side — it means
   * the attempt about to work is not the attempt the binding describes, and §19's
   * whole point is that no such run happens. It is raised as this layer's typed
   * `ExecutionError('conflict')` and travels into the `Result` the caller branches
   * on: `runAttempt` answers with a `Result` and settles the attempt as failed
   * through it, so *throwing* the conflict would leave a live attempt holding the
   * task's slot instead of a settlement that names what happened.
   * A store that keeps **no** `attempt_worktree` table holds no bindings to adopt:
   * the worker's deps do not require that schema — it is the saga that asserts it
   * (`assertAttemptWorktreeSchema`) — and a deployment whose saga is not this
   * package's keeps the port path it had before this seam existed. The catalogue is
   * asked in the same transaction as the row, so "no table" and "no row" are one
   * answer rather than two.
   * @param admission - the scheduler's decision, which pins the base commit.
   * @param attemptId - attempt whose binding is read.
   * @param meta - operation identity of the call that will report it.
   * @returns the registration, or `undefined` when the attempt has no binding yet;
   * a failed `Result` when the binding and the admission disagree.
   */
  /** Read a stored `attempt_worktree` path when the table and row exist; used both to adopt and to guard `no-worktree`. */
  function readStoredWorktreeRow(attemptId: AttemptId) {
    return store.transaction(tx => {
      const kept = tx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", ATTEMPT_WORKTREE_TABLE)
      return kept === undefined ? undefined : readAttemptWorktree(tx, attemptId)
    })
  }

  function adoptDurableBinding(
    admission: WorkerAdmission,
    attemptId: AttemptId,
    meta: OperationMeta,
  ): Result<WorktreeRegistration | undefined> {
    const row = readStoredWorktreeRow(attemptId)
    if (row === undefined) return ok(undefined, meta)
    if (row.baseSha !== admission.baseSha) {
      const conflict = new ExecutionError(
        'conflict',
        `dsh-mywork: attempt "${attemptId}" is bound to the checkout "${row.path}" cut from ${row.baseSha}, `
          + `and the admission pins ${String(admission.baseSha)}; the attempt is not the one the binding describes`,
        { details: { attemptId, path: row.path, recorded: row.baseSha, admission: admission.baseSha } },
      )
      // The code travels with its details so a caller keeps the typed vocabulary of
      // this layer, while the refusal itself stays a `Result` failure.
      return fail(
        new MyWorkError('TASK_CONFLICT', conflict.message, {
          details: { ...conflict.details, code: conflict.code, reason: 'worktree-base-mismatch' },
        }),
        meta,
      )
    }
    return ok(
      Object.freeze({
        attemptId,
        workspaceId: admission.workspaceId,
        taskId: admission.taskId,
        path: row.path,
        branch: row.branch,
        baseSha: row.baseSha,
      }),
      meta,
    )
  }

  async function prepareWorktree(
    admission: WorkerAdmission,
    attemptId: AttemptId,
    meta: OperationMeta,
    options: WorkerRunOptions,
  ): Promise<Result<WorktreeRegistration>> {
    const port = worktrees
    if (port === undefined) {
      return fail(
        new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: attempt "${attemptId}" requires a worktree, but no worktree port is composed`, {
          details: { attemptId, reason: 'worktrees-unavailable' },
        }),
        meta,
      )
    }
    const baseSha = admission.baseSha
    if (typeof baseSha !== 'string') {
      return fail(
        new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: attempt "${attemptId}" requires baseSha for isolated-session work`, {
          details: { attemptId, reason: 'base-sha-missing' },
        }),
        meta,
      )
    }
    const adopted = adoptDurableBinding(admission, attemptId, meta)
    if (!adopted.ok) return adopted
    if (adopted.value !== undefined) return ok(adopted.value, meta)
    const prepared = await call('worktrees.prepare', meta, () =>
      port.prepare(
        {
          workspaceId: admission.workspaceId,
          taskId: admission.taskId,
          attemptId,
          baseSha,
        },
        meta,
        callOptions(options),
      ),
    )
    if (prepared.ok) return prepared
    // `WORKTREE_ALREADY_REGISTERED` is the idempotent answer, not a failure: the
    // attempt owns exactly one worktree, so a second `prepare` adopts the first.
    if (resolveWorktreeRefusal(prepared.error.details['refusal']) !== 'WORKTREE_ALREADY_REGISTERED') return prepared
    return call('worktrees.resolve', meta, () => port.resolve(attemptId, meta, callOptions(options)))
  }

  /**
   * Materialize the attempt's frozen context and store it as its evidence.
   *
   * The snapshot is written *before* the session starts (§21.7 makes it the
   * audit record of what the model was shown), and its identity is derived from
   * the attempt, so a restart re-uses the same artifact instead of minting a
   * second revision of one attempt's context.
   *
   * The snapshot answered is parsed back from the bytes that were stored, not
   * taken from the fabric's object: the prompt is rendered from exactly what the
   * artifact holds, so the first run and a resume that reads the artifact render
   * the same text.
   */
  async function materializeContext(
    attempt: AttemptRecord,
    worktreePath: string,
    frozen: FrozenRevisions,
    meta: OperationMeta,
    options: WorkerRunOptions,
  ): Promise<Result<FrozenContext>> {
    const materialized = await call('context.materialize', meta, () =>
      context.materialize(
        {
          attemptId: attempt.id,
          taskId: attempt.taskId,
          workspaceId: attempt.workspaceId,
          worktreePath,
          frozen,
        },
        meta,
        callOptions(options),
      ),
    )
    if (!materialized.ok) return fail(materialized.error, meta)
    return call('the context snapshot write', meta, async () => {
      const bytes = new TextEncoder().encode(JSON.stringify(materialized.value))
      // Parsed before the write: a snapshot of another attempt, workspace or task
      // is never stored under this attempt's identity.
      const snapshot = parseStoredSnapshot(attempt, bytes)
      const stored = evidence.put({
        artifactId: contextSnapshotArtifactId(attempt.id),
        kind: 'context-snapshot',
        workspaceId: attempt.workspaceId,
        correlationId: meta.correlationId,
        contentType: JSON_CONTENT_TYPE,
        bytes,
        taskId: attempt.taskId,
        attemptId: attempt.id,
      })
      return ok(Object.freeze({ ref: stored.ref, snapshot }), meta)
    })
  }

  /**
   * Read the attempt's frozen context back from its artifact (§21.7, §35, §39).
   *
   * The resume path's only source of context. The fabric is **not** asked again:
   * its answer today is not what the attempt was frozen with — a provider may
   * have moved, a pin may have been evicted, the process may be new — and the
   * stored artifact is, by construction, what the first process froze before any
   * session could start. The bytes are checked against the hash the store
   * recorded for them, here as well as in the store, so evidence that changed
   * under its hash is refused rather than shown to a model. A snapshot that is
   * missing, unreadable, tampered with, or another attempt's, workspace's or
   * task's is a typed refusal; nothing falls back to the fabric, to memory, or to
   * an empty context.
   */
  function readFrozenContext(attempt: AttemptRecord, meta: OperationMeta): Result<FrozenContext> {
    const stored = readStoredContext(attempt, meta)
    if (!stored.ok) return stored
    if (stored.value === undefined) {
      return fail(
        snapshotRefusal(attempt.id, 'context-snapshot-missing', 'no snapshot was stored before the session'),
        meta,
      )
    }
    return ok(stored.value, meta)
  }

  /**
   * Read the attempt's stored snapshot, when one is stored, through the checks
   * {@link readFrozenContext} applies.
   *
   * A store that cannot answer — closed, locked, failing — is `ADAPTER_UNAVAILABLE`,
   * the code of an outage everywhere else in this layer: nothing was learned about
   * the evidence, so it is not called tampered. Only a stored row that fails its
   * own hash or schema is.
   * @returns the verified context, `undefined` when nothing is stored under the
   *   attempt's snapshot identity, or the refusal.
   */
  function readStoredContext(attempt: AttemptRecord, meta: OperationMeta): Result<FrozenContext | undefined> {
    const artifactId = contextSnapshotArtifactId(attempt.id)
    let artifact: ReturnType<ArtifactStore['find']>
    try {
      artifact = evidence.find(artifactId)
    } catch (error) {
      if (isStoredEvidenceFault(error)) {
        return fail(
          snapshotRefusal(attempt.id, 'context-snapshot-tampered', `the store refused to read it: ${describe(error)}`),
          meta,
        )
      }
      return fail(
        new MyWorkError(
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the frozen context of attempt "${attempt.id}" could not be read: ${describe(error)}`,
          { details: { attemptId: attempt.id, artifactId, reason: 'context-snapshot-store-unavailable' } },
        ),
        meta,
      )
    }
    if (artifact === undefined) return ok(undefined, meta)
    const actual = sha256Hex(artifact.bytes)
    if (actual !== artifact.ref.hash || artifact.ref.artifactId !== artifactId) {
      return fail(
        snapshotRefusal(attempt.id, 'context-snapshot-tampered', 'its bytes do not match the hash it is stored under', {
          storedHash: artifact.ref.hash,
          actualHash: actual,
        }),
        meta,
      )
    }
    try {
      assertSnapshotArtifact(attempt, artifact)
      return ok(Object.freeze({ ref: artifact.ref, snapshot: parseStoredSnapshot(attempt, artifact.bytes) }), meta)
    } catch (error) {
      return fail(refusalOf(error, meta, 'the context snapshot read'), meta)
    }
  }

  /**
   * Render the frozen context, as a typed refusal when it cannot be shown.
   * @param frozen - the stored snapshot.
   * @param attemptId - attempt it belongs to, for the refusal.
   * @param meta - operation identity of the call.
   */
  function renderFrozen(frozen: FrozenContext, attemptId: AttemptId, meta: OperationMeta): Result<RenderedContext> {
    try {
      return ok(renderContextSnapshot(frozen.snapshot), meta)
    } catch (error) {
      if (error instanceof TypeError) {
        return fail(
          snapshotRefusal(attemptId, 'context-snapshot-unreadable', `it cannot be rendered: ${describe(error)}`),
          meta,
        )
      }
      return fail(refusalOf(error, meta, 'the context rendering'), meta)
    }
  }

  /**
   * The refusal an attempt whose gates did not admit it settles as (§19, E-17).
   *
   * The reason is the consumer's own vocabulary member — `REVIEW_GATES_MISSING` —
   * because that is the fact the caller and the board act on: this attempt
   * produced no passing gate set for this head, so no review may be queued for it.
   * @param attemptId - attempt the verdicts belong to.
   * @param headSha - head the gates answered about.
   * @param detail - what kept the set from passing, in the refusal's message.
   * @param extra - additional details (the written verdicts, a run-level refusal).
   */
  function gateRefusal(
    attemptId: AttemptId,
    headSha: string,
    detail: string,
    extra: Readonly<Record<string, unknown>> = {},
  ): MyWorkError {
    return new MyWorkError(
      'TASK_CONFLICT',
      `dsh-mywork: attempt "${attemptId}" produced no passing gate set for head ${headSha} (${detail}); `
        + 'it is settled as failed rather than reported as completed',
      {
        details: {
          attemptId,
          headSha,
          refusal: REVIEW_ADMISSION_REFUSAL,
          reason: 'gates-not-passing',
          ...extra,
        },
      },
    )
  }

  /**
   * The head the attempt's work stands on, read once, before the gates are asked
   * (`R-73`, D5).
   *
   * The read happens **after** the session answered and **before** `gates.run`, so
   * what it answers is the head the work ended on rather than the base the checkout
   * was cut from — which is the defect `R-73` names: a pin taken from the
   * registration pins the gates to a commit the attempt has already left behind, and
   * a checkout that really moved is then refused as `GATE_HEAD_MOVED`.
   *
   * A deployment that mounts no reader is not guessed at: the answer is
   * `undefined`, the pin stays {@link worktreeRefOf}'s value, and no head is
   * recorded — the behaviour of this path before the seam existed. An answer that
   * is not a git object name is refused here, where the value was chosen, rather
   * than handed to a gate port that would call it a malformed request and to a
   * binding write that would refuse it as malformed input.
   * @param worktree - the attempt's own worktree; the head is read from it, never
   * from the shared checkout (§19).
   * @param outcome - how the run ended; a run with nothing to verify is not read.
   * @param meta - operation identity of the admission.
   * @returns the head, or `undefined` when no reader is mounted or the run has
   * nothing to settle.
   */
  async function attemptHead(
    worktree: WorktreeRef,
    outcome: AttemptRunOutcomeKind,
    meta: OperationMeta,
  ): Promise<Result<string | undefined>> {
    if (readHead === undefined || outcome !== 'completed') return ok(undefined, meta)
    return call('readHead', meta, async () => {
      const head = await readHead(worktree.path)
      if (typeof head !== 'string' || !HEAD_SHA_PATTERN.test(head)) {
        throw new MyWorkError(
          'TASK_CONFLICT',
          `dsh-mywork: the head reader answered ${JSON.stringify(head)} for "${worktree.path}"; `
            + `a head is ${GIT_SHA_LENGTH} lowercase hex characters`,
          { details: { reason: 'head-not-a-sha', worktree: worktree.path } },
        )
      }
      return ok(head, meta)
    })
  }

  /**
   * Ask for the attempt's gate verdicts, record every one of them, and judge the
   * set (§19, §32; MW-023, E-17).
   *
   * Four properties are deliberate.
   *
   * - **The head is one reading, and it is the pin.** `headSha` is what
   *   {@link attemptHead} answered — read from the attempt's own checkout in the
   *   moment before this call — or, when no reader is mounted, the pin of the
   *   registration. It travels in the request; this layer has no git port of its
   *   own, and a head it derived would be a second opinion about the attempt rather
   *   than the reading the caller owns. Nothing here reads the shared checkout, so
   *   §19's isolation holds for verification too.
   * - **Every verdict is evidence, pass or not.** A failing gate is exactly the
   *   fact a reviewer has to be able to see, so the verdicts are written as
   *   `gate-result` artifacts *before* the set is judged — the evidence of a
   *   refusal outlives the refusal.
   * - **The judgement is the consumer's own function.** `assertGatesSatisfied` is
   *   what review admission calls, so it is what decides here: producer and
   *   admission cannot drift apart, and the strict reading (every recorded gate is
   *   required) is the one the queue applies.
   * - **A missing port records nothing, and that is not a pass.** Without
   *   `gate-result` evidence the review queue refuses with `REVIEW_GATES_MISSING`,
   *   so the absence reads as "verification was not run".
   *
   * A failure answer means the attempt must not be reported as completed. The
   * verdicts already written travel in `details.artifactRefs`, so the settlement
   * can still name them in the report of the failed attempt.
   * @param attempt - attempt the verdicts belong to.
   * @param worktree - the attempt's own worktree; the gates run inside it.
   * @param headSha - the head every verdict is pinned to, as the caller read it.
   * @param meta - operation identity of the admission.
   * @returns the references of the written verdicts, oldest first.
   */
  async function collectGateVerdicts(
    attempt: AttemptRecord,
    worktree: WorktreeRef,
    headSha: string,
    meta: OperationMeta,
  ): Promise<Result<readonly ArtifactRef[]>> {
    if (gates === undefined) return ok(Object.freeze([]), meta)
    const run = await call('gates.run', meta, () =>
      gates.run(
        {
          attemptId: attempt.id,
          taskId: attempt.taskId,
          workspaceId: attempt.workspaceId,
          cwd: worktree.path,
          headSha,
        },
        meta,
      ),
    )
    if (!run.ok) return fail(run.error, meta)

    const refs: ArtifactRef[] = []
    for (const result of run.value.results) {
      const stored = await call('the gate-result write', meta, async () => {
        const written = evidence.put({
          artifactId: gateResultArtifactId(attempt.id, result.id),
          kind: 'gate-result',
          workspaceId: attempt.workspaceId,
          correlationId: meta.correlationId,
          contentType: JSON_CONTENT_TYPE,
          bytes: new TextEncoder().encode(JSON.stringify(result)),
          taskId: attempt.taskId,
          attemptId: attempt.id,
        })
        return ok(written.ref, meta)
      })
      if (!stored.ok) {
        return fail(new MyWorkError(stored.error.code, stored.error.message, {
          details: { ...stored.error.details, artifactRefs: Object.freeze([...refs]) },
        }), meta)
      }
      refs.push(stored.value)
    }
    const written = Object.freeze(refs)

    if (run.value.refusal !== undefined) {
      return fail(
        gateRefusal(attempt.id, headSha, `the gate run was refused with ${run.value.refusal}`, {
          gateRefusal: run.value.refusal,
          artifactRefs: written,
        }),
        meta,
      )
    }
    let admitted: Result<GateAdmission>
    try {
      admitted = assertGatesSatisfied(attempt.id, headSha, run.value.results)
    } catch (error) {
      return fail(
        gateRefusal(attempt.id, headSha, `the verdicts could not be judged: ${describe(error)}`, {
          artifactRefs: written,
        }),
        meta,
      )
    }
    if (!admitted.ok) {
      return fail(
        gateRefusal(attempt.id, headSha, `the gate set did not pass: ${admitted.error.message}`, {
          blocks: admitted.error.details?.['blocks'] ?? null,
          artifactRefs: written,
        }),
        meta,
      )
    }
    return ok(written, meta)
  }

  /**
   * The gate verdicts an attempt must show before it may be reported as completed.
   *
   * A run that did not end in `completed` has nothing to verify: the attempt is
   * already settling as `failed` or `cancelled`, and running the workspace's gates
   * over work nobody claims is finished would only spend time and record verdicts
   * that no admission may use.
   *
   * Full T09 (plan 28 §B3): workspace gates run **only** for a `git-merge` plan.
   * The build/test/boundary gates verify a code change against a checkout's head;
   * a non-Git plan (`artifact-publish`, `manual-receipt`, `none`) verifies its
   * result through its own required evidence and the acceptance question, so
   * running the code gates over it would either fail it for a repository it did not
   * change or fabricate gate evidence nothing asked for. The plan is read from the
   * **durable** attempt row, never from the admission.
   * @param attempt - attempt that ran.
   * @param worktree - the attempt's own worktree.
   * @param headSha - head {@link attemptHead} read, when a reader is mounted.
   * @param outcome - how the run ended.
   * @param meta - operation identity of the admission.
   */
  async function gateVerdictsFor(
    attempt: AttemptRecord,
    worktree: WorktreeRef,
    headSha: string | undefined,
    outcome: AttemptRunOutcomeKind,
    meta: OperationMeta,
  ): Promise<Result<readonly ArtifactRef[]>> {
    if (outcome !== 'completed') return ok(Object.freeze([]), meta)
    if (resolveWorkTypePlan(attempt.workType).integration !== 'git-merge') return ok(Object.freeze([]), meta)
    // `R-73` (D5) in one line: the head that was read is the pin, and a deployment
    // that mounted no reader keeps the pin of the registration.
    return collectGateVerdicts(attempt, worktree, headSha ?? worktree.headSha, meta)
  }

  /**
   * Answer a run whose end is unknown, without settling it.
   *
   * The refusal carries the evidence the run left so far, so a caller that
   * escalates the task can point a human at it; the attempt keeps its lease.
   */
  function unknownEnd(
    attempt: AttemptRecord,
    run: AttemptRunStateUnknown,
    base: Omit<SettlementInput, 'outcome' | 'reused'>,
  ): Result<AttemptRunReport> {
    return fail(
      new MyWorkError('ADAPTER_UNAVAILABLE', run.reason, {
        details: {
          reason: ATTEMPT_END_UNKNOWN,
          attemptId: attempt.id,
          taskId: attempt.taskId,
          runId: run.runId,
          ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
          artifactRefs: Object.freeze([...base.artifactRefs, ...run.artifactRefs]),
        },
      }),
      base.meta,
    )
  }

  /** One completion path keeps the head, gate evidence and settlement identical after run and resume. */
  async function finishRun(
    attempt: AttemptRecord,
    worktree: WorktreeRef | undefined,
    run: AttemptRunOutcome,
    base: Omit<SettlementInput, 'outcome' | 'reused'>,
  ): Promise<Result<AttemptRunReport>> {
    const { meta } = base
    const sessionId = run.sessionId
    const reason = run.reason
    // §19, E-17: the verdicts are asked for and recorded after the session
    // answered and before a `completed` report is possible. A set that did not
    // pass settles the attempt as failed, so nothing can queue a review of work
    // that nothing verified. For `no-worktree` plans (`worktree === undefined`),
    // neither head reads nor workspace git-gates run.
    const runRefs = Object.freeze([...base.artifactRefs, ...run.artifactRefs])
    const head = worktree === undefined
      ? ok(undefined, meta)
      : await attemptHead(worktree, run.outcome, meta)
    if (!head.ok) return refuse({ ...base, artifactRefs: runRefs }, head.error)
    const settlesWith =
      head.value === undefined || worktree === undefined
        ? {}
        : { headSha: head.value, worktree: Object.freeze({ ...worktree, headSha: head.value }) }
    const verdicts = worktree === undefined
      ? ok(Object.freeze([]), meta)
      : await gateVerdictsFor(attempt, worktree, head.value, run.outcome, meta)
    if (!verdicts.ok) {
      // The verdicts written before the judgement are still this attempt's
      // evidence, so the report of the failed attempt names them too.
      const written = verdicts.error.details?.['artifactRefs'] as readonly ArtifactRef[] | undefined
      return refuse(
        { ...base, ...settlesWith, artifactRefs: Object.freeze([...runRefs, ...(written ?? [])]) },
        verdicts.error,
      )
    }
    return settle({
      ...base,
      ...settlesWith,
      artifactRefs: Object.freeze([...runRefs, ...verdicts.value]),
      outcome: run.outcome,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(reason === undefined ? {} : { reason }),
      reused: false,
    })
  }

  /**
   * Persist one confirmed yield and answer with the wait report (T08-C).
   *
   * A yield is **not** a settlement: the attempt stays live and owned, the
   * durable wait is written in one local transaction, and no report artifact, no
   * head write and no gate verdict is produced for work that did not finish. The
   * admissibility decision is the pure guard (`attemptYieldRefusal`): the attempt
   * still `running` under this worker, the decision pending, bound to it, not
   * older than the attempt and not expired. A refusal here means the port and
   * the durable state disagree, which is a conflict — never a settlement.
   *
   * The wait checkpoint carries the decision's own deadline, read through the
   * injected decision reader: the worker must not invent the bound a person's
   * answer races. A composition without a wait store or a decision reader cannot
   * persist a yield, and answers `ADAPTER_UNAVAILABLE` instead of settling the
   * attempt: a run that asked a person must never be reported as finished.
   */
  async function yielded(
    attempt: AttemptRecord,
    run: AttemptRunYielded,
    base: Omit<SettlementInput, 'outcome' | 'reused'>,
  ): Promise<Result<AttemptRunReport>> {
    const { meta } = base
    const waits = deps.waits?.()
    const readDecision = deps.readDecision
    if (waits === undefined || readDecision === undefined) {
      return fail(
        new MyWorkError(
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: run "${run.runId}" yielded to decision "${run.decisionId}", but this worker is not composed with a wait store and a decision reader, so the wait cannot be persisted`,
          { details: { attemptId: attempt.id, decisionId: run.decisionId, reason: 'wait-store-not-composed' } },
        ),
        meta,
      )
    }
    const decision = readDecision(run.decisionId)
    if (decision === undefined) {
      return fail(
        new MyWorkError(
          'CONTRACT_MISMATCH',
          `dsh-mywork: run "${run.runId}" yielded to decision "${run.decisionId}", but the decision cannot be read`,
          { details: { attemptId: attempt.id, decisionId: run.decisionId, reason: 'decision-unreadable' } },
        ),
        meta,
      )
    }
    const at = now()
    const refusal = attemptYieldRefusal({ attempt, decision, boundary: run.boundary, at })
    if (refusal !== undefined) {
      return fail(
        new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attempt.id}" may not yield to a person: ${refusal}`, {
          details: { attemptId: attempt.id, decisionId: run.decisionId, reason: refusal },
        }),
        meta,
      )
    }
    const frozenSnapshot = base.contextPayload?.snapshot
    if (frozenSnapshot === undefined) {
      return fail(
        new MyWorkError(
          'CONTRACT_MISMATCH',
          `dsh-mywork: attempt "${attempt.id}" yielded without a frozen context snapshot, so the wait has no evidence to bind`,
          { details: { attemptId: attempt.id, decisionId: run.decisionId, reason: 'wait-snapshot-missing' } },
        ),
        meta,
      )
    }
    const checkpoint: AttemptWaitCheckpoint = Object.freeze({
      schema: ATTEMPT_WAIT_SCHEMA,
      decisionId: run.decisionId,
      attemptId: attempt.id,
      taskId: attempt.taskId,
      workspaceId: attempt.workspaceId,
      runId: run.runId,
      sessionId: run.sessionId,
      turnFloor: run.boundary.turnFloor,
      endTurn: run.boundary.endTurn,
      endKind: run.boundary.endKind,
      frozenSnapshot,
      fence: attempt.fence,
      controllerEpoch: attempt.controllerEpoch,
      decisionDeadlineAt: decision.deadlineAt,
      leaseExpiresAt: at + ATTEMPT_WAIT_LEASE_MS,
      yieldedAt: at,
    })
    // The wait write is the one durable step between the run and the report. A
    // store that throws (a missing table, a closed database, a broken seam) must
    // not turn the yield into a settlement: the attempt is left live and the
    // refusal names why, so recovery can escalate it — plan §T08's "a human's
    // question is never settled as finished".
    let written: Result<AttemptWaitWriteOutcome>
    try {
      written = waits.yieldToHuman({
        attemptId: attempt.id,
        authority: {
          attemptId: attempt.id,
          expectedRevision: attempt.revision,
          controllerEpoch: attempt.controllerEpoch,
          expectedFence: attempt.fence,
          at,
        },
        checkpoint,
        meta,
      })
    } catch (error) {
      return fail(
        new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the wait of attempt "${attempt.id}" could not be written, so the attempt was left live: ${describe(error)}`, {
          details: { attemptId: attempt.id, decisionId: run.decisionId, reason: 'wait-store-failed' },
        }),
        meta,
      )
    }
    if (!written.ok) return fail(written.error, meta)
    return ok(
      Object.freeze({
        report: ATTEMPT_WAIT_REPORT,
        operationId: meta.operationId,
        taskId: attempt.taskId,
        attemptId: attempt.id,
        runId: run.runId,
        decisionId: run.decisionId,
        decisionDeadlineAt: decision.deadlineAt,
        attemptState: 'waiting-human' as const,
        sessionId: run.sessionId,
        frozen: base.frozen,
        artifactRefs: Object.freeze([...base.artifactRefs, ...run.artifactRefs]),
        reused: false as const,
      }),
      meta,
    )
  }

  /** Start the attempt's session: the run path, where no session exists yet. */
  async function startSession(
    attempt: AttemptRecord,
    runId: string,
    worktree: WorktreeRef | undefined,
    workspacePath: string,
    scope: AgentRunScope,
    frozen: FrozenRevisions,
    prompt: string,
    meta: OperationMeta,
    options: WorkerRunOptions,
  ): Promise<Result<AttemptRunAnswer>> {
    return call('runtime.run', meta, () =>
      runtime.run(
        {
          runId,
          attemptId: attempt.id,
          ...(worktree === undefined ? { workspacePath } : { worktree }),
          frozen,
          scope,
          prompt,
        },
        meta,
        callOptions(options),
      ),
    )
  }

  async function adoptSession(
    attempt: AttemptRecord,
    runId: string,
    worktree: WorktreeRef | undefined,
    workspacePath: string | undefined,
    scope: AgentRunScope,
    frozen: FrozenRevisions,
    attemptPrompt: string,
    context: { readonly frozen: FrozenContext; readonly rendered: RenderedContext },
    meta: OperationMeta,
    options: WorkerRunOptions,
  ): Promise<{ readonly ran: Result<AttemptRunAnswer>; readonly payload: ContextPayloadRecord }> {
    const status = await call('runtime.status', meta, () => runtime.status(runId, meta, callOptions(options)))
    if (!status.ok) {
      // An owner that could not answer has not said the run is gone: its turn
      // may still hold the slot, so the attempt is left live instead of settled.
      if (status.error.code === 'ADAPTER_UNAVAILABLE') {
        return {
          ran: ok(Object.freeze({
            runId,
            attemptId: attempt.id,
            report: ATTEMPT_RUN_STATE_UNKNOWN,
            artifactRefs: Object.freeze([]),
            reason: `the run's status could not be read while resuming it: ${status.error.message}`,
          }), meta),
          payload: payloadRecord(context.frozen, context.rendered),
        }
      }
      return { ran: fail(status.error, meta), payload: payloadRecord(context.frozen, context.rendered) }
    }
    const sessionId = status.value.sessionId
    if (sessionId !== undefined) {
      const ran = await call('runtime.resume', meta, () =>
        runtime.resume({ runId, attemptId: attempt.id, sessionId, scope }, meta, callOptions(options)),
      )
      return { ran, payload: payloadRecord(context.frozen, context.rendered) }
    }
    const targetPath = worktree?.path ?? workspacePath
    if (targetPath === undefined || targetPath.trim() === '') {
      return {
        ran: fail(
          new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: adopting unstarted run "${runId}" of attempt "${attempt.id}" requires workspaceRoot`, {
            details: { attemptId: attempt.id, runId, reason: 'workspace-root-missing' },
          }),
          meta,
        ),
        payload: payloadRecord(context.frozen, context.rendered),
      }
    }
    const prompt = composeAttemptPrompt(attemptPrompt, context.rendered)
    const ran = await startSession(attempt, runId, worktree, targetPath, scope, frozen, prompt, meta, options)
    return { ran, payload: payloadRecord(context.frozen, context.rendered, prompt) }
  }

  return Object.freeze({
    async runAttempt(
      admission: WorkerAdmission,
      options: WorkerRunOptions = {},
    ): Promise<Result<AttemptRunReport>> {
      requireAdmission(admission)
      const meta = admission.meta
      // Full T09 (ADR028; plan 28 §B3): the admission's plan is validated **before**
      // the claim and before any worktree or Git branch exists. Every declared plan
      // is runnable here (all six run `isolated-session`); the refusal exists so a
      // plan a later contract appends is refused until this deployment declares it.
      // Nothing is written: the saga is not asked, so the refusal mints no attempt
      // and releases no slot.
      const notRunnable = workTypePlanRefusal(admission.workType)
      if (notRunnable !== undefined) return fail(notRunnable, meta)
      const claimed = await call('the claim', meta, () =>
        saga.claim({
          taskId: admission.taskId,
          workspaceId: admission.workspaceId,
          claimant: admission.claimant,
          agentId: admission.agentId,
          // Absent on the ordinary path, and then the saga mints the attempt itself.
          // A resume that names the attempt the review queue registered adopts it,
          // which is what makes that attempt settleable at all (R-81). Spread rather
          // than passed as `undefined` because this repository compiles under
          // `exactOptionalPropertyTypes`: an optional field is absent or present, and
          // "present but undefined" is a third thing the contract does not have.
          ...(admission.attemptId === undefined ? {} : { attemptId: admission.attemptId }),
          // Full T09 (plan 28 §B2): the plan the claim fixes on the attempt is the
          // admission's observed work type. The saga writes it in the same INSERT
          // that mints the attempt, so a later launch/resume reads it back instead
          // of re-deriving it from mutable task metadata.
          ...(admission.workType === undefined ? {} : { workType: admission.workType }),
          expectedRevision: admission.expectedRevision,
          leaseMs: admission.leaseMs,
          meta,
        }),
      )
      if (!claimed.ok) return fail(claimed.error, meta)
      const attemptId = claimed.value.attemptId
      if (attemptId === undefined) {
        return fail(
          new MyWorkError(
            'TASK_CONFLICT',
            `dsh-mywork: the claim of task "${admission.taskId}" produced no attempt`,
            {
              details: {
                operationId: meta.operationId,
                taskId: admission.taskId,
                state: claimed.value.state,
                reason: 'claim-produced-no-attempt',
              },
            },
          ),
          meta,
        )
      }
      const runId = attemptRunId(attemptId)
      const attempt = attemptById(attemptId)
      if (attempt === undefined) {
        return fail(
          new MyWorkError(
            'CONTRACT_MISMATCH',
            `dsh-mywork: the claim of task "${admission.taskId}" recorded attempt "${attemptId}" that the store does not hold`,
            { details: { operationId: meta.operationId, attemptId, reason: 'attempt-not-recorded' } },
          ),
          meta,
        )
      }
      if (attempt.settledAt !== undefined) {
        // §9 idempotency: the operation already ran, so the answer is what was
        // recorded — no worktree, no snapshot, no session is touched again. The
        // one call made is the read-only observation of the session the settled
        // attempt ran in, which the owner still holds (§22).
        const sessionId = await observeSession(runId, meta, options)
        return settle({
          attemptId,
          meta,
          runId,
          frozen: admission.frozen,
          artifactRefs: Object.freeze([]),
          outcome: outcomeOfState(attempt.state) ?? 'failed',
          ...(sessionId === undefined ? {} : { sessionId }),
          reused: true,
        })
      }
      // Full T09 (ADR028; plan 28 §B3): the plan the claim recorded is the
      // authority; the admission's work type is only the launch's observation of
      // the task. They are compared **after** the claim and **before** the
      // worktree/session path: a disagreement means the task's metadata moved
      // between the claim and the launch (or the adopted attempt was planned under
      // another type), and running it would execute a plan the task no longer
      // declares. The refusal is the core's typed `CAPABILITY_UNSUPPORTED`
      // (`work-type-plan-mismatch` / `work-type-unreadable`). The attempt is **not**
      // settled here: it was claimed, not run — the same rule `AttemptLaunch`
      // states for a refused launch, and the §49 reaper owns the row from here.
      const planMismatch = workTypePlanMismatch(attempt.workType, undefined, admission.workType, undefined)
      if (planMismatch !== undefined) return fail(planMismatch, meta)
      const base: Omit<SettlementInput, 'outcome' | 'reused'> = {
        attemptId,
        meta,
        runId,
        frozen: admission.frozen,
        artifactRefs: Object.freeze([]),
      }
      const plan = resolveWorkTypePlan(attempt.workType)
      const needsWorktree = requiresWorktree(plan)
      let worktree: WorktreeRef | undefined
      let workspacePath: string
      if (needsWorktree) {
        const prepared = await prepareWorktree(admission, attemptId, meta, options)
        if (!prepared.ok) return refuse(base, prepared.error)
        worktree = worktreeRefOf(prepared.value)
        workspacePath = worktree.path
      } else {
        const stray = readStoredWorktreeRow(attemptId)
        if (stray !== undefined) {
          return refuse(
            base,
            new MyWorkError(
              'CONTRACT_MISMATCH',
              `dsh-mywork: attempt "${attemptId}" has plan "${plan.execution}" and must not bind worktree "${stray.path}"`,
              { details: { attemptId, path: stray.path, reason: 'unexpected-worktree-for-no-worktree-plan' } },
            ),
          )
        }
        const root = admission.workspaceRoot
        if (typeof root !== 'string' || root.trim() === '') {
          return refuse(
            base,
            new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: attempt "${attemptId}" requires workspaceRoot for "${plan.execution}"`, {
              details: { attemptId, reason: 'workspace-root-missing' },
            }),
          )
        }
        workspacePath = root
      }
      // An attempt this path already froze — a continuation that adopted a live
      // attempt (`AttemptLaunch.resume`, R-81) — keeps the context it was frozen
      // with, read through the resume path's checks; the fabric is asked only for
      // an attempt that has none stored yet.
      const stored = readStoredContext(attempt, meta)
      if (!stored.ok) return refuse({ ...base, ...(worktree === undefined ? {} : { worktree }) }, stored.error)
      const snapshot = stored.value === undefined
        ? await materializeContext(attempt, workspacePath, admission.frozen, meta, options)
        : ok(stored.value, meta)
      if (!snapshot.ok) return refuse({ ...base, ...(worktree === undefined ? {} : { worktree }) }, snapshot.error)
      const withSnapshot: Omit<SettlementInput, 'outcome' | 'reused'> = {
        ...base,
        ...(worktree === undefined ? {} : { worktree }),
        artifactRefs: Object.freeze([snapshot.value.ref]),
      }
      // §21.1, §21.7: the session is shown the stored snapshot, rendered once, and
      // the record of what it was shown is computed from the same text.
      const rendered = renderFrozen(snapshot.value, attemptId, meta)
      if (!rendered.ok) return refuse(withSnapshot, rendered.error)
      const prompt = composeAttemptPrompt(
        buildAttemptPrompt(
          { taskId: admission.taskId, attemptId, instructions: admission.instructions },
          worktree,
          workspacePath,
        ),
        rendered.value,
      )
      const shown = { ...withSnapshot, contextPayload: payloadRecord(snapshot.value, rendered.value, prompt) }
      const ran = await startSession(
        attempt,
        runId,
        worktree,
        workspacePath,
        admission.scope,
        admission.frozen,
        prompt,
        meta,
        options,
      )
      if (!ran.ok) return refuse(shown, ran.error)
      if (isAttemptRunStateUnknown(ran.value)) return unknownEnd(attempt, ran.value, shown)
      if (isAttemptRunYielded(ran.value)) return yielded(attempt, ran.value, shown)
      return finishRun(attempt, worktree, ran.value, shown)
    },

    async resumeAttempt(
      request: WorkerResumeRequest,
      options: WorkerRunOptions = {},
    ): Promise<Result<AttemptRunReport>> {
      requireResume(request)
      const meta = request.meta
      const attempt = attemptById(request.attemptId)
      if (attempt === undefined) {
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: no attempt "${request.attemptId}" to resume`, {
            details: { attemptId: request.attemptId, reason: 'attempt-not-found' },
          }),
          meta,
        )
      }
      const runId = attemptRunId(attempt.id)
      // Full T09 (plan 28 §B3): a resume runs under the plan the attempt recorded.
      // A durable plan whose execution this deployment cannot run is a typed
      // capability refusal **before** the worktree is resolved or a session
      // adopted.
      const planRefusal = workTypePlanRefusal(attempt.workType)
      if (planRefusal !== undefined) return fail(planRefusal, meta)
      // A waiting attempt is continued only by an answer delivery that has
      // already moved it to `running`. Any other caller is refused: observing or
      // settling it here would be the automatic repeat plan §7.4 forbids.
      if (attempt.state === 'waiting-human') {
        return fail(
          new MyWorkError(
            'TASK_CONFLICT',
            `dsh-mywork: attempt "${attempt.id}" is waiting for a person and is not observed`,
            { details: { attemptId: attempt.id, state: attempt.state, reason: 'attempt-waiting' } },
          ),
          meta,
        )
      }
      if (attempt.settledAt !== undefined) {
        const sessionId = await observeSession(runId, meta, options)
        return settle({
          attemptId: attempt.id,
          meta,
          runId,
          frozen: request.frozen,
          artifactRefs: Object.freeze([]),
          outcome: outcomeOfState(attempt.state) ?? 'failed',
          ...(sessionId === undefined ? {} : { sessionId }),
          reused: true,
        })
      }
      const base: Omit<SettlementInput, 'outcome' | 'reused'> = {
        attemptId: attempt.id,
        meta,
        runId,
        frozen: request.frozen,
        artifactRefs: Object.freeze([]),
      }
      const plan = resolveWorkTypePlan(attempt.workType)
      const needsWorktree = requiresWorktree(plan)
      let worktree: WorktreeRef | undefined
      let workspacePath: string | undefined
      if (needsWorktree) {
        if (worktrees === undefined) {
          return refuse(
            base,
            new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: attempt "${attempt.id}" requires a worktree, but no worktree port is composed`, {
              details: { attemptId: attempt.id, reason: 'worktrees-unavailable' },
            }),
          )
        }
        // `resolve`, never `prepare`: the attempt owns exactly one worktree, and a
        // restart that created a second one would be the duplicate this path exists
        // to prevent.
        const resolved = await call('worktrees.resolve', meta, () =>
          worktrees.resolve(attempt.id, meta, callOptions(options)),
        )
        if (!resolved.ok) return refuse(base, resolved.error)
        worktree = worktreeRefOf(resolved.value)
        workspacePath = worktree.path
      } else {
        const stray = readStoredWorktreeRow(attempt.id)
        if (stray !== undefined) {
          return refuse(
            base,
            new MyWorkError(
              'CONTRACT_MISMATCH',
              `dsh-mywork: attempt "${attempt.id}" has plan "${plan.execution}" and must not bind worktree "${stray.path}"`,
              { details: { attemptId: attempt.id, path: stray.path, reason: 'unexpected-worktree-for-no-worktree-plan' } },
            ),
          )
        }
        workspacePath = request.workspaceRoot
      }
      // The context is the one the attempt was frozen with, read from its
      // artifact: a resume never asks the fabric again (§21.7, §35).
      const snapshot = readFrozenContext(attempt, meta)
      if (!snapshot.ok) return refuse({ ...base, ...(worktree === undefined ? {} : { worktree }) }, snapshot.error)
      const withSnapshot: Omit<SettlementInput, 'outcome' | 'reused'> = {
        ...base,
        ...(worktree === undefined ? {} : { worktree }),
        artifactRefs: Object.freeze([snapshot.value.ref]),
      }
      const rendered = renderFrozen(snapshot.value, attempt.id, meta)
      if (!rendered.ok) return refuse(withSnapshot, rendered.error)
      const adopted = await adoptSession(
        attempt,
        runId,
        worktree,
        workspacePath,
        request.scope,
        request.frozen,
        request.prompt,
        { frozen: snapshot.value, rendered: rendered.value },
        meta,
        options,
      )
      const shown = { ...withSnapshot, contextPayload: adopted.payload }
      if (!adopted.ran.ok) return refuse(shown, adopted.ran.error)
      if (isAttemptRunStateUnknown(adopted.ran.value)) return unknownEnd(attempt, adopted.ran.value, shown)
      if (isAttemptRunYielded(adopted.ran.value)) return yielded(attempt, adopted.ran.value, shown)
      return finishRun(attempt, worktree, adopted.ran.value, shown)
    },
  })
}
