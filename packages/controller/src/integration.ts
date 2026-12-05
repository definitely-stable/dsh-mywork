/**
 * The deployment's composition of the integrator (step 7, `W-INTEGRATE`; §9, §19, §48).
 *
 * `createIntegrator` (`packages/execution/src/integrator.ts:573`) was written with
 * every dependency injected and, until this module existed, no line of
 * `packages/**` supplied any of them: it was constructed only by tests. Three of
 * the ports it asks for have no implementation anywhere in the repository, and
 * this module is where each of them is built out of durable state:
 *
 * - **`IntegrationRecordPort`** answers the four questions the admission and the
 *   finalize ask. The attempt's identity comes from the attempt table, read
 *   through `execution`'s own `readAttempt` (`packages/execution/src/store.ts:389`);
 *   its directory and its base commit come from the worktree registry
 *   (`WorktreePort.resolve`), which is the only component that may speak for a
 *   checkout; the artifact under review — `headSha` and `diffHash` — comes from the
 *   review claim the queue holds for that attempt (`ReviewQueue.queueOf`), because
 *   the `attempt` table stores neither (R-74); and the target branch's head comes
 *   from `GitPort.resolveHead` of the deployment's shared checkout, which is the
 *   value `IntegrationSubject.targetHeadSha` exists to compare against.
 * - **`IntegrationGatePort`** is a bridge, not a second gate runner (D2). The
 *   integrator asks the *workspace's policy* of `{workspaceId, cwd, strict}`
 *   (`integrator.ts:291`) while `AttemptGatePort` is asked for a run pinned to an
 *   exact head (`packages/contracts/src/verification.ts:221`). The bridge names
 *   the pin — `GitPort.resolveHead(request.cwd)` — and the attempt the run belongs
 *   to, which it reads from the integration ledger row of the operation identity
 *   the integrator passed. Nothing is invented: `strict` has no field in
 *   `AttemptGateRequest`, so it is not forwarded; the policy's own strictness (and
 *   the `required` flag of each gate) is the workspace's decision.
 * - **`IntegrationEscalationPort`** is the writer of `needs-attention` and of the
 *   `HumanDecision` request (D3). The graph move is deduplicated by a fresh read
 *   exactly as `createStallEscalator` does it (`packages/execution/src/stall.ts:347`)
 *   — a task already there is `already` and writes nothing — and the two durable
 *   records are written through {@link IntegrationAttentionWriter}, the deployment's
 *   own seam for them. Neither method waits for a human: both return markers
 *   (`Q-19`).
 *
 * **Idempotency is the integrator's**, not this module's: `integrate` and
 * `finalize` are keyed by `meta.operationId`, the insert is
 * `ON CONFLICT (operation_id) DO NOTHING`, a settled operation replays its recorded
 * outcome, and every later write re-states the state it read
 * (`packages/execution/src/integration-schema.ts:256`, `:314`). What this module
 * adds is the *record* of each call, so a repeat is visible as a repeat and the
 * §16.2 event is claimed only when the transition it names actually happened —
 * {@link INTEGRATION_EVENT_BY_STATE} is attached to a call that moved the task to
 * `done`, never to one that replayed it.
 *
 * Nothing here spawns a process, opens a repository, or reads a clock of its own:
 * git arrives as a port, time as a port, and the only import outside the workspace
 * packages is the type surface of the store. `packages/execution` stays on
 * `node:crypto`.
 * @module
 */

import {
  COMMAND_RECEIPT_SCHEMA, DESIGN_DOC_SCHEMA, MANUAL_RECEIPT_SCHEMA, MYWORK_ERROR_CODES,
  REVIEW_TERMINAL_STATES, VERIFICATION_NAMES, WEB_CITATION_SCHEMA,
  resolveWorkTypePlan,
  type ArtifactKind,
  type ArtifactPublishPort,
  type AttemptGatePort,
  type AttemptGateRequest,
  type AttemptId,
  type AttemptRecord,
  type ClockPort,
  type EpochMs,
  type FinishAcceptanceState,
  type FinishCriteriaFacts,
  type FinishCriteriaPort,
  type GateRunResult,
  type GitCallOptions,
  type GitCommitRequest,
  type GitLandOutcome,
  type GitLandRequest,
  type GitPort,
  type IntegrationStrategy,
  type MyWorkErrorCode,
  type MyWorkErrorShape,
  type NeedsAttentionReason,
  type OperationMeta,
  type ControllerEpoch,
  type Result,
  type Review,
  type SchedulerEventType,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type TaskState,
  type VerificationName, type WorkAcceptancePort,
  type WorktreePort,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  acceptanceFromDecision,
  canTransitionTask,
  defineOperationMeta,
  fail,
  ok,
} from '@dsh-mywork/core'
import {
  createIntegrator,
  isIntegrationTerminal,
  latestIntegrationOperationsForTasks,
  readAttempt,
  readIntegrationOperation,
  readLiveAttempt,
  type IntegrationAttentionRequest,
  type IntegrationApproval,
  type IntegrationApprovalPort,
  type IntegrationCommand,
  type IntegrationDecisionRequest,
  type IntegrationEscalationPort,
  type IntegrationFinalizeCommand,
  type IntegrationGatePort,
  type IntegrationGateRequest,
  type IntegrationOperationRecord,
  type IntegrationOutcome,
  type IntegrationRecordPort,
  type IntegrationResumeCommand,
  type IntegrationState,
  type IntegrationSubject,
  type Integrator,
  type ReviewClaim,
  type ReviewQueue,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import type { HumanDecisionStore } from './human-decision-store.ts'
import { WORK_ACCEPTANCE_GATE } from './work-acceptance.ts'
/**
 * The §16.2 event the finalization of a task produces.
 *
 * A task that reaches `done` is a dependency that has closed, and the transition
 * that writes it is `packages/execution/src/integrator.ts:1104` — the guarded
 * `graph.transition({ to: 'done' })` of `finalizeRow`. The literal sits on its own
 * declaration line because the producer inventory
 * (`packages/controller/src/scheduler-events.ts`) anchors to the line that carries
 * it *in code*, the same device `attempt-launch.ts:88-95` uses for `agent.idle`
 * and `agent.failed`.
 *
 * The record of a call carries the event only when that transition ran: a repeat
 * of a settled `operationId` replays the recorded outcome and moves nothing, so it
 * produces nothing.
 */
export const INTEGRATION_EVENT_BY_STATE: Readonly<Record<'finalized', SchedulerEventType>> = Object.freeze({
  finalized: 'dependency.closed',
})

/** Correlation every record of this composition carries. */
export const INTEGRATION_CORRELATION_ID = 'integration'

/** Size of the retained window of {@link IntegrationRecord}s. */
export const INTEGRATION_CAPACITY = 64

/** The §28 state a task an integration could not finish is left in. */
const ATTENTION_STATE: TaskState = 'needs-attention'

/**
 * Detail key that marks a failure as "a seam this deployment did not compose".
 *
 * The two are different facts and a caller acts on them differently: a refusal is
 * a decision the integrator reached about the work, while a missing seam is a fact
 * about the deployment that would refuse the same work on every attempt. The
 * integrator passes port failures through verbatim, so the marker survives into
 * the caller's `Result` and into the record of the call.
 */
const SEAM_DETAIL = 'integrationSeam'

/**
 * Where the deployment keeps the two durable artefacts of an escalation.
 *
 * The production carrier uses `HumanDecision` and attention evidence. This module
 * states the two writes — one for
 * the board row the reason belongs to, one for the question a human answers — and
 * the deployment answers with its carrier's own marker. Both are **required**: an
 * integration that could settle `needs-attention` with nothing written down would
 * be the silence §28 exists to prevent.
 *
 * Both methods must be non-blocking. They answer with a marker, never with an
 * answer from a human, so no path of the integrator can hold a session open
 * waiting for one (`Q-19`).
 */
export interface IntegrationAttentionWriter {
  /**
   * Record that a task needs attention.
   * @param request - task, attempt, closed-catalogue reason, and the detail.
   * @param meta - operation identity carried by the result.
   * @returns the marker of the row the carrier wrote.
   */
  attention(request: IntegrationAttentionRequest, meta: OperationMeta): Promise<Result<string>>
  /**
   * File a request for a human decision (`D14`, `MW-030`).
   * @param request - task, attempt, question, and the answers that may be given.
   * @param meta - operation identity carried by the result.
   * @returns the marker of the requested decision.
   */
  decision(request: IntegrationDecisionRequest, meta: OperationMeta): Promise<Result<string>>
}

/** Everything the composition reads and writes through. */
export interface IntegrationCompositionDeps {
  /** Durable lease ownership, independent of whether new work is admitted. */
  readonly controllerEpoch: () => ControllerEpoch | undefined
  /**
   * The open controller store, resolved per call.
   *
   * A resolver rather than an instance because the store exists only while this
   * controller leads: the surface this module publishes outlives one leadership,
   * and a captured store would keep integrating through a database the next
   * leadership already closed.
   */
  readonly store: () => MyWorkStore | undefined
  /** Task graph the final transition writes through and the escalation reads. */
  readonly graph: TaskGraphPort
  /** The review queue: the only source of the artifact an approval is bound to. */
  readonly queue: () => ReviewQueue | undefined
  /**
   * Git port of the deployment, resolved per call. The composition never spawns a
   * process of its own; a deployment that composes none refuses every read the
   * integrator asks for.
   */
  readonly git: () => GitPort | undefined
  /**
   * The gates the workspace's policy runs through. Resolved per call for the same
   * reason as the store: the runner is bound to the store the deployment holds.
   */
  readonly gates: () => AttemptGatePort | undefined
  /** Where `needs-attention` and the human decision request are recorded. */
  readonly attention: IntegrationAttentionWriter
  /**
   * Where the human approval of one integration is filed and read (`T05-D2a`).
   *
   * Required, like the integrator's own `approval` dependency: there is no
   * integration without a human gate in this build, and a composition that forgot
   * the carrier must fail where it is wired rather than land Git work nobody
   * approved. The production carrier is
   * `createIntegrationApproval` (`./integration-approval.ts`).
   */
  readonly approval: IntegrationApprovalPort
  /**
   * Where the completion path reads the finish-criteria facts of a task (T09,
   * ADR028; plan 26 §B4).
   *
   * Required, like {@link approval}: no work type reaches `done` without verified
   * finish criteria, and a composition that forgot the port must fail where it is
   * wired rather than integrate without the last gate. The production
   * implementation is {@link createEvidenceFinishCriteria}, which reads the
   * stored artifact kinds and projects the deployment's own test evidence; a test
   * composes a fake that states the facts it wants.
   */
  readonly finishCriteria: FinishCriteriaPort
  /**
   * Where a non-Git plan's separate human acceptance is asked for and read (full
   * T09, plan 28 §D1/D2).
   *
   * Required, like {@link finishCriteria}: every non-Git plan in this build needs
   * an answered acceptance before `done`, so a composition that forgot the port
   * must fail where it is wired rather than integrate work nobody can accept.
   */
  readonly acceptance: WorkAcceptancePort
  /**
   * Where a non-Git plan publishes its approved deliverable (full T09, plan 28
   * §D1).
   *
   * Required, like {@link acceptance}: a non-Git integration's durable effect is
   * the immutable publication, so a composition that cannot record one must fail
   * at wiring instead of reaching `done` with no publication.
   */
  readonly publication: ArtifactPublishPort
  /** Time source; a fake clock keeps every record deterministic in tests. */
  readonly clock: ClockPort
  /**
   * Version the allocator gave the integration migration (`D08`, `F-63`), resolved
   * per call: it is allocated while the store is opened, not at composition time.
   */
  readonly integrationSchemaVersion: () => number | undefined
  /**
   * The shared checkout of the deployment: the directory the target branch is
   * integrated into.
   *
   * This is `AttemptIsolation.repository` (`packages/controller/src/app.ts:451`),
   * and it is the only path that may serve as
   * {@link IntegrationSubject.targetPath} — a worktree of an attempt is not the
   * branch the result lands on (§19).
   */
  readonly checkout: string
  /**
   * The worktree registry of the deployment. Absent means no attempt of this
   * deployment has an isolated checkout, and every `read` refuses with a named
   * seam rather than guessing a directory.
   */
  readonly worktrees?: WorktreePort
  /** Write one line per record to stderr. Default false. */
  readonly diagnostics?: boolean
}

/** What became of one integration call. */
export type IntegrationRunOutcome =
  /** The call ran the whole path and the task reached a settled state. */
  | 'integrated'
  /** The call finished an operation a crash left behind. */
  | 'finalized'
  /** The call filed or re-read the human approval, which is still pending. */
  | 'waiting'
  /** The integrator refused the work, with a reason of its own catalogue. */
  | 'refused'
  /** A seam this deployment did not compose was needed; nothing was attempted. */
  | 'deferred'
  /** The call threw: a malformed command, or a port outside its contract. */
  | 'failed'

/** One integration call, as the surface records it. */
export interface IntegrationRecord {
  /** Clock reading of the record. */
  readonly at: EpochMs
  /** Operation identity of the call; `''` when the command carried none. */
  readonly operationId: string
  /** Task the operation was about, when the ledger knows one. */
  readonly taskId?: TaskId
  /** Attempt whose result was integrated, when the ledger knows one. */
  readonly attemptId?: AttemptId
  /** What became of the call. */
  readonly outcome: IntegrationRunOutcome
  /** Where the operation stands in its own lifecycle after the call. */
  readonly state?: IntegrationState
  /** §42 code of a refusal, or of the failure that stopped the call. */
  readonly code?: string
  /** Human-readable reason. */
  readonly reason: string
  /**
   * The human approval the call read, when it reached the gate.
   *
   * A pending one is what makes the outcome `waiting`: the operation is still
   * `landing`, the task is still `approved`, and neither the graph nor the
   * repository was touched. A replay of a settled operation reads only the ledger
   * and carries none.
   */
  readonly approval?: IntegrationApproval
  /**
   * §16.2 event the call produced. Present only when this call performed the
   * transition into `done`; a replay of a settled operation produces none.
   */
  readonly event?: SchedulerEventType
}

/** Counters over every call this composition made, evictions included. */
export interface IntegrationStats {
  /** Calls that reached a settled state through `integrate`. */
  readonly integrated: number
  /** Calls that finished an earlier operation through `finalize`. */
  readonly finalized: number
  /** Calls that left the operation waiting for its human approval. */
  readonly waiting: number
  /** Calls the integrator refused. */
  readonly refused: number
  /** Calls stopped by a seam this deployment did not compose. */
  readonly deferred: number
  /** Calls that threw. */
  readonly failed: number
  /** Records the ring still holds. */
  readonly retained: number
  /** Records later ones evicted; not calls that were lost. */
  readonly evicted: number
  /** Every code ever recorded, counted. */
  readonly byCode: Readonly<Record<string, number>>
}

/** The integrator, composed from durable state and callable by the deployment. */
export interface IntegrationComposition {
  /** Admit, land, gate, and finalize one approved attempt. Idempotent per `operationId`. */
  integrate(command: IntegrationCommand): Promise<Result<IntegrationOutcome>>
  /** Finish an admitted operation: move the task to `done`, exactly once. */
  finalize(command: IntegrationFinalizeCommand): Promise<Result<IntegrationOutcome>>
  /**
   * Re-enter an integration that settled in `needs-attention` (T08-E).
   *
   * The recovery command owns every binding and the fresh approval; this method
   * is only the integrator's own ledger verb, delegated through the same resolved
   * composition the other two use.
   */
  resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationOutcome>>
  /** Read the ledger row of one operation, for an operator or a surface. */
  operation(operationId: string): IntegrationOperationRecord | undefined
  /**
   * The task's latest integration operation, settled ones included.
   *
   * The board's attention facts read this to learn whether a task's trigger came
   * from integration (the row records its own `attentionReason`) and whether the
   * integration already recorded a commit (T08-A2). It is the task-scoped half of
   * {@link operation} and returns `undefined` for a task that has no operation at
   * all — the same "no fact" answer as an unreadable store.
   */
  operationForTask(taskId: TaskId): IntegrationOperationRecord | undefined
  /**
   * The latest integration operation of each given task, in **one statement**
   * (T10).
   *
   * The batched form of {@link operationForTask}, for the board's facts read: one
   * query over the ledger's task index, newest row per task, instead of one
   * statement per card. A task with no operation has no entry.
   * @param taskIds - tasks whose latest operation is wanted.
   */
  operationsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, IntegrationOperationRecord>
  /** The retained records, oldest first. */
  entries(): readonly IntegrationRecord[]
  /** A frozen snapshot of the counters. */
  stats(): IntegrationStats
}

/**
 * Identity the composition answers with when a caller supplied none.
 *
 * A malformed command is a programming error and the integrator throws for it
 * (`integrator.ts:1238`); this meta exists only so a seam refusal can be *answered
 * with a `Result`* on the way to that throw, instead of becoming a second failure
 * mode of its own.
 */
const PLACEHOLDER_META: OperationMeta = defineOperationMeta({
  operationId: 'integration-command',
  correlationId: INTEGRATION_CORRELATION_ID,
})

/** Human-readable message of anything thrown by a port. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/**
 * The §42 shape of a thrown value, when it carries a code of the closed catalogue.
 *
 * The check reads `code` structurally rather than through `instanceof`, because
 * every package here bundles its dependencies and an adapter that refuses carries
 * its own copy of the error class (`integrator.ts:510` does the same).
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
 * The failure shape of anything thrown by a port or a store.
 *
 * A typed refusal is passed through untouched — an adapter's `TASK_CONFLICT` is
 * the fact the caller branches on — and an untyped throw is answered with the code
 * this layer owns for the call it was making, carrying the original message.
 * @param error - the thrown value.
 * @param what - the call that threw, for the message.
 * @param fallback - code to use when the value carries none of the catalogue.
 */
function thrownShape(error: unknown, what: string, fallback: MyWorkErrorCode): MyWorkErrorShape {
  const carried = refusalShape(error)
  if (carried !== undefined) return carried
  return Object.freeze({
    code: fallback,
    message: `dsh-mywork: ${what} failed without a typed code: ${messageOf(error)}`,
    details: Object.freeze({ what }),
  })
}

/** The newest claim that names one attempt, preferring an approved one. */
function claimFor(claims: readonly ReviewClaim[], attemptId: AttemptId): ReviewClaim | undefined {
  const mine = claims.filter(claim => claim.attemptId === attemptId)
  if (mine.length === 0) return undefined
  const approved = mine.filter(claim => claim.state === 'approved')
  const pool = approved.length === 0 ? mine : approved
  let newest = pool[0] as ReviewClaim
  for (const claim of pool) {
    if (claim.requestedAt > newest.requestedAt) newest = claim
    else if (claim.requestedAt === newest.requestedAt && claim.reviewId > newest.reviewId) newest = claim
  }
  return newest
}

/**
 * The §18.3 review contract value of one claim, for the integrator's admission.
 *
 * Three fields need a word. `artifact` is set unconditionally, as the queue's own
 * `toReview` does (`review-queue.ts:1240`), because it is the claim's
 * `headSha`/`diffHash` verbatim and never a second reading of the checkout. A
 * review nobody holds has no reviewer, and `reviewerId` is required by the
 * contract: the empty string is how this projection says "none" instead of naming
 * an identity that did not review anything (§13.2 refuses a fabricated reviewer),
 * and the integrator reads only `state` and `artifact` before a queued claim is
 * refused by its state. `findings` is left absent: the queue's summary of a
 * verdict is its own projection and is not exported, and the integrator never
 * reads it — an invented summary would be worse than an absent optional.
 * @param claim - the stored claim.
 * @returns the review value.
 */
function toReview(claim: ReviewClaim): Review {
  return Object.freeze({
    id: claim.reviewId,
    taskId: claim.taskId,
    attemptId: claim.attemptId,
    reviewerId: claim.reviewerId ?? '',
    state: claim.state,
    revision: claim.revision,
    requestedAt: claim.requestedAt,
    artifact: Object.freeze({ headSha: claim.headSha, diffHash: claim.diffHash }),
    ...(claim.settledAt === undefined ? {} : { settledAt: claim.settledAt }),
  })
}

/** What the graph did about the state the escalation names. */
type AttentionMove =
  /** The task already carried the state; no second transition was written. */
  | 'already'
  /** This call moved the task into the state. */
  | 'moved'
  /** The task's state has no edge into it (a terminal task, or `changes-requested`). */
  | 'no-edge'
  /** The graph could not be read. */
  | 'unavailable'
  /** The graph refused the transition with a code of its own. */
  | 'refused'

/**
 * The metadata one escalation transition carries.
 *
 * `OperationMeta` is the identity every mutation needs; the extra fields are what
 * make the transition readable after the fact — which catalogue reason produced
 * it, which attempt the request named, and the line for a human. It is the same
 * shape `createStallEscalator` writes (`packages/execution/src/stall.ts:286`), so
 * one operator query reads both escalations the same way.
 */
interface AttentionTransitionMeta extends OperationMeta {
  /** Catalogue reason of the escalation. */
  readonly reason: NeedsAttentionReason
  /** Attempt the escalation is about. */
  readonly attemptId: AttemptId
  /** One line for the event log: what the integrator saw. */
  readonly detail: string
}

/**
 * Everything the evidence-backed finish-criteria provider reads through.
 *
 * A resolver rather than a store instance for the same reason every other seam in
 * this composition is one: the controller store exists only while this leadership
 * holds it, and a captured instance would keep reading a database the next
 * leadership already closed.
 */
export interface EvidenceFinishCriteriaDeps {
  /** The open controller store the artifact rows and the integration ledger live in. */
  readonly store: () => MyWorkStore | undefined
  /**
   * The decision reader the acceptance projection reads through (full T09, plan
   * 28 §D2).
   *
   * The newest `work-acceptance` decision of the task is projected onto the
   * closed `FinishAcceptanceState` with `acceptanceFromDecision`, so the pure
   * finish evaluator keeps one acceptance vocabulary. Absent keeps the pre-T09
   * `acceptance: 'none'` projection — the documented back-compatibility state of
   * the harnesses that composed this provider before the non-Git runtime existed;
   * the production application always passes one.
   */
  readonly decisions?: (store: MyWorkStore) => HumanDecisionStore
  /**
   * Clock the `pending → expired` projection is anchored to.
   *
   * Read only together with {@link decisions}: an acceptance whose deadline has
   * passed reports `expired` before the expiry sweep writes it, exactly as the
   * acceptance port projects it. Absent means the pending decision is reported as
   * `pending` (the sweep's state is then the only expiry signal).
   */
  readonly clock?: Pick<ClockPort, 'now'>
  /**
   * Whether stored evidence payloads, recorded gates, and review verdicts are
   * inspected to populate `FinishCriteriaFacts.verified`, so
   * `evaluateFinishCriteria` enforces all declared {@link VerificationName}
   * rules. Default `true` (D-31-5); `false` is the explicit historical opt-out.
   */
  readonly enforceVerification?: boolean
}

/** Durable evidence inputs evaluated to derive satisfied {@link VerificationName}s. */
export interface StoredVerificationInput {
  readonly present: ReadonlySet<ArtifactKind>
  readonly payloadsByKind: ReadonlyMap<ArtifactKind, readonly Record<string, unknown>[]>
  readonly recordedGates: readonly { readonly id?: unknown; readonly verdict?: unknown }[]
  readonly hasApprovedReview: boolean
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function decodeJsonRecord(bytes: unknown, contentType: unknown): Record<string, unknown> | undefined {
  const mime = typeof contentType === 'string' ? contentType.toLowerCase().split(';')[0]?.trim() ?? '' : ''
  if (mime !== '' && !mime.includes('json')) return undefined
  if (!(bytes instanceof Uint8Array)) return undefined
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function validDesignDocs(input: StoredVerificationInput): readonly Record<string, unknown>[] {
  return (input.payloadsByKind.get('design-doc') ?? []).filter(doc =>
    doc['schema'] === DESIGN_DOC_SCHEMA
    && asNonEmptyString(doc['title']) !== undefined
    && asNonEmptyString(doc['body']) !== undefined,
  )
}

function hasValidMarkdownLinks(body: string): boolean {
  if (/\[[^\]]+\]\(\s*\)/.test(body)) return false
  const urls = body.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)
  for (const match of urls) {
    const target = match[1] ?? ''
    if (/^[a-z]+:/i.test(target) && !/^https?:\/\/\S+/i.test(target)) return false
  }
  return true
}

/**
 * Derive every ADR028 {@link VerificationName} honestly proven by stored
 * artifacts, gate runs, and review approvals.
 */
export function evaluateStoredVerifications(input: StoredVerificationInput): readonly VerificationName[] {
  const passingGate = (name: string): boolean => input.recordedGates.some(gate =>
    gate.verdict === 'pass'
    && typeof gate.id === 'string'
    && (gate.id === name || gate.id.startsWith(`${name}:`) || gate.id.startsWith(`${name}-`)),
  )

  const citations = (input.payloadsByKind.get('web-citation') ?? []).filter(row =>
    row['schema'] === WEB_CITATION_SCHEMA
    && asNonEmptyString(row['url']) !== undefined
    && asNonEmptyString(row['content']) !== undefined,
  )
  const workerReports = input.payloadsByKind.get('worker-report') ?? []
  const reportHasCitations = workerReports.some(report => Array.isArray(report['citations']) && report['citations'].length > 0)
  const reviewVerdicts = input.payloadsByKind.get('review-verdict') ?? []
  const verdictSupportsClaims = reviewVerdicts.some(verdict =>
    asNonEmptyString(verdict['justification']) !== undefined
    && (!Array.isArray(verdict['unverified']) || verdict['unverified'].length === 0),
  )
  const docs = validDesignDocs(input)
  const manualReceipts = (input.payloadsByKind.get('manual-receipt') ?? []).filter(row =>
    row['schema'] === MANUAL_RECEIPT_SCHEMA
    && Array.isArray(row['checklist'])
    && row['checklist'].length > 0
    && row['checklist'].every(item => asNonEmptyString(item) !== undefined),
  )
  const commandReceipts = (input.payloadsByKind.get('command-receipt') ?? []).filter(row =>
    row['schema'] === COMMAND_RECEIPT_SCHEMA && asNonEmptyString(row['command']) !== undefined,
  )

  const predicates: Readonly<Record<VerificationName, boolean>> = {
    build: passingGate('build'),
    test: passingGate('test'),
    boundary: passingGate('boundary'),
    'source-citation': citations.length > 0 || reportHasCitations,
    'claim-support': input.hasApprovedReview || verdictSupportsClaims,
    'data-provenance': input.present.has('worker-report') && (input.present.has('context-snapshot') || citations.length > 0),
    structure: docs.some(doc => /^#+\s+\S|\n\n/m.test(String(doc['body']))),
    terminology: docs.some(doc => !/\b(TODO|TBD|FIXME)\b/i.test(`${String(doc['title'])}\n${String(doc['body'])}`)),
    'link-check': docs.some(doc => hasValidMarkdownLinks(String(doc['body']))),
    'operator-attested-checklist': manualReceipts.length > 0,
    'command-receipt': commandReceipts.length > 0,
  }
  return Object.freeze(VERIFICATION_NAMES.filter(name => predicates[name]))
}

/**
 * SQL: the distinct evidence kinds stored for one attempt, plus the task-level
 * evidence that names no attempt (a published `design-doc`, a `manual-receipt`).
 *
 * Attempt-scoped on purpose: a kind that only a *previous* attempt of the same
 * task produced must not satisfy this attempt's criteria, while evidence the work
 * type allows at task level (ADR028's publish path) has no attempt to name.
 */
const EVIDENCE_KINDS_SQL =
  'SELECT DISTINCT kind FROM artifacts WHERE (attempt_id = ? OR (task_id = ? AND attempt_id IS NULL))'

/**
 * Derived-copy rows are inspection evidence, never live workflow evidence.
 * A row with an `artifact_import` provenance row is excluded even if an older
 * build imported it while still copying source task/attempt ids.
 */
const IMPORTED_EVIDENCE_FILTER =
  ' AND NOT EXISTS (SELECT 1 FROM artifact_import i WHERE i.artifact_id = artifacts.artifact_id)'

/**
 * Whether a recorded gate run admits the head it ran against.
 * @param serialized - the operation row's `gates` column, as stored.
 */
function recordedGatesPass(serialized: string | null | undefined): boolean {
  if (serialized === null || serialized === undefined || serialized === '') return false
  try {
    const parsed: unknown = JSON.parse(serialized)
    return Array.isArray(parsed) && parsed.length > 0
      && (parsed as readonly { readonly verdict?: unknown }[]).every(result => result.verdict === 'pass')
  } catch {
    return false
  }
}

/**
 * The production finish-criteria provider (T09, ADR028; plan 26 §B4).
 *
 * It states exactly what this slice can prove, and nothing else:
 *
 * - **`present`** is the set of `ArtifactKind`s the evidence store holds for this
 *   attempt (plus task-level evidence that names no attempt). This is the read the
 *   eight completion checks never made: they re-verify the approval and the gate
 *   run, but they do not look at the Artifact Store.
 * - **`test-report`** is projected from the integration's recorded gate run. This
 *   build has no separate `test-report` writer (R-74: the run stores `gate-result`
 *   rows), and the workspace gate run for the integrated head *is* the test
 *   evidence; the projection is added only when every recorded verdict passed, so
 *   it can never outrun a red gate the finalize also refuses. Its one
 *   non-attempt-scoped reading is deliberate and bounded (T09 review F6): the run
 *   is looked up by the finalize's operation id first and by the task's newest
 *   ledger row only when that id names no row, so a resume whose derived identity
 *   is not the ledger row's cannot lose its own test evidence. The finalize's own
 *   `record.gates` check remains the authority; the projection only states it.
 * - **`acceptance`** is projected from the newest `work-acceptance`
 *   `HumanDecision` when `deps.decisions` is supplied (`deps.clock` anchors the
 *   pending→expired projection). `code` does not need a separate record — its
 *   acceptance is the integration approval the finalize re-verified — and an
 *   `always` work type without an answered decision is refused
 *   `FINISH_CRITERIA_UNMET`.
 *
 * It deliberately does **not** invent the kinds this runtime never produces
 * (`design-doc`, `manual-receipt`, `command-receipt`, `web-citation`): the
 * provider reports their absence through `present` rather than manufacturing it.
 * @param deps - the controller store resolver.
 * @returns the port the integrator's finalize asks for its facts.
 */
export function createEvidenceFinishCriteria(deps: EvidenceFinishCriteriaDeps): FinishCriteriaPort {
  return Object.freeze({
    async factsFor(taskId: TaskId, attemptId: AttemptId, meta: OperationMeta): Promise<Result<FinishCriteriaFacts>> {
      const store = deps.store()
      if (store === undefined) {
        return fail(
          new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the controller store is not open, so the evidence of task "${taskId}" cannot be read`, {
            details: { taskId, attemptId, reason: 'store-unavailable' },
          }),
          meta,
        )
      }
      try {
        const hasImportedEvidence = store.read(reader =>
          reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifact_import'") !== undefined)
        const evidenceFilter = hasImportedEvidence ? IMPORTED_EVIDENCE_FILTER : ''
        const present = new Set<ArtifactKind>()
        for (const row of store.read(reader => reader.all(`${EVIDENCE_KINDS_SQL}${evidenceFilter}`, attemptId, taskId))) {
          const kind = row['kind']
          if (typeof kind === 'string') present.add(kind as ArtifactKind)
        }
        // The operation this finalize belongs to is the ledger row under the
        // operation identity; a resume may carry a derived identity, so the task's
        // newest row is the fallback rather than a silent "no gates ran".
        const gates = store.read(reader => {
          const byOperation = reader.get(
            'SELECT gates FROM integration_operation WHERE operation_id = ?',
            meta.operationId,
          )
          if (byOperation !== undefined) return byOperation['gates'] as string | null
          const latest = reader.get(
            'SELECT gates FROM integration_operation WHERE task_id = ? ORDER BY updated_at DESC, operation_id DESC LIMIT 1',
            taskId,
          )
          return latest === undefined ? undefined : (latest['gates'] as string | null)
        })
        if (recordedGatesPass(gates)) present.add('test-report')
        // T09 (plan 28 §D2): the separate human acceptance is a fact this port now
        // proves instead of hard-coding `none`. The newest `work-acceptance`
        // decision of the task is projected through the one mapping the contract
        // names; a pending decision past its deadline is `expired` before the sweep
        // writes it, so the completion gate never depends on sweep position.
        let acceptance: FinishAcceptanceState = 'none'
        if (deps.decisions !== undefined) {
          const decision = deps.decisions(store).latestDecisionOfGate(taskId, WORK_ACCEPTANCE_GATE)
          acceptance = acceptanceFromDecision(decision?.state)
          if (
            acceptance === 'pending'
            && deps.clock !== undefined
            && decision !== undefined
            && deps.clock.now() >= decision.deadlineAt
          ) {
            acceptance = 'expired'
          }
        }
        let verified: readonly VerificationName[] | undefined
        if (deps.enforceVerification !== false) {
          const payloadsByKind = new Map<ArtifactKind, Record<string, unknown>[]>()
          const artifactRows = store.read(reader => reader.all(
            `SELECT kind, content_type, bytes FROM artifacts WHERE (attempt_id = ? OR (task_id = ? AND attempt_id IS NULL))${evidenceFilter}`,
            attemptId,
            taskId,
          ))
          for (const row of artifactRows) {
            const kind = row['kind']
            if (typeof kind !== 'string') continue
            const decoded = decodeJsonRecord(row['bytes'], row['content_type'])
            if (decoded === undefined) continue
            const list = payloadsByKind.get(kind as ArtifactKind) ?? []
            list.push(decoded)
            payloadsByKind.set(kind as ArtifactKind, list)
          }
          let parsedGates: readonly { readonly id?: unknown; readonly verdict?: unknown }[] = []
          if (typeof gates === 'string' && gates !== '') {
            try {
              const raw: unknown = JSON.parse(gates)
              if (Array.isArray(raw)) parsedGates = raw as readonly { readonly id?: unknown; readonly verdict?: unknown }[]
            } catch {
              parsedGates = []
            }
          }
          const hasApprovedReview = store.read(reader => {
            if (reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'review_claim'") === undefined) {
              return false
            }
            return reader.get("SELECT 1 FROM review_claim WHERE attempt_id = ? AND state = 'approved' LIMIT 1", attemptId) !== undefined
          })
          verified = evaluateStoredVerifications({
            present,
            payloadsByKind,
            recordedGates: parsedGates,
            hasApprovedReview,
          })
        }
        return ok(Object.freeze({
          present: Object.freeze([...present]),
          acceptance,
          ...(verified === undefined ? {} : { verified }),
        }), meta)
      } catch (error) {
        return fail(
          thrownShape(error, `reading the evidence kinds of attempt "${attemptId}"`, 'ADAPTER_UNAVAILABLE'),
          meta,
        )
      }
    },
  })
}

/**
 * Build the integrator over the durable state this deployment holds.
 *
 * The integrator is bound lazily, on the first call, because its dependencies
 * exist only while this controller leads: the store is opened per leadership and
 * the integration migration's version is allocated while it is opened. A call that
 * arrives before either exists is answered with a typed `deferred` refusal, and a
 * store that is replaced (or a version that changes) rebinds the integrator rather
 * than reusing one built over a closed database.
 * @param deps - the store, the ports, the checkout, and the clock.
 * @returns the composition surface.
 * @throws {TypeError} when a dependency is missing or not the shape it declares —
 *   a composition mistake must fail where it was wired, not as an integration.
 */
export function createIntegrationComposition(deps: IntegrationCompositionDeps): IntegrationComposition {
  const { graph, clock } = deps
  if (clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an integration composition needs a clock with now()')
  }
  if (graph === null || typeof graph?.get !== 'function' || typeof graph?.transition !== 'function') {
    throw new TypeError('dsh-mywork: an integration composition needs a task graph with get() and transition()')
  }
  if (
    deps.attention === null
    || typeof deps.attention?.attention !== 'function'
    || typeof deps.attention?.decision !== 'function'
  ) {
    throw new TypeError(
      'dsh-mywork: an integration composition needs an attention writer with attention() and decision()',
    )
  }
  if (
    deps.approval === null
    || typeof deps.approval?.request !== 'function'
    || typeof deps.approval?.read !== 'function'
  ) {
    throw new TypeError(
      'dsh-mywork: an integration composition needs an approval port with request() and read()',
    )
  }
  // T09 (plan 26 §B4): the completion gate is required, not optional. A
  // composition that cannot answer the finish-criteria facts cannot finalize a
  // task, and it must say so where it is wired rather than integrate without the
  // work type's own evidence check.
  if (deps.finishCriteria === null || typeof deps.finishCriteria?.factsFor !== 'function') {
    throw new TypeError(
      'dsh-mywork: an integration composition needs a finish-criteria port with factsFor()',
    )
  }
  // Full T09 (plan 28 §D1): both non-Git ports are required and asserted here, for
  // the same reason as the finish-criteria port above: a composition that cannot
  // ask for the acceptance or record the publication must fail at wiring, never at
  // a `done` nobody can justify.
  if (
    deps.acceptance === null
    || typeof deps.acceptance?.request !== 'function'
    || typeof deps.acceptance?.read !== 'function'
  ) {
    throw new TypeError(
      'dsh-mywork: an integration composition needs a work-acceptance port with request() and read()',
    )
  }
  if (
    deps.publication === null
    || typeof deps.publication?.publishDeliverable !== 'function'
    || typeof deps.publication?.publicationOf !== 'function'
  ) {
    throw new TypeError(
      'dsh-mywork: an integration composition needs an artifact-publication port with publishDeliverable() and publicationOf()',
    )
  }
  if (typeof deps.checkout !== 'string' || deps.checkout.trim() === '') {
    throw new TypeError('dsh-mywork: an integration composition needs the deployment\'s shared checkout path')
  }
  const checkout = deps.checkout
  if (typeof deps.store !== 'function' || typeof deps.queue !== 'function' || typeof deps.git !== 'function') {
    throw new TypeError('dsh-mywork: an integration composition needs store(), queue(), and git() resolvers')
  }
  if (typeof deps.gates !== 'function' || typeof deps.integrationSchemaVersion !== 'function') {
    throw new TypeError('dsh-mywork: an integration composition needs gates() and integrationSchemaVersion() resolvers')
  }
  if (typeof deps.controllerEpoch !== 'function') {
    throw new TypeError('dsh-mywork: an integration composition needs a controllerEpoch() resolver')
  }

  function assertLeadership(meta: OperationMeta): void {
    let current: ControllerEpoch | undefined
    try { current = deps.controllerEpoch() } catch { /* Unreadable ownership fails closed. */ }
    if (current === undefined || current !== meta.controllerEpoch) {
      throw new MyWorkError('LEASE_LOST', 'the integration no longer owns the controller lease', {
        details: { expected: meta.controllerEpoch, current },
      })
    }
  }

  const ring: IntegrationRecord[] = []
  const counters = { integrated: 0, finalized: 0, waiting: 0, refused: 0, deferred: 0, failed: 0, evicted: 0 }
  const byCode = new Map<string, number>()

  /**
   * Record one call: the ring, the counters, and — when asked for — one line.
   *
   * The diagnostic line is written per call rather than per outcome, because the
   * question an operator asks of this surface is "what did the deployment do with
   * the integration it was handed", and a refusal is an answer to it.
   */
  function record(entry: IntegrationRecord): IntegrationRecord {
    const frozen = Object.freeze(entry)
    ring.push(frozen)
    if (ring.length > INTEGRATION_CAPACITY) {
      ring.shift()
      counters.evicted += 1
    }
    counters[frozen.outcome] += 1
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    if (deps.diagnostics === true) {
      process.stderr.write(
        `dsh-mywork: integration ${frozen.outcome} ${frozen.operationId === '' ? '<no-operation>' : frozen.operationId} `
        + `${frozen.state ?? 'unknown'} ${frozen.reason}\n`,
      )
    }
    return frozen
  }

  /** The human name of each seam, for the message of a refusal. */
  const SEAM_LABELS: Readonly<Record<string, string>> = Object.freeze({
    store: 'the controller store',
    'integration-schema-version': 'the allocated version of the integration migration',
    'review-queue': 'the review queue',
    git: 'the git port',
    worktrees: 'the attempt worktree registry',
    gates: 'the attempt gate port',
  })

  /**
   * The integration strategy the attempt named by a command runs under, when it
   * can be read before the call.
   *
   * Full T09: the seam check must know whether the call is a Git one, because a
   * non-Git plan never reads git, the worktree registry, or the gate runner.
   * `integrate` names the attempt; `finalize` names only the operation, so the
   * ledger row answers which attempt it is. `undefined` (an unknown command or an
   * unreadable ledger) is treated as the Git path by {@link missingSeam}: refusing
   * to guess is the safe direction, and the port that reads the same state answers
   * a non-Git call honestly.
   */
  function integrationPlanOf(command: unknown): IntegrationStrategy | undefined {
    const store = deps.store()
    if (store === undefined) return undefined
    if (typeof command !== 'object' || command === null) return undefined
    const input = command as {
      readonly attemptId?: unknown
      readonly meta?: { readonly operationId?: unknown }
    }
    let attemptId: string | undefined = typeof input.attemptId === 'string' && input.attemptId !== ''
      ? input.attemptId
      : undefined
    if (attemptId === undefined) {
      const operationId = typeof input.meta?.operationId === 'string' ? input.meta.operationId : undefined
      if (operationId === undefined) return undefined
      try {
        attemptId = store.transaction(tx => readIntegrationOperation(tx, operationId))?.attemptId
      } catch {
        return undefined
      }
    }
    if (attemptId === undefined) return undefined
    try {
      const attempt = attemptOf(store, attemptId as AttemptId)
      return attempt === undefined ? undefined : resolveWorkTypePlan(attempt.workType ?? undefined).integration
    } catch {
      return undefined
    }
  }

  /**
   * The first seam this deployment did not compose, in the order the integrator
   * reads them.
   *
   * Checked before a call rather than discovered inside one: the Git path lands the
   * approved revision *before* it asks for the gates, so a deployment with no gate
   * port would otherwise write a commit into the checkout and only then find out it
   * cannot finish the operation. A missing seam is a fact about the deployment, and
   * the honest answer is to touch nothing.
   *
   * Plan-aware since full T09 (plan 28 §D1): a non-Git call makes no Git call and
   * runs no gates, so it requires only the store, the ledger version, and the queue
   * (the review read); the Git plan additionally requires git, the worktree
   * registry, and the gate runner.
   */
  function missingSeam(plan: IntegrationStrategy | undefined): string | undefined {
    if (deps.store() === undefined) return 'store'
    if (deps.integrationSchemaVersion() === undefined) return 'integration-schema-version'
    if (deps.queue() === undefined) return 'review-queue'
    if (plan === undefined || plan === 'git-merge') {
      if (deps.git() === undefined) return 'git'
      if (deps.worktrees === undefined) return 'worktrees'
      if (deps.gates() === undefined) return 'gates'
    }
    return undefined
  }

  /** The §42 shape of "this deployment did not compose that seam". */
  function seamShape(name: string): MyWorkErrorShape {
    return Object.freeze({
      code: 'ADAPTER_UNAVAILABLE' as MyWorkErrorCode,
      message: `dsh-mywork: ${SEAM_LABELS[name] ?? name} is not composed in this deployment`,
      details: Object.freeze({ [SEAM_DETAIL]: name, reason: 'integration-seam-missing' }),
    })
  }

  /** Answer with the seam this deployment did not compose, in the §42 vocabulary. */
  function seam<T>(name: string, meta: OperationMeta): Result<T> {
    return fail(seamShape(name), meta)
  }

  /** Answer with a typed refusal of this layer's own. */
  function refuse<T>(
    code: MyWorkErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>>,
    meta: OperationMeta,
  ): Result<T> {
    return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: Object.freeze(details) }), meta)
  }

  /** Whether a failure came from a seam this deployment did not compose. */
  function isSeamFailure(error: MyWorkErrorShape): boolean {
    return typeof error.details[SEAM_DETAIL] === 'string'
  }

  /** Read one ledger row, answering `undefined` for both "absent" and "unreadable". */
  function rowOrUndefined(operationId: string): IntegrationOperationRecord | undefined {
    const store = deps.store()
    if (store === undefined) return undefined
    try {
      return store.transaction(tx => readIntegrationOperation(tx, operationId))
    } catch {
      return undefined
    }
  }

  /**
   * The task's latest ledger row, answering `undefined` for both "absent" and
   * "unreadable".
   *
   * One statement over the existing `integration_operation_task (task_id, state)`
   * index selects the operation id; the row itself is read back through the
   * execution package's own reader, so this composition holds no second copy of
   * the ledger's row shape or of its terminal-state vocabulary (§10.1).
   */
  function rowOfTask(taskId: string): IntegrationOperationRecord | undefined {
    const store = deps.store()
    if (store === undefined) return undefined
    try {
      return store.transaction(tx => {
        const row = tx.get(
          'SELECT operation_id FROM integration_operation WHERE task_id = ? ORDER BY updated_at DESC, operation_id DESC LIMIT 1',
          taskId,
        )
        const operationId = row === undefined ? undefined : String(row.operation_id)
        return operationId === undefined ? undefined : readIntegrationOperation(tx, operationId)
      })
    } catch {
      return undefined
    }
  }

  /**
   * The git port the integrator drives.
   *
   * A façade rather than the accessor's value: `IntegratorDeps.git` is required,
   * and this composition is built before the store — and therefore before the git
   * port bound to it — exists. Every method forwards verbatim, so no argument is
   * invented and no call is reordered; a deployment that composes no git port
   * answers every method with the typed seam failure instead of throwing.
   */
  const gitPort: GitPort = Object.freeze({
    async resolveHead(cwd: string, meta: OperationMeta, options?: GitCallOptions): Promise<Result<string>> {
      const git = deps.git()
      if (git === undefined) return seam('git', meta)
      return git.resolveHead(cwd, meta, options)
    },
    async diffHash(
      cwd: string,
      baseSha: string,
      headSha: string,
      meta: OperationMeta,
      options?: GitCallOptions,
    ): Promise<Result<string>> {
      const git = deps.git()
      if (git === undefined) return seam('git', meta)
      return git.diffHash(cwd, baseSha, headSha, meta, options)
    },
    async isClean(cwd: string, meta: OperationMeta, options?: GitCallOptions): Promise<Result<boolean>> {
      const git = deps.git()
      if (git === undefined) return seam('git', meta)
      return git.isClean(cwd, meta, options)
    },
    async commit(
      request: GitCommitRequest,
      meta: OperationMeta,
      options?: GitCallOptions,
    ): Promise<Result<string>> {
      const git = deps.git()
      if (git === undefined) return seam('git', meta)
      return git.commit(request, meta, options)
    },
    async land(
      request: GitLandRequest,
      meta: OperationMeta,
      options?: GitCallOptions,
    ): Promise<Result<GitLandOutcome>> {
      const git = deps.git()
      if (git === undefined) return seam('git', meta)
      return git.land(request, meta, options)
    },
    async abortLanding(cwd: string, meta: OperationMeta, options?: GitCallOptions): Promise<Result<string>> {
      const git = deps.git()
      if (git === undefined) return seam('git', meta)
      return git.abortLanding(cwd, meta, options)
    },
  })

  /** Read one attempt row through `execution`'s own reader. */
  function attemptOf(store: MyWorkStore, attemptId: AttemptId): AttemptRecord | undefined {
    return store.transaction(tx => readAttempt(tx, attemptId))
  }

  /**
   * The artifact, the paths, and the target head one integration is admitted on
   * (A6).
   *
   * Every field has exactly one source, and the two that have none elsewhere are
   * named here: `targetPath` is the deployment's shared checkout, and
   * `headSha`/`diffHash` are the review claim's own artifact. The registration is
   * cross-checked against the attempt row — the registry and the attempt table are
   * two components and a disagreement between them is a fact to refuse on, not one
   * to prefer a side of.
   */
  const recordsPort: IntegrationRecordPort = Object.freeze({
    async read(attemptId: AttemptId, meta: OperationMeta, options?: GitCallOptions): Promise<Result<IntegrationSubject>> {
      const store = deps.store()
      if (store === undefined) return seam('store', meta)

      let attempt: AttemptRecord | undefined
      try {
        attempt = attemptOf(store, attemptId)
      } catch (error) {
        return fail(thrownShape(error, `reading attempt "${attemptId}"`, 'CONTRACT_MISMATCH'), meta)
      }
      if (attempt === undefined) {
        return refuse('TASK_CONFLICT', `attempt "${attemptId}" does not exist, so it cannot be integrated`, {
          attemptId,
        }, meta)
      }

      // Full T09 (plan 28 §D1/D2): the durable plan recorded on the attempt decides
      // the shape of the subject. A non-Git plan has no worktree, no review claim's
      // head/diff to project, and no target head to compare — returning a Git-shaped
      // subject (or reading the checkout) would be exactly the silent Git path this
      // slice exists to prevent. The review is read by `reviewOf` and enforced by
      // the integrator's admission; nothing here fakes a checkout.
      const plan = resolveWorkTypePlan(attempt.workType ?? undefined)
      if (plan.integration !== 'git-merge') {
        return ok(Object.freeze({
          taskId: attempt.taskId,
          attemptId,
          workspaceId: attempt.workspaceId,
          workType: attempt.workType ?? null,
          integration: plan.integration,
        }), meta)
      }

      const queue = deps.queue()
      if (queue === undefined) return seam('review-queue', meta)
      const worktrees = deps.worktrees
      if (worktrees === undefined) return seam('worktrees', meta)

      const registration = await worktrees.resolve(attemptId, meta, options)
      if (!registration.ok) return fail(registration.error, meta)
      if (registration.value.taskId !== attempt.taskId || registration.value.workspaceId !== attempt.workspaceId) {
        return refuse(
          'CONTRACT_MISMATCH',
          `the worktree registration of attempt "${attemptId}" names task "${registration.value.taskId}" in `
          + `workspace "${registration.value.workspaceId}", while the attempt row names task "${attempt.taskId}" in `
          + `workspace "${attempt.workspaceId}"`,
          {
            attemptId,
            registered: { taskId: registration.value.taskId, workspaceId: registration.value.workspaceId },
            recorded: { taskId: attempt.taskId, workspaceId: attempt.workspaceId },
          },
          meta,
        )
      }

      let claim: ReviewClaim | undefined
      try {
        claim = claimFor(queue.queueOf(attempt.taskId), attemptId)
      } catch (error) {
        return fail(thrownShape(error, `reading the reviews of task "${attempt.taskId}"`, 'CONTRACT_MISMATCH'), meta)
      }
      if (claim === undefined) {
        return refuse(
          'TASK_CONFLICT',
          `attempt "${attemptId}" has no review claim, so there is no approved artifact to integrate`,
          { attemptId, taskId: attempt.taskId, reason: 'no-review-claim' },
          meta,
        )
      }

      const targetHead = await gitPort.resolveHead(checkout, meta, options)
      if (!targetHead.ok) return fail(targetHead.error, meta)

      const subject: IntegrationSubject = Object.freeze({
        taskId: attempt.taskId,
        attemptId,
        workspaceId: attempt.workspaceId,
        workType: attempt.workType ?? null,
        integration: 'git-merge',
        targetPath: checkout,
        attemptPath: registration.value.path,
        baseSha: registration.value.baseSha,
        headSha: claim.headSha,
        diffHash: claim.diffHash,
        targetHeadSha: targetHead.value,
      })
      return ok(subject, meta)
    },

    async reviewOf(
      attemptId: AttemptId,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<Review | undefined>> {
      const store = deps.store()
      if (store === undefined) return seam('store', meta)
      const queue = deps.queue()
      if (queue === undefined) return seam('review-queue', meta)

      let attempt: AttemptRecord | undefined
      try {
        attempt = attemptOf(store, attemptId)
      } catch (error) {
        return fail(thrownShape(error, `reading attempt "${attemptId}"`, 'CONTRACT_MISMATCH'), meta)
      }
      if (attempt === undefined) {
        return refuse('TASK_CONFLICT', `attempt "${attemptId}" does not exist, so it has no review`, {
          attemptId,
        }, meta)
      }
      let claim: ReviewClaim | undefined
      try {
        claim = claimFor(queue.queueOf(attempt.taskId), attemptId)
      } catch (error) {
        return fail(thrownShape(error, `reading the reviews of task "${attempt.taskId}"`, 'CONTRACT_MISMATCH'), meta)
      }
      return ok(claim === undefined ? undefined : toReview(claim), meta)
    },

    async liveAttempts(
      taskId: TaskId,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<readonly AttemptId[]>> {
      const store = deps.store()
      if (store === undefined) return seam('store', meta)
      try {
        // §17 allows one authoritative lease per task — the attempt table states
        // it as a unique index over the unsettled rows (`schema.ts:135`) — so this
        // is one row, read through the reader that owns the question.
        const live = store.transaction(tx => readLiveAttempt(tx, taskId))
        return ok(Object.freeze(live === undefined ? [] : [live.id]), meta)
      } catch (error) {
        return fail(thrownShape(error, `reading the live attempt of task "${taskId}"`, 'CONTRACT_MISMATCH'), meta)
      }
    },

    async openReviews(
      taskId: TaskId,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<readonly string[]>> {
      const queue = deps.queue()
      if (queue === undefined) return seam('review-queue', meta)
      try {
        const open = queue
          .queueOf(taskId)
          .filter(claim => !REVIEW_TERMINAL_STATES.includes(claim.state))
          .map(claim => claim.reviewId)
        return ok(Object.freeze(open), meta)
      } catch (error) {
        return fail(thrownShape(error, `reading the reviews of task "${taskId}"`, 'CONTRACT_MISMATCH'), meta)
      }
    },
  })

  /**
   * Run the workspace's policy against the integrated head.
   *
   * The bridge, in four steps and no invention: the operation the integrator is
   * running names the attempt (`meta.operationId` is the ledger's primary key), the
   * checkout it hands over is the directory the gates run in, the pin is that
   * checkout's own head at this moment, and the runner is the deployment's
   * `AttemptGatePort`. `IntegrationGateRequest.strict` has no counterpart in
   * `AttemptGateRequest`: the workspace's policy and each gate's `required` flag
   * decide strictness, and forwarding the flag into a field that does not exist
   * would be the invention this bridge exists to avoid.
   */
  const gatesPort: IntegrationGatePort = Object.freeze({
    async run(
      request: IntegrationGateRequest,
      meta: OperationMeta,
      options?: GitCallOptions,
    ): Promise<Result<GateRunResult>> {
      const store = deps.store()
      if (store === undefined) return seam('store', meta)
      const port = deps.gates()
      if (port === undefined) return seam('gates', meta)

      let record_: IntegrationOperationRecord | undefined
      try {
        record_ = store.transaction(tx => readIntegrationOperation(tx, meta.operationId))
      } catch (error) {
        return fail(thrownShape(error, `reading integration "${meta.operationId}"`, 'CONTRACT_MISMATCH'), meta)
      }
      if (record_ === undefined) {
        return refuse(
          'CONTRACT_MISMATCH',
          `no integration is admitted under "${meta.operationId}", so the attempt its gates belong to cannot be named`,
          { operationId: meta.operationId, reason: 'integration-operation-missing' },
          meta,
        )
      }

      const head = await gitPort.resolveHead(request.cwd, meta, options)
      if (!head.ok) return fail(head.error, meta)

      const pinned: AttemptGateRequest = Object.freeze({
        attemptId: record_.attemptId,
        taskId: record_.taskId,
        workspaceId: request.workspaceId,
        cwd: request.cwd,
        headSha: head.value,
      })
      try {
        assertLeadership(meta)
        return await port.run(pinned, meta)
      } catch (error) {
        return fail(thrownShape(error, `the gate run of integration "${meta.operationId}"`, 'ADAPTER_UNAVAILABLE'), meta)
      }
    },
  })

  /**
   * Ensure the task carries the state the escalation names.
   *
   * The integrator attempts this transition itself before it calls `raise`; this
   * is the guarantee behind that attempt. A fresh read is the whole deduplication —
   * a task already in `needs-attention` is written nothing — and the revision that
   * read observed guards the write, so a task that moved in between is a typed
   * refusal rather than a lost update. A terminal task has no edge into the state
   * and is left alone: the escalation row is still written, because the record of
   * why is what a human needs even when the state cannot move.
   */
  async function ensureAttention(request: IntegrationAttentionRequest, meta: OperationMeta): Promise<AttentionMove> {
    let task: Task
    try {
      task = await graph.get(request.taskId)
    } catch {
      return 'unavailable'
    }
    if (task.state === ATTENTION_STATE) return 'already'
    if (!canTransitionTask(task.state, ATTENTION_STATE)) return 'no-edge'
    const transitionMeta: AttentionTransitionMeta = Object.freeze({
      ...meta,
      operationId: `integration-attention:${meta.operationId}`,
      correlationId: meta.correlationId,
      reason: request.reason,
      attemptId: request.attemptId,
      detail: request.detail,
    })
    assertLeadership(meta)
    try {
      await graph.transition({
        id: request.taskId,
        to: ATTENTION_STATE,
        expectedRevision: task.revision,
        meta: transitionMeta,
      })
      return 'moved'
    } catch (error) {
      if (refusalShape(error)?.code === 'LEASE_LOST') throw error
      return refusalShape(error) === undefined ? 'unavailable' : 'refused'
    }
  }

  /** Call one writer method, answering a throw as a typed failure. */
  async function writeThrough(
    what: string,
    call: () => Promise<Result<string>>,
    meta: OperationMeta,
  ): Promise<Result<string>> {
    try {
      assertLeadership(meta)
      return await call()
    } catch (error) {
      return fail(thrownShape(error, what, 'ADAPTER_UNAVAILABLE'), meta)
    }
  }

  /**
   * The escalation sink of the integrator (D3).
   *
   * `raise` writes two things and answers with the marker of the board row: the
   * graph transition into `needs-attention` (deduplicated by the read above) and
   * the deployment's own record of the escalation. `requestDecision` files the
   * `D14` request through the same seam. Neither waits for an answer.
   */
  const escalationPort: IntegrationEscalationPort = Object.freeze({
    async raise(
      request: IntegrationAttentionRequest,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<string>> {
      const move = await ensureAttention(request, meta)
      const written = await writeThrough(
        `recording the attention of task "${request.taskId}"`,
        () => deps.attention.attention(request, meta),
        meta,
      )
      if (deps.diagnostics === true && move !== 'already' && move !== 'moved') {
        process.stderr.write(
          `dsh-mywork: integration attention ${move} for task "${request.taskId}" (operation "${meta.operationId}")\n`,
        )
      }
      return written
    },

    async requestDecision(
      request: IntegrationDecisionRequest,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<string>> {
      return writeThrough(
        `filing the decision request of task "${request.taskId}"`,
        () => deps.attention.decision(request, meta),
        meta,
      )
    },
  })

  /** The integrator bound to the store and the version this deployment holds now. */
  let bound: { readonly store: MyWorkStore; readonly version: number; readonly integrator: Integrator } | undefined

  /** Resolve the integrator, binding it to the current store on first use. */
  function integratorAt(meta: OperationMeta): Result<Integrator> {
    const store = deps.store()
    if (store === undefined) return seam('store', meta)
    const version = deps.integrationSchemaVersion()
    if (version === undefined) {
      return seam('integration-schema-version', meta)
    }
    if (bound !== undefined && bound.store === store && bound.version === version) return ok(bound.integrator, meta)
    try {
      const integrator = createIntegrator({
        controllerEpoch: deps.controllerEpoch,
        store,
        git: gitPort,
        graph,
        records: recordsPort,
        gates: gatesPort,
        escalation: escalationPort,
        approval: deps.approval,
        finishCriteria: deps.finishCriteria,
        acceptance: deps.acceptance,
        publication: deps.publication,
        clock,
        integrationSchemaVersion: version,
      })
      bound = Object.freeze({ store, version, integrator })
      return ok(integrator, meta)
    } catch (error) {
      return fail(thrownShape(error, 'building the integrator', 'CONTRACT_MISMATCH'), meta)
    }
  }

  /** The operation identity a command carries, or `undefined` when it carries none. */
  function metaOf(command: unknown): OperationMeta | undefined {
    if (typeof command !== 'object' || command === null) return undefined
    const input = (command as { readonly meta?: unknown }).meta
    if (typeof input !== 'object' || input === null) return undefined
    const { operationId, correlationId } = input as { readonly operationId?: unknown; readonly correlationId?: unknown }
    if (typeof operationId !== 'string' || operationId.trim() === '') return undefined
    if (typeof correlationId !== 'string' || correlationId.trim() === '') return undefined
    return Object.freeze({ operationId, correlationId })
  }

  /**
   * Run one call of the integrator and record what it did.
   *
   * The call is passed through untouched, and so is its answer: `integrate` and
   * `finalize` keep their own contract, including the throw they make for a
   * malformed command (`integrator.ts:1238`) — this composition records that throw
   * as `failed` and rethrows it rather than answering a `Result` the wrapped layer
   * never produced.
   */
  async function call(
    outcome: 'integrated' | 'finalized',
    command: unknown,
    invoke: (integrator: Integrator) => Promise<Result<IntegrationOutcome>>,
  ): Promise<Result<IntegrationOutcome>> {
    const at = clock.now()
    const meta = metaOf(command)
    const operationId = meta?.operationId ?? ''
    const refusalMeta = meta ?? PLACEHOLDER_META
    // The deployment's own seams are checked before anything is read or written,
    // so a call this deployment cannot perform touches neither the repository nor
    // the graph. A seam that disappears *between* two calls is still answered by
    // the port that reads it, in the same vocabulary.
    const missing = missingSeam(integrationPlanOf(command))
    if (missing !== undefined) {
      const shape = seamShape(missing)
      record({ at, operationId, outcome: 'deferred', code: shape.code, reason: shape.message })
      if (deps.diagnostics === true) {
        process.stderr.write(`dsh-mywork: integration deferred: ${missing}\n`)
      }
      return fail(shape, refusalMeta)
    }
    // Whether the operation was already settled *before* this call: a replay
    // repeats a recorded outcome and moves nothing, so it produces no §16.2 event.
    const before = operationId === '' ? undefined : rowOrUndefined(operationId)
    const replayed = before !== undefined && isIntegrationTerminal(before.state)

    const resolved = integratorAt(refusalMeta)
    if (!resolved.ok) {
      record({
        at,
        operationId,
        outcome: 'deferred',
        code: resolved.error.code,
        reason: resolved.error.message,
      })
      return fail(resolved.error, refusalMeta)
    }

    let result: Result<IntegrationOutcome>
    try {
      result = await invoke(resolved.value)
    } catch (error) {
      const shape = thrownShape(
        error,
        `the ${outcome === 'integrated' ? 'integrate' : 'finalize'} call`
        + `${operationId === '' ? '' : ` of operation "${operationId}"`}`,
        'CONTRACT_MISMATCH',
      )
      record({ at, operationId, outcome: 'failed', code: shape.code, reason: shape.message })
      throw error
    }

    const after = operationId === '' ? undefined : rowOrUndefined(operationId)
    if (result.ok) {
      const state = result.value.state
      const approval = result.value.approval
      const waitingFor = approval !== null && approval.state === 'pending' ? approval : undefined
      // Full T09 (plan 28 §D1): a non-Git operation's wait is its separate work
      // acceptance, not the release approval. Both are successful non-terminal
      // waits, so both are reported as `waiting` — only the reason names which one
      // the deployment is waiting on.
      const acceptanceWait = result.value.acceptance
      const waitingForAcceptance =
        acceptanceWait !== undefined && acceptanceWait.state === 'pending' ? acceptanceWait : undefined
      record({
        at,
        operationId,
        taskId: result.value.taskId,
        attemptId: result.value.attemptId,
        outcome: waitingFor === undefined && waitingForAcceptance === undefined ? outcome : 'waiting',
        state,
        reason: waitingFor !== undefined
          ? `waiting for approval "${waitingFor.decisionId}"`
          : waitingForAcceptance !== undefined
            ? `waiting for work acceptance${waitingForAcceptance.decisionId === undefined ? '' : ` "${waitingForAcceptance.decisionId}"`}`
            : `task "${result.value.taskId}" is "${state}"`,
        ...(approval === null ? {} : { approval }),
        ...(state === 'done' && !replayed ? { event: INTEGRATION_EVENT_BY_STATE.finalized } : {}),
      })
      return result
    }

    const deferred = isSeamFailure(result.error)
    record({
      at,
      operationId,
      ...(after === undefined ? {} : { taskId: after.taskId, attemptId: after.attemptId, state: after.state }),
      outcome: deferred ? 'deferred' : 'refused',
      code: result.error.code,
      reason: result.error.message,
    })
    return result
  }

  return Object.freeze({
    async integrate(command: IntegrationCommand): Promise<Result<IntegrationOutcome>> {
      return call('integrated', command, integrator => integrator.integrate(command))
    },

    async finalize(command: IntegrationFinalizeCommand): Promise<Result<IntegrationOutcome>> {
      return call('finalized', command, integrator => integrator.finalize(command))
    },

    async resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationOutcome>> {
      // Deliberately not through `call()`: its operation bookkeeping keys on
      // `meta.operationId`, while a resume's ledger identity is its own derived
      // `resumeOperationId`. The delegated integrator method does the same
      // replay and reconciliation the other verbs do.
      const meta = command?.meta ?? PLACEHOLDER_META
      const resolved = integratorAt(meta)
      return resolved.ok ? resolved.value.resumeIntegration(command) : resolved
    },

    operation(operationId: string): IntegrationOperationRecord | undefined {
      return typeof operationId === 'string' && operationId.trim() !== '' ? rowOrUndefined(operationId) : undefined
    },

    operationForTask(taskId: TaskId): IntegrationOperationRecord | undefined {
      return typeof taskId === 'string' && taskId.trim() !== '' ? rowOfTask(taskId) : undefined
    },

    operationsForTasks(taskIds: readonly TaskId[]): ReadonlyMap<TaskId, IntegrationOperationRecord> {
      const store = deps.store()
      // Unlike the single-task read, a batch that cannot reach the ledger is an
      // unavailable *source*, not "no operation": the board's facts reader marks
      // the family unavailable from the throw instead of claiming it read nothing.
      if (store === undefined) {
        throw new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the integration ledger is not readable')
      }
      return store.transaction(tx => latestIntegrationOperationsForTasks(tx, taskIds))
    },

    entries(): readonly IntegrationRecord[] {
      return Object.freeze([...ring])
    },

    stats(): IntegrationStats {
      return Object.freeze({
        integrated: counters.integrated,
        finalized: counters.finalized,
        waiting: counters.waiting,
        refused: counters.refused,
        deferred: counters.deferred,
        failed: counters.failed,
        retained: ring.length,
        evicted: counters.evicted,
        byCode: Object.freeze(Object.fromEntries(byCode)),
      })
    },
  })
}
