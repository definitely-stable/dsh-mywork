/**
 * `resume-integration`: recover one integration that settled in `needs-attention`
 * (T08-E, plan 24 §T08 `:410`; MASTER D-41…D-44).
 *
 * An integration settles in `needs-attention` when it could not finish alone —
 * a landing conflict, a divergence, a gate failure, a closed human gate. The
 * work is *not* lost: the approved attempt, its reviewed artifact and the target
 * checkout are still there, and the ordinary continuation already resumes open
 * ledger rows. What it cannot do is re-open a **settled** row, because the
 * ledger treats `needs-attention` as terminal and its recorded refusal is
 * immutable evidence of why a human was called.
 *
 * This module is the one authority allowed to move such a task back into
 * `integrating`. It does so through a **new** derived ledger identity — never by
 * reopening the settled row — and only after it has proven every binding the
 * plan names:
 *
 *  1. the exact previous operation, its base and its approved head (a moved base
 *     or a replaced head is a typed refusal, not an inference from the task id);
 *  2. the current task revision (and the controller epoch, so a superseded
 *     leader can never move the task);
 *  3. the journal: `commit-landed` (finalize only), `commit-adopted-from-journal`
 *     (the commit is there and the ledger lost it), `nothing-landed` (the
 *     landing is still owed), or a foreign head that is refused with **no**
 *     merge, revert or reset;
 *  4. a **fresh** human decision, bound to the same approved head. The previous
 *     verdict is never consumed: a decision id is a pure function of the
 *     operation id, and one operation can never carry two human verdicts
 *     (`integration-approval.ts`).
 *
 * The command is two-phase. `awaiting-approval` means the resume is filed and
 * waiting, and **nothing else moved**: no ledger row, no Git effect, no task
 * transition. The second call, after a human answers, either returns `resumed`
 * (the task moved and the integrator re-entered the ledger) or
 * `already-completed` (the journal proved a commit that only needed its book
 * closed). Every refusal happens before the first durable effect on the task,
 * which is what makes "the graph never moved" checkable on every missing binding.
 * @module
 */

import {
  AUDIT_SCHEMA,
  type ClockPort,
  type ControllerEpoch,
  type EpochMs,
  type GitPort,
  type MyWorkErrorCode,
  type MyWorkErrorShape,
  type OperationMeta,
  type Result,
  type Revision,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type WorktreePort,
  type WorktreeRegistration,
  type WorkspaceId,
  MYWORK_ERROR_CODES,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  fail,
  isCounter,
  ok,
  resumeIntegrationTask,
  type IntegrationRecovery,
} from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, isEvidenceError, putArtifact } from '@dsh-mywork/evidence'
import {
  gitBoundIntegrationOperation,
  integrationResumeOperationId,
  isNonGitIntegrationStrategy,
  readIntegrationOperation,
  type GitBoundIntegrationOperationRecord,
  type IntegrationApprovalPort,
  type IntegrationOperationRecord,
  type IntegrationOutcome,
  type IntegrationResumeCommand as IntegratorResumeCommand,
  type IntegrationResumeReconciliation,
  type Integrator,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { integrationApprovalDecisionId } from './integration-approval.ts'

/** Schema id of the immutable artifact a resume records. */
export const INTEGRATION_RESUME_SCHEMA = 'mywork.integration-resume/v1'

/** §42 code of "this command id already names another resume". */
const REUSED_CODE: MyWorkErrorCode = 'OPERATION_ID_REUSED'

/** The SHA shape this layer accepts: 7–64 lowercase hex characters. */
const SHA_PATTERN = /^[0-9a-f]{7,64}$/

/** The answers the integration gate can give; the carrier's own vocabulary. */
type ApprovalState = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'

/**
 * A request to resume one integration that settled in `needs-attention` (T08-E).
 *
 * Every field is evidence: the command names the exact record it is about, so a
 * different integration, a moved base, a replaced head or a stale task revision
 * is a typed refusal rather than an inference from the task id (plan 24 `:410`).
 */
export interface IntegrationResumeCommand {
  /** Task settled in `needs-attention`. */
  readonly taskId: TaskId
  /** The settled operation this resume continues. */
  readonly previousOperationId: string
  /** `base_sha` the previous operation was admitted on. */
  readonly expectedBaseSha: string
  /** `approved_head_sha` the previous operation was bound to. */
  readonly expectedApprovedHeadSha: string
  /** Task revision the operator saw. */
  readonly expectedRevision: Revision
  /**
   * Operation identity; `operationId` is the idempotency key of the command and
   * `controllerEpoch` is required — only the current lease holder may resume.
   */
  readonly meta: OperationMeta
}

/**
 * What reconciliation found between the ledger and the repository (T08-E).
 *
 * The same three admissible cases the integrator accepts, named once here so the
 * authority and the ledger cannot disagree about the vocabulary.
 */
export type IntegrationReconciliation = IntegrationResumeReconciliation

/** What one resume produced. */
export type IntegrationResumeOutcome =
  /** A fresh approval was filed (or was already pending); nothing moved. */
  | {
      readonly status: 'awaiting-approval'
      /** Derived ledger identity of the resume. */
      readonly operationId: string
      /** The fresh decision that must be answered. */
      readonly decisionId: string
      /** Task revision the operator should observe on the next call. */
      readonly taskRevision: Revision
    }
  /** The task moved to `integrating` and the integrator re-entered the ledger. */
  | {
      readonly status: 'resumed'
      readonly operationId: string
      readonly previousOperationId: string
      readonly integration: IntegrationOutcome
      readonly reconciliation: IntegrationReconciliation
    }
  /** The journal proved the work is already integrated; only the book was closed. */
  | {
      readonly status: 'already-completed'
      readonly operationId: string
      readonly integration: IntegrationOutcome
    }

/**
 * The re-entry seam: the integrator's recovery method, as this command needs it.
 *
 * Structural (`Pick`) rather than the whole `Integrator`, so a composition that
 * exposes only the recovery verb satisfies it and a test fake is one function.
 */
export type IntegrationResumePort = Pick<Integrator, 'resumeIntegration'>

/** Everything the resume command reads and writes through. */
export interface IntegrationResumeDeps {
  /**
   * The open controller store, resolved per call.
   *
   * A resolver rather than an instance: the store exists only while this
   * controller leads, and the command surface outlives one leadership. `undefined`
   * is a typed `ADAPTER_UNAVAILABLE`, never "no record".
   */
  readonly store: () => MyWorkStore | undefined
  /** Task graph the transition writes through and the task is read from. */
  readonly graph: TaskGraphPort
  /**
   * Git port of the deployment, resolved per call.
   *
   * Used only to *read* the journal: target head, attempt head and two diff
   * hashes. Nothing in this module writes Git; the landing belongs to the
   * integrator, and only when reconciliation says nothing landed.
   */
  readonly git: () => GitPort | undefined
  /** Worktree registry: the only component that may name the attempt's checkout. */
  readonly worktrees: WorktreePort | undefined
  /** The deployment's shared checkout: the branch the result is integrated into. */
  readonly checkout: string
  /** Where the fresh human approval is filed and read (`T05-D2a` carrier). */
  readonly approval: IntegrationApprovalPort
  /** The integrator's recovery verb (`IntegrationComposition.resumeIntegration`). */
  readonly resume: IntegrationResumePort
  /** Time source; a fake clock keeps every test deterministic. */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * Read before any effect: a superseded leader must not move the task, file a
   * decision or write provenance, and the refusal is `LEASE_LOST`.
   */
  readonly currentEpoch: () => ControllerEpoch | undefined
}

/** The application surface {@link createIntegrationResume} returns. */
export interface IntegrationResumeSurface {
  /**
   * Continue (or begin) the recovery of one settled integration.
   * @param command - the exact record, the observed revision and the operation identity.
   */
  resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationResumeOutcome>>
  /** The retained call records, oldest first. */
  entries(): readonly IntegrationResumeRecord[]
  /** A frozen snapshot of the resume counters. */
  stats(): IntegrationResumeStats
}

/** What became of one resume call. */
export type IntegrationResumeRunOutcome =
  /** The fresh approval is filed or already waiting; nothing moved. */
  | 'awaiting-approval'
  /** The task moved to `integrating` and the integrator re-entered the ledger. */
  | 'resumed'
  /** The journal proved the work integrated; only the book was closed. */
  | 'already-completed'
  /** This layer refused the command with a §42 code. */
  | 'refused'
  /** A seam the deployment did not compose was needed; nothing was written. */
  | 'deferred'
  /** The call threw: a malformed command, or a port outside its contract. */
  | 'failed'

/** One resume call, as the surface records it (T08-E acceptance evidence). */
export interface IntegrationResumeRecord {
  /** Clock reading of the record. */
  readonly at: EpochMs
  /** Derived resume ledger identity when one could be derived; `''` otherwise. */
  readonly operationId: string
  /** The settled operation the call named. */
  readonly previousOperationId?: string
  /** Task the call named. */
  readonly taskId?: TaskId
  /** What became of the call. */
  readonly outcome: IntegrationResumeRunOutcome
  /** Reconciliation the call was admitted on, when it reached one. */
  readonly reconciliation?: IntegrationReconciliation
  /** §42 code of a refusal or failure. */
  readonly code?: string
  /** Human-readable reason, or the status reached. */
  readonly reason: string
}

/** Counters over every resume call this surface made, evictions included. */
export interface IntegrationResumeStats {
  /** Calls that re-entered the ledger. */
  readonly resumed: number
  /** Calls that only closed the book of an already integrated task. */
  readonly alreadyCompleted: number
  /** Calls that filed or re-read a fresh approval. */
  readonly awaitingApproval: number
  /** Calls this layer refused. */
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

/** Size of the retained window of {@link IntegrationResumeRecord}s. */
export const INTEGRATION_RESUME_CAPACITY = 64

/**
 * What the journal reading proved, and the observation it was proved on.
 *
 * The observations ride the result so provenance can name exactly what the
 * decision was taken on: a later reader must not have to reconstruct it.
 */
interface JournalReading {
  /** The admissible case the reading proved. */
  readonly reconciliation: IntegrationReconciliation
  /** Head carrying the integrated commit, when one exists. */
  readonly landedHeadSha?: string
  /** Commit carrying the integrated patch, when one exists. */
  readonly commitSha?: string
  /** Target head observed while reading. */
  readonly targetHeadSha: string
  /**
   * Attempt head observed while reading, when the case needs it.
   *
   * Case A is proven by the ledger and the target head alone — the attempt's
   * worktree may have been retained away — so it carries no attempt observation.
   */
  readonly attemptHeadSha?: string
}

/** A refusal of this layer's own, in the §42 vocabulary. */
function refusal<T>(
  code: MyWorkErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
  meta: OperationMeta,
): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: Object.freeze(details) }), meta)
}

/** One line describing a thrown value, for a refusal's message. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/**
 * The §42 shape of a thrown value, when it carries a code of the closed catalogue.
 *
 * Read structurally rather than through `instanceof`, because every package here
 * bundles its dependencies and an adapter refuses with its own copy of the error
 * class — the same rule `integration.ts` and `integrator.ts` follow.
 * @param error - value thrown by a port.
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

/** Whether a value is a non-blank string. */
function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Validate the command shape before any port is touched.
 *
 * A malformed command is a contract mismatch, not a condition of the work: it is
 * answered with a typed refusal so the caller sees one failure shape whether the
 * command or the world is wrong.
 * @param command - the caller's command.
 */
function commandRefusal(command: unknown): MyWorkErrorShape | undefined {
  if (typeof command !== 'object' || command === null) {
    return Object.freeze({
      code: 'CONTRACT_MISMATCH',
      message: 'dsh-mywork: an integration resume command must be an object',
      details: Object.freeze({ reason: 'invalid-command' }),
    })
  }
  const input = command as {
    readonly taskId?: unknown
    readonly previousOperationId?: unknown
    readonly expectedBaseSha?: unknown
    readonly expectedApprovedHeadSha?: unknown
    readonly expectedRevision?: unknown
    readonly meta?: unknown
  }
  const problem = ((): string | undefined => {
    if (!isNonBlank(input.taskId)) return 'taskId'
    if (!isNonBlank(input.previousOperationId)) return 'previousOperationId'
    if (!isNonBlank(input.expectedBaseSha) || !SHA_PATTERN.test(input.expectedBaseSha)) return 'expectedBaseSha'
    if (!isNonBlank(input.expectedApprovedHeadSha) || !SHA_PATTERN.test(input.expectedApprovedHeadSha)) {
      return 'expectedApprovedHeadSha'
    }
    if (!isCounter(input.expectedRevision)) return 'expectedRevision'
    if (typeof input.meta !== 'object' || input.meta === null) return 'meta'
    const meta = input.meta as { readonly operationId?: unknown; readonly correlationId?: unknown; readonly controllerEpoch?: unknown }
    if (!isNonBlank(meta.operationId)) return 'meta.operationId'
    if (!isNonBlank(meta.correlationId)) return 'meta.correlationId'
    if (!isCounter(meta.controllerEpoch)) return 'meta.controllerEpoch'
    return undefined
  })()
  if (problem === undefined) return undefined
  return Object.freeze({
    code: 'CONTRACT_MISMATCH',
    message: `dsh-mywork: the integration resume command is missing or malformed at "${problem}"`,
    details: Object.freeze({ reason: 'invalid-command', field: problem }),
  })
}

/**
 * The recovery evidence the core transition is allowed with.
 * @param command - the resume command.
 * @param decisionId - the fresh decision that approved it.
 */
function recoveryOf(command: IntegrationResumeCommand, decisionId: string): IntegrationRecovery {
  return Object.freeze({
    kind: 'integration-resume',
    operationId: integrationResumeOperationId(command.previousOperationId, command.meta.operationId),
    baseSha: command.expectedBaseSha,
    approvedHeadSha: command.expectedApprovedHeadSha,
    decisionId,
  })
}

/** The reconciliation the resume row was admitted on, from its state. */
function reconciliationOf(record: IntegrationOperationRecord): IntegrationReconciliation {
  return record.landedHeadSha === null ? 'nothing-landed' : 'commit-adopted-from-journal'
}

/** A frozen outcome for a ledger row that already settled `done`. */
function completedOutcome(
  operationId: string,
  integration: IntegrationOutcome,
): IntegrationResumeOutcome {
  return Object.freeze({ status: 'already-completed', operationId, integration })
}

/** A frozen outcome for a resume the integrator re-entered. */
function resumedOutcome(
  operationId: string,
  previousOperationId: string,
  integration: IntegrationOutcome,
  reconciliation: IntegrationReconciliation,
): IntegrationResumeOutcome {
  return Object.freeze({
    status: 'resumed',
    operationId,
    previousOperationId,
    integration,
    reconciliation,
  })
}

/**
 * A ledger-row projection of the resume, for the approval carrier.
 *
 * The carrier binds a decision to the operation it gates and validates the
 * answer against that operation's `approvedHeadSha`; it never needs the row to
 * exist, so the projection carries exactly the fields the port reads.
 */
function approvalView(
  previous: GitBoundIntegrationOperationRecord,
  resumeOperationId: string,
  decisionId: string,
  reading: JournalReading,
  at: EpochMs,
): IntegrationOperationRecord {
  return Object.freeze({
    operationId: resumeOperationId,
    taskId: previous.taskId,
    attemptId: previous.attemptId,
    workspaceId: previous.workspaceId,
    state: previous.state,
    strategy: previous.strategy,
    baseSha: previous.baseSha,
    approvedHeadSha: previous.approvedHeadSha,
    approvedDiffHash: previous.approvedDiffHash,
    landedHeadSha: reading.landedHeadSha ?? null,
    commitSha: reading.commitSha ?? null,
    graphRevision: null,
    gates: null,
    refusal: null,
    attentionReason: null,
    attentionMarker: null,
    decisionMarker: decisionId,
    createdAt: previous.createdAt,
    updatedAt: at,
  })
}

/** Build the frozen record the integrator's resume row will hold. */
function integratorCommand(
  command: IntegrationResumeCommand,
  resumeOperationId: string,
  decisionId: string,
  reading: JournalReading,
  meta: OperationMeta,
): IntegratorResumeCommand {
  return Object.freeze({
    previousOperationId: command.previousOperationId,
    resumeOperationId,
    reconciliation: reading.reconciliation,
    ...(reading.landedHeadSha === undefined ? {} : { landedHeadSha: reading.landedHeadSha }),
    ...(reading.commitSha === undefined ? {} : { commitSha: reading.commitSha }),
    decisionId,
    meta,
  })
}

/**
 * Create the authority command that recovers an integration settled in
 * `needs-attention` (T08-E).
 *
 * The order of the body is the contract: operation replay, lease, previous
 * record, exact base/head, previous state, task revision, journal, fresh
 * approval, provenance, transition, re-entry. Steps up to and including the fresh
 * approval write nothing; the first durable effect on the task is the transition,
 * which is what makes a refusal checkable as "the graph never moved".
 * @param deps - store, graph, ports, checkout, clock and lease accessor.
 * @returns the resume command surface.
 * @throws {TypeError} when a dependency is missing or not the shape it declares —
 *   a composition mistake must fail where it is wired, not as a failed recovery.
 */
export function createIntegrationResume(deps: IntegrationResumeDeps): IntegrationResumeSurface {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: an integration resume command needs a store resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an integration resume command needs a clock with now()')
  }
  if (deps.graph === null || typeof deps.graph?.get !== 'function' || typeof deps.graph?.transition !== 'function') {
    throw new TypeError('dsh-mywork: an integration resume command needs a task graph with get() and transition()')
  }
  if (typeof deps.git !== 'function') {
    throw new TypeError('dsh-mywork: an integration resume command needs a git resolver')
  }
  if (
    deps.worktrees !== undefined
    && (deps.worktrees === null || typeof deps.worktrees.resolve !== 'function')
  ) {
    throw new TypeError('dsh-mywork: an integration resume worktree registry needs resolve() when given')
  }
  if (typeof deps.checkout !== 'string' || deps.checkout.trim() === '') {
    throw new TypeError('dsh-mywork: an integration resume command needs the deployment\'s shared checkout path')
  }
  if (
    deps.approval === null
    || typeof deps.approval?.request !== 'function'
    || typeof deps.approval?.read !== 'function'
  ) {
    throw new TypeError('dsh-mywork: an integration resume command needs an approval port with request() and read()')
  }
  if (deps.resume === null || typeof deps.resume?.resumeIntegration !== 'function') {
    throw new TypeError('dsh-mywork: an integration resume command needs the integrator\'s resumeIntegration()')
  }
  if (typeof deps.currentEpoch !== 'function') {
    throw new TypeError('dsh-mywork: an integration resume command needs a currentEpoch() accessor')
  }

  const clock = deps.clock

  /** Resolve the open store, answering with the deployment's own refusal when it is closed. */
  function openStore(meta: OperationMeta): Result<MyWorkStore> {
    const store = deps.store()
    return store === undefined
      ? refusal('ADAPTER_UNAVAILABLE', 'the controller store is not open, so the integration ledger cannot be read', {
          reason: 'journal-unreadable',
        }, meta)
      : ok(store, meta)
  }

  /** Read one ledger row through `execution`'s own reader. */
  function readRow(store: MyWorkStore, operationId: string, meta: OperationMeta): Result<IntegrationOperationRecord | undefined> {
    try {
      return ok(store.transaction(tx => readIntegrationOperation(tx, operationId)), meta)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the integration ledger could not be read: ${messageOf(error)}`, {
        operationId,
        reason: 'journal-unreadable',
      }, meta)
    }
  }

  /** Read the live lease, answering `LEASE_LOST` when this controller holds none. */
  function readLease(meta: OperationMeta): Result<ControllerEpoch> {
    let epoch: ControllerEpoch | undefined
    try {
      epoch = deps.currentEpoch()
    } catch (error) {
      return refusal('LEASE_LOST', `the controller lease could not be read: ${messageOf(error)}`, {
        reason: 'epoch-stale',
      }, meta)
    }
    if (epoch === undefined || epoch !== meta.controllerEpoch) {
      return refusal('LEASE_LOST', 'the integration recovery no longer owns the controller lease', {
        reason: 'epoch-stale',
        expected: meta.controllerEpoch,
        current: epoch,
      }, meta)
    }
    return ok(epoch, meta)
  }

  /** Read one task through the graph, mapping a typed refusal and rethrowing nothing else. */
  async function readTask(taskId: TaskId, meta: OperationMeta): Promise<Result<Task>> {
    try {
      return ok(Object.freeze(await deps.graph.get(taskId)), meta)
    } catch (error) {
      const carried = refusalShape(error)
      if (carried !== undefined) return fail(carried, meta)
      return refusal('ADAPTER_UNAVAILABLE', `the task "${taskId}" could not be read: ${messageOf(error)}`, {
        taskId,
        reason: 'graph-unreadable',
      }, meta)
    }
  }

  /** Move the task through the graph, mapping a typed refusal and rethrowing nothing else. */
  async function move(
    taskId: TaskId,
    expectedRevision: Revision,
    recovery: IntegrationRecovery,
    meta: OperationMeta,
  ): Promise<Result<Task>> {
    // The evidence rides the operation identity so a graph adapter *can* check it
    // (design §3.2 step 10); the production adapters move by state and ignore it,
    // and the authority has already proven it through the pure rule below.
    const transitionMeta: OperationMeta & { readonly recovery: IntegrationRecovery } = Object.freeze({
      ...meta,
      recovery,
    })
    try {
      const lease = readLease(meta)
      if (!lease.ok) return fail(lease.error, meta)
      const moved = await deps.graph.transition({
        id: taskId,
        to: 'integrating',
        expectedRevision,
        meta: transitionMeta,
      })
      return ok(Object.freeze(moved), meta)
    } catch (error) {
      const carried = refusalShape(error)
      if (carried !== undefined) return fail(carried, meta)
      return refusal('ADAPTER_UNAVAILABLE', `the graph refused the recovery of task "${taskId}": ${messageOf(error)}`, {
        taskId,
        reason: 'graph-unreadable',
      }, meta)
    }
  }

  /** Run one git read, answering a typed refusal when the port is absent or fails. */
  async function readGit<T>(
    what: string,
    call: (git: GitPort) => Promise<Result<T>>,
    meta: OperationMeta,
  ): Promise<Result<T>> {
    const git = deps.git()
    if (git === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', `the git port is not composed, so ${what} cannot be read`, {
        reason: 'git-unavailable',
      }, meta)
    }
    try {
      return await call(git)
    } catch (error) {
      const carried = refusalShape(error)
      if (carried !== undefined) return fail(carried, meta)
      return refusal('ADAPTER_UNAVAILABLE', `${what} could not be read: ${messageOf(error)}`, {
        reason: 'journal-unreadable',
      }, meta)
    }
  }

  /**
   * Read the journal and classify it into the admissible reconciliation cases.
   *
   * The adapter contract has no ancestry or commit-message reader, so the rule is
   * stated on what the port *can* prove: case A is exactly "the target head is
   * the recorded landed head"; case B requires both the attempt artifact and the
   * target's diff from the base to equal the approved diff hash (the trailer is
   * not readable here, so the diff is the proof); case C requires the target head
   * to still be the base and the attempt artifact to be unchanged. Everything
   * else is a foreign head and is refused. Nothing here reads Git to write it.
   *
   * **Order is a durability rule, not a style choice.** Case A is classified from
   * the ledger and the target head *before* the attempt worktree is required: a
   * landed integration has already had its proof written down, and the worktree
   * retention may have removed the attempt's checkout long before a human resumes
   * it. Requiring the worktree first would refuse a recovery the journal can
   * prove. Only the non-landed cases (B/C/D) genuinely need the attempt artifact;
   * a non-landed journal whose worktree is gone is unclassifiable and refuses
   * `journal-unreadable` rather than guessing (documented limit).
   */
  async function readJournal(
    previous: GitBoundIntegrationOperationRecord,
    meta: OperationMeta,
  ): Promise<Result<JournalReading>> {
    const target = await readGit('the target head', git => git.resolveHead(deps.checkout, meta), meta)
    if (!target.ok) return fail(target.error, meta)
    const targetHeadSha = target.value

    // Case A first: the settled row's own head is the whole proof, and the
    // already-completed replay path never reaches this function at all.
    if (previous.landedHeadSha !== null) {
      if (targetHeadSha === previous.landedHeadSha) {
        return ok(Object.freeze({
          reconciliation: 'commit-landed',
          landedHeadSha: targetHeadSha,
          commitSha: previous.commitSha ?? targetHeadSha,
          targetHeadSha,
        }), meta)
      }
      // The target moved away from the recorded landed head. There is no ancestry
      // reader, so this is a foreign head: refuse, never merge/revert/reset. The
      // attempt artifact is not needed to decide that.
      return refusal('STALE_REVISION', `the target head "${targetHeadSha}" is not the recorded landed head "${previous.landedHeadSha}" of integration "${previous.operationId}"`, {
        reason: 'target-head-moved',
        operationId: previous.operationId,
        targetHeadSha,
        baseSha: previous.baseSha,
        landedHeadSha: previous.landedHeadSha,
        approvedHeadSha: previous.approvedHeadSha,
      }, meta)
    }

    // Cases B/C/D need the attempt artifact. A missing registry or worktree is a
    // genuine unclassifiability of a non-landed journal: refuse, do not guess.
    const worktrees = deps.worktrees
    if (worktrees === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', 'the attempt worktree registry is not composed, so the journal cannot be read', {
        reason: 'journal-unreadable',
      }, meta)
    }

    let registration: Result<WorktreeRegistration>
    try {
      registration = await worktrees.resolve(previous.attemptId, meta)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the worktree of attempt "${previous.attemptId}" could not be read: ${messageOf(error)}`, {
        attemptId: previous.attemptId,
        reason: 'journal-unreadable',
      }, meta)
    }
    if (!registration.ok) return fail(registration.error, meta)
    if (registration.value.taskId !== previous.taskId || registration.value.workspaceId !== previous.workspaceId) {
      return refusal('STALE_APPROVAL', `the worktree of attempt "${previous.attemptId}" no longer names task "${previous.taskId}"`, {
        reason: 'attempt-moved',
        registered: { taskId: registration.value.taskId, workspaceId: registration.value.workspaceId },
        recorded: { taskId: previous.taskId, workspaceId: previous.workspaceId },
      }, meta)
    }

    const attemptHead = await readGit(
      `the head of attempt "${previous.attemptId}"`,
      git => git.resolveHead(registration.value.path, meta),
      meta,
    )
    if (!attemptHead.ok) return fail(attemptHead.error, meta)
    const attemptHeadSha = attemptHead.value

    const attemptDiff = await readGit(
      `the diff of attempt "${previous.attemptId}"`,
      git => git.diffHash(registration.value.path, previous.baseSha, attemptHeadSha, meta),
      meta,
    )
    if (!attemptDiff.ok) return fail(attemptDiff.error, meta)

    // The attempt artifact must be exactly the one the approval describes; a moved
    // head or diff is a stale approval, not a journal case.
    const artifactIntact = attemptHeadSha === previous.approvedHeadSha
      && attemptDiff.value === previous.approvedDiffHash

    // Case B: the landing committed and the ledger write was lost. Both the
    // attempt artifact and the target's own diff from the base must equal the
    // approved diff hash — the trailer itself is not readable through GitPort, and
    // a diff that differs is refused rather than adopted.
    if (targetHeadSha !== previous.baseSha && artifactIntact) {
      const targetDiff = await readGit(
        'the diff of the target branch',
        git => git.diffHash(deps.checkout, previous.baseSha, targetHeadSha, meta),
        meta,
      )
      if (!targetDiff.ok) return fail(targetDiff.error, meta)
      if (targetDiff.value === previous.approvedDiffHash) {
        return ok(Object.freeze({
          reconciliation: 'commit-adopted-from-journal',
          landedHeadSha: targetHeadSha,
          commitSha: targetHeadSha,
          targetHeadSha,
          attemptHeadSha,
        }), meta)
      }
    }

    // Case C: the landing is still owed. The target is the base the approval was
    // admitted on and the attempt is the artifact that was approved.
    if (targetHeadSha === previous.baseSha && artifactIntact) {
      return ok(Object.freeze({
        reconciliation: 'nothing-landed',
        targetHeadSha,
        attemptHeadSha,
      }), meta)
    }

    // Case D: anything else is unknown or foreign. No merge, no revert, no reset —
    // the task stays where it is and a human decides what happened.
    return refusal('STALE_REVISION', `the target head "${targetHeadSha}" is neither the recorded landed head nor the base of integration "${previous.operationId}"`, {
      reason: 'target-head-moved',
      operationId: previous.operationId,
      targetHeadSha,
      baseSha: previous.baseSha,
      landedHeadSha: previous.landedHeadSha,
      approvedHeadSha: previous.approvedHeadSha,
      attemptHeadSha,
    }, meta)
  }

  /**
   * Write the immutable provenance of one resume: an artifact naming the exact
   * record the recovery was admitted on, plus the `human.override` audit row that
   * names it.
   *
   * The artifact id is derived from the resume operation, and its bytes carry only
   * replay-stable facts (no clock reading, no controller epoch): a retry after a
   * crash or a failover must find the same record instead of a conflict. The
   * evidence store stamps the write time in the artifact metadata. An audit row
   * replayed at another instant conflicts on its content, and the first record is
   * the conclusion — `audit-conflict` is therefore answered as "already recorded".
   */
  function recordProvenance(
    command: IntegrationResumeCommand,
    previous: GitBoundIntegrationOperationRecord,
    resumeOperationId: string,
    decisionId: string,
    reading: JournalReading,
    meta: OperationMeta,
  ): Result<string> {
    const opened = openStore(meta)
    if (!opened.ok) return opened
    const at = clock.now()
    const artifactId = evidenceIdentifier(`integration-resume-${resumeOperationId}`)
    const auditId = evidenceIdentifier(`audit-integration-resume-${resumeOperationId}`)
    const previousRefusal = previous.refusal === null ? null : safeJson(previous.refusal)
    const bytes = new TextEncoder().encode(JSON.stringify({
      schema: INTEGRATION_RESUME_SCHEMA,
      previousOperationId: command.previousOperationId,
      resumeOperationId,
      taskId: previous.taskId,
      attemptId: previous.attemptId,
      workspaceId: previous.workspaceId,
      previousState: previous.state,
      previousRefusal,
      baseSha: previous.baseSha,
      approvedHeadSha: previous.approvedHeadSha,
      approvedDiffHash: previous.approvedDiffHash,
      observedTargetHeadSha: reading.targetHeadSha,
      observedAttemptHeadSha: reading.attemptHeadSha ?? null,
      observedCommitSha: reading.commitSha ?? null,
      reconciliation: reading.reconciliation,
      decisionId,
      operator: { kind: 'owner', id: 'owner' },
    }))
    try {
      opened.value.transaction(tx => {
        const lease = readLease(meta)
        if (!lease.ok) throw lease.error
        putArtifact(tx, {
          artifactId,
          kind: 'gate-decision',
          workspaceId: previous.workspaceId as WorkspaceId,
          correlationId: meta.correlationId,
          contentType: 'application/json',
          bytes,
          taskId: command.taskId,
          attemptId: previous.attemptId,
        }, at)
        appendAuditEntry(tx, {
          schema: AUDIT_SCHEMA,
          auditId,
          type: 'human.override',
          workspaceId: previous.workspaceId as WorkspaceId,
          correlationId: meta.correlationId,
          occurredAt: at,
          taskId: command.taskId,
          attemptId: previous.attemptId,
          artifactId,
        })
      })
    } catch (error) {
      const carried = refusalShape(error)
      if (carried !== undefined) return fail(carried, meta)
      // A replay of the same resume appends the same audit id with the same facts
      // and a different clock reading; the first record stands and proves this one.
      if (isEvidenceError(error) && error.code === 'audit-conflict') return ok(artifactId, meta)
      return refusal('ADAPTER_UNAVAILABLE', `the provenance of resume "${resumeOperationId}" could not be recorded: ${messageOf(error)}`, {
        resumeOperationId,
        reason: 'provenance-unwritable',
      }, meta)
    }
    return ok(artifactId, meta)
  }

  /**
   * Replay a resume row this exact command already derived.
   *
   * The derivation is deterministic, so an existing row proves this command ran
   * before; its identity, not the command's word, decides what is replayed.
   */
  async function replayExisting(
    command: IntegrationResumeCommand,
    store: MyWorkStore,
    existing: IntegrationOperationRecord,
    meta: OperationMeta,
  ): Promise<Result<IntegrationResumeOutcome>> {
    if (existing.taskId !== command.taskId) {
      return refusal(REUSED_CODE, `the resume operation "${existing.operationId}" is about task "${existing.taskId}", not "${command.taskId}"`, {
        operationId: existing.operationId,
        recordedTaskId: existing.taskId,
        expectedTaskId: command.taskId,
      }, meta)
    }
    const previous = readRow(store, command.previousOperationId, meta)
    if (!previous.ok) return fail(previous.error, meta)
    if (previous.value !== undefined && existing.attemptId !== previous.value.attemptId) {
      return refusal(REUSED_CODE, `the resume operation "${existing.operationId}" names attempt "${existing.attemptId}", not the previous operation's "${previous.value.attemptId}"`, {
        operationId: existing.operationId,
        previousOperationId: command.previousOperationId,
        recordedAttemptId: existing.attemptId,
        previousAttemptId: previous.value.attemptId,
      }, meta)
    }
    const reconciliation = reconciliationOf(existing)
    const decisionId = existing.decisionMarker === null || existing.decisionMarker === ''
      ? integrationApprovalDecisionId(existing.operationId)
      : existing.decisionMarker
    const replayed = await deps.resume.resumeIntegration(Object.freeze({
      previousOperationId: command.previousOperationId,
      resumeOperationId: existing.operationId,
      reconciliation,
      ...(existing.landedHeadSha === null ? {} : { landedHeadSha: existing.landedHeadSha }),
      ...(existing.commitSha === null ? {} : { commitSha: existing.commitSha }),
      decisionId,
      meta,
    }))
    if (!replayed.ok) return fail(replayed.error, meta)
    return replayed.value.state === 'done'
      ? ok(completedOutcome(existing.operationId, replayed.value), meta)
      : ok(resumedOutcome(existing.operationId, command.previousOperationId, replayed.value, reconciliation), meta)
  }

  /** One resume command, through the validation order documented on the factory. */
  async function attempt(command: IntegrationResumeCommand): Promise<Result<IntegrationResumeOutcome>> {
      const invalid = commandRefusal(command)
      const meta = Object.freeze({ ...((invalid === undefined ? command.meta : undefined) ?? {
        operationId: 'integration-resume-command',
        correlationId: 'integration-resume',
      }) })
      if (invalid !== undefined) return fail(invalid, meta)

      const { previousOperationId, taskId, expectedRevision } = command
      const resumeOperationId = integrationResumeOperationId(previousOperationId, command.meta.operationId)
      const decisionId = integrationApprovalDecisionId(resumeOperationId)
      // The ledger-coupled calls (the integrator and the ports it drives) are keyed
      // by the **resume operation** identity, not by the caller's command id: the
      // composition's gate bridge reads the ledger row by `meta.operationId`, so a
      // resume that passed the command id would look up an operation that does not
      // exist. Refusals and results still carry the caller's own identity.
      const ledgerMeta: OperationMeta = Object.freeze({ ...meta, operationId: resumeOperationId })

      // Step 1 — operation replay. The derived id is deterministic: a row under it
      // proves this command already ran, and it is replayed rather than re-decided.
      const opened = openStore(meta)
      if (!opened.ok) return fail(opened.error, meta)
      const store = opened.value
      const existing = readRow(store, resumeOperationId, meta)
      if (!existing.ok) return fail(existing.error, meta)

      // A settled replay reads only the ledger; an open operation needs ownership.
      if (existing.value !== undefined) {
        if (existing.value.state !== 'done' && existing.value.state !== 'needs-attention') {
          const lease = readLease(meta)
          if (!lease.ok) return fail(lease.error, meta)
        }
        return replayExisting(command, store, existing.value, ledgerMeta)
      }

      // Step 3 — the previous record. It is the identity of the work: its task
      // must be this task, and its absence is a refusal, never a new integration.
      const previous = readRow(store, previousOperationId, meta)
      if (!previous.ok) return fail(previous.error, meta)
      if (previous.value === undefined) {
        return refusal('TASK_CONFLICT', `no integration was admitted under "${previousOperationId}", so there is nothing to resume`, {
          reason: 'integration-not-found',
          operationId: previousOperationId,
        }, meta)
      }
      const raw = previous.value
      if (raw.taskId !== taskId) {
        return refusal('CONTRACT_MISMATCH', `integration "${previousOperationId}" is about task "${raw.taskId}", not "${taskId}"`, {
          reason: 'foreign-integration-record',
          operationId: previousOperationId,
          recordedTaskId: raw.taskId,
          expectedTaskId: taskId,
        }, meta)
      }
      // Full T09 (plan 28 §D1): the recovery journal is Git-shaped, and this
      // deployment states that boundary instead of silently taking a Git path for a
      // non-Git operation. A non-Git operation has no target head to classify
      // against; it is recovered by the ordinary continuation pass, which resumes
      // its publication/finalize idempotently. The integrator refuses the same case
      // in its own resume verb as defence in depth.
      if (isNonGitIntegrationStrategy(raw.strategy)) {
        return refusal('CAPABILITY_UNSUPPORTED', `integration "${previousOperationId}" uses the non-Git "${raw.strategy}" strategy, and the recovery journal of this deployment is Git-shaped; resuming it is not supported`, {
          reason: 'non-git-recovery-unsupported',
          operationId: previousOperationId,
          strategy: raw.strategy,
        }, meta)
      }
      // The Git branch below reads the binding; a Git-strategy row without it is a
      // corrupt record, never a row to read `null` from.
      const record = gitBoundIntegrationOperation(raw)
      if (record === undefined) {
        return refusal('CONTRACT_MISMATCH', `integration "${previousOperationId}" records the Git landing strategy "${raw.strategy}" without a base/head/diff binding`, {
          reason: 'integration-record-incomplete',
          operationId: previousOperationId,
          strategy: raw.strategy,
        }, meta)
      }

      // Step 4 — the exact base and head the operator saw. A different pair is a
      // different integration; it is never inferred from the task id.
      if (
        record.baseSha !== command.expectedBaseSha
        || record.approvedHeadSha !== command.expectedApprovedHeadSha
      ) {
        return refusal('CONTRACT_MISMATCH', `integration "${previousOperationId}" is bound to base "${record.baseSha}" and head "${record.approvedHeadSha}", not the pair the command names`, {
          reason: 'integration-record-mismatch',
          operationId: previousOperationId,
          recorded: { baseSha: record.baseSha, approvedHeadSha: record.approvedHeadSha },
          expected: { baseSha: command.expectedBaseSha, approvedHeadSha: command.expectedApprovedHeadSha },
        }, meta)
      }

      // Step 5 — the previous operation must be settled in `needs-attention`. Its
      // `done` outcome is already completed; an in-progress row belongs to the
      // ordinary continuation, not to a recovery command.
      if (record.state === 'done') {
        const replayed = await deps.resume.resumeIntegration(Object.freeze({
          previousOperationId,
          resumeOperationId,
          reconciliation: 'commit-landed',
          ...(record.landedHeadSha === null ? {} : { landedHeadSha: record.landedHeadSha }),
          ...(record.commitSha === null ? {} : { commitSha: record.commitSha }),
          decisionId,
          meta: ledgerMeta,
        }))
        if (!replayed.ok) return fail(replayed.error, meta)
        return ok(completedOutcome(resumeOperationId, replayed.value), meta)
      }
      const lease = readLease(meta)
      if (!lease.ok) return fail(lease.error, meta)
      if (record.state !== 'needs-attention') {
        return refusal('TASK_CONFLICT', `integration "${previousOperationId}" is "${record.state}", not settled in "needs-attention"`, {
          reason: 'integration-in-progress',
          operationId: previousOperationId,
          state: record.state,
        }, meta)
      }

      // Step 6 — the task. It must still be the one waiting for attention (or the
      // crash window where this command already moved it), at the revision the
      // operator saw, in the workspace the record names.
      const taskResult = await readTask(taskId, meta)
      if (!taskResult.ok) return fail(taskResult.error, meta)
      const task = taskResult.value
      if (task.workspaceId !== record.workspaceId) {
        return refusal('CONTRACT_MISMATCH', `integration "${previousOperationId}" belongs to workspace "${record.workspaceId}", while task "${taskId}" is in "${task.workspaceId}"`, {
          reason: 'foreign-integration-record',
          operationId: previousOperationId,
          recordedWorkspaceId: record.workspaceId,
          taskWorkspaceId: task.workspaceId,
        }, meta)
      }
      if (task.state === 'done') {
        return refusal('TASK_CONFLICT', `task "${taskId}" is already "done"; nothing is left to resume`, {
          reason: 'task-terminal',
          taskId,
          state: task.state,
        }, meta)
      }
      // The crash window E2: the previous call moved the task and crashed before
      // the ledger row existed. It is the same command (same derived id, no row),
      // so an `integrating` task is accepted at the revision that move produced.
      const integratingWindow = task.state === 'integrating'
      if (task.state !== 'needs-attention' && !integratingWindow) {
        return refusal('TASK_CONFLICT', `task "${taskId}" is "${task.state}", not "needs-attention"`, {
          reason: 'task-not-needs-attention',
          taskId,
          state: task.state,
        }, meta)
      }
      const revisionMatches = integratingWindow
        ? task.revision === expectedRevision || task.revision === expectedRevision + 1
        : task.revision === expectedRevision
      if (!revisionMatches) {
        return refusal('STALE_REVISION', `task "${taskId}" is at revision ${task.revision}, not the revision the command observed`, {
          reason: 'revision-stale',
          taskId,
          expected: expectedRevision,
          actual: task.revision,
        }, meta)
      }

      // Step 7 — the journal. Reads only; no merge, no revert, no reset.
      const reading = await readJournal(record, meta)
      if (!reading.ok) return fail(reading.error, meta)
      const journal = reading.value

      // Step 8 — the fresh approval. The previous verdict is never consumed: the
      // gate id is a pure function of the new operation id, so this files a new
      // decision bound to the same approved head. A pending answer moves nothing.
      const view = approvalView(record, resumeOperationId, decisionId, journal, clock.now())
      let requested
      try {
        const lease = readLease(meta)
        if (!lease.ok) return fail(lease.error, meta)
        requested = await deps.approval.request(view, meta)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the fresh approval of resume "${resumeOperationId}" could not be filed: ${messageOf(error)}`, {
          reason: 'approval-seam-missing',
          operationId: resumeOperationId,
        }, meta)
      }
      if (!requested.ok) return fail(requested.error, meta)
      const freshDecisionId = requested.value
      const approval = await deps.approval.read(view, meta)
      if (!approval.ok) return fail(approval.error, meta)
      const state: ApprovalState = approval.value.state
      if (state === 'pending') {
        return ok(Object.freeze({
          status: 'awaiting-approval',
          operationId: resumeOperationId,
          decisionId: freshDecisionId,
          taskRevision: task.revision,
        }), meta)
      }
      if (state === 'rejected') {
        return refusal('GATE_CANCELLED', `the fresh approval "${freshDecisionId}" of resume "${resumeOperationId}" was rejected`, {
          reason: 'approval-rejected',
          decisionId: freshDecisionId,
          operationId: resumeOperationId,
        }, meta)
      }
      if (state === 'cancelled') {
        return refusal('GATE_CANCELLED', `the fresh approval "${freshDecisionId}" of resume "${resumeOperationId}" was withdrawn`, {
          reason: 'approval-cancelled',
          decisionId: freshDecisionId,
          operationId: resumeOperationId,
        }, meta)
      }
      if (state === 'expired') {
        return refusal('GATE_EXPIRED', `the fresh approval "${freshDecisionId}" of resume "${resumeOperationId}" expired`, {
          reason: 'approval-expired',
          decisionId: freshDecisionId,
          operationId: resumeOperationId,
        }, meta)
      }

      // Step 9 — provenance. Written only for a resume that is about to move the
      // task: an artifact claiming a recovery that never happened would be worse
      // than none. Replay-stable bytes keep a retry after a crash idempotent.
      const provenance = recordProvenance(command, record, resumeOperationId, freshDecisionId, journal, meta)
      if (!provenance.ok) return fail(provenance.error, meta)

      // Step 10 — the one durable effect on the task. The pure rule proves the
      // edge again; the graph transition is the compare-and-set on the revision.
      if (!integratingWindow) {
        const recovery = recoveryOf(command, freshDecisionId)
        const pure = resumeIntegrationTask(task, { recovery, at: clock.now() }, meta)
        if (!pure.ok) return fail(pure.error, meta)
        const moved = await move(taskId, task.revision, recovery, meta)
        if (!moved.ok) return fail(moved.error, meta)
      }

      // Step 11 — re-enter the ledger through the new row and finish the work.
      const stillLeading = readLease(meta)
      if (!stillLeading.ok) return fail(stillLeading.error, meta)
      const resumed = await deps.resume.resumeIntegration(integratorCommand(command, resumeOperationId, freshDecisionId, journal, ledgerMeta))
      if (!resumed.ok) return fail(resumed.error, meta)
      // This call performed the recovery, even when it finished it: `already-completed`
      // belongs to a replay of an operation the ledger had already settled.
      return ok(resumedOutcome(resumeOperationId, previousOperationId, resumed.value, journal.reconciliation), meta)
  }

  /**
   * Try to derive the resume identity of a command, for reporting without trusting it.
   *
   * The record of a refused call should still name the ledger identity the command
   * would have derived; a malformed command derives nothing and is reported `''`.
   */
  function reportedId(command: unknown): string {
    if (typeof command !== 'object' || command === null) return ''
    const input = command as { readonly previousOperationId?: unknown; readonly meta?: unknown }
    if (typeof input.previousOperationId !== 'string' || input.previousOperationId.trim() === '') return ''
    if (typeof input.meta !== 'object' || input.meta === null) return ''
    const operationId = (input.meta as { readonly operationId?: unknown }).operationId
    if (typeof operationId !== 'string' || operationId.trim() === '') return ''
    try {
      return integrationResumeOperationId(input.previousOperationId, operationId)
    } catch {
      return ''
    }
  }

  /**
   * The retained window and the counters of the resume surface.
   *
   * These are acceptance evidence, not a second scheduler: they are in-memory
   * facts of this leadership, bounded like the integration composition's ring, and
   * they are never read by the command's decisions.
   */
  const ring: IntegrationResumeRecord[] = []
  const counters: Record<IntegrationResumeRunOutcome, number> = {
    'awaiting-approval': 0,
    resumed: 0,
    'already-completed': 0,
    refused: 0,
    deferred: 0,
    failed: 0,
  }
  let evicted = 0
  const byCode = new Map<string, number>()

  /** Append one call record, evicting the oldest beyond the cap. */
  function record(entry: IntegrationResumeRecord): void {
    ring.push(entry)
    if (ring.length > INTEGRATION_RESUME_CAPACITY) {
      ring.shift()
      evicted += 1
    }
    counters[entry.outcome] += 1
    if (entry.code !== undefined) byCode.set(entry.code, (byCode.get(entry.code) ?? 0) + 1)
  }

  /** Build the record of one call from its answer. */
  function recordOf(
    command: IntegrationResumeCommand,
    result: Result<IntegrationResumeOutcome>,
    at: EpochMs,
  ): IntegrationResumeRecord {
    const previousOperationId = typeof command?.previousOperationId === 'string' && command.previousOperationId.trim() !== ''
      ? command.previousOperationId
      : undefined
    const taskId = typeof command?.taskId === 'string' && command.taskId.trim() !== '' ? command.taskId : undefined
    if (result.ok) {
      const value = result.value
      return Object.freeze({
        at,
        operationId: value.operationId,
        ...(previousOperationId === undefined ? {} : { previousOperationId }),
        ...(taskId === undefined ? {} : { taskId }),
        outcome: value.status,
        ...(value.status === 'resumed' ? { reconciliation: value.reconciliation } : {}),
        reason: value.status === 'awaiting-approval'
          ? `waiting for approval "${value.decisionId}"`
          : value.status === 'resumed'
            ? `task "${taskId ?? ''}" re-entered integrating (${value.reconciliation})`
            : `integration "${value.integration.operationId}" was already completed`,
      })
    }
    return Object.freeze({
      at,
      operationId: reportedId(command),
      ...(previousOperationId === undefined ? {} : { previousOperationId }),
      ...(taskId === undefined ? {} : { taskId }),
      outcome: result.error.code === 'ADAPTER_UNAVAILABLE' ? 'deferred' : 'refused',
      code: result.error.code,
      reason: result.error.message,
    })
  }

  return Object.freeze({
    async resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationResumeOutcome>> {
      const at = clock.now()
      let result: Result<IntegrationResumeOutcome>
      try {
        result = await attempt(command)
      } catch (error) {
        record({
          at,
          operationId: reportedId(command),
          outcome: 'failed',
          reason: messageOf(error),
        })
        throw error
      }
      record(recordOf(command, result, at))
      return result
    },
    entries(): readonly IntegrationResumeRecord[] {
      return Object.freeze([...ring])
    },
    stats(): IntegrationResumeStats {
      return Object.freeze({
        resumed: counters.resumed,
        alreadyCompleted: counters['already-completed'],
        awaitingApproval: counters['awaiting-approval'],
        refused: counters.refused,
        deferred: counters.deferred,
        failed: counters.failed,
        retained: ring.length,
        evicted,
        byCode: Object.freeze(Object.fromEntries(byCode)),
      })
    },
  })
}

/** Parse a stored refusal for the provenance document; an unreadable one is kept verbatim. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
