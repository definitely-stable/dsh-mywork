/**
 * Durable statements of the human wait (ADR-034, plan 24 §7.4; T08-C).
 *
 * This module owns the only writes of `attempt_wait` and the only route into and
 * out of the non-terminal `waiting-human` attempt state:
 *
 * - {@link AttemptWaitStore.yieldToHuman} is the worker's path. One transaction
 *   moves `running → waiting-human` (revision + 1, lease and epoch renewed,
 *   `settled_at` left NULL so the partial unique lease keeps the task owned),
 *   writes the durable wait checkpoint, and records the audit row plus the
 *   `attempt.state.changed` event. A second call for the same decision answers
 *   `already-waiting` without a second transition.
 * - {@link AttemptWaitStore.resumeFromHuman} is the mirror, and the **only**
 *   path from `waiting-human` to `running`: an answer continues the same attempt
 *   (plan §7.4: only after a confirmed accepted continuation), so a resumed wait
 *   can never be replayed into a second continuation.
 * - {@link AttemptWaitStore.renew} and {@link AttemptWaitStore.adopt} are the
 *   leader's safety-tick operations: they extend the wait's lease and transfer
 *   ownership to a newer epoch without emitting a state change. They are
 *   compare-and-set on the fence/epoch the caller read, so a stale leader
 *   renews nothing.
 * - {@link AttemptWaitStore.close} closes an open wait because its decision
 *   expired or was withdrawn; the settlement of the attempt is the saga's, not
 *   this module's.
 *
 * Every write re-states in its `WHERE` clause the condition the caller read
 * (`state`, `settled_at IS NULL`, `revision`, `fence`, `controller_epoch`), so a
 * repeated or overlapping call changes no row and is told so — never a silent
 * second transition. No transaction spans anything but these local statements.
 * @module
 */

import {
  ATTEMPT_WAIT_LEASE_MS,
  ATTEMPT_WAIT_SCHEMA,
  AUDIT_SCHEMA,
  isAgentTurnEndKind,
  type AttemptAuthority,
  type AttemptId,
  type AttemptWaitCheckpoint,
  type AttemptWaitRecord,
  type AttemptWaitState,
  type ClockPort,
  type EpochMs,
  type OperationMeta,
  type Result,
  type Revision,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore, MyWorkTransaction, SqlExecutor, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'
import { requireCounter, requireObject, requireText } from './store.ts'
import { ATTEMPT_WAIT_RECORD_TABLE } from './wait-schema.ts'

/**
 * How one wait write ended.
 *
 * `already-waiting` and `already-running` are the replay answers: the fact the
 * caller asked for is already durably recorded, and applying it again would be
 * the second transition the guards exist to refuse.
 */
export type AttemptWaitWriteOutcome = 'yielded' | 'already-waiting' | 'resumed' | 'already-running'

/** The command that persists a yield. */
export interface AttemptWaitWrite {
  /** Attempt that yields; the wait belongs to this attempt and no other. */
  readonly attemptId: AttemptId
  /** Revision + fence + epoch the worker observed; all three are enforced. */
  readonly authority: AttemptAuthority
  /** Everything the wait must persist before capacity is released. */
  readonly checkpoint: AttemptWaitCheckpoint
  /** Operation identity of the yield. */
  readonly meta: OperationMeta
}

/** The command that resumes a waiting attempt (one attempt, monotone). */
export interface AttemptWaitResume {
  /** Attempt the answer continues. */
  readonly attemptId: AttemptId
  /** Revision + fence + epoch the delivery observed; all three are enforced. */
  readonly authority: AttemptAuthority
  /** Decision revision the delivery recorded; carried into the emitted event. */
  readonly decisionRevision: Revision
  /** Operation identity of the resume. */
  readonly meta: OperationMeta
}

/** The command that closes a wait whose decision expired or was withdrawn. */
export interface AttemptWaitClose {
  /** Attempt whose wait closes. */
  readonly attemptId: AttemptId
  /** Why it closed: its decision reached its deadline, or the work was withdrawn. */
  readonly state: Extract<AttemptWaitState, 'timed-out' | 'cancelled'>
  /** Short owner reason, stored with the row and never parsed. */
  readonly closeReason: string
}

/** The command that renews a waiting attempt's lease (leader's safety tick). */
export interface AttemptWaitRenewal {
  /** Attempt whose wait is renewed. */
  readonly attemptId: AttemptId
  /** Fence the caller holds; a mismatch renews nothing. */
  readonly fence: number
  /** Controller epoch the caller belongs to; a mismatch renews nothing. */
  readonly controllerEpoch: number
  /** Clock reading of the renewal. */
  readonly at: EpochMs
  /** Lease window to extend to, in milliseconds. */
  readonly leaseMs: number
}

/** The command that transfers a waiting attempt to a newer controller epoch. */
export interface AttemptWaitAdoption {
  /** Attempt whose wait is adopted. */
  readonly attemptId: AttemptId
  /** Epoch the attempt is recorded under now. */
  readonly fromEpoch: number
  /** Epoch of the controller taking over. */
  readonly toEpoch: number
  /** Clock reading of the adoption. */
  readonly at: EpochMs
  /** Lease window to extend to under the new epoch, in milliseconds. */
  readonly leaseMs: number
}

/**
 * Durable waits; the only writer of `attempt_wait` and of `waiting-human`.
 *
 * Contention is expressed through the fence token, not through a lock: each
 * write re-checks the attempt's fence, revision and epoch inside one local
 * transaction, so two leaders cannot both move the same attempt.
 */
export interface AttemptWaitStore {
  /** Persist a yield, or answer that this decision is already waited on. */
  yieldToHuman(write: AttemptWaitWrite): Result<AttemptWaitWriteOutcome>
  /** Continue the attempt on an answer, or answer that it already runs again. */
  resumeFromHuman(resume: AttemptWaitResume): Result<AttemptWaitWriteOutcome>
  /** Close an open wait; `false` when it was not open or had moved. */
  close(close: AttemptWaitClose): boolean
  /** Renew the lease of a waiting attempt; `false` when it is not waiting under this fence/epoch. */
  renew(lease: AttemptWaitRenewal): boolean
  /** Transfer ownership of a waiting attempt to a newer epoch and renew it. */
  adopt(adoption: AttemptWaitAdoption): boolean
  /** The durable wait of one attempt, when it has one. */
  waitOf(attemptId: AttemptId): AttemptWaitRecord | undefined
  /** Every `open` wait, oldest first; filtered to one workspace when given. */
  openWaits(workspaceId?: WorkspaceId): readonly AttemptWaitRecord[]
}

/** What the store needs. */
export interface AttemptWaitStoreOptions {
  /** The MyWork store that holds the attempt, the evidence and the outbox. */
  readonly store: Pick<MyWorkStore, 'transaction' | 'read'>
  /** Time source of the two writes that need a clock reading. */
  readonly clock: Pick<ClockPort, 'now'>
}

/** One `attempt_wait` row as SQLite returns it. */
interface WaitRow {
  readonly attempt_id: string
  readonly decision_id: string
  readonly task_id: string
  readonly workspace_id: string
  readonly state: string
  readonly run_id: string
  readonly session_id: string
  readonly turn_floor: number
  readonly end_turn: number
  readonly end_kind: string
  readonly fence: number
  readonly controller_epoch: number
  readonly decision_deadline_at: number
  readonly lease_expires_at: number
  readonly yielded_at: number
  readonly closed_at: number | null
  readonly close_reason: string | null
  readonly document: string
}

/** The states a stored wait may hold, in the order the table's CHECK lists them. */
const WAIT_STATES: readonly AttemptWaitState[] = Object.freeze(['open', 'resumed', 'timed-out', 'cancelled'])

/** Read the row of one attempt's wait. */
function rowOf(reader: SqlReader, attemptId: AttemptId): SqlRow | undefined {
  return reader.get(`SELECT * FROM ${ATTEMPT_WAIT_RECORD_TABLE} WHERE attempt_id = ?`, attemptId)
}

/**
 * Read one row back into the record contract, or `undefined` when the document
 * does not describe the row.
 *
 * The document is the contract shape; the columns are its projection. A row
 * whose two halves disagree is stored in a shape this build cannot read, and
 * returning a half-trusted record would be worse than refusing it — the caller
 * would suspend or resume an attempt on facts nobody wrote.
 */
function recordOf(row: SqlRow | undefined): AttemptWaitRecord | undefined {
  if (row === undefined) return undefined
  const projected = row as unknown as WaitRow
  let parsed: unknown
  try {
    parsed = JSON.parse(String(projected.document))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const record = parsed as AttemptWaitRecord
  if (
    record.schema !== ATTEMPT_WAIT_SCHEMA
    || record.attemptId !== String(projected.attempt_id)
    || record.decisionId !== String(projected.decision_id)
    || record.state !== String(projected.state)
    || !WAIT_STATES.includes(record.state)
    || record.fence !== Number(projected.fence)
    || record.controllerEpoch !== Number(projected.controller_epoch)
  ) {
    return undefined
  }
  return Object.freeze(record)
}

/** The checkpoint as stored: the record's `state` is the only lifecycle field. */
function documentOf(record: AttemptWaitRecord): string {
  return JSON.stringify(record)
}

/** A non-empty string, validated and returned so a caller can bind it. */
function textOf(value: unknown, field: string): string {
  requireText(value, field)
  return value as string
}

/** Validate the checkpoint a worker hands to {@link AttemptWaitStore.yieldToHuman}. */
function requireCheckpoint(checkpoint: AttemptWaitCheckpoint, attemptId: AttemptId): void {
  const value = requireObject(checkpoint, 'attempt wait checkpoint')
  if (value['schema'] !== ATTEMPT_WAIT_SCHEMA) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: a wait checkpoint must carry schema "${ATTEMPT_WAIT_SCHEMA}", received ${String(value['schema'])}`,
    )
  }
  requireText(value['decisionId'], 'checkpoint.decisionId')
  requireText(value['runId'], 'checkpoint.runId')
  requireText(value['sessionId'], 'checkpoint.sessionId')
  requireText(value['taskId'], 'checkpoint.taskId')
  requireText(value['workspaceId'], 'checkpoint.workspaceId')
  if (value['attemptId'] !== attemptId) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: the wait checkpoint names attempt "${String(value['attemptId'])}", not "${attemptId}"`,
    )
  }
  requireCounter(value['turnFloor'], 'checkpoint.turnFloor')
  requireCounter(value['endTurn'], 'checkpoint.endTurn')
  if (Number(value['endTurn']) <= Number(value['turnFloor'])) {
    throw new ExecutionError('invalid-input', 'dsh-mywork: a wait checkpoint needs a turn end above its floor')
  }
  if (!isAgentTurnEndKind(value['endKind'])) {
    throw new ExecutionError('invalid-input', `dsh-mywork: "${String(value['endKind'])}" is not a turn end kind`)
  }
  const snapshot = requireObject(value['frozenSnapshot'], 'checkpoint.frozenSnapshot')
  requireText(snapshot['artifactId'], 'checkpoint.frozenSnapshot.artifactId')
  requireText(snapshot['hash'], 'checkpoint.frozenSnapshot.hash')
  requireCounter(value['fence'], 'checkpoint.fence')
  requireCounter(value['controllerEpoch'], 'checkpoint.controllerEpoch')
  requireCounter(value['decisionDeadlineAt'], 'checkpoint.decisionDeadlineAt')
  requireCounter(value['leaseExpiresAt'], 'checkpoint.leaseExpiresAt')
  requireCounter(value['yieldedAt'], 'checkpoint.yieldedAt')
}

/** The attempt columns the wait statements guard on. */
interface GuardedAttempt {
  readonly state: string
  readonly revision: number
  readonly fence: number
  readonly controller_epoch: number
  readonly settled_at: number | null
  readonly task_id: string
  readonly workspace_id: string
  readonly operation_id: string
}

/** Read the guarded attempt row. */
function attemptRow(reader: SqlReader, attemptId: AttemptId): GuardedAttempt | undefined {
  const row = reader.get(
    `SELECT state, revision, fence, controller_epoch, settled_at, task_id, workspace_id, operation_id
       FROM attempt WHERE attempt_id = ?`,
    attemptId,
  )
  return row === undefined ? undefined : (row as unknown as GuardedAttempt)
}

/**
 * Check the authority a wait write presents, in the contract's own order:
 * revision, epoch, fence.
 *
 * This is the write-side half of the guard: the worker read the attempt before
 * the run, and a row that moved since then (another process resumed it, the
 * reaper revoked it, a new leader adopted it) must refuse the write instead of
 * overwriting the newer fact.
 */
function authorityRefusal(
  attempt: GuardedAttempt,
  authority: AttemptAuthority,
  attemptId: AttemptId,
): MyWorkError | undefined {
  const presented = requireObject(authority, 'attempt authority')
  if (presented['attemptId'] !== attemptId) {
    return new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the wait authority names another attempt`, {
      details: { attemptId, authorityAttemptId: String(presented['attemptId']) },
    })
  }
  requireCounter(presented['expectedRevision'], 'authority.expectedRevision')
  requireCounter(presented['controllerEpoch'], 'authority.controllerEpoch')
  requireCounter(presented['expectedFence'], 'authority.expectedFence')
  requireCounter(presented['at'], 'authority.at')
  if (Number(presented['expectedRevision']) !== attempt.revision) {
    return new MyWorkError('STALE_REVISION', `dsh-mywork: attempt "${attemptId}" moved past revision ${String(presented['expectedRevision'])}`, {
      details: { attemptId, expected: Number(presented['expectedRevision']), actual: attempt.revision, reason: 'attempt-moved' },
    })
  }
  if (Number(presented['controllerEpoch']) !== attempt.controller_epoch) {
    return new MyWorkError('LEASE_LOST', `dsh-mywork: attempt "${attemptId}" is owned by controller epoch ${attempt.controller_epoch}`, {
      details: { attemptId, expected: Number(presented['controllerEpoch']), actual: attempt.controller_epoch },
    })
  }
  if (Number(presented['expectedFence']) !== attempt.fence) {
    return new MyWorkError('STALE_FENCE', `dsh-mywork: attempt "${attemptId}" holds fence ${attempt.fence}`, {
      details: { attemptId, expected: Number(presented['expectedFence']), actual: attempt.fence },
    })
  }
  return undefined
}

/** Run one transaction, turning a thrown refusal into its `Result` failure. */
function inTransaction<T>(
  store: Pick<MyWorkStore, 'transaction'>,
  meta: OperationMeta,
  body: (tx: MyWorkTransaction) => Result<T>,
): Result<T> {
  try {
    return store.transaction(body)
  } catch (error) {
    if (error instanceof MyWorkError) return fail(error, meta)
    if (error instanceof ExecutionError) {
      return fail(new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the wait row could not be written: ${error.message}`, {
        details: { ...error.details },
        cause: error,
      }), meta)
    }
    throw error
  }
}

/**
 * Create the wait store over one MyWork store.
 * @param options - the store and the time source.
 */
export function createAttemptWaitStore(options: AttemptWaitStoreOptions): AttemptWaitStore {
  if (options === null || typeof options !== 'object') throw new TypeError('dsh-mywork: the attempt wait store needs a store and a clock')
  const { store, clock } = options
  if (store === null || typeof store !== 'object' || typeof store.transaction !== 'function' || typeof store.read !== 'function') {
    throw new TypeError('dsh-mywork: the attempt wait store needs a MyWork store with transaction() and read()')
  }
  if (clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: the attempt wait store needs a clock')
  }

  /** Write the evidence of one suspended attempt: audit `attempt.suspended` + its event. */
  function recordSuspended(
    tx: MyWorkTransaction,
    record: AttemptWaitRecord,
    revision: Revision,
    from: string,
    meta: OperationMeta,
    at: EpochMs,
  ): void {
    const auditId = evidenceIdentifier(`audit-attempt-suspended-${record.attemptId}-${record.decisionId}`)
    appendAuditEntry(tx, {
      schema: AUDIT_SCHEMA,
      auditId,
      type: 'attempt.suspended',
      workspaceId: record.workspaceId,
      correlationId: meta.correlationId,
      occurredAt: at,
      taskId: record.taskId,
      attemptId: record.attemptId,
    })
    tx.outbox.append({
      event: {
        type: 'attempt.state.changed',
        payload: {
          attemptId: record.attemptId,
          taskId: record.taskId,
          // The state the durable row actually held: a worker's live attempt is
          // `leased` for the whole run, so hard-coding `running` would announce a
          // transition that never happened.
          from,
          to: 'waiting-human',
          revision,
          fence: record.fence,
          decisionId: record.decisionId,
        },
      },
      workspaceId: record.workspaceId,
      correlationId: meta.correlationId,
      eventId: auditId,
    })
  }

  /** Write the event of one resumed attempt; the human decision's audit already names the action. */
  function recordResumed(tx: MyWorkTransaction, record: AttemptWaitRecord, revision: Revision, decisionRevision: Revision, meta: OperationMeta): void {
    const eventId = evidenceIdentifier(`attempt-wait-resumed-${record.attemptId}-${record.decisionId}-${decisionRevision}`)
    tx.outbox.append({
      event: {
        type: 'attempt.state.changed',
        payload: {
          attemptId: record.attemptId,
          taskId: record.taskId,
          from: 'waiting-human',
          to: 'running',
          revision,
          fence: record.fence,
          decisionId: record.decisionId,
          decisionRevision,
        },
      },
      workspaceId: record.workspaceId,
      correlationId: meta.correlationId,
      eventId,
    })
  }

  return Object.freeze({
    yieldToHuman(write: AttemptWaitWrite): Result<AttemptWaitWriteOutcome> {
      const attemptId = textOf(write?.attemptId, 'attemptId')
      requireCheckpoint(write.checkpoint, attemptId)
      return inTransaction(store, write.meta, tx => {
        const attempt = attemptRow(tx, attemptId)
        if (attempt === undefined) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: no attempt "${attemptId}" to suspend`, {
              details: { attemptId, reason: 'attempt-not-found' },
            }),
            write.meta,
          )
        }
        const existing = recordOf(rowOf(tx, attemptId))
        if (attempt.state === 'waiting-human' && attempt.settled_at === null) {
          // The same yield arriving twice: the durable fact is already recorded,
          // and re-applying it would be the second transition the guards refuse.
          if (existing !== undefined && existing.state === 'open' && existing.decisionId === write.checkpoint.decisionId) {
            return ok('already-waiting' as const, write.meta)
          }
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" is already waiting for a person`, {
              details: { attemptId, reason: 'attempt-already-waiting', decisionId: existing?.decisionId },
            }),
            write.meta,
          )
        }
        // A worker's live attempt is `leased` for the whole run — the claim leaves
        // it leased and the settlement is the only state write on the ordinary
        // path. `running` is admitted as well for a composition that marks the
        // phase itself. Both are live and unsettled; anything else is refused.
        if ((attempt.state !== 'running' && attempt.state !== 'leased') || attempt.settled_at !== null) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" is "${attempt.state}" and cannot yield`, {
              details: { attemptId, state: attempt.state, reason: 'attempt-not-running' },
            }),
            write.meta,
          )
        }
        if (existing !== undefined && existing.state === 'open') {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" already has an open wait for decision "${existing.decisionId}"`, {
              details: { attemptId, decisionId: existing.decisionId, reason: 'wait-already-open' },
            }),
            write.meta,
          )
        }
        const refusal = authorityRefusal(attempt, write.authority, attemptId)
        if (refusal !== undefined) return fail(refusal, write.meta)

        const checkpoint = write.checkpoint
        const at = write.authority.at
        // The state the durable row holds, recorded in the event so the transition
        // it announces is the one that happened (`leased` for a real worker run).
        const from = attempt.state
        const record: AttemptWaitRecord = Object.freeze({
          ...checkpoint,
          state: 'open' as const,
        })
        const changed = tx.run(
          `UPDATE attempt
              SET state = 'waiting-human', revision = revision + 1, lease_expires_at = ?, controller_epoch = ?
            WHERE attempt_id = ? AND state IN ('running','leased') AND settled_at IS NULL
              AND revision = ? AND fence = ? AND controller_epoch = ?`,
          checkpoint.leaseExpiresAt,
          checkpoint.controllerEpoch,
          attemptId,
          write.authority.expectedRevision,
          write.authority.expectedFence,
          write.authority.controllerEpoch,
        )
        if (changed !== 1) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" moved while suspending it`, {
              details: { attemptId, reason: 'attempt-moved' },
            }),
            write.meta,
          )
        }
        if (existing === undefined) {
          tx.run(
            `INSERT INTO ${ATTEMPT_WAIT_RECORD_TABLE}
               (attempt_id, decision_id, task_id, workspace_id, state, run_id, session_id, turn_floor, end_turn,
                end_kind, fence, controller_epoch, decision_deadline_at, lease_expires_at, yielded_at, closed_at,
                close_reason, document)
             VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
            attemptId,
            checkpoint.decisionId,
            checkpoint.taskId,
            checkpoint.workspaceId,
            checkpoint.runId,
            checkpoint.sessionId,
            checkpoint.turnFloor,
            checkpoint.endTurn,
            checkpoint.endKind,
            checkpoint.fence,
            checkpoint.controllerEpoch,
            checkpoint.decisionDeadlineAt,
            checkpoint.leaseExpiresAt,
            checkpoint.yieldedAt,
            documentOf(record),
          )
        } else {
          // A second yield of the same attempt after a resume *replaces* the
          // closed row: one attempt has one wait, and the primary key says so.
          const reopened = tx.run(
            `UPDATE ${ATTEMPT_WAIT_RECORD_TABLE}
                SET decision_id = ?, task_id = ?, workspace_id = ?, state = 'open', run_id = ?, session_id = ?,
                    turn_floor = ?, end_turn = ?, end_kind = ?, fence = ?, controller_epoch = ?,
                    decision_deadline_at = ?, lease_expires_at = ?, yielded_at = ?, closed_at = NULL,
                    close_reason = NULL, document = ?
              WHERE attempt_id = ? AND state <> 'open'`,
            checkpoint.decisionId,
            checkpoint.taskId,
            checkpoint.workspaceId,
            checkpoint.runId,
            checkpoint.sessionId,
            checkpoint.turnFloor,
            checkpoint.endTurn,
            checkpoint.endKind,
            checkpoint.fence,
            checkpoint.controllerEpoch,
            checkpoint.decisionDeadlineAt,
            checkpoint.leaseExpiresAt,
            checkpoint.yieldedAt,
            documentOf(record),
            attemptId,
          )
          if (reopened !== 1) {
            return fail(
              new MyWorkError('TASK_CONFLICT', `dsh-mywork: the wait of attempt "${attemptId}" moved while reopening it`, {
                details: { attemptId, reason: 'wait-moved' },
              }),
              write.meta,
            )
          }
        }
        recordSuspended(tx, record, attempt.revision + 1, from, write.meta, at)
        return ok('yielded' as const, write.meta)
      })
    },

    resumeFromHuman(resume: AttemptWaitResume): Result<AttemptWaitWriteOutcome> {
      const attemptId = textOf(resume?.attemptId, 'attemptId')
      requireCounter(resume.decisionRevision, 'decisionRevision')
      return inTransaction(store, resume.meta, tx => {
        const attempt = attemptRow(tx, attemptId)
        if (attempt === undefined) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: no attempt "${attemptId}" to resume`, {
              details: { attemptId, reason: 'attempt-not-found' },
            }),
            resume.meta,
          )
        }
        const existing = recordOf(rowOf(tx, attemptId))
        if (attempt.state === 'running' && attempt.settled_at === null && existing !== undefined && existing.state === 'resumed') {
          return ok('already-running' as const, resume.meta)
        }
        if (attempt.state !== 'waiting-human' || attempt.settled_at !== null) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" is "${attempt.state}" and is not waiting for a person`, {
              details: { attemptId, state: attempt.state, reason: 'attempt-not-waiting' },
            }),
            resume.meta,
          )
        }
        if (existing === undefined || existing.state !== 'open') {
          return fail(
            new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: attempt "${attemptId}" is waiting but has no open wait record`, {
              details: { attemptId, reason: 'wait-not-open' },
            }),
            resume.meta,
          )
        }
        const refusal = authorityRefusal(attempt, resume.authority, attemptId)
        if (refusal !== undefined) return fail(refusal, resume.meta)
        const at = resume.authority.at
        const changed = tx.run(
          `UPDATE attempt
              SET state = 'running', revision = revision + 1, lease_expires_at = ?
            WHERE attempt_id = ? AND state = 'waiting-human' AND settled_at IS NULL
              AND revision = ? AND fence = ? AND controller_epoch = ?`,
          at + ATTEMPT_WAIT_LEASE_MS,
          attemptId,
          resume.authority.expectedRevision,
          resume.authority.expectedFence,
          resume.authority.controllerEpoch,
        )
        if (changed !== 1) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" moved while resuming it`, {
              details: { attemptId, reason: 'attempt-moved' },
            }),
            resume.meta,
          )
        }
        const closed = tx.run(
          `UPDATE ${ATTEMPT_WAIT_RECORD_TABLE}
              SET state = 'resumed', closed_at = ?, close_reason = ?, document = ?
            WHERE attempt_id = ? AND state = 'open'`,
          at,
          'decision-answered',
          documentOf(Object.freeze({ ...existing, state: 'resumed' as const, closedAt: at, closeReason: 'decision-answered' })),
          attemptId,
        )
        if (closed !== 1) {
          return fail(
            new MyWorkError('TASK_CONFLICT', `dsh-mywork: the wait of attempt "${attemptId}" moved while resuming it`, {
              details: { attemptId, reason: 'wait-moved' },
            }),
            resume.meta,
          )
        }
        recordResumed(tx, existing, attempt.revision + 1, resume.decisionRevision, resume.meta)
        return ok('resumed' as const, resume.meta)
      })
    },

    close(close: AttemptWaitClose): boolean {
      const attemptId = textOf(close?.attemptId, 'attemptId')
      if (close.state !== 'timed-out' && close.state !== 'cancelled') {
        throw new ExecutionError('invalid-input', `dsh-mywork: "${String(close.state)}" is not a closing wait state`)
      }
      const reason = textOf(close.closeReason, 'closeReason')
      return store.transaction(tx => {
        const existing = recordOf(rowOf(tx, attemptId))
        if (existing === undefined || existing.state !== 'open') return false
        const at = clock.now()
        const next: AttemptWaitRecord = Object.freeze({
          ...existing,
          state: close.state,
          closedAt: at,
          closeReason: reason,
        })
        const changed = tx.run(
          `UPDATE ${ATTEMPT_WAIT_RECORD_TABLE}
              SET state = ?, closed_at = ?, close_reason = ?, document = ?
            WHERE attempt_id = ? AND state = 'open'`,
          close.state,
          at,
          reason,
          documentOf(next),
          attemptId,
        )
        return changed === 1
      })
    },

    renew(lease: AttemptWaitRenewal): boolean {
      const attemptId = textOf(lease?.attemptId, 'attemptId')
      requireCounter(lease.fence, 'fence')
      requireCounter(lease.controllerEpoch, 'controllerEpoch')
      requireCounter(lease.at, 'at')
      requireCounter(lease.leaseMs, 'leaseMs')
      return store.transaction(tx => {
        const existing = recordOf(rowOf(tx, attemptId))
        if (existing === undefined || existing.state !== 'open') return false
        if (existing.fence !== lease.fence || existing.controllerEpoch !== lease.controllerEpoch) return false
        const expiresAt = lease.at + lease.leaseMs
        const changed = tx.run(
          `UPDATE attempt SET lease_expires_at = ?
            WHERE attempt_id = ? AND state = 'waiting-human' AND settled_at IS NULL AND fence = ? AND controller_epoch = ?`,
          expiresAt,
          attemptId,
          lease.fence,
          lease.controllerEpoch,
        )
        if (changed !== 1) return false
        const next: AttemptWaitRecord = Object.freeze({ ...existing, leaseExpiresAt: expiresAt })
        tx.run(
          `UPDATE ${ATTEMPT_WAIT_RECORD_TABLE} SET lease_expires_at = ?, document = ?
            WHERE attempt_id = ? AND state = 'open'`,
          expiresAt,
          documentOf(next),
          attemptId,
        )
        return true
      })
    },

    adopt(adoption: AttemptWaitAdoption): boolean {
      const attemptId = textOf(adoption?.attemptId, 'attemptId')
      requireCounter(adoption.fromEpoch, 'fromEpoch')
      requireCounter(adoption.toEpoch, 'toEpoch')
      requireCounter(adoption.at, 'at')
      requireCounter(adoption.leaseMs, 'leaseMs')
      if (adoption.toEpoch <= adoption.fromEpoch) {
        throw new ExecutionError(
          'invalid-input',
          `dsh-mywork: adoption moves an attempt to a newer epoch, received ${String(adoption.fromEpoch)} -> ${String(adoption.toEpoch)}`,
        )
      }
      return store.transaction(tx => {
        const attempt = attemptRow(tx, attemptId)
        if (attempt === undefined) return false
        const existing = recordOf(rowOf(tx, attemptId))
        if (existing === undefined || existing.state !== 'open') return false
        if (existing.controllerEpoch !== adoption.fromEpoch) return false
        const expiresAt = adoption.at + adoption.leaseMs
        const changed = tx.run(
          `UPDATE attempt SET controller_epoch = ?, lease_expires_at = ?
            WHERE attempt_id = ? AND state = 'waiting-human' AND settled_at IS NULL AND controller_epoch = ?`,
          adoption.toEpoch,
          expiresAt,
          attemptId,
          adoption.fromEpoch,
        )
        if (changed !== 1) return false
        const next: AttemptWaitRecord = Object.freeze({
          ...existing,
          controllerEpoch: adoption.toEpoch,
          leaseExpiresAt: expiresAt,
        })
        tx.run(
          `UPDATE ${ATTEMPT_WAIT_RECORD_TABLE} SET controller_epoch = ?, lease_expires_at = ?, document = ?
            WHERE attempt_id = ? AND state = 'open'`,
          adoption.toEpoch,
          expiresAt,
          documentOf(next),
          attemptId,
        )
        const artifactId = evidenceIdentifier(`attempt-wait-adoption-${attemptId}-${adoption.toEpoch}`)
        putArtifact(tx, {
          artifactId,
          kind: 'checkpoint',
          workspaceId: existing.workspaceId,
          correlationId: attempt.operation_id,
          contentType: 'application/json',
          bytes: new TextEncoder().encode(JSON.stringify({
            schema: ATTEMPT_WAIT_SCHEMA,
            attemptId,
            decisionId: existing.decisionId,
            adoptedFromEpoch: adoption.fromEpoch,
            adoptedToEpoch: adoption.toEpoch,
            adoptedAt: adoption.at,
          })),
          taskId: existing.taskId,
          attemptId,
        }, adoption.at)
        appendAuditEntry(tx, {
          schema: AUDIT_SCHEMA,
          auditId: evidenceIdentifier(`audit-attempt-adopted-${attemptId}-${adoption.toEpoch}`),
          type: 'attempt.assigned',
          workspaceId: existing.workspaceId,
          correlationId: attempt.operation_id,
          occurredAt: adoption.at,
          taskId: existing.taskId,
          attemptId,
          artifactId,
        })
        return true
      })
    },

    waitOf(attemptId: AttemptId): AttemptWaitRecord | undefined {
      const id = textOf(attemptId, 'attemptId')
      return store.read(reader => recordOf(rowOf(reader, id)))
    },

    openWaits(workspaceId?: WorkspaceId): readonly AttemptWaitRecord[] {
      const id = workspaceId === undefined ? undefined : textOf(workspaceId, 'workspaceId')
      return store.read(reader => Object.freeze(
        (id === undefined
          ? reader.all(`SELECT * FROM ${ATTEMPT_WAIT_RECORD_TABLE} WHERE state = 'open' ORDER BY yielded_at, attempt_id`)
          : reader.all(`SELECT * FROM ${ATTEMPT_WAIT_RECORD_TABLE} WHERE state = 'open' AND workspace_id = ? ORDER BY yielded_at, attempt_id`, id)
        ).map(row => recordOf(row)).filter((record): record is AttemptWaitRecord => record !== undefined),
      ))
    },
  })
}

/**
 * Verify that the wait table is on disk.
 *
 * The number is allocated at the composition root (F-63, D08), so the table's
 * name — not a literal version — is what this check reads. A missing table
 * names the migration factory the composition root forgot, rather than failing
 * halfway through a yield.
 * @param executor - transaction to read the catalogue through.
 * @throws {ExecutionError} `schema-missing` when `attempt_wait` is absent.
 */
export function assertAttemptWaitRecordSchema(executor: SqlExecutor): void {
  const found = executor.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", ATTEMPT_WAIT_RECORD_TABLE)
  if (found === undefined) {
    throw new ExecutionError(
      'schema-missing',
      `dsh-mywork: the store is missing the "${ATTEMPT_WAIT_RECORD_TABLE}" table; open it with createAttemptWaitRecordMigration(<version allocated by the migration allocator>)`,
      { details: { table: ATTEMPT_WAIT_RECORD_TABLE, schema: 'attempt-wait-record' } },
    )
  }
}
