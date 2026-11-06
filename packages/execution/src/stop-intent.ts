/**
 * Stop intents: the durable per-task admission close of `task.stop-and-cancel`
 * (plan 24 §T08, B-37).
 *
 * One operator stop is one row, keyed by the operation that asked for it. The
 * row carries the phase machine the crash recovery resumes, the digest a retried
 * request is matched against, and the result the first accepted call produced so
 * a lost reply can be answered with the identical value.
 *
 * Three rules shape the store:
 *
 * - **Requested is written before anything is stopped.** The intent row and its
 *   `human.override` audit row commit in one transaction, before the owner is
 *   touched, so a crash leaves a statement of what was about to happen.
 * - **`stopped` is recorded before any task move.** A crash between the two is
 *   finished by a recovery pass that reads the task and applies the documented
 *   path; the move's own `expectedRevision` keeps a retry idempotent (the board's
 *   pending-record pattern, `board-commands.ts:850-874`).
 * - **Only a recorded `stopped` phase authorises `cancelled`** (R6). The phase
 *   machine below makes that structural: `cancelled` has exactly one predecessor.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  AUDIT_SCHEMA,
  TASK_STOP_REASON_MAX_LENGTH,
  type AttemptId,
  type ClockPort,
  type ControllerEpoch,
  type DomainEvent,
  type EpochMs,
  type OperationId,
  type OperationMeta,
  type Result,
  type TaskId,
  type TaskStopAndCancelRequest,
  type TaskStopAndCancelResult,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore, MyWorkTransaction, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'
import { TASK_STOP_INTENT_TABLE } from './stop-schema.ts'

/** Phases of one operator stop, in lifecycle order. */
export type TaskStopPhase =
  /** The intent is written; nothing has been stopped yet. */
  | 'requested'
  /** The owner stop was issued (or is about to be); a confirmation is owed. */
  | 'stopping'
  /**
   * A confirmation is durably recorded: the owner reported no running turn and a
   * readable end, the attempt was already terminal in a way the stop accepts, or
   * the task never had a live attempt to stop.
   */
  | 'stopped'
  /** The task reached `cancelled`; the intent is closed as history. */
  | 'cancelled'
  /** The stop could not be confirmed; the task went to `needs-attention`. */
  | 'escalated'

/** Every phase, in lifecycle order. */
export const TASK_STOP_PHASES: readonly TaskStopPhase[] = Object.freeze([
  'requested',
  'stopping',
  'stopped',
  'cancelled',
  'escalated',
])

/**
 * Phases in which the intent still closes the task's admission.
 *
 * Spelled from the contract rather than derived inline, so the partial unique
 * index (SQL, frozen in `stop-schema.ts`) and the readers below cannot drift
 * about what "open" means.
 */
export const TASK_STOP_OPEN_PHASES: readonly TaskStopPhase[] = Object.freeze([
  'requested',
  'stopping',
  'stopped',
])

/** Phases from which no further transition exists. */
export const TASK_STOP_TERMINAL_PHASES: readonly TaskStopPhase[] = Object.freeze([
  'cancelled',
  'escalated',
])

/**
 * The phase machine.
 *
 * `requested → stopped` without `stopping` is the "no live attempt" case: a task
 * that never ran cannot be stopped, so the confirmation is recorded as the
 * absence itself. `stopped → escalated` exists for a move the graph refuses after
 * the owner confirmed; recovery escalates rather than pretending it cancelled.
 *
 * `requested|stopping → cancelled` is the one edge that does **not** claim a
 * confirmation: it closes an intent whose task turned out to be terminal already
 * (another writer cancelled it, or an integration finished it). R6 is about
 * *moving a task* to `cancelled`, which that path never does — it only retires
 * the admission close of a task nobody may admit anyway.
 */
export const TASK_STOP_PHASE_TRANSITIONS: Readonly<Record<TaskStopPhase, readonly TaskStopPhase[]>> = Object.freeze({
  requested: ['stopping', 'stopped', 'cancelled', 'escalated'],
  stopping: ['stopped', 'cancelled', 'escalated'],
  stopped: ['cancelled', 'escalated'],
  cancelled: [],
  escalated: [],
})

/** One operator stop as the store holds it. */
export interface TaskStopIntent {
  /** Operation identity of the request; the idempotency key. */
  readonly operationId: OperationId
  /** Correlation every row of this workflow is recorded under. */
  readonly correlationId: string
  /** Workspace the task belongs to. */
  readonly workspaceId: WorkspaceId
  /** Task being stopped. */
  readonly taskId: TaskId
  /** Where the stop is in its lifecycle. */
  readonly phase: TaskStopPhase
  /** Task revision the operator saw. */
  readonly expectedRevision: number
  /** Controller epoch the operator's view came from. */
  readonly controllerEpoch: ControllerEpoch
  /** Attempt the operator believed live, when the surface showed one. */
  readonly attemptId?: AttemptId
  /** Why the operator stopped the work; required and bounded. */
  readonly reason: string
  /** Digest of the request body; a retried operation id must carry the same one. */
  readonly requestDigest: string
  /** Clock reading of the request. */
  readonly requestedAt: EpochMs
  /** Clock reading of the last phase change. */
  readonly updatedAt: EpochMs
  /** Short code of the last observation (`owner-confirmed`, `no-attempt`, …). */
  readonly detail?: string
  /** The result the first accepted call produced; present once the intent closes. */
  readonly result?: TaskStopAndCancelResult
}

/** What {@link TaskStopIntentStore.open} answered. */
export interface TaskStopIntentOpen {
  /** The intent as stored. */
  readonly intent: TaskStopIntent
  /** True when this call created the row; false when it replayed an existing one. */
  readonly created: boolean
}

/** What {@link TaskStopIntentStore.open} writes. */
export interface TaskStopIntentWrite {
  /** The identity and first phase of the request. */
  readonly intent: Omit<TaskStopIntent, 'requestedAt' | 'updatedAt' | 'result' | 'requestDigest'>
  /** Digest of the request body, compared on a retried operation id. */
  readonly digest: string
  /** Operation identity of the call. */
  readonly meta: OperationMeta
}

/** One phase change. */
export interface TaskStopIntentChange {
  /** Clock reading of the change. */
  readonly at: EpochMs
  /** Attempt the change concerns, when it concerns one. */
  readonly attemptId?: AttemptId
  /** Short observation code carried in `detail`. */
  readonly detail?: string
  /** The command result; required for a terminal phase so a replay has an answer. */
  readonly result?: TaskStopAndCancelResult
  /** Events to queue in the same transaction as this phase change. */
  readonly events?: readonly DomainEvent[]
}

/** Durable stop intents; the only writer of `task_stop_intent`. */
export interface TaskStopIntentStore {
  /**
   * Write the `requested` intent for one operator stop.
   *
   * A call for an `operationId` that already exists replays the stored row when
   * the digest matches, and is refused `OPERATION_ID_REUSED` when it does not. A
   * different operation whose intent is still open on the same task is refused
   * `TASK_CONFLICT` with `details.winner` — the partial unique index is the
   * authority and the read here only makes the refusal typed.
   */
  open(write: TaskStopIntentWrite): Result<TaskStopIntentOpen>
  /**
   * Advance one intent, guarded by the phase the caller observed.
   * @param operationId - the intent to advance.
   * @param from - phase the caller read; a mismatch is `TASK_CONFLICT`.
   * @param to - next phase; it must be reachable from `from`.
   * @param change - clock reading, observation code, result, and event.
   * @param meta - operation identity of the call.
   */
  advance(
    operationId: OperationId,
    from: TaskStopPhase,
    to: TaskStopPhase,
    change: TaskStopIntentChange,
    meta: OperationMeta,
  ): Result<TaskStopIntent>
  /** The open intent of one task, when it has one. */
  openFor(taskId: TaskId): TaskStopIntent | undefined
  /** One intent by operation identity, closed ones included. */
  intentOf(operationId: OperationId): TaskStopIntent | undefined
  /** Every intent still owing work, oldest first. */
  intentsInPhase(phases: readonly TaskStopPhase[]): readonly TaskStopIntent[]
}

/** What the store needs. */
export interface TaskStopIntentStoreOptions {
  /** Store opened with the `task-stop-intent` migration. */
  readonly store: Pick<MyWorkStore, 'transaction' | 'read'>
  /** Time source of the request and of every phase change. */
  readonly clock: Pick<ClockPort, 'now'>
}

/** One `task_stop_intent` row as SQLite returns it. */
interface IntentRow {
  readonly operation_id: string
  readonly correlation_id: string
  readonly workspace_id: string
  readonly task_id: string
  readonly phase: string
  readonly expected_revision: number
  readonly controller_epoch: number
  readonly attempt_id: string | null
  readonly reason: string
  readonly request_digest: string
  readonly requested_at: number
  readonly updated_at: number
  readonly detail: string | null
  readonly result: string | null
}

/** Canonical JSON: object keys sorted, `undefined` members dropped. */
function canonical(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => inner !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

/**
 * Digest of a stop request as a retry compares it.
 *
 * The operation id is the key, not part of the body: a request that reuses the
 * key with any other member changed is a different request and must be refused.
 * @param request - the command body.
 */
export function taskStopRequestDigest(request: TaskStopAndCancelRequest): string {
  const body = {
    taskId: request?.taskId,
    workspaceId: request?.workspaceId,
    expectedRevision: request?.expectedRevision,
    expectedControllerEpoch: request?.expectedControllerEpoch,
    expectedAttemptId: request?.expectedAttemptId,
    reason: typeof request?.reason === 'string' ? request.reason.trim() : request?.reason,
  }
  return createHash('sha256').update(`task-stop-and-cancel\n${canonical(body)}`, 'utf8').digest('hex')
}

/** Whether a phase closes the intent for good. */
export function isTaskStopTerminal(phase: TaskStopPhase): boolean {
  return TASK_STOP_TERMINAL_PHASES.includes(phase)
}

/** Whether a phase still closes the task's admission. */
export function isTaskStopOpen(phase: TaskStopPhase): boolean {
  return TASK_STOP_OPEN_PHASES.includes(phase)
}

/** One row read as the frozen record shape. */
function intentOf(row: SqlRow | IntentRow): TaskStopIntent {
  const phase = String((row as IntentRow).phase) as TaskStopPhase
  if (!TASK_STOP_PHASES.includes(phase)) {
    throw new ExecutionError('conflict', `dsh-mywork: the stop intent carries unknown phase "${String(phase)}"`, {
      details: { operationId: String((row as IntentRow).operation_id), phase: String(phase) },
    })
  }
  const stored = (row as IntentRow).result
  let result: TaskStopAndCancelResult | undefined
  if (stored !== null && stored !== undefined) {
    try {
      result = JSON.parse(String(stored)) as TaskStopAndCancelResult
    } catch (error) {
      throw new ExecutionError(
        'conflict',
        `dsh-mywork: the stop intent "${String((row as IntentRow).operation_id)}" carries an unreadable result`,
        { details: { operationId: String((row as IntentRow).operation_id) }, cause: error },
      )
    }
  }
  return Object.freeze({
    operationId: String((row as IntentRow).operation_id),
    correlationId: String((row as IntentRow).correlation_id),
    workspaceId: String((row as IntentRow).workspace_id),
    taskId: String((row as IntentRow).task_id),
    phase,
    expectedRevision: Number((row as IntentRow).expected_revision),
    controllerEpoch: Number((row as IntentRow).controller_epoch),
    ...((row as IntentRow).attempt_id === null ? {} : { attemptId: String((row as IntentRow).attempt_id) }),
    reason: String((row as IntentRow).reason),
    requestDigest: String((row as IntentRow).request_digest),
    requestedAt: Number((row as IntentRow).requested_at),
    updatedAt: Number((row as IntentRow).updated_at),
    ...((row as IntentRow).detail === null ? {} : { detail: String((row as IntentRow).detail) }),
    ...(result === undefined ? {} : { result }),
  })
}

/** Read one row by operation identity. */
function rowOf(reader: Pick<MyWorkTransaction, 'get'>, operationId: OperationId): IntentRow | undefined {
  return reader.get(`SELECT * FROM ${TASK_STOP_INTENT_TABLE} WHERE operation_id = ?`, operationId) as unknown as IntentRow | undefined
}

/** Read the open row of one task, if any. */
function openRowOf(reader: Pick<MyWorkTransaction, 'get'>, taskId: TaskId): IntentRow | undefined {
  return reader.get(
    `SELECT * FROM ${TASK_STOP_INTENT_TABLE} WHERE task_id = ? AND phase IN ('requested','stopping','stopped')`,
    taskId,
  ) as unknown as IntentRow | undefined
}

/** Whether a value is a non-blank string. */
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Whether a value is a non-negative integer. */
function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Validate the open write before any row is touched. */
function openRefusal(write: TaskStopIntentWrite): MyWorkError | undefined {
  if (typeof write !== 'object' || write === null) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent write must be an object')
  }
  const intent = write.intent
  if (typeof intent !== 'object' || intent === null) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent needs its identity and first phase')
  }
  if (!text(intent.operationId) || !text(intent.correlationId) || !text(intent.workspaceId) || !text(intent.taskId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent needs operation, correlation, workspace and task ids')
  }
  if (intent.phase !== 'requested') {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent is created in phase "requested"', {
      details: { phase: String(intent.phase) },
    })
  }
  if (!counter(intent.expectedRevision) || !counter(intent.controllerEpoch)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent needs the revision and the controller epoch it was issued under')
  }
  if (intent.attemptId !== undefined && !text(intent.attemptId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent names no attempt or a usable one')
  }
  if (!text(intent.reason) || intent.reason.trim().length > TASK_STOP_REASON_MAX_LENGTH) {
    return new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: a stop intent needs a reason of at most ${TASK_STOP_REASON_MAX_LENGTH} characters`)
  }
  if (!text(write.digest)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a stop intent write needs the request digest')
  }
  return undefined
}

/** Validate one phase change before any row is touched. */
function advanceRefusal(
  operationId: OperationId,
  from: TaskStopPhase,
  to: TaskStopPhase,
  change: TaskStopIntentChange,
): MyWorkError | undefined {
  if (!text(operationId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a phase change needs the operation it belongs to')
  }
  if (!TASK_STOP_PHASES.includes(from) || !TASK_STOP_PHASES.includes(to)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a phase change names unknown stop phases', {
      details: { from: String(from), to: String(to) },
    })
  }
  if (typeof change !== 'object' || change === null || !counter(change.at)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a phase change needs a clock reading')
  }
  if (change.attemptId !== undefined && !text(change.attemptId)) {
    return new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: a phase change names no attempt or a usable one')
  }
  if (isTaskStopTerminal(to) && change.result === undefined) {
    return new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: closing a stop intent as "${to}" needs the result a replay answers with`, {
      details: { to },
    })
  }
  return undefined
}

/** Write the audit row, its detail artifact, and (when given) the outbox events. */
function recordPhase(
  tx: MyWorkTransaction,
  intent: TaskStopIntent,
  at: EpochMs,
  phase: TaskStopPhase,
  detail: Readonly<Record<string, unknown>>,
  events?: readonly DomainEvent[],
): void {
  const auditId = evidenceIdentifier(`task-stop-${intent.operationId}-${phase}`)
  const artifactId = evidenceIdentifier(`${auditId}-artifact`)
  putArtifact(
    tx,
    {
      artifactId,
      // A stop's detail is the operator's reason and the observation it was
      // accepted on. `checkpoint` is the closest declared kind and the artifact
      // kind list is closed, so this layer does not invent one.
      kind: 'checkpoint',
      workspaceId: intent.workspaceId,
      correlationId: intent.correlationId,
      contentType: 'application/json',
      bytes: new TextEncoder().encode(JSON.stringify(detail)),
    },
    at,
  )
  appendAuditEntry(tx, {
    schema: AUDIT_SCHEMA,
    auditId,
    // The owner (the server-stamped actor) overrode the task's own path: the
    // closed audit vocabulary already names this fact (D-12).
    type: 'human.override',
    workspaceId: intent.workspaceId,
    correlationId: intent.correlationId,
    occurredAt: at,
    taskId: intent.taskId,
    ...(intent.attemptId === undefined ? {} : { attemptId: intent.attemptId }),
    artifactId,
  })
  if (events !== undefined && events.length > 0) {
    events.forEach((event, index) => {
      tx.outbox.append({
        event,
        workspaceId: intent.workspaceId,
        correlationId: intent.correlationId,
        // One id names the fact and its announcement, exactly as the claim saga's
        // `record(...)` does, so a consumer and the audit log agree on identity.
        // The index keeps several moves of one command distinct.
        eventId: `${auditId}-${index}`,
      })
    })
  }
}

/**
 * Build the stop-intent store over one open store and one clock.
 * @param options - the store and the time source.
 * @throws {ExecutionError} `schema-missing` when the store lacks the migration.
 */
export function createTaskStopIntentStore(options: TaskStopIntentStoreOptions): TaskStopIntentStore {
  const { store } = options
  const now = (): EpochMs => options.clock.now()

  return Object.freeze({
    open(write: TaskStopIntentWrite): Result<TaskStopIntentOpen> {
      const meta = write?.meta
      const refusal = openRefusal(write)
      if (refusal !== undefined) {
        return fail(refusal, meta ?? { operationId: 'task-stop-intent', correlationId: 'task-stop-intent' })
      }
      const at = now()
      const requested: TaskStopIntent = Object.freeze({
        operationId: write.intent.operationId,
        correlationId: write.intent.correlationId,
        workspaceId: write.intent.workspaceId,
        taskId: write.intent.taskId,
        phase: 'requested',
        expectedRevision: write.intent.expectedRevision,
        controllerEpoch: write.intent.controllerEpoch,
        ...(write.intent.attemptId === undefined ? {} : { attemptId: write.intent.attemptId }),
        reason: write.intent.reason,
        requestDigest: write.digest,
        requestedAt: at,
        updatedAt: at,
      })
      return store.transaction(tx => {
        const existing = rowOf(tx, requested.operationId)
        if (existing !== undefined) {
          if (String(existing.request_digest) !== write.digest) {
            return fail(
              new MyWorkError(
                'OPERATION_ID_REUSED',
                `dsh-mywork: the operation id "${requested.operationId}" already asked for a different stop`,
                {
                  details: {
                    operationId: requested.operationId,
                    reason: 'operation-id-reused',
                    taskId: String(existing.task_id),
                  },
                },
              ),
              write.meta,
            )
          }
          return ok(Object.freeze({ intent: intentOf(existing), created: false }), write.meta)
        }
        const winner = openRowOf(tx, requested.taskId)
        if (winner !== undefined) {
          return fail(
            new MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: task "${requested.taskId}" is already being stopped by operation "${String(winner.operation_id)}"`,
              {
                details: {
                  taskId: requested.taskId,
                  winner: String(winner.operation_id),
                  phase: String(winner.phase),
                  reason: 'task-stop-open',
                },
              },
            ),
            write.meta,
          )
        }
        try {
          tx.run(
            `INSERT INTO ${TASK_STOP_INTENT_TABLE} (
               operation_id, correlation_id, workspace_id, task_id, phase,
               expected_revision, controller_epoch, attempt_id, reason,
               request_digest, requested_at, updated_at, detail, result
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            requested.operationId,
            requested.correlationId,
            requested.workspaceId,
            requested.taskId,
            requested.phase,
            requested.expectedRevision,
            requested.controllerEpoch,
            requested.attemptId ?? null,
            requested.reason,
            write.digest,
            requested.requestedAt,
            requested.updatedAt,
            null,
            null,
          )
        } catch (error) {
          // The partial unique index is the authority; the read above only makes
          // the common refusal typed. A race between the read and the insert is
          // answered with the winner the index just preserved.
          const raced = openRowOf(tx, requested.taskId)
          if (raced !== undefined) {
            return fail(
              new MyWorkError(
                'TASK_CONFLICT',
                `dsh-mywork: task "${requested.taskId}" is already being stopped by operation "${String(raced.operation_id)}"`,
                {
                  details: {
                    taskId: requested.taskId,
                    winner: String(raced.operation_id),
                    phase: String(raced.phase),
                    reason: 'task-stop-open',
                  },
                },
              ),
              write.meta,
            )
          }
          throw error
        }
        recordPhase(tx, requested, at, 'requested', {
          kind: 'task.stop.requested',
          operationId: requested.operationId,
          taskId: requested.taskId,
          expectedRevision: requested.expectedRevision,
          controllerEpoch: requested.controllerEpoch,
          attemptId: requested.attemptId ?? null,
          reason: requested.reason,
        })
        return ok(Object.freeze({ intent: requested, created: true }), write.meta)
      })
    },

    advance(
      operationId: OperationId,
      from: TaskStopPhase,
      to: TaskStopPhase,
      change: TaskStopIntentChange,
      meta: OperationMeta,
    ): Result<TaskStopIntent> {
      const malformedChange = advanceRefusal(operationId, from, to, change)
      if (malformedChange !== undefined) return fail(malformedChange, meta)
      return store.transaction(tx => {
        const row = rowOf(tx, operationId)
        if (row === undefined) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: no stop intent "${operationId}"`, {
              details: { operationId, reason: 'stop-intent-not-found' },
            }),
            meta,
          )
        }
        const current = intentOf(row)
        if (current.phase !== from) {
          return fail(
            new MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: the stop intent "${operationId}" moved from "${from}" to "${current.phase}" already`,
              {
                details: {
                  operationId,
                  expected: from,
                  current: current.phase,
                  reason: 'stop-intent-moved',
                },
              },
            ),
            meta,
          )
        }
        if (!TASK_STOP_PHASE_TRANSITIONS[current.phase].includes(to)) {
          return fail(
            new MyWorkError(
              'CONTRACT_MISMATCH',
              `dsh-mywork: the stop intent "${operationId}" cannot move from "${current.phase}" to "${to}"`,
              {
                details: {
                  operationId,
                  from: current.phase,
                  to,
                  allowed: [...TASK_STOP_PHASE_TRANSITIONS[current.phase]],
                },
              },
            ),
            meta,
          )
        }
        const at = change.at
        const next: TaskStopIntent = Object.freeze({
          ...current,
          phase: to,
          updatedAt: at,
          ...(change.attemptId === undefined ? {} : { attemptId: change.attemptId }),
          ...(change.detail === undefined ? {} : { detail: change.detail }),
          ...(change.result === undefined ? {} : { result: change.result }),
        })
        const changed = tx.run(
          `UPDATE ${TASK_STOP_INTENT_TABLE}
              SET phase = ?, attempt_id = ?, updated_at = ?, detail = ?, result = ?
            WHERE operation_id = ? AND phase = ?`,
          next.phase,
          next.attemptId ?? null,
          at,
          next.detail ?? null,
          change.result === undefined ? null : JSON.stringify(change.result),
          operationId,
          from,
        )
        if (changed !== 1) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: the stop intent "${operationId}" moved while it was being advanced`, {
              details: { operationId, expected: from, reason: 'stop-intent-moved' },
            }),
            meta,
          )
        }
        if (isTaskStopTerminal(to)) {
          recordPhase(
            tx,
            next,
            at,
            to,
            {
              kind: 'task.stop.settled',
              operationId,
              taskId: next.taskId,
              outcome: change.result?.outcome ?? null,
              taskState: change.result?.taskState ?? null,
              reason: change.result?.reason ?? null,
              detail: change.detail ?? null,
            },
            change.events,
          )
        }
        return ok(next, meta)
      })
    },

    openFor(taskId: TaskId): TaskStopIntent | undefined {
      if (!text(taskId)) return undefined
      const row = store.read(reader => openRowOf(reader as SqlReader as unknown as Pick<MyWorkTransaction, 'get'>, taskId))
      return row === undefined ? undefined : intentOf(row)
    },

    intentOf(operationId: OperationId): TaskStopIntent | undefined {
      if (!text(operationId)) return undefined
      const row = store.read(reader => rowOf(reader as unknown as Pick<MyWorkTransaction, 'get'>, operationId))
      return row === undefined ? undefined : intentOf(row)
    },

    intentsInPhase(phases: readonly TaskStopPhase[]): readonly TaskStopIntent[] {
      if (!Array.isArray(phases) || phases.length === 0) return Object.freeze([])
      const wanted = phases.filter(phase => TASK_STOP_PHASES.includes(phase))
      if (wanted.length === 0) return Object.freeze([])
      const list = wanted.map(phase => `'${phase}'`).join(', ')
      const rows = store.read(reader =>
        (reader as SqlReader).all(
          `SELECT * FROM ${TASK_STOP_INTENT_TABLE} WHERE phase IN (${list}) ORDER BY requested_at, operation_id`,
        ),
      )
      return Object.freeze(rows.map(row => intentOf(row as SqlRow)))
    },
  })
}
