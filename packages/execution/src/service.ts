/**
 * The claim saga: ClaimIntent → graph claim → Attempt + lease → projection →
 * completed (architecture §9, §17, §18.2, §49).
 *
 * §9 states the shape and one prohibition: Beads/Task Graph and MyWork DB share no
 * transaction, so a claim is a saga plus idempotency, and **no workflow may assume
 * "usually the two calls run one after another"**. This module is that saga.
 *
 * Three rules shape every path here.
 *
 * - **The intent is durable before the graph is touched.** §9 step 1 is a commit of
 *   its own; only then does step 2 run. A crash between them leaves a recorded
 *   intent and an untouched graph, which is the case a reconciler can resolve
 *   without guessing.
 * - **Success is an observation, not a return value.** A step is marked `applied`
 *   only when the world shows it. A projection that could not be written leaves the
 *   saga at `attempted` with the attempt live, because §49 is explicit that an
 *   unavailable board does not stop execution — it degrades the projection.
 * - **Authority is checked on three axes, in a fixed order.** A callback presents
 *   the revision it saw, the controller epoch it belongs to, and the fence it holds
 *   (§17). The fence is compared against the *task's* current token, not against
 *   the attempt's own copy: an attempt that was superseded still carries its old
 *   fence, so comparing it to itself would let exactly the late result §17 exists
 *   to reject walk straight through.
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  ATTEMPT_TERMINAL_STATES,
  AUDIT_SCHEMA,
  MAX_CLAIMANT_LENGTH,
  MYWORK_ERROR_CODES,
  WORKTREE_REFUSAL_CODES,
  isWorkType,
  resolveWorktreeRefusal,
  type AttemptId,
  type AttemptRecord,
  type AttemptSettlementCommand,
  type ClaimCommand,
  type ClaimIntent,
  type ClaimIntentState,
  type ClaimOutcome,
  type ClaimRecoveryRequest,
  type ClaimStep,
  type ClaimStepKind,
  type ClockPort,
  type DomainEvent,
  type EpochMs,
  type GitPort,
  type MyWorkErrorCode,
  type MyWorkErrorShape,
  type OperationMeta,
  type Result,
  type Task,
  type TaskAttemptBindingCommand,
  type TaskGraphPort,
  type TaskId,
  type WorkspaceId,
  type WorktreePort,
  type WorktreeRefusal,
  type WorktreeRegistration,
  type WorktreeRequest,
  type WorkType,
} from '@dsh-mywork/contracts'
import {
  assertControllerEpoch,
  assertFence,
  assertRevision,
  canTransitionAttempt,
  fail,
  MyWorkError,
  ok,
  reconcileClaim,
  workTypePlanMismatch,
  workTypePlanRefusal,
} from '@dsh-mywork/core'
import { appendAuditEntry, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore, MyWorkTransaction } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'
import { EVIDENCE_ID_SHAPE, evidenceIdentifier } from '@dsh-mywork/evidence'
import {
  advanceIntent,
  allocateFence,
  assertClaimSchema,
  insertAttempt,
  insertIntent,
  listLiveAttempts,
  listOpenIntents,
  readAttempt,
  readFence,
  readIntent,
  readLiveAttempt,
  readSagaAttempt,
  readSteps,
  requireCounter,
  requireObject,
  requireText,
  settleAttempt,
  writeSteps,
} from './store.ts'
import { assertAttemptWorktreeSchema, insertAttemptWorktree, readAttemptWorktree } from './worktree-store.ts'
import { CLAIM_SAGA_SCHEMA_NAME, CLAIM_SAGA_SCHEMA_VERSION } from './schema.ts'
import type { TaskStopIntentStore } from './stop-intent.ts'

/** What the saga needs to run. */
export interface ClaimSagaDeps {
  /** Store opened with every migration this layer writes through. */
  readonly store: MyWorkStore
  /**
   * Task graph the saga writes through. Resolved by the caller through the
   * adapter registry, so this layer never names a backend (§11, §44).
   */
  readonly graph: TaskGraphPort
  /** Time source; a fake clock keeps the saga deterministic in tests. */
  readonly clock: ClockPort
  /**
   * Isolated worktrees of this deployment (§19).
   *
   * Present means every attempt is created with a checkout of its own, cut from
   * a base commit this saga pinned first. Absent means the saga runs exactly as
   * it did before worktree isolation existed — which is what keeps every existing
   * caller working, and what the plan's E-04 names as the first risk.
   */
  readonly worktrees?: WorktreePort
  /**
   * Shared checkout the worktrees are cut from.
   *
   * Required together with {@link ClaimSagaDeps.worktrees} and
   * {@link ClaimSagaDeps.git}: a saga that isolated some attempts and not others
   * would be worse than one that never did.
   */
  readonly repository?: string
  /**
   * Git reader of that shared checkout.
   *
   * `ClaimCommand` carries no base SHA, and §19 requires the base to be pinned
   * **before** the attempt exists — so the saga reads it from the repository the
   * attempt will work next to, through the port, rather than inventing one.
   */
  readonly git?: GitPort
  /**
   * The durable per-task admission close of `task.stop-and-cancel` (T08-B).
   *
   * Absent means this deployment composes no operator stop, and a claim is
   * admitted exactly as before — which is what keeps every existing saga
   * composition working. Present means a task an operator is stopping admits no
   * new attempt: the check runs before the intent row is inserted, so a refused
   * claim leaves no durable residue (`UNSCHEDULABLE`, reason `task-stopping`).
   */
  readonly stopIntents?: TaskStopIntentStore
}

/** The three dependencies isolation needs, resolved once when the saga is built. */
interface ClaimIsolation {
  /** The port that creates and removes the checkouts. */
  readonly port: WorktreePort
  /** Shared checkout every worktree is cut from. */
  readonly repository: string
  /** Git reader of that checkout, used to pin the base commit. */
  readonly git: GitPort
}

/**
 * Resolve the isolation dependencies, refusing a partial configuration.
 *
 * A caller that supplies `worktrees` but no `repository` would otherwise get a
 * saga that silently skips isolation — the one failure mode §19 must not have,
 * because the acceptance criterion is "parallel attempts do not write to the
 * shared checkout" and a silent fallback would break it without saying so.
 * @param deps - the saga's dependencies.
 * @returns the resolved isolation, or `undefined` when it is not configured at all.
 * @throws {ExecutionError} `invalid-input` when only some of the three are supplied.
 */
function resolveIsolation(deps: ClaimSagaDeps): ClaimIsolation | undefined {
  const supplied = [deps.worktrees, deps.repository, deps.git].filter(value => value !== undefined).length
  if (supplied === 0) return undefined
  if (supplied !== 3) {
    throw new ExecutionError(
      'invalid-input',
      'dsh-mywork: worktree isolation needs worktrees, repository, and git together; '
        + 'a partial configuration would run attempts without the checkout §19 requires',
    )
  }
  return Object.freeze({
    port: deps.worktrees as WorktreePort,
    repository: deps.repository as string,
    git: deps.git as GitPort,
  })
}

/**
 * The saga's surface: one object, no backend names, no board.
 *
 * `claim` runs the five §9 steps. `settle` is the authoritative callback a running
 * worker calls when it finishes. `recover` and `revoke` are the two answers §49
 * requires for an unfinished saga — finish it, or take it away.
 */
export interface ClaimSaga {
  /** Run the §9 claim steps for one task. */
  claim(command: ClaimCommand): Promise<Result<ClaimOutcome>>
  /** The authoritative settlement callback of a running attempt (§17). */
  settle(command: AttemptSettlementCommand): Promise<Result<ClaimOutcome>>
  /** Finish an unfinished saga: verify what is there, then apply the remainder. */
  recover(request: ClaimRecoveryRequest): Promise<Result<ClaimOutcome>>
  /** Take the claim and the lease away and stop the attempt (§49). */
  revoke(request: ClaimRecoveryRequest): Promise<Result<ClaimOutcome>>
  /** The live attempt of a task, if it has one. */
  attemptOf(taskId: TaskId): AttemptRecord | undefined
  /** Every attempt that still holds a lease. */
  liveAttempts(workspaceId?: WorkspaceId): readonly AttemptRecord[]
  /** Every saga that still owes work, oldest first. */
  openIntents(workspaceId?: WorkspaceId): readonly ClaimIntent[]
  /** The step journal of one saga, for the operator's recovery banner (§5.2). */
  stepsOf(operationId: string): readonly ClaimStep[]
  /**
   * Late refusals since this saga was composed: a metric, never an audit entry (§50).
   *
   * The count grows in exactly one place — the `STALE_FENCE` guard of the
   * ownership check — where a caller whose fence is no longer the task's current
   * token is refused **before** any `record(...)` runs. An unauthorized caller is
   * therefore observable without being allowed to append to the append-only
   * journal. There is no rate limit and no reset window: the value accumulates for
   * the life of the saga, which is the named remainder of the recovery design
   * (§14 item 4).
   */
  refusals(): { readonly staleFence: number; readonly since: number }
}

/** Failure codes a port raises from a guard, before it can have written anything. */
const GUARDED_CODES: readonly string[] = Object.freeze([
  'STALE_REVISION',
  'ENTITY_CYCLE',
  'CAPABILITY_UNSUPPORTED',
  'ADAPTER_UNAVAILABLE',
  'CONTRACT_MISMATCH',
])

/**
 * Whether a thrown value is a typed refusal the caller can act on.
 *
 * The check reads `code` structurally instead of using `instanceof`: every package
 * here bundles its dependencies, so the adapter that answers the task graph carries
 * its **own** copy of the error class and an `instanceof` test would never
 * recognise it — the refusal would surface as an opaque failure instead of the
 * code the architecture assigns it.
 * @param error - value thrown by a port or a store.
 */
function refusalShape(error: unknown): MyWorkErrorShape | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, message, details } = error as {
    readonly code?: unknown
    readonly message?: unknown
    readonly details?: unknown
  }
  if (typeof code !== 'string' || !GUARDED_CODES.includes(code)) return undefined
  return {
    code: code as MyWorkErrorShape['code'],
    message: typeof message === 'string' ? message : `dsh-mywork: the task graph refused with ${code}`,
    details:
      typeof details === 'object' && details !== null
        ? (details as Readonly<Record<string, unknown>>)
        : Object.freeze({ code }),
  }
}

/**
 * The §42 code a thrown value carries, when it carries one of the closed set.
 *
 * Wider than {@link refusalShape} on purpose. That helper answers "did this port
 * refuse before it could have written anything" — the question a *decision*
 * needs. Here the code only ever becomes a durable detail string, so any code of
 * the architecture's own vocabulary is truthful, while a code invented elsewhere
 * must not reach the record. A thrown value with no such code — including the
 * `TypeError` a port without the operation throws — yields `undefined`, and the
 * caller substitutes the one code that means "this graph could not answer".
 * @param error - value thrown by a port.
 */
function refusalCodeOf(error: unknown): MyWorkErrorCode | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && (MYWORK_ERROR_CODES as readonly string[]).includes(code)
    ? (code as MyWorkErrorCode)
    : undefined
}

/**
 * The `details.reason` a typed refusal carries, when it carries one.
 *
 * The binding record names the code of a refused write *and* the reason, because
 * the two failures a deployment can meet are otherwise the same string: the
 * composition declines an operation its backend does not serve, and a caller
 * that reached the raw forwarding proxy gets the same `ADAPTER_UNAVAILABLE` from
 * it. A value with no readable reason — a `TypeError` from a port that lacks the
 * member entirely, a refusal that carries none — yields `undefined`, and the
 * record keeps its shorter, code-only form.
 * @param error - value thrown by a port.
 */
function refusalReasonOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const details = (error as { readonly details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const reason = (details as { readonly reason?: unknown }).reason
  return typeof reason === 'string' && reason.trim() !== '' ? reason : undefined
}

/**
 * The worktree refusal a failed port answer carries, when it carries one.
 *
 * Read from `details.refusal` and validated against the closed vocabulary rather
 * than parsed out of the message: the error code alone is not enough, because
 * `WORKTREE_DIRTY` and `WORKTREE_MISSING` both travel as `TASK_CONFLICT` and the
 * saga has to report which situation it actually met.
 * @param error - the failure a worktree or git port answered with.
 */
function refusalOfFailure(error: MyWorkErrorShape): WorktreeRefusal | undefined {
  return resolveWorktreeRefusal(error.details?.['refusal'])
}

/**
 * The worktree refusal a failed `GitPort.resolveHead` answer stands for.
 *
 * The git port answers a repository with no commit in its own words —
 * `TASK_CONFLICT` with `details.reason === 'no-head'` — rather than speaking
 * {@link WorktreeRefusal}, and the saga is where that answer has to be
 * translated: §19 pins the base commit **before** the attempt exists, so a
 * repository with nothing to pin is a claim that can never produce an isolated
 * attempt, not a transient fault to recover from. The worktree adapter reads the
 * same token the same way when it refuses `prepare`
 * (`packages/worktree-adapter/src/adapter.ts`), so the two paths agree on one
 * spelling of "there is no commit to cut from".
 * @param error - the failure a git or worktree port answered with.
 */
function isolationRefusalOfFailure(error: MyWorkErrorShape): WorktreeRefusal | undefined {
  const spelled = refusalOfFailure(error)
  if (spelled !== undefined) return spelled
  return error.details?.['reason'] === 'no-head' ? 'EMPTY_REPOSITORY' : undefined
}

/** The §9 steps in order, so the journal and the state machine cannot drift apart. */
const STEP_ORDER: readonly ClaimStepKind[] = Object.freeze(['intent', 'claim', 'attempt', 'projection', 'complete'])

/** A fresh journal: the intent landed, everything after it is still owed. */
function initialSteps(): readonly ClaimStep[] {
  return Object.freeze(
    STEP_ORDER.map((kind, index) =>
      Object.freeze({
        seq: index + 1,
        kind,
        state: kind === 'intent' ? ('applied' as const) : ('pending' as const),
      }),
    ),
  )
}

/** Mark one step of a journal, leaving the others as they were. */
function markStep(
  steps: readonly ClaimStep[],
  kind: ClaimStepKind,
  state: ClaimStep['state'],
  detail?: string,
): readonly ClaimStep[] {
  return Object.freeze(
    steps.map(step =>
      step.kind === kind
        ? Object.freeze({ ...step, state, ...(detail === undefined ? {} : { detail }) })
        : step,
    ),
  )
}

/** One-line description of a thrown value, for the journal. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/**
 * Why the operation identity cannot root an evidence identifier, or `undefined`
 * when it can.
 *
 * One arm only — the alphabet. Length is deliberately *not* refused here: it is
 * the one attribute {@link evidenceIdentifier} absorbs without losing the
 * operation's identity (deterministically, and uniquely by digest), while an
 * alphabet the store refuses cannot be folded without renaming the operation,
 * which is the caller's decision and not this layer's. A length arm would also be
 * dead by construction: it could only feed the worst composition *through* the
 * funnel, whose whole contract is to answer something the store accepts.
 * @param operationId - the identity the caller named.
 */
function operationIdentityRefusal(operationId: string): string | undefined {
  return EVIDENCE_ID_SHAPE.test(operationId) ? undefined : 'operation-id-not-usable'
}

/** Whether an attempt reached a state from which it can no longer settle. */
function isTerminalAttempt(state: AttemptRecord['state']): boolean {
  return ATTEMPT_TERMINAL_STATES.includes(state)
}

/** Whether a saga reached a state from which it will not move. */
function isTerminalIntent(state: ClaimIntentState): boolean {
  return state === 'completed' || state === 'recovered' || state === 'revoked' || state === 'abandoned'
}

/** Reject a malformed claim before any store is touched. */
function requireClaim(command: ClaimCommand): void {
  const input = requireObject(command, 'a claim command')
  requireText(input['taskId'], 'taskId')
  requireText(input['workspaceId'], 'workspaceId')
  requireText(input['claimant'], 'claimant', MAX_CLAIMANT_LENGTH)
  requireText(input['agentId'], 'agentId')
  requireCounter(input['expectedRevision'], 'expectedRevision')
  requireCounter(input['leaseMs'], 'leaseMs')
  if (input['leaseMs'] === 0) {
    throw new ExecutionError('invalid-input', 'dsh-mywork: leaseMs must be a positive integer')
  }
  if (input['attemptId'] !== undefined) requireText(input['attemptId'], 'attemptId')
  // Full T09 (plan 28 §B2): a claim that names a work type names one of the six
  // ADR028 values, or it is a malformed command — never a value a plan could be
  // resolved from. Absent stays `code`, the documented back-compatibility.
  if (input['workType'] !== undefined && !isWorkType(input['workType'])) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: a claim's workType ${JSON.stringify(input['workType'])} is not one of the six work types (ADR028)`,
    )
  }
  requireObject(input['meta'], 'the operation identity')
}

/** Reject a malformed recovery request before any store is touched. */
function requireRecovery(request: ClaimRecoveryRequest): void {
  const input = requireObject(request, 'a recovery request')
  requireText(input['operationId'], 'operationId')
  if (input['action'] !== 'recover' && input['action'] !== 'revoke') {
    throw new ExecutionError('invalid-input', `dsh-mywork: unknown claim recovery action "${String(input['action'])}"`)
  }
  const decision = requireObject(input['decision'], 'a recovery decision')
  requireText(decision['decidedBy'], 'decidedBy')
  requireCounter(decision['at'], 'at')
  if (decision['reason'] !== undefined) requireText(decision['reason'], 'reason')
}

/**
 * Build the claim saga over one store and one task graph.
 * @param deps - store, task graph, and clock.
 * @throws {ExecutionError} `schema-missing` when the store lacks a schema this layer writes through.
 */
export function createClaimSaga(deps: ClaimSagaDeps): ClaimSaga {
  const { store, graph } = deps
  store.transaction(tx =>
    assertClaimSchema(tx, [
      { version: 1, name: 'outbox-inbox' },
      { version: CLAIM_SAGA_SCHEMA_VERSION, name: CLAIM_SAGA_SCHEMA_NAME },
    ]),
  )
  const isolation = resolveIsolation(deps)
  if (isolation !== undefined) {
    // §19's binding table is checked by name, not by version: the number comes
    // from the allocator at the composition root (F-63, D08), so this layer
    // cannot name it — and a store missing the table must fail here, where the
    // saga was wired, instead of halfway through a claim.
    store.transaction(tx => assertAttemptWorktreeSchema(tx))
  }
  const now = (): EpochMs => deps.clock.now()

  /**
   * Late refusals since this saga was composed (§50, E-49).
   *
   * A number in this closure and nothing else: the refusal it counts is answered
   * before any `record(...)` call, so the append-only journal stays writable only
   * by authorized callers. No window and no reset timer are declared — the count
   * lives as long as the saga, and the missing flush channel is a named remainder
   * of the recovery design (§14 item 4), not an oversight.
   */
  let staleFenceRefusals = 0
  /** The saga's own clock reading at composition, reported by {@link ClaimSaga.refusals}. */
  const refusalsSince: EpochMs = now()

  /** Write the evidence, the audit row, and the outbox event of one settled fact. */
  function record(
    tx: MyWorkTransaction,
    input: {
      readonly workspaceId: WorkspaceId
      readonly correlationId: string
      readonly event: DomainEvent
      readonly auditType: 'claim.recorded' | 'claim.recovered' | 'attempt.assigned' | 'attempt.revoked'
      readonly auditId: string
      readonly taskId: TaskId
      readonly attemptId?: string
      readonly detail: Readonly<Record<string, unknown>>
    },
  ): void {
    const auditId = evidenceIdentifier(input.auditId)
    const artifactId = evidenceIdentifier(`${auditId}-artifact`)
    putArtifact(
      tx,
      {
        artifactId,
        // A claim's detail is the saga record itself: which step landed, which
        // fence was issued, which reconciliation decided. `worker-report` is the
        // closest declared kind, and the artifact kind vocabulary is a closed
        // list in the contracts, so this layer does not invent a thirteenth.
        kind: 'worker-report',
        workspaceId: input.workspaceId,
        correlationId: input.correlationId,
        contentType: 'application/json',
        bytes: new TextEncoder().encode(JSON.stringify(input.detail)),
      },
      now(),
    )
    appendAuditEntry(tx, {
      schema: AUDIT_SCHEMA,
      auditId,
      type: input.auditType,
      workspaceId: input.workspaceId,
      correlationId: input.correlationId,
      occurredAt: now(),
      taskId: input.taskId,
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      artifactId,
    })
    tx.outbox.append({
      event: input.event,
      workspaceId: input.workspaceId,
      correlationId: input.correlationId,
      // The same identity the audit row carries: the event and the fact it
      // announces must be findable by one id, and the funnel is what makes that
      // id one the store accepts.
      eventId: auditId,
    })
  }

  /** Read one intent, or throw the typed refusal a missing operation deserves. */
  function requireIntent(operationId: string): ClaimIntent {
    const intent = store.transaction(tx => readIntent(tx, operationId))
    if (intent === undefined) {
      throw new ExecutionError('not-found', `dsh-mywork: no claim operation "${operationId}"`, {
        details: { operationId },
      })
    }
    return intent
  }

  /** The outcome a saga already recorded, so a repeat answers instead of re-running. */
  function outcomeOf(intent: ClaimIntent, task?: Task): ClaimOutcome {
    return Object.freeze({
      operationId: intent.operationId,
      state: intent.state,
      taskId: intent.taskId,
      ...(intent.attemptId === undefined ? {} : { attemptId: intent.attemptId }),
      ...(intent.fence === undefined ? {} : { fence: intent.fence }),
      ...(intent.holder === undefined ? {} : { holder: intent.holder }),
      ...(task === undefined ? {} : { task }),
    })
  }

  /**
   * Read the task the graph holds, distinguishing "absent" from "unreadable".
   *
   * The difference decides whether a reconciler may act at all: a task the graph
   * reports as missing is an observation, while a graph that cannot be read is the
   * absence of one, and §49 forbids resolving a saga on the second.
   */
  async function readTask(taskId: TaskId): Promise<{ readonly task?: Task; readonly failure?: MyWorkErrorShape }> {
    try {
      return Object.freeze({ task: await graph.get(taskId) })
    } catch (error) {
      const refusal = refusalShape(error)
      if (refusal !== undefined) return Object.freeze({ failure: refusal })
      throw error
    }
  }

  /**
   * Record the attempt that owns a task, and say how that went (`R-76`, §9).
   *
   * The call is **unconditional**. Asking whether the operation exists would
   * decide nothing: the composed application forwards through a `Proxy` that
   * answers a function for every property, so a `typeof` probe is vacuously true
   * and the absence only surfaces when the call is made. A backend that cannot
   * store a binding is the composition's to refuse — it answers
   * `ADAPTER_UNAVAILABLE` with `details.reason === 'binding-unsupported'` — and a
   * raw port that simply lacks the method throws here. Both land in the same
   * place: a recorded failure, never an escaping error.
   *
   * A refusal is deliberately **not** fatal, and the saga does not roll back.
   * §49 keeps execution going when the graph cannot answer; the task is already
   * in an attempt-holding state and only the binding is missing. That the fact
   * was not recorded stays observable in the durable `projection` detail this
   * returns, and in the typed `TASK_CONFLICT` the next move out of the state
   * produces — a task that holds an attempt it does not name cannot be moved at
   * all.
   *
   * The revision handed to the port is the one the **move into the state**
   * returned, never `intent.baseRevision`: a saga resumed after another one took
   * the task over would otherwise silently re-bind a task it no longer owns.
   * @param task - the task the graph answered with, in the state that holds the attempt.
   * @param attemptId - the attempt this saga created.
   * @param meta - operation identity.
   * @returns the task as the graph answered it, and the durable detail to record.
   */
  async function bindAttemptToTask(
    task: Task,
    attemptId: AttemptId,
    meta: OperationMeta,
  ): Promise<{ readonly task: Task; readonly detail: string }> {
    // The operation is optional in the type only so a backend may decline it;
    // this call is what makes a decline visible.
    const bind = graph.bindAttempt as (
      this: TaskGraphPort,
      command: TaskAttemptBindingCommand,
    ) => Promise<Task>
    try {
      const bound = await bind.call(graph, {
        id: task.id,
        attemptId,
        expectedRevision: task.revision,
        meta,
      })
      return Object.freeze({ task: bound, detail: 'binding: applied' })
    } catch (error) {
      // The code that reaches the durable detail is checked against the closed
      // §42 vocabulary, which is wider than {@link refusalShape}: that helper
      // answers "did this port refuse before writing anything", which is what a
      // *decision* needs, while this string only ever reports how the binding
      // went. Any code the architecture defines is truthful here; a code invented
      // outside it must never end up in the record.
      const code = refusalCodeOf(error)
      // The *reason* is recorded beside the code because the two ways a backend
      // can fail to bind are otherwise indistinguishable in the record: the
      // composition's wrapper declines an operation the adapter does not serve
      // (`details.reason: 'binding-unsupported'`), while a caller that reached
      // the raw forwarding proxy gets the same `ADAPTER_UNAVAILABLE` from it.
      // Without the reason the durable detail cannot tell the deployment's
      // explicit decision from an accident, which is exactly what F2 of this
      // step's review found unguarded.
      const reason = refusalReasonOf(error)
      return Object.freeze({
        task,
        detail: reason === undefined
          ? `binding: failed:${code ?? 'ADAPTER_UNAVAILABLE'}`
          : `binding: failed:${code ?? 'ADAPTER_UNAVAILABLE'}:${reason}`,
      })
    }
  }

  /** Project and bind from one observation; callers own their failure policy and commits. */
  async function projectTask(
    intent: ClaimIntent,
    attemptId: AttemptId,
    meta: OperationMeta,
    task: Task | undefined,
  ): Promise<Result<{ readonly task: Task; readonly detail: string }>> {
    if (task?.state !== 'assigned') {
      try {
        task = await graph.transition({
          id: intent.taskId,
          to: 'assigned',
          meta,
          expectedRevision: intent.baseRevision,
          expectedAssignee: intent.claimant,
        })
      } catch (error) {
        if (refusalCodeOf(error) === 'TASK_CONFLICT') {
          const observed = (await readTask(intent.taskId)).task
          if (
            observed?.state !== 'assigned'
            || observed.assignee !== intent.claimant
            || (observed.activeAttemptId !== undefined && observed.activeAttemptId !== attemptId)
          ) throw error
          // Binding must use the revision that confirmed the projection, not a later read.
          task = observed
        } else {
          const refusal = refusalShape(error)
          if (refusal === undefined) throw error
          return fail(refusal, meta)
        }
      }
    }
    // Recovery repeats the binding even when the state transition landed before a crash.
    return ok(await bindAttemptToTask(task, attemptId, meta), meta)
  }

  /**
   * The attempt a claim names, when it may be adopted (R-81).
   *
   * A named attempt is adoptable only while it is **live** and belongs to the same
   * task: a terminal attempt cannot execute, and another task's attempt is not this
   * saga's to continue. Both are refusals rather than a reason to mint a second
   * attempt under the same `operationId` — the durable row a review queue
   * registered *is* the attempt the continuation is supposed to run, and minting a
   * replacement would leave the registered one `stale` and named by no saga.
   * @param tx - transaction to read through.
   * @param attemptId - the attempt the claim names.
   * @param taskId - the task the claim is for.
   * @returns the attempt, or `undefined` when it may not be adopted.
   */
  function adoptableAttempt(
    tx: MyWorkTransaction,
    attemptId: AttemptId,
    taskId: TaskId,
  ): AttemptRecord | undefined {
    const named = readAttempt(tx, attemptId)
    if (named === undefined) return undefined
    if (named.taskId !== taskId) return undefined
    if (isTerminalAttempt(named.state)) return undefined
    return named
  }

  /**
   * The refusal a claim that names an attempt nobody may adopt is answered with.
   *
   * `CONTRACT_MISMATCH`, not a conflict: the caller asserted an attempt identity
   * that contradicts what the store holds, and no retry of this claim can make the
   * named attempt adoptable. `details.reason` names the case so a caller can tell
   * this apart from the saga's other contract mismatches without matching prose.
   * @param attemptId - the attempt the caller named.
   * @param taskId - the task the claim was for.
   */
  function notAdoptable(attemptId: AttemptId, taskId: TaskId): MyWorkError {
    return new MyWorkError(
      'CONTRACT_MISMATCH',
      `dsh-mywork: attempt "${attemptId}" cannot be adopted by the claim of task "${taskId}"`,
      { details: { attemptId, taskId, reason: 'attempt-not-adoptable' } },
    )
  }

  /**
   * §9 step 3: create the attempt with its lease and its fence.
   *
   * Superseding a live attempt happens here, and only here. A second saga reaches
   * this point only after it **won the graph claim**, which means the graph has
   * already decided that the previous worker no longer holds the task — so moving
   * that attempt to `stale` records a decision the backend made, rather than
   * stealing work MyWork merely believes is free. The partial unique index would
   * refuse the insert otherwise, which is the §17 invariant holding either way.
   *
   * The one exception is the adoption path of R-81: an intent that **names** an
   * attempt does not mint one, it continues the named one — see
   * {@link adoptableAttempt}.
   */
  function createAttempt(
    tx: MyWorkTransaction,
    intent: ClaimIntent,
    agentId: string,
    leaseMs: number,
    workType: WorkType | undefined,
  ): { readonly attempt: AttemptRecord; readonly superseded?: AttemptRecord } {
    const at = now()
    if (intent.attemptId !== undefined) {
      // R-81. The named attempt keeps its own id, fence, controller epoch, lease
      // and agent, and — the point of the whole path — its own `operationId`: the
      // claim intent was recorded under that same `operationId`, which is how
      // `settle` finds the saga that owns the attempt. Superseding it here instead
      // would leave the registered attempt `stale`, settleable by nobody, holding
      // nothing but the record that it was thrown away.
      const adopted = adoptableAttempt(tx, intent.attemptId, intent.taskId)
      if (adopted === undefined) throw notAdoptable(intent.attemptId, intent.taskId)
      return Object.freeze({ attempt: adopted })
    }
    const superseded = readLiveAttempt(tx, intent.taskId)
    if (superseded !== undefined) {
      const moved = settleAttempt(tx, superseded.id, superseded.state, 'stale', at)
      if (!moved) {
        throw new ExecutionError(
          'conflict',
          `dsh-mywork: the live attempt "${superseded.id}" of task "${intent.taskId}" moved while superseding it`,
          { details: { taskId: intent.taskId, attemptId: superseded.id } },
        )
      }
    }
    const fence = allocateFence(tx, intent.taskId, at)
    const attempt: AttemptRecord = Object.freeze({
      // The attempt's identity is composed from the operation id, and `record`
      // writes it into the audit row's own `attemptId` column — which the evidence
      // store validates with the same limit and shape as any other identifier
      // (`packages/evidence/src/metadata.ts:327` → `readId` at `:112`). An
      // unbounded `attempt-<operationId>` therefore throws inside step 3 of a
      // claim, long before any worker sees it: measured, a 97-character scheduler
      // key composed a 105-character attempt id and the claim died with
      // `invalid-input`, `details.length` 105. Folding the mint keeps the attempt
      // id and the audit row's reference to it the same string — which is what
      // makes the row name the attempt it is about — and leaves every id that
      // already fits (operation ids up to 56 characters) byte for byte.
      id: evidenceIdentifier(`attempt-${intent.operationId}`),
      taskId: intent.taskId,
      workspaceId: intent.workspaceId,
      agentId,
      state: 'leased' as const,
      revision: 1,
      fence,
      controllerEpoch: intent.controllerEpoch,
      leaseExpiresAt: at + leaseMs,
      operationId: intent.operationId,
      createdAt: at,
      // Full T09 (plan 28 §B2): the plan is fixed by the same INSERT that mints
      // the attempt, from the work type the claim named. Absent stays absent —
      // `NULL` and "no work type named" are one documented state (⇒ `code`), so a
      // pre-T09 caller's attempt reads exactly as it always did.
      ...(workType === undefined ? {} : { workType }),
    })
    insertAttempt(tx, attempt)
    return Object.freeze({ attempt, ...(superseded === undefined ? {} : { superseded }) });
  }

  /**
   * The ownership checks of §17: is this caller still the owner of this task?
   *
   * The fence is compared against the **task's** current token, and that is the
   * whole point of the order. An attempt that was superseded still carries its old
   * fence, so comparing the caller's token against the attempt's own copy would
   * let exactly the late result §17 exists to reject walk straight through. The
   * epoch follows, because "your controller lost leadership" is a different
   * answer from "your attempt was superseded".
   *
   * The revision is deliberately **not** checked here: see {@link assertRevision}.
   */
  function assertOwnership(
    attempt: AttemptRecord,
    taskFence: number,
    expectedFence: number,
    meta: OperationMeta,
  ): Result<number> {
    if (expectedFence !== taskFence) {
      // The single late-refusal point (§50, E-49): counted here, and returned
      // before any `record(...)` runs, so a caller that lost its fence becomes
      // visible in the counter and leaves no row anywhere.
      staleFenceRefusals += 1
      return fail(
        new MyWorkError('STALE_FENCE', `dsh-mywork: fence ${expectedFence} is not the current fence ${taskFence} of task "${attempt.taskId}"`, {
          details: { expected: expectedFence, actual: taskFence, attemptId: attempt.id, taskId: attempt.taskId },
        }),
        meta,
      )
    }
    if (meta.controllerEpoch === undefined) {
      throw new TypeError(
        `dsh-mywork: a settlement of attempt "${attempt.id}" requires the controller epoch in OperationMeta`,
      )
    }
    const epoch = assertControllerEpoch(meta.controllerEpoch, attempt.controllerEpoch, meta)
    if (!epoch.ok) return fail(epoch.error, meta)
    const fence = assertFence(expectedFence, attempt.fence, meta)
    if (!fence.ok) return fail(fence.error, meta)
    return ok(attempt.fence, meta)
  }

  /**
   * Record that the attempt step failed and move the saga to a state a reconciler
   * can act on.
   *
   * The state is read inside the transaction rather than taken from a caller's
   * copy: the transaction that failed rolled back, so the row is at whatever state
   * the last commit left it.
   * @param operationId - the saga whose step failed.
   * @param to - the state to move to (`abandoned` for a precondition, `recovering` for a retryable fault).
   * @param failure - one-line description recorded on the intent and in the journal.
   */
  function failAttemptStep(operationId: string, to: ClaimIntentState, failure: string): void {
    store.transaction(tx => {
      const current = readIntent(tx, operationId)
      if (current === undefined) return
      advanceIntent(tx, current.operationId, current.state, to, now(), { failure })
      writeSteps(tx, current.operationId, markStep(readSteps(tx, current.operationId), 'attempt', 'failed', failure))
    })
  }

  /**
   * §9 steps 3-5 against a saga whose claim already holds: create the attempt,
   * project it, and complete.
   *
   * Shared by `claim` and by `recover`'s `create-attempt` branch, because §9's
   * crash-recovery case ("ClaimIntent exists, TaskGraph claimed, Attempt missing")
   * must run exactly the same code as the happy path — a second implementation of
   * the same steps is where a double execution would come from.
   *
   * `workType` is the plan the attempt is created under (full T09; plan 28 §B2).
   * `claim` passes the value its command named; `recover` passes the task's current
   * work type, because a recovered step 3 is the only moment that attempt's plan is
   * decided and there is no earlier durable copy to re-read — the crash happened
   * before the attempt row existed. A malformed value never reaches here: the
   * callers refuse it before this function (and the INSERT's CHECK would refuse it
   * anyway).
   */
  async function attemptAndComplete(
    intent: ClaimIntent,
    agentId: string,
    leaseMs: number,
    workType: WorkType | undefined,
  ): Promise<Result<ClaimOutcome>> {
    const meta: OperationMeta = Object.freeze({
      operationId: intent.operationId,
      correlationId: intent.correlationId,
      expectedRevision: intent.baseRevision,
      controllerEpoch: intent.controllerEpoch,
    })
    // §19: the base commit is pinned **before** the attempt exists. Two reasons,
    // and the order matters for both. A repository with no commit is a
    // precondition, and refusing it before an attempt is recorded means there is
    // nothing to revoke afterwards; and the pin has to describe the checkout as it
    // was before any work, which is only true while the attempt does not exist yet.
    let baseSha: string | undefined
    if (isolation !== undefined) {
      const head = await isolation.git.resolveHead(isolation.repository, meta)
      if (!head.ok) {
        const refusal = isolationRefusalOfFailure(head.error)
        const failure = `${head.error.code}: ${head.error.message}`
        if (refusal === 'EMPTY_REPOSITORY') {
          // A precondition, not a transient fault: the claim is abandoned because
          // it can never produce an isolated attempt, and the caller is told which
          // situation it met rather than being invited to retry.
          failAttemptStep(intent.operationId, 'abandoned', failure)
          return fail(
            new MyWorkError('TASK_CONFLICT', head.error.message, {
              details: { ...head.error.details, refusal, reason: 'worktree-precondition' },
            }),
            meta,
          )
        }
        failAttemptStep(intent.operationId, 'recovering', failure)
        return fail(head.error, meta)
      }
      baseSha = head.value
    }
    let attempt: AttemptRecord
    try {
      attempt = store.transaction(tx => {
        // The state is re-read inside the transaction rather than taken from the
        // caller's copy: `claim` advances the intent to `claimed` in an earlier
        // transaction, so a caller-held state would be stale by exactly one step
        // and the compare-and-set below would refuse a legal transition.
        const current = readIntent(tx, intent.operationId)
        if (current === undefined) {
          throw new ExecutionError('not-found', `dsh-mywork: the claim "${intent.operationId}" disappeared`, {
            details: { operationId: intent.operationId },
          })
        }
        const created = createAttempt(tx, current, agentId, leaseMs, workType)
        const steps = markStep(markStep(readSteps(tx, current.operationId), 'attempt', 'applied'), 'projection', 'pending')
        writeSteps(tx, current.operationId, steps)
        const moved = advanceIntent(tx, current.operationId, current.state, 'attempted', now(), {
          attemptId: created.attempt.id,
          fence: created.attempt.fence,
        })
        if (!moved) {
          throw new ExecutionError('conflict', `dsh-mywork: the claim "${current.operationId}" moved while creating its attempt`, {
            details: { operationId: current.operationId, state: current.state },
          })
        }
        record(tx, {
          workspaceId: current.workspaceId,
          correlationId: current.correlationId,
          event: {
            type: 'attempt.lease.granted',
            payload: {
              operationId: current.operationId,
              attemptId: created.attempt.id,
              taskId: current.taskId,
              fence: created.attempt.fence,
              ...(created.superseded === undefined ? {} : { supersededAttemptId: created.superseded.id }),
            },
          },
          auditType: 'attempt.assigned',
          auditId: `${current.operationId}-attempt`,
          taskId: current.taskId,
          attemptId: created.attempt.id,
          detail: { attempt: created.attempt, superseded: created.superseded ?? null },
        })
        return created.attempt
      })
    } catch (error) {
      if (error instanceof MyWorkError) {
        // The adoption guard of R-81. Its refusal is already typed and already
        // names its reason, and it is not retryable: the intent called for an
        // attempt that is not there to continue. Converting it into a conflict
        // would both lose the code the caller must act on and move the saga to
        // `recovering`, as if a later pass could produce the attempt after all.
        return fail(error, meta)
      }
      if (error instanceof ExecutionError && error.code === 'conflict') {
        const failure = describe(error)
        // The state is read again rather than assumed: the transaction that threw
        // rolled back, so the row is at whatever state the last commit left it.
        store.transaction(tx => {
          const current = readIntent(tx, intent.operationId)
          if (current !== undefined) {
            advanceIntent(tx, current.operationId, current.state, 'recovering', now(), { failure })
            writeSteps(tx, current.operationId, markStep(readSteps(tx, current.operationId), 'attempt', 'failed', failure))
          }
        })
        return fail(
          new MyWorkError('TASK_CONFLICT', error.message, { details: { ...error.details, failure } }),
          meta,
        )
      }
      throw error
    }

    // §19: the checkout, created outside any transaction. `MyWorkStore.transaction`
    // is synchronous by construction — an async body is refused because it would
    // commit before its work finished — so the git process cannot run inside one,
    // and the saga's discipline is what carries the durable intent across the gap:
    // the attempt and its fence are already committed, so a crash here leaves a
    // statement of what was about to happen rather than a half-written row.
    if (isolation !== undefined && baseSha !== undefined) {
      // §19 with the row already written: the attempt already owns a checkout, so
      // the port is **not** asked for another one. This is the continuation case of
      // R-81 — a review queue copies the binding of the rejected attempt onto its
      // successor (§2.10), and the successor has to work in that same directory.
      // Asking `prepare` again would cut a second checkout and bind the attempt to a
      // path nobody recorded, which is the state §19 exists to make impossible. What
      // is verified instead is the base: a binding cut from a different commit is a
      // checkout this attempt must not work in.
      const recorded = store.transaction(tx => readAttemptWorktree(tx, attempt.id))
      if (recorded !== undefined && recorded.baseSha !== baseSha) {
        throw new ExecutionError(
          'conflict',
          `dsh-mywork: attempt "${attempt.id}" is bound to base "${recorded.baseSha}", not to the pinned base "${baseSha}"`,
          {
            details: {
              attemptId: attempt.id,
              recorded: recorded.baseSha,
              pinned: baseSha,
              reason: 'worktree-base-mismatch',
            },
          },
        )
      }
      let prepared: WorktreeRegistration | undefined
      if (recorded === undefined) {
        const request: WorktreeRequest = Object.freeze({
          workspaceId: attempt.workspaceId,
          taskId: attempt.taskId,
          attemptId: attempt.id,
          baseSha,
        })
        const outcome = await isolation.port.prepare(request, meta)
        if (!outcome.ok) {
          const refusal = refusalOfFailure(outcome.error)
          const failure = `${outcome.error.code}: ${outcome.error.message}`
          const at = now()
          store.transaction(tx => {
            const current = readIntent(tx, intent.operationId)
            if (current === undefined) return
            // The attempt never ran, so it is revoked rather than failed: revoking
            // releases the task's lease slot and records that the lease was taken
            // back before any work happened, while the intent is abandoned because
            // the claim produced no execution at all.
            settleAttempt(tx, attempt.id, attempt.state, 'revoked', at)
            advanceIntent(tx, current.operationId, current.state, 'abandoned', at, { failure })
            writeSteps(tx, current.operationId, markStep(readSteps(tx, current.operationId), 'attempt', 'failed', failure))
          })
          return fail(
            new MyWorkError(
              refusal === undefined ? 'TASK_CONFLICT' : WORKTREE_REFUSAL_CODES[refusal],
              outcome.error.message,
              { details: { ...outcome.error.details, refusal, attemptId: attempt.id, reason: 'worktree-refused' } },
            ),
            meta,
          )
        }
        prepared = outcome.value
      }
      store.transaction(tx => {
        const existing = readAttemptWorktree(tx, attempt.id)
        if (existing !== undefined) {
          // The same fact arriving twice (a saga resumed after a crash between the
          // checkout and its row, or the row an adopted attempt already carried). It
          // is verified rather than duplicated: a binding that disagreed would mean
          // the attempt is about to work in a checkout nobody recorded, which is the
          // state §19 exists to make impossible. When the row was already there the
          // port was never called, so there is no prepared registration to compare
          // against — the base check above is the one that ran.
          if (prepared !== undefined && (existing.path !== prepared.path || existing.baseSha !== prepared.baseSha)) {
            throw new ExecutionError(
              'conflict',
              `dsh-mywork: attempt "${attempt.id}" is bound to "${existing.path}", not to "${prepared.path}"`,
              { details: { attemptId: attempt.id, recorded: existing.path, prepared: prepared.path } },
            )
          }
          return
        }
        if (prepared === undefined) {
          throw new ExecutionError(
            'conflict',
            `dsh-mywork: the worktree binding of attempt "${attempt.id}" disappeared while it was being prepared`,
            { details: { attemptId: attempt.id, reason: 'worktree-binding-vanished' } },
          )
        }
        insertAttemptWorktree(tx, {
          attemptId: attempt.id,
          path: prepared.path,
          branch: prepared.branch,
          baseSha: prepared.baseSha,
          createdAt: now(),
        })
      })
    }

    // §9 step 4: the projection. A graph that refuses here does **not** undo the
    // attempt: §49 keeps execution going when the board or the graph is
    // unavailable and degrades the projection instead, so the saga stays at
    // `attempted` with a live, authoritative lease and the caller is told.
    //
    // A task that is already `assigned` is the one refusal that is not a failure:
    // it means the projection landed in an earlier run of this saga (or of a
    // previous one on the same task), and re-issuing `assigned → assigned` would
    // be an illegal transition on every backend. The observation decides.
    const projected = await projectTask(intent, attempt.id, meta, (await readTask(intent.taskId)).task)
    if (!projected.ok) {
      const projectionFailure = `${projected.error.code}: ${projected.error.message}`
      store.transaction(tx => {
        writeSteps(tx, intent.operationId, markStep(readSteps(tx, intent.operationId), 'projection', 'failed', projectionFailure))
      })
      return ok(
        Object.freeze({
          operationId: intent.operationId,
          state: 'attempted' as const,
          taskId: intent.taskId,
          attemptId: attempt.id,
          fence: attempt.fence,
          projectionDegraded: true,
        }),
        meta,
      )
    }

    const { task, detail: bindingDetail } = projected.value

    // §9 step 5: completed, with the operation identity carried through. The
    // projection is recorded as its own state first, so the window between step 4
    // and step 5 is observable rather than inferred: a saga found in `projected`
    // is one whose task is already `assigned` and which only owes its completion.
    store.transaction(tx => {
      const steps = markStep(readSteps(tx, intent.operationId), 'projection', 'applied', bindingDetail)
      writeSteps(tx, intent.operationId, steps)
      const projected = advanceIntent(tx, intent.operationId, 'attempted', 'projected', now())
      if (!projected) {
        throw new ExecutionError('conflict', `dsh-mywork: the claim "${intent.operationId}" moved while projecting`, {
          details: { operationId: intent.operationId },
        })
      }
    })
    store.transaction(tx => {
      const steps = markStep(readSteps(tx, intent.operationId), 'complete', 'applied')
      writeSteps(tx, intent.operationId, steps)
      const moved = advanceIntent(tx, intent.operationId, 'projected', 'completed', now())
      if (!moved) {
        throw new ExecutionError('conflict', `dsh-mywork: the claim "${intent.operationId}" moved while completing`, {
          details: { operationId: intent.operationId },
        })
      }
      record(tx, {
        workspaceId: intent.workspaceId,
        correlationId: intent.correlationId,
        event: {
          type: 'claim.completed',
          payload: { operationId: intent.operationId, taskId: intent.taskId, attemptId: attempt.id, fence: attempt.fence },
        },
        auditType: 'claim.recorded',
        auditId: `${intent.operationId}-completed`,
        taskId: intent.taskId,
        attemptId: attempt.id,
        detail: { operationId: intent.operationId, state: 'completed', attempt },
      })
    })
    return ok(
      Object.freeze({
        operationId: intent.operationId,
        state: 'completed' as const,
        taskId: intent.taskId,
        attemptId: attempt.id,
        fence: attempt.fence,
        ...(task === undefined ? {} : { task }),
      }),
      meta,
    )
  }

  const saga: ClaimSaga = {
    async claim(command: ClaimCommand): Promise<Result<ClaimOutcome>> {
      requireClaim(command)
      const meta = command.meta
      // R-84: the identity this operation will be recorded under is checked before
      // the first write, so an operation whose id cannot root an evidence
      // identifier is refused as a typed `Result` rather than by a throw from
      // inside the first transaction — where the caller would have to guess which
      // of the five steps had already landed.
      const identityRefusal = operationIdentityRefusal(meta.operationId)
      if (identityRefusal !== undefined) {
        return fail(
          new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the operation "${meta.operationId}" is not a usable identifier`, {
            details: { operationId: meta.operationId, reason: identityRefusal },
          }),
          meta,
        )
      }
      // Full T09 (plan 28 §B2, ADR028): the plan is decided here, before §9 step 1
      // writes anything and — the load-bearing part — before `attemptAndComplete`
      // reaches `git.resolveHead` and `worktrees.prepare`. A plan whose execution
      // this deployment cannot run is refused as a typed `CAPABILITY_UNSUPPORTED`,
      // so no attempt row, no fence token, no checkout and no graph claim is
      // created for work the deployment cannot execute. No currently declared plan
      // is refused; the guard is what keeps "declared" from silently meaning
      // "executed" when a later contract appends an execution plan.
      const planRefusal = workTypePlanRefusal(command.workType)
      if (planRefusal !== undefined) return fail(planRefusal, meta)
      const namedAttemptId = command.attemptId
      if (namedAttemptId !== undefined) {
        // R-81 precondition, checked before §9 step 1 writes anything. An intent
        // that names an attempt nobody may adopt would otherwise be recorded,
        // advanced to `claimed`, and only then refuse — leaving that `operationId`
        // unfinished for good (`claim-unfinished`) with no attempt to settle and no
        // recovery to run, because the refusal is deliberate rather than a fault.
        // The authoritative check is repeated inside the attempt transaction; this
        // one exists so the common refusal leaves no durable residue.
        const adoptable = store.transaction(tx =>
          adoptableAttempt(tx, namedAttemptId, command.taskId),
        )
        if (adoptable === undefined) return fail(notAdoptable(namedAttemptId, command.taskId), meta)
      }
      const existing = store.transaction(tx => readIntent(tx, meta.operationId))
      if (existing !== undefined) {
        // The operation id names an operation, not a slot: answering a different
        // claim with the first one's outcome would report work nobody asked for.
        const sameIntent =
          existing.taskId === command.taskId
          && existing.claimant === command.claimant
          && existing.workspaceId === command.workspaceId
        if (!sameIntent) {
          return fail(
            new MyWorkError('TASK_CONFLICT', 'dsh-mywork: the operation id is already used by another claim', {
              details: { operationId: meta.operationId, reason: 'operation-id-reused', taskId: existing.taskId },
            }),
            meta,
          )
        }
        if (isTerminalIntent(existing.state)) {
          // A settled saga answers with what it recorded, and with the task as the
          // graph holds it now, so a repeat and the first call are indistinguishable
          // to the caller — which is what idempotency means here.
          const observed = await readTask(existing.taskId)
          return ok(outcomeOf(existing, observed.task), meta)
        }
        // An unfinished saga is not re-run here: resuming it is `recover`'s job,
        // because only a decision can tell "finish it" from "take it away".
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: the claim "${meta.operationId}" is unfinished in state "${existing.state}"`, {
            details: { operationId: meta.operationId, state: existing.state, reason: 'claim-unfinished' },
          }),
          meta,
        )
      }

      // The per-task admission close (plan 24 :407, T08-B). It runs before §9
      // step 1 writes anything, so a claim refused because an operator is
      // stopping the task leaves no intent row, no step journal and no `to be
      // recovered` saga: the refusal is a decision, not a fault. The read is a
      // transaction of its own, exactly as the design freezes it — the stop
      // intent is written by the controller, and a claim racing it is refused by
      // this observation rather than by a lock the saga does not hold.
      const stopIntents = deps.stopIntents
      if (stopIntents !== undefined) {
        const open = stopIntents.openFor(command.taskId)
        if (open !== undefined && open.operationId !== meta.operationId) {
          return fail(
            new MyWorkError(
              'UNSCHEDULABLE',
              `dsh-mywork: task "${command.taskId}" is being stopped by operation "${open.operationId}" and admits no attempt`,
              {
                details: {
                  taskId: command.taskId,
                  operationId: open.operationId,
                  phase: open.phase,
                  reason: 'task-stopping',
                },
              },
            ),
            meta,
          )
        }
      }

      const at = now()
      const intent: ClaimIntent = Object.freeze({
        operationId: meta.operationId,
        correlationId: meta.correlationId,
        workspaceId: command.workspaceId,
        taskId: command.taskId,
        claimant: command.claimant,
        controllerEpoch: meta.controllerEpoch ?? 0,
        baseRevision: command.expectedRevision,
        state: 'recorded' as const,
        // Recorded at step 1 so a recovery can create the attempt §9 says is missing
        // with the agent and the lease window the work was actually admitted for,
        // instead of inventing either at recovery time (§17).
        agentId: command.agentId,
        leaseMs: command.leaseMs,
        recordedAt: at,
        updatedAt: at,
      })

      // §9 step 1. Its own commit, before the graph is touched: a crash from here
      // on leaves a durable statement of what was about to happen.
      store.transaction(tx => {
        insertIntent(tx, intent)
        writeSteps(tx, intent.operationId, initialSteps())
        record(tx, {
          workspaceId: intent.workspaceId,
          correlationId: intent.correlationId,
          event: {
            type: 'claim.intent.recorded',
            payload: { operationId: intent.operationId, taskId: intent.taskId, baseRevision: intent.baseRevision },
          },
          auditType: 'claim.recorded',
          auditId: `${intent.operationId}-recorded`,
          taskId: intent.taskId,
          detail: { intent },
        })
      })

      // §9 step 2. `expectedRevision` is deliberately not passed: `bd update
      // --claim` takes no precondition (ADR023), so the revision is guarded at
      // step 4 through `graph.transition`, which does accept one.
      let claimResult: { readonly won: boolean; readonly holder?: string }
      try {
        claimResult = await graph.claim({ id: intent.taskId, claimant: intent.claimant, meta })
      } catch (error) {
        const refusal = refusalShape(error)
        if (refusal === undefined) throw error
        const failure = `${refusal.code}: ${refusal.message}`
        store.transaction(tx => {
          advanceIntent(tx, intent.operationId, 'recorded', 'recovering', now(), { failure })
          writeSteps(tx, intent.operationId, markStep(readSteps(tx, intent.operationId), 'claim', 'failed', failure))
        })
        return fail(refusal, meta)
      }

      if (!claimResult.won) {
        // Losing the race is an ordinary outcome of two workers reaching one ready
        // task, not an error — but this saga has nothing left to do.
        const holder = claimResult.holder
        store.transaction(tx => {
          advanceIntent(tx, intent.operationId, 'recorded', 'abandoned', now(), {
            ...(holder === undefined ? {} : { holder }),
          })
          writeSteps(
            tx,
            intent.operationId,
            markStep(readSteps(tx, intent.operationId), 'claim', 'failed', `held by ${holder ?? 'another worker'}`),
          )
        })
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: task "${intent.taskId}" is held by "${holder ?? 'another worker'}"`, {
            details: { taskId: intent.taskId, holder: holder ?? null, reason: 'claim-lost' },
          }),
          meta,
        )
      }

      store.transaction(tx => {
        // R-81: the attempt this claim continues is written onto the intent **here**,
        // and not at the insert above, because `insertIntent` writes `attempt_id` as
        // NULL by construction — the identity of §9 step 3 is step 3's to record. This
        // advance is the last commit before that step, so the attempt transaction
        // reads the named identity back from the durable row rather than from an
        // argument, and a crash between the two leaves an intent that still says
        // which attempt it was going to continue. On the ordinary path nothing is
        // written and the column keeps the NULL the insert gave it.
        advanceIntent(
          tx,
          intent.operationId,
          'recorded',
          'claimed',
          now(),
          namedAttemptId === undefined ? {} : { attemptId: namedAttemptId },
        )
        writeSteps(tx, intent.operationId, markStep(readSteps(tx, intent.operationId), 'claim', 'applied'))
      })

      return attemptAndComplete(intent, command.agentId, command.leaseMs, command.workType)
    },

    async settle(command: AttemptSettlementCommand): Promise<Result<ClaimOutcome>> {
      // The target state and the operation identity are validated before anything is
      // read: `settled_at` is what frees a task's lease slot, so a target that is not
      // terminal would release the lease while leaving the attempt live, and a
      // missing identity would surface as a TypeError from inside a transaction
      // rather than as the refusal the caller can act on.
      const settlement = requireObject(command, 'a settlement command')
      const meta = requireObject(settlement['meta'], 'the operation identity') as unknown as OperationMeta
      if (!ATTEMPT_TERMINAL_STATES.includes(settlement['to'] as AttemptRecord['state'])) {
        throw new ExecutionError(
          'invalid-input',
          `dsh-mywork: a settlement must target a terminal attempt state, received "${String(settlement['to'])}"`,
        )
      }
      const to = settlement['to'] as 'completed' | 'failed' | 'timed-out' | 'cancelled'
      const authority = requireObject(command.authority, 'attempt authority')
      requireText(authority['attemptId'], 'attemptId')
      requireCounter(authority['expectedRevision'], 'expectedRevision')
      requireCounter(authority['expectedFence'], 'expectedFence')
      requireCounter(authority['at'], 'at')
      requireCounter(authority['controllerEpoch'], 'controllerEpoch')
      requireText(meta.operationId, 'operationId')
      requireText(meta.correlationId, 'correlationId')
      const attemptId = String(authority['attemptId'])
      const expectedRevision = Number(authority['expectedRevision'])
      const expectedFence = Number(authority['expectedFence'])
      const at = Number(authority['at'])

      const attempt = store.transaction(tx => readAttempt(tx, attemptId))
      if (attempt === undefined) {
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: no attempt "${attemptId}"`, {
            details: { attemptId, reason: 'attempt-not-found' },
          }),
          meta,
        )
      }
      const intent = store.transaction(tx => readIntent(tx, attempt.operationId))
      if (intent === undefined) {
        return fail(
          new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: attempt "${attemptId}" names no claim saga`, {
            details: { attemptId, operationId: attempt.operationId },
          }),
          meta,
        )
      }

      const taskFence = store.transaction(tx => readFence(tx, attempt.taskId))
      const checked = assertOwnership(attempt, taskFence, expectedFence, meta)
      if (!checked.ok) return fail(checked.error, meta)

      if (isTerminalAttempt(attempt.state)) {
        // The attempt already settled, so its revision has moved past whatever the
        // caller saw. That is not a stale caller — it is the same fact arriving
        // twice — so a repeat answers with the recorded outcome instead of being
        // refused for a revision the settlement itself changed.
        if (attempt.state !== to) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" is already "${attempt.state}"`, {
              details: { attemptId, state: attempt.state, requested: to, reason: 'attempt-already-settled' },
            }),
            meta,
          )
        }
        return ok(outcomeOf(intent), meta)
      }

      // Only a live attempt is checked against the revision the caller observed:
      // a caller that cannot say which revision it is speaking about, while the
      // attempt is still open, is exactly the caller the check exists for.
      const revision = assertRevision(expectedRevision, attempt.revision, meta)
      if (!revision.ok) return fail(revision.error, meta)
      // An attempt waiting for a person ran nothing to completion: it can time out
      // or be withdrawn, never be settled as done or failed (plan 24 §7.4).
      if (attempt.state === 'waiting-human' && !canTransitionAttempt('waiting-human', to)) {
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" is waiting for a person and cannot settle as "${to}"`, {
            details: { attemptId, state: attempt.state, requested: to, reason: 'attempt-waiting-human' },
          }),
          meta,
        )
      }

      const moved = store.transaction(tx => {
        const settled = settleAttempt(
          tx,
          attemptId,
          attempt.state,
          to,
          at,
          expectedRevision,
          expectedFence,
        )
        if (!settled) return false
        writeSteps(
          tx,
          intent.operationId,
          markStep(readSteps(tx, intent.operationId), 'complete', 'applied', `settled as ${to}`),
        )
        // A saga that already completed keeps that state: settling its attempt is a
        // later fact about the same operation, not a second completion. A saga that
        // stopped short of completion (a degraded projection, say) is settled by
        // this call, which is the `recovered` case.
        if (intent.state !== 'completed') {
          advanceIntent(tx, intent.operationId, intent.state, 'recovered', at)
        }
        record(tx, {
          workspaceId: attempt.workspaceId,
          correlationId: meta.correlationId,
          event: {
            type: 'claim.recovered',
            payload: {
              operationId: intent.operationId,
              attemptId,
              taskId: attempt.taskId,
              to: to,
              fence: attempt.fence,
            },
          },
          auditType: 'claim.recovered',
          auditId: `${intent.operationId}-settled-${to}`,
          taskId: attempt.taskId,
          attemptId,
          detail: { attemptId, to: to, fence: attempt.fence, revision: attempt.revision },
        })
        return true
      })
      if (!moved) {
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" moved while settling`, {
            details: { attemptId, reason: 'attempt-moved' },
          }),
          meta,
        )
      }
      const settledState = store.transaction(tx => readIntent(tx, intent.operationId)?.state ?? intent.state)
      return ok(
        Object.freeze({
          operationId: intent.operationId,
          // The saga's own state, read back rather than assumed: settling an
          // attempt is not the same fact as finishing a claim, and reporting the
          // second when only the first happened would overstate what occurred.
          state: settledState,
          taskId: attempt.taskId,
          attemptId,
          fence: attempt.fence,
        }),
        meta,
      )
    },

    async recover(request: ClaimRecoveryRequest): Promise<Result<ClaimOutcome>> {
      requireRecovery(request)
      const intent = requireIntent(request.operationId)
      const meta: OperationMeta = Object.freeze({
        operationId: intent.operationId,
        correlationId: intent.correlationId,
        controllerEpoch: intent.controllerEpoch,
      })
      // R-84: the same precondition `claim` checks, and the reason it is read from
      // the durable intent rather than from the request: the identity under guard
      // is the one this branch's rows would carry, and the meta a refusal answers
      // with has to be the operation's own. A row that predates the claim-side
      // check is exactly the case this exists for — the funnel would happily fold
      // such an id, and folding it would record a fact under an operation name
      // nobody can correlate.
      const identityRefusal = operationIdentityRefusal(intent.operationId)
      if (identityRefusal !== undefined) {
        return fail(
          new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the operation "${intent.operationId}" is not a usable identifier`, {
            details: { operationId: intent.operationId, reason: identityRefusal },
          }),
          meta,
        )
      }
      if (isTerminalIntent(intent.state)) return ok(outcomeOf(intent), meta)

      const observed = await readTask(intent.taskId)
      if (observed.failure !== undefined) {
        // §49 and §9's recovery table both forbid acting on absent evidence:
        // revoking a live attempt because the graph could not be read is the one
        // mistake this path exists to avoid.
        return fail(observed.failure, meta)
      }

      // Two different questions, and conflating them revokes the wrong lease.
      //
      // `sagaAttempt` answers "did **this** saga create an attempt?" — that is what
      // `reconcileClaim`'s `attemptExists` means, and it is what decides whether
      // this saga's own work has to be finished or taken away.
      //
      // `taskAttempt` answers "does **anyone** hold this task?" — which may be a
      // newer, legitimate worker. This saga must never revoke that one: §49's
      // "attempt exists, agent does not" is about the agent this saga started.
      const sagaAttempt = store.transaction(tx => readSagaAttempt(tx, intent.operationId))
      const taskAttempt = store.transaction(tx => readLiveAttempt(tx, intent.taskId))
      const decision = reconcileClaim({
        taskId: intent.taskId,
        operationId: intent.operationId,
        claimant: intent.claimant,
        attemptExists: sagaAttempt !== undefined,
        ...(observed.task === undefined ? {} : { task: observed.task }),
      })

      // A live attempt that belongs to another saga means this saga is simply
      // superseded: the graph has moved on, someone else owns the work, and there
      // is nothing here to revoke. Closing the intent is the honest answer, and it
      // leaves the healthy lease untouched.
      if (sagaAttempt === undefined && taskAttempt !== undefined) {
        const at = request.decision.at
        store.transaction(tx => {
          advanceIntent(tx, intent.operationId, intent.state, 'abandoned', at, {
            decidedBy: request.decision.decidedBy,
            ...(request.decision.reason === undefined ? {} : { decisionReason: request.decision.reason }),
            holder: observed.task?.assignee ?? taskAttempt.agentId,
          })
          record(tx, {
            workspaceId: intent.workspaceId,
            correlationId: intent.correlationId,
            event: {
              type: 'claim.recovered',
              payload: {
                operationId: intent.operationId,
                action: 'superseded-by-other-saga',
                taskId: intent.taskId,
                holder: taskAttempt.operationId,
              },
            },
            auditType: 'claim.recovered',
            auditId: `${intent.operationId}-superseded`,
            taskId: intent.taskId,
            detail: { reconciliation: decision, supersededBy: taskAttempt.operationId },
          })
        })
        return ok(
          Object.freeze({
            operationId: intent.operationId,
            state: 'abandoned' as const,
            taskId: intent.taskId,
            reconciliation: decision,
            ...(observed.task === undefined ? {} : { task: observed.task }),
          }),
          meta,
        )
      }

      if (decision.action === 'complete') {
        // The claim and the attempt agree. What is still owed is the projection and
        // the completion, so the saga finishes them rather than being declared done
        // on a guess.
        //
        // Every state short of `completed` is finishable, not just `attempted`: a
        // saga can stop at `attempted` (projection not written), at `projected`
        // (completion not written), or at `recovering` (a step failed and was
        // recorded as such). Treating only one of them as recoverable is how a saga
        // ends up open forever with `recover` reporting success — the dead end a
        // probe found, and the reason this branch keys on "not yet completed"
        // rather than on one state.
        if (sagaAttempt !== undefined && intent.state !== 'completed') {
          // The projection may have landed already: §9 step 4 and step 5 are two
          // commits, and a crash between them leaves the task `assigned` with the
          // saga still short of `completed`. A transition to the state the task is
          // already in is illegal on every backend — `assigned → assigned` is not
          // an edge in the table, and the real adapter refuses it too — so the
          // observation is what decides, not a re-issue of the call. Without this
          // the one window §9 names would be permanently unrecoverable.
          const projected = await projectTask(intent, sagaAttempt.id, meta, observed.task)
          if (!projected.ok) {
            const refusal = projected.error
            store.transaction(tx => {
              writeSteps(
                tx,
                intent.operationId,
                markStep(readSteps(tx, intent.operationId), 'projection', 'failed', `${refusal.code}: ${refusal.message}`),
              )
            })
            return fail(refusal, meta)
          }
          const { task, detail: bindingDetail } = projected.value
          store.transaction(tx => {
            const steps = markStep(
              markStep(readSteps(tx, intent.operationId), 'projection', 'applied', bindingDetail),
              'complete',
              'applied',
            )
            writeSteps(tx, intent.operationId, steps)
            advanceIntent(tx, intent.operationId, intent.state, 'recovered', now(), {
              decidedBy: request.decision.decidedBy,
              ...(request.decision.reason === undefined ? {} : { decisionReason: request.decision.reason }),
            })
            record(tx, {
              workspaceId: intent.workspaceId,
              correlationId: intent.correlationId,
              event: {
                type: 'claim.recovered',
                payload: { operationId: intent.operationId, action: 'complete', taskId: intent.taskId },
              },
              auditType: 'claim.recovered',
              // A recovery is a fact that can happen more than once — a first
              // attempt and the retry that finishes the plan are two different
              // observations — so the id carries a unique suffix. A fixed id would
              // make the second recovery collide in the append-only audit and fail
              // as `audit-conflict`, which is exactly what a repeated `recover` on a
              // saga that moved on would hit.
              auditId: `${intent.operationId}-recovered-complete-${randomUUID().slice(0, 8)}`,
              taskId: intent.taskId,
              attemptId: sagaAttempt.id,
              detail: { reconciliation: decision, attempt: sagaAttempt },
            })
          })
          return ok(
            Object.freeze({
              operationId: intent.operationId,
              state: 'recovered' as const,
              taskId: intent.taskId,
              attemptId: sagaAttempt.id,
              fence: sagaAttempt.fence,
              reconciliation: decision,
              ...(task === undefined ? {} : { task }),
            }),
            meta,
          )
        }
        // Unreachable through the branches above, and deliberately fail-closed: the
        // one answer this path must never give is `ok` on a saga that still owes
        // work, because a reconciler reading that would stop looking at an intent
        // that never settles.
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: the claim "${intent.operationId}" is open in state "${intent.state}" and recovery could not finish it`, {
            details: { operationId: intent.operationId, state: intent.state, action: decision.action, reason: 'claim-unfinishable' },
          }),
          meta,
        )
      }

      if (decision.action === 'create-attempt') {
        // §9's "ClaimIntent exists, TaskGraph claimed, Attempt missing". The
        // reconciliation that was reached is attached to the outcome, so the
        // operator can see which branch ran rather than only that something did.
        // §9's "ClaimIntent exists, TaskGraph claimed, Attempt missing". The agent
        // and the lease window come from the recorded intent, so the recovered
        // attempt is the one the claim was admitted for; a saga that never recorded
        // them cannot have reached step 3, and is refused rather than guessed at.
        // Full T09 (plan 28 §B2/B4): a recovered step 3 decides that attempt's
        // plan, and there is no earlier durable copy to re-read — the crash
        // happened before the attempt row existed. So the plan is decided from the
        // task the recovery just observed, with the same refusals a claim uses: an
        // unreadable work type is a typed `work-type-unreadable`, and a plan this
        // deployment cannot run is a typed `CAPABILITY_UNSUPPORTED` — both before
        // `attemptAndComplete` reaches the base pin and the checkout.
        if (intent.agentId === undefined || intent.leaseMs === undefined) {
          return fail(
            new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the claim "${intent.operationId}" records no agent, so its attempt cannot be recovered`, {
              details: { operationId: intent.operationId, reason: 'claim-agent-missing' },
            }),
            meta,
          )
        }
        const recoveredWorkType = observed.task?.workType
        const recoveredWorkTypeProblem = observed.task?.workTypeProblem
        if (recoveredWorkTypeProblem !== undefined || (recoveredWorkType !== undefined && !isWorkType(recoveredWorkType))) {
          // There is no durable side to compare here (the crash happened before the
          // attempt existed), so the only question is readability: a marker or a
          // value outside the closed six is the same typed `work-type-unreadable`
          // the plan revalidation answers, never a silent `code`.
          const problem = recoveredWorkTypeProblem
            ?? `work type ${JSON.stringify(recoveredWorkType)} is not one of the six ADR028 work types`
          const unreadable = workTypePlanMismatch(undefined, undefined, undefined, problem)
          if (unreadable !== undefined) return fail(unreadable, meta)
        }
        const planRefusal = workTypePlanRefusal(recoveredWorkType)
        if (planRefusal !== undefined) return fail(planRefusal, meta)
        const resumed = await attemptAndComplete(intent, intent.agentId, intent.leaseMs, recoveredWorkType)
        if (!resumed.ok) return resumed
        return ok(Object.freeze({ ...resumed.value, reconciliation: decision }), meta)
      }

      if (decision.action === 'revoke-claim') {
        // An attempt exists but the graph no longer names this claimant, so a newer
        // worker owns the work and this one must stop (§49).
        if (sagaAttempt === undefined) {
          throw new ExecutionError('conflict', `dsh-mywork: the claim "${intent.operationId}" has no live attempt to revoke`, {
            details: { operationId: intent.operationId },
          })
        }
        const at = request.decision.at
        store.transaction(tx => {
          settleAttempt(tx, sagaAttempt.id, sagaAttempt.state, 'revoked', at)
          advanceIntent(tx, intent.operationId, intent.state, 'revoked', at, {
            decidedBy: request.decision.decidedBy,
            ...(request.decision.reason === undefined ? {} : { decisionReason: request.decision.reason }),
            ...(observed.task?.assignee === undefined ? {} : { holder: observed.task.assignee }),
          })
          record(tx, {
            workspaceId: intent.workspaceId,
            correlationId: intent.correlationId,
            event: {
              type: 'attempt.lease.revoked',
              payload: { operationId: intent.operationId, attemptId: sagaAttempt.id, taskId: intent.taskId, reason: decision.reason },
            },
            auditType: 'attempt.revoked',
            auditId: `${intent.operationId}-revoked`,
            taskId: intent.taskId,
            attemptId: sagaAttempt.id,
            detail: { reconciliation: decision, attempt: sagaAttempt },
          })
        })
        return ok(
          Object.freeze({
            operationId: intent.operationId,
            state: 'revoked' as const,
            taskId: intent.taskId,
            attemptId: sagaAttempt.id,
            fence: sagaAttempt.fence,
            reconciliation: decision,
            ...(observed.task === undefined ? {} : { task: observed.task }),
          }),
          meta,
        )
      }

      // `abandon-intent`: the claim never took effect, so there is nothing to take
      // away — which is why this is not a revocation.
      const at = request.decision.at
      store.transaction(tx => {
        advanceIntent(tx, intent.operationId, intent.state, 'abandoned', at, {
          decidedBy: request.decision.decidedBy,
          ...(request.decision.reason === undefined ? {} : { decisionReason: request.decision.reason }),
        })
        record(tx, {
          workspaceId: intent.workspaceId,
          correlationId: intent.correlationId,
          event: {
            type: 'claim.recovered',
            payload: { operationId: intent.operationId, action: 'abandon-intent', taskId: intent.taskId },
          },
          auditType: 'claim.recovered',
          auditId: `${intent.operationId}-abandoned`,
          taskId: intent.taskId,
          detail: { reconciliation: decision },
        })
      })
      return ok(
        Object.freeze({
          operationId: intent.operationId,
          state: 'abandoned' as const,
          taskId: intent.taskId,
          reconciliation: decision,
          ...(observed.task === undefined ? {} : { task: observed.task }),
        }),
        meta,
      )
    },

    async revoke(request: ClaimRecoveryRequest): Promise<Result<ClaimOutcome>> {
      requireRecovery(request)
      const intent = requireIntent(request.operationId)
      const meta: OperationMeta = Object.freeze({
        operationId: intent.operationId,
        correlationId: intent.correlationId,
        controllerEpoch: intent.controllerEpoch,
      })
      if (intent.state === 'revoked') return ok(outcomeOf(intent), meta)
      if (isTerminalIntent(intent.state)) {
        return fail(
          new MyWorkError('TASK_CONFLICT', `dsh-mywork: the claim "${intent.operationId}" is already "${intent.state}"`, {
            details: { operationId: intent.operationId, state: intent.state, reason: 'claim-settled' },
          }),
          meta,
        )
      }
      const at = request.decision.at
      // The attempt this saga created, not whatever attempt the task happens to
      // hold. Revoking an explicit operation must never reach a newer worker's
      // lease: that worker took the task over legitimately, and this call names a
      // different operation — the same distinction `recover` has to make.
      const liveAttempt = store.transaction(tx => readSagaAttempt(tx, intent.operationId))
      store.transaction(tx => {
        if (liveAttempt !== undefined) {
          settleAttempt(tx, liveAttempt.id, liveAttempt.state, 'revoked', at)
        }
        advanceIntent(tx, intent.operationId, intent.state, 'revoked', at, {
          decidedBy: request.decision.decidedBy,
          ...(request.decision.reason === undefined ? {} : { decisionReason: request.decision.reason }),
        })
        record(tx, {
          workspaceId: intent.workspaceId,
          correlationId: intent.correlationId,
          event: {
            type: 'attempt.lease.revoked',
            payload: {
              operationId: intent.operationId,
              taskId: intent.taskId,
              ...(liveAttempt === undefined ? {} : { attemptId: liveAttempt.id }),
              reason: request.decision.reason ?? null,
            },
          },
          auditType: 'attempt.revoked',
          auditId: `${intent.operationId}-revoked-by-decision`,
          taskId: intent.taskId,
          ...(liveAttempt === undefined ? {} : { attemptId: liveAttempt.id }),
          detail: { decision: request.decision, attempt: liveAttempt ?? null },
        })
      })
      return ok(
        Object.freeze({
          operationId: intent.operationId,
          state: 'revoked' as const,
          taskId: intent.taskId,
          ...(liveAttempt === undefined ? {} : { attemptId: liveAttempt.id, fence: liveAttempt.fence }),
        }),
        meta,
      )
    },

    attemptOf(taskId: TaskId): AttemptRecord | undefined {
      return store.transaction(tx => readLiveAttempt(tx, taskId))
    },

    liveAttempts(workspaceId?: WorkspaceId): readonly AttemptRecord[] {
      return store.transaction(tx => listLiveAttempts(tx, workspaceId))
    },

    openIntents(workspaceId?: WorkspaceId): readonly ClaimIntent[] {
      return store.transaction(tx => listOpenIntents(tx, workspaceId))
    },

    stepsOf(operationId: string): readonly ClaimStep[] {
      return store.transaction(tx => readSteps(tx, operationId))
    },

    refusals(): { readonly staleFence: number; readonly since: number } {
      return Object.freeze({ staleFence: staleFenceRefusals, since: refusalsSince })
    },
  }

  return saga
}
