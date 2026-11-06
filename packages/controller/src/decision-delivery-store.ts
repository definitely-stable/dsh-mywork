/**
 * The decision-delivery store (T08-D): the row the answer transaction writes and
 * the queue the safety tick drives.
 *
 * Two halves live here, and the split is the design:
 *
 * - {@link recordAnswerDelivery} is a **pure function over the caller's
 *   transaction**. It decides whether an answer owes a continuation — the decision
 *   is `answered`, it is bound to an attempt, and that attempt is still live in a
 *   state whose session may receive one — and, when it does, writes the delivery
 *   row and its `gate.delivery.requested` intent **inside the answer
 *   transaction**. A post-commit enqueue would lose the delivery on exactly the
 *   crash the outbox exists to prevent.
 * - {@link createDecisionDeliveryStore} is the delivery table's reader and writer:
 *   the safe reader (a row this build cannot read is not repaired, it is reported),
 *   the claim lease, the transition writes, and the outbox-intent recovery.
 *
 * A claimed row is fenced by its claim token: every write that comes from a claim
 * names the token it was claimed under, and a write from a lease the row no longer
 * holds is refused instead of silently overwriting another pass's work.
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  DECISION_DELIVERY_PROBED_STATES,
  DECISION_DELIVERY_STATES,
  attemptRunId,
  type AttemptId,
  type ControllerEpoch,
  type DecisionDelivery,
  type EpochMs,
  type HumanDecision,
  type OperationMeta,
  type TaskId,
} from '@dsh-mywork/contracts'
import { MyWorkError } from '@dsh-mywork/core'
import type { MyWorkStore, MyWorkTransaction, SqlRow, SqlValue } from '@dsh-mywork/storage'

import { decisionDeliveryKey } from './decision-delivery-ids.ts'
import { DECISION_DELIVERY_TABLE } from './decision-delivery-schema.ts'
import { digestOfAnswerContinuation } from './decision-delivery-text.ts'

/** Attempt states whose session may receive a continuation. */
const LIVE_DELIVERY_ATTEMPT_STATES: readonly string[] = Object.freeze(['running', 'waiting-human'])

/**
 * The controller epoch an unclaimed row carries.
 *
 * The answer transaction writes the row before any leader has claimed it, so there
 * is no claim epoch to record; the first claim re-stamps the row with the epoch of
 * the leader that delivered it (`DE-design` §2.3 step 6). 0 is not a valid lease
 * epoch, so it can never be mistaken for one.
 */
const UNCLAIMED_EPOCH = 0

/** How many open deliveries one task's read may return. */
export const DEFAULT_TASK_DELIVERY_LIMIT = 32

/** Bytes of the prompt digest kept in memory when a row is recreated from its intent. */
const INSERT_DELIVERY = `
INSERT INTO ${DECISION_DELIVERY_TABLE}
  (delivery_key, decision_id, workspace_id, task_id, attempt_id, run_id, revision, state, mode, request_id,
   delivered_after_seq, turn_seq, attempts, reason, prompt_digest, controller_epoch, claim_token, claimed_at,
   probe_at, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, 0, NULL, ?, ${UNCLAIMED_EPOCH}, NULL, NULL, NULL, ?, ?)
ON CONFLICT (delivery_key) DO NOTHING`

/** One row as SQLite returns it: a plain object of scalars. */
type Row = SqlRow

/** A non-empty string cell, or `undefined` when the cell is not one. */
function stringOf(value: SqlValue | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** A safe integer cell, or `undefined` when the cell is not one. */
function intOf(value: SqlValue | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/** An optional integer cell: absent and NULL are the same absence. */
function optionalIntOf(value: SqlValue | undefined): number | undefined {
  if (value === null || value === undefined) return undefined
  return intOf(value)
}

/** An optional string cell: absent and NULL are the same absence. */
function optionalStringOf(value: SqlValue | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  return stringOf(value)
}

/**
 * One row as the contract exposes it, validated field by field.
 *
 * A row whose state is outside the contract's list, whose mode is outside
 * `queue|steer`, whose `run_id` disagrees with `attemptRunId(attempt_id)`, or whose
 * state/field combinations the migration's CHECKs do not admit is **not**
 * repaired: the caller reports `delivery-row-unreadable` and leaves it alone.
 * Silently rewriting it would erase the evidence of the bug.
 * @param row - the row, or `undefined`.
 * @returns the delivery, or `undefined` when the row is not this build's shape.
 */
function deliveryOf(row: Row | undefined): DecisionDelivery | undefined {
  if (row === undefined) return undefined
  const deliveryKey = stringOf(row['delivery_key'])
  const decisionId = stringOf(row['decision_id'])
  const workspaceId = stringOf(row['workspace_id'])
  const taskId = stringOf(row['task_id'])
  const attemptId = stringOf(row['attempt_id'])
  const runId = stringOf(row['run_id'])
  const promptDigest = stringOf(row['prompt_digest'])
  const revision = intOf(row['revision'])
  const attempts = intOf(row['attempts'])
  const controllerEpoch = intOf(row['controller_epoch'])
  const createdAt = intOf(row['created_at'])
  const updatedAt = intOf(row['updated_at'])
  const state = stringOf(row['state'])
  if (
    deliveryKey === undefined || decisionId === undefined || workspaceId === undefined || taskId === undefined
    || attemptId === undefined || runId === undefined || promptDigest === undefined
    || revision === undefined || revision < 1 || attempts === undefined || attempts < 0
    || controllerEpoch === undefined || createdAt === undefined || updatedAt === undefined
    || state === undefined || !(DECISION_DELIVERY_STATES as readonly string[]).includes(state)
  ) {
    return undefined
  }
  // The run is derived from the attempt everywhere in this build; a row that says
  // otherwise is evidence of a bug, not a row to normalize.
  if (runId !== attemptRunId(attemptId)) return undefined
  const modeCell = row['mode']
  let mode: 'queue' | 'steer' | undefined
  if (modeCell !== null && modeCell !== undefined) {
    if (modeCell !== 'queue' && modeCell !== 'steer') return undefined
    mode = modeCell
  }
  const requestId = optionalStringOf(row['request_id'])
  const reason = optionalStringOf(row['reason'])
  const deliveredAfterSeq = optionalIntOf(row['delivered_after_seq'])
  const turnSeq = optionalIntOf(row['turn_seq'])
  // The migration's CHECKs, restated so an unreadable row is refused rather than
  // handed to the pass as if it were evidence. An acknowledged row always carries
  // the Host identity; a row found `unknown` after an acknowledgement keeps it
  // (clearing it would erase what the Host is known to hold).
  const admitted = state === 'accepted' || state === 'queued' || state === 'delivered'
  if (admitted && requestId === undefined) return undefined
  if (state === 'pending' && (mode !== undefined || requestId !== undefined)) return undefined
  if ((state === 'unknown' || state === 'failed') !== (reason !== undefined)) return undefined
  return Object.freeze({
    deliveryKey,
    decisionId,
    workspaceId,
    taskId,
    attemptId,
    runId,
    revision,
    state: state as DecisionDelivery['state'],
    ...(mode === undefined ? {} : { mode }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(deliveredAfterSeq === undefined ? {} : { deliveredAfterSeq }),
    ...(turnSeq === undefined ? {} : { turnSeq }),
    attempts,
    ...(reason === undefined ? {} : { reason }),
    promptDigest,
    controllerEpoch,
    createdAt,
    updatedAt,
  })
}

/**
 * The decision a delivery row is derived from, read inside the caller's
 * transaction. The attempt is live in one of
 * {@link LIVE_DELIVERY_ATTEMPT_STATES} — `running` (the turn is open; the answer
 * steers into it) or `waiting-human` (the turn yielded; the answer is the next
 * one). The list is read from the attempt row itself, never from a caller's claim.
 * @param tx - the caller's transaction.
 * @param decision - the answered decision.
 * @returns the attempt state, or `undefined` when the decision owes no delivery.
 */
function liveAttemptOf(tx: MyWorkTransaction, decision: HumanDecision): { readonly attemptId: AttemptId; readonly state: string } | undefined {
  if (decision.state !== 'answered') return undefined
  if (decision.bindings.attemptId === undefined) return undefined
  const attemptId = decision.bindings.attemptId
  const row = tx.get('SELECT state FROM attempt WHERE attempt_id = ?', attemptId)
  const state = row === undefined ? undefined : String(row['state'])
  if (state === undefined || !LIVE_DELIVERY_ATTEMPT_STATES.includes(state)) return undefined
  return { attemptId, state }
}

/**
 * Record the delivery one answered decision owes, if it owes one.
 *
 * Runs inside the answer transaction (`recordRevision` of the decision store), so
 * the delivery row, its outbox intent, the decision row, its artifact and its
 * audit entry commit together or not at all. The decision's attempt is read here
 * because the answer transaction is the only place that can decide "no delivery is
 * owed" without inventing a seventh delivery state.
 * @param tx - the answer transaction.
 * @param decision - the decision the transaction is writing.
 * @param meta - operation identity of the answer.
 * @param at - clock reading of the transition.
 * @returns the delivery key it wrote (or found), or `undefined` when no delivery is owed.
 */
export function recordAnswerDelivery(
  tx: MyWorkTransaction,
  decision: HumanDecision,
  meta: OperationMeta,
  at: EpochMs,
): string | undefined {
  const live = liveAttemptOf(tx, decision)
  if (live === undefined) return undefined
  const deliveryKey = decisionDeliveryKey(decision.decisionId, decision.revision)
  const runId = attemptRunId(live.attemptId)
  const promptDigest = digestOfAnswerContinuation(decision)
  tx.run(
    INSERT_DELIVERY,
    deliveryKey,
    decision.decisionId,
    decision.workspaceId,
    decision.bindings.taskId,
    live.attemptId,
    runId,
    decision.revision,
    promptDigest,
    at,
    at,
  )
  tx.outbox.append({
    event: {
      type: 'gate.delivery.requested',
      payload: {
        deliveryKey,
        decisionId: decision.decisionId,
        revision: decision.revision,
        taskId: decision.bindings.taskId,
        attemptId: live.attemptId,
        runId,
        promptDigest,
      },
    },
    workspaceId: decision.workspaceId,
    correlationId: meta.correlationId,
    eventId: deliveryKey,
  })
  return deliveryKey
}

/** What one claim of the delivery queue was made with. */
export interface DecisionDeliveryClaimRequest {
  /** Clock reading of the claim. */
  readonly now: EpochMs
  /** How long a claim is held before another pass may reclaim the row. */
  readonly leaseMs: number
  /** Upper bound on rows one claim takes. */
  readonly batch: number
}

/** The common context of every write that moves a claimed row. */
export interface DecisionDeliveryWriteContext {
  /** Clock reading of the transition. */
  readonly at: EpochMs
  /** Epoch of the controller writing the transition. */
  readonly epoch: ControllerEpoch
  /** Claim token the row was claimed under, when the write comes from a claim. */
  readonly token?: string
}

/** What an acknowledgement write records. */
export interface DecisionDeliveryAckInput extends DecisionDeliveryWriteContext {
  /** `accepted` for a steered turn, `queued` for the next one. */
  readonly state: 'accepted' | 'queued'
  /** The mode the Host actually used. */
  readonly mode: 'queue' | 'steer'
  /** Host identity the admission was made under. */
  readonly requestId: string
  /** Highest session-log position recorded before the admission. */
  readonly deliveredAfterSeq?: number
  /** Earliest clock reading of the completion probe. */
  readonly probeAt: EpochMs
  /** Whether this pass asked the Host; a reconciled acknowledgement was asked earlier. Default true. */
  readonly attempted?: boolean
}

/** What a terminal write records. */
export interface DecisionDeliveryTerminalInput extends DecisionDeliveryWriteContext {
  /** Why the delivery ended this way; required for `unknown` and `failed`. */
  readonly reason?: string
  /** Durable position of the turn the probe observed. */
  readonly turnSeq?: number
  /** Whether the Host was asked during the attempt that produced this write. */
  readonly attempted?: boolean
  /**
   * One extra durable write performed in the same transaction as the terminal
   * state — the attention record of an `unknown` delivery (§2.10).
   *
   * It runs inside the transaction so a row is never terminal without its record,
   * and a record never exists without the terminal row.
   */
  readonly onTerminal?: (tx: MyWorkTransaction, delivery: DecisionDelivery) => void
}

/** What a deferral records. */
export interface DecisionDeliveryDeferInput extends DecisionDeliveryWriteContext {
  /** The failure a refused Host call raised, recorded on the outbox intent. */
  readonly outboxError?: unknown
  /** Whether a Host call was attempted before the deferral. */
  readonly attempted?: boolean
}

/** One delivery a pass has claimed: the row plus the token that fences its writes. */
export interface ClaimedDecisionDelivery extends DecisionDelivery {
  /** Claim token the row's writes are guarded by. */
  readonly claimToken: string
}

/** The delivery table's reader and writer. */
export interface DecisionDeliveryStore {
  /** One delivery by key, or `undefined` when it is absent or unreadable. */
  get(deliveryKey: string): DecisionDelivery | undefined
  /** The delivery an answered decision is owed, when it has one. */
  ofDecision(decisionId: string): DecisionDelivery | undefined
  /** A task's deliveries, newest last, bounded. */
  ofTask(taskId: TaskId, limit?: number): readonly DecisionDelivery[]
  /**
   * Recreate rows the outbox intent knows about and the table does not. Bounded by
   * the scan limit, idempotent, and the only place the outbox is read.
   * @param limit - how many pending outbox rows to scan.
   * @returns how many rows were recreated.
   */
  recoverFromOutbox(limit: number): number
  /**
   * Claim up to `batch` pending rows whose lease is free or expired.
   *
   * One `UPDATE` is the whole mutex: the predicate is stated in the sub-select and
   * re-stated on the update, because SQLite serialises writers and the pass is
   * leader-only.
   * @param request - the clock reading, the lease, and the batch bound.
   * @returns the rows this claim now owns.
   */
  claim(request: DecisionDeliveryClaimRequest): readonly ClaimedDecisionDelivery[]
  /** Rows in the probe states whose probe is due, oldest first. */
  probeCandidates(now: EpochMs, batch: number): readonly DecisionDelivery[]
  /** The attempt row's state, or `undefined` when the attempt is not readable. */
  attemptState(attemptId: AttemptId): string | undefined
  /**
   * Re-stamp a claimed row with the epoch of the leader that now holds the lease.
   *
   * The failover case (§2.3 step 6): a row written by an older controller is
   * claimed by the new leader under its own epoch before it is delivered.
   */
  adoptEpoch(delivery: DecisionDelivery, input: DecisionDeliveryWriteContext): void
  /**
   * Move a probe-state row's next completion probe later, without touching the
   * state or the claim.
   * @param delivery - the row being probed (must still be in a probed state).
   * @param input - the clock reading and the next probe time.
   */
  renewProbe(delivery: DecisionDelivery, input: { readonly at: EpochMs; readonly probeAt: EpochMs }): void
  /** Give a claim back without changing the state: the row is retried later. */
  defer(delivery: DecisionDelivery, input: DecisionDeliveryDeferInput): void
  /** Record the Host's acknowledgement. */
  markAck(delivery: DecisionDelivery, input: DecisionDeliveryAckInput): void
  /** Record observed consumption: the one success. */
  markDelivered(delivery: DecisionDelivery, input: DecisionDeliveryTerminalInput): void
  /** Record a delivery that may or may not have reached the Host. */
  markUnknown(delivery: DecisionDelivery, input: DecisionDeliveryTerminalInput): void
  /** Record a delivery that definitely did not reach the Host. */
  markFailed(delivery: DecisionDelivery, input: DecisionDeliveryTerminalInput): void
}

/** The claim token a guarded write fences on; `null` fences on "no claim". */
function claimTokenOf(input: DecisionDeliveryWriteContext): string | null {
  return input.token ?? null
}

/**
 * Assert one guarded write hit its one row.
 * @param changed - rows the statement changed.
 * @param delivery - the row the write was about.
 * @throws {MyWorkError} `LEASE_LOST` when the claim token no longer owns the row.
 */
function assertWritten(changed: number, delivery: DecisionDelivery): void {
  if (changed === 1) return
  throw new MyWorkError(
    'LEASE_LOST',
    `dsh-mywork: delivery "${delivery.deliveryKey}" is no longer claimed by this pass`,
    { details: { deliveryKey: delivery.deliveryKey, state: delivery.state, reason: 'delivery-claim-lost' } },
  )
}

/** Whether a thrown outbox write was "the intent row is not queued", which is not an error here. */
function isOutboxNotFound(error: unknown): boolean {
  return (error as { readonly code?: unknown } | null | undefined)?.code === 'not-found'
}

/**
 * Close one delivery's outbox intent, tolerating an intent the outbox lost.
 *
 * The delivery row, not the outbox, is the state machine: an outbox row lost to a
 * corrupt write under-reports only until the delivery settles, and failing a
 * terminal transition because of it would turn a bookkeeping gap into a delivery
 * that never closes.
 * @param tx - the write transaction.
 * @param deliveryKey - the intent's event id, which is the delivery key.
 */
function closeIntent(tx: MyWorkTransaction, deliveryKey: string): void {
  try {
    tx.outbox.markDelivered(deliveryKey)
  } catch (error) {
    if (!isOutboxNotFound(error)) throw error
  }
}

/**
 * Create the delivery store over one open MyWork store.
 * @param store - the open store; the caller resolves it per pass, because it
 *   exists only while this controller leads.
 */
export function createDecisionDeliveryStore(store: MyWorkStore): DecisionDeliveryStore {
  const reader = store.read.bind(store)

  /** Read one row inside the caller's statement surface. */
  const rowOf = (readerLike: { get(sql: string, ...params: SqlValue[]): SqlRow | undefined }, deliveryKey: string): SqlRow | undefined =>
    readerLike.get(`SELECT * FROM ${DECISION_DELIVERY_TABLE} WHERE delivery_key = ?`, deliveryKey)

  /** The next `attempts` value: a Host call that happened is counted, one that did not is not. */
  const attemptsAfter = (delivery: DecisionDelivery, attempted: boolean | undefined): number =>
    delivery.attempts + (attempted === true ? 1 : 0)

  return Object.freeze({
    get(deliveryKey: string): DecisionDelivery | undefined {
      return reader(statement => deliveryOf(rowOf(statement, deliveryKey)))
    },

    ofDecision(decisionId: string): DecisionDelivery | undefined {
      return reader(statement => deliveryOf(statement.get(
        `SELECT * FROM ${DECISION_DELIVERY_TABLE} WHERE decision_id = ? ORDER BY revision DESC LIMIT 1`,
        decisionId,
      )))
    },

    ofTask(taskId: TaskId, limit = DEFAULT_TASK_DELIVERY_LIMIT): readonly DecisionDelivery[] {
      return reader(statement => Object.freeze(statement.all(
        `SELECT * FROM ${DECISION_DELIVERY_TABLE} WHERE task_id = ? ORDER BY created_at DESC, delivery_key DESC LIMIT ?`,
        taskId,
        limit,
      ).map(deliveryOf).filter((delivery): delivery is DecisionDelivery => delivery !== undefined)))
    },

    attemptState(attemptId: AttemptId): string | undefined {
      return reader(statement => {
        const row = statement.get('SELECT state FROM attempt WHERE attempt_id = ?', attemptId)
        return row === undefined ? undefined : optionalStringOf(row['state'])
      })
    },

    recoverFromOutbox(limit: number): number {
      if (!Number.isSafeInteger(limit) || limit < 1) return 0
      const pending = store.outbox.pending({ limit })
      let recreated = 0
      for (const record of pending) {
        if (record.envelope.type !== 'gate.delivery.requested') continue
        const payload = record.envelope.payload
        const deliveryKey = stringOf(payload['deliveryKey'] as SqlValue | undefined)
        const decisionId = stringOf(payload['decisionId'] as SqlValue | undefined)
        const taskId = stringOf(payload['taskId'] as SqlValue | undefined)
        const attemptId = stringOf(payload['attemptId'] as SqlValue | undefined)
        const runId = stringOf(payload['runId'] as SqlValue | undefined)
        const promptDigest = stringOf(payload['promptDigest'] as SqlValue | undefined)
        const revision = intOf(payload['revision'] as SqlValue | undefined)
        if (
          deliveryKey === undefined || decisionId === undefined || taskId === undefined
          || attemptId === undefined || runId === undefined || promptDigest === undefined
          || revision === undefined || revision < 1
        ) {
          continue
        }
        const wrote = store.transaction(tx => {
          if (rowOf(tx, deliveryKey) !== undefined) return false
          const now = record.envelope.occurredAt
          tx.run(
            INSERT_DELIVERY,
            deliveryKey,
            decisionId,
            record.envelope.workspaceId,
            taskId,
            attemptId,
            runId,
            revision,
            promptDigest,
            now,
            now,
          )
          return true
        })
        if (wrote) recreated += 1
      }
      return recreated
    },

    claim(request: DecisionDeliveryClaimRequest): readonly ClaimedDecisionDelivery[] {
      const token = randomUUID()
      store.transaction(tx => {
        tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE}
              SET claim_token = ?, claimed_at = ?, updated_at = ?
            WHERE delivery_key IN (
                    SELECT delivery_key FROM ${DECISION_DELIVERY_TABLE}
                     WHERE state = 'pending'
                       AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at <= ?)
                     ORDER BY created_at, delivery_key
                     LIMIT ?)
              AND state = 'pending'
              AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at <= ?)`,
          token,
          request.now,
          request.now,
          request.now - request.leaseMs,
          request.batch,
          request.now - request.leaseMs,
        )
      })
      return reader(statement => Object.freeze(statement.all(
        `SELECT * FROM ${DECISION_DELIVERY_TABLE} WHERE claim_token = ? ORDER BY created_at, delivery_key`,
        token,
      ).flatMap(row => {
        const delivery = deliveryOf(row)
        const claimToken = stringOf(row['claim_token'])
        return delivery === undefined || claimToken === undefined
          ? []
          : [Object.freeze({ ...delivery, claimToken })]
      })))
    },

    probeCandidates(now: EpochMs, batch: number): readonly DecisionDelivery[] {
      const states = [...DECISION_DELIVERY_PROBED_STATES]
      return reader(statement => Object.freeze(statement.all(
        `SELECT * FROM ${DECISION_DELIVERY_TABLE}
          WHERE state IN (?, ?) AND probe_at IS NOT NULL AND probe_at <= ?
          ORDER BY probe_at, created_at
          LIMIT ?`,
        states[0] ?? 'accepted',
        states[1] ?? 'queued',
        now,
        batch,
      ).map(deliveryOf).filter((delivery): delivery is DecisionDelivery => delivery !== undefined)))
    },

    adoptEpoch(delivery: DecisionDelivery, input: DecisionDeliveryWriteContext): void {
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE} SET controller_epoch = ?, updated_at = ?
            WHERE delivery_key = ? AND state = ? AND claim_token IS ?`,
          input.epoch,
          input.at,
          delivery.deliveryKey,
          delivery.state,
          claimTokenOf(input),
        )
        assertWritten(changed, delivery)
      })
    },

    renewProbe(delivery: DecisionDelivery, input: { readonly at: EpochMs; readonly probeAt: EpochMs }): void {
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE} SET probe_at = ? WHERE delivery_key = ? AND state = ?`,
          input.probeAt,
          delivery.deliveryKey,
          delivery.state,
        )
        assertWritten(changed, delivery)
      })
    },

    defer(delivery: DecisionDelivery, input: DecisionDeliveryDeferInput): void {
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE}
              SET attempts = ?, controller_epoch = ?, probe_at = NULL, claim_token = NULL, claimed_at = NULL, updated_at = ?
            WHERE delivery_key = ? AND state = ? AND claim_token IS ?`,
          attemptsAfter(delivery, input.attempted),
          input.epoch,
          input.at,
          delivery.deliveryKey,
          delivery.state,
          claimTokenOf(input),
        )
        assertWritten(changed, delivery)
        if (input.outboxError !== undefined) {
          try {
            tx.outbox.markFailed(delivery.deliveryKey, input.outboxError)
          } catch (error) {
            if (!isOutboxNotFound(error)) throw error
          }
        }
      })
    },

    markAck(delivery: DecisionDelivery, input: DecisionDeliveryAckInput): void {
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE}
              SET state = ?, mode = ?, request_id = ?, delivered_after_seq = ?, attempts = ?,
                  reason = NULL, probe_at = ?, controller_epoch = ?, claim_token = NULL, claimed_at = NULL, updated_at = ?
            WHERE delivery_key = ? AND state = ? AND claim_token IS ?`,
          input.state,
          input.mode,
          input.requestId,
          input.deliveredAfterSeq ?? null,
          attemptsAfter(delivery, input.attempted ?? true),
          input.probeAt,
          input.epoch,
          input.at,
          delivery.deliveryKey,
          delivery.state,
          claimTokenOf(input),
        )
        assertWritten(changed, delivery)
      })
    },

    markDelivered(delivery: DecisionDelivery, input: DecisionDeliveryTerminalInput): void {
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE}
              SET state = 'delivered', turn_seq = ?, attempts = ?, reason = NULL, probe_at = NULL,
                  controller_epoch = ?, claim_token = NULL, claimed_at = NULL, updated_at = ?
            WHERE delivery_key = ? AND state = ? AND claim_token IS ?`,
          input.turnSeq ?? null,
          attemptsAfter(delivery, input.attempted),
          input.epoch,
          input.at,
          delivery.deliveryKey,
          delivery.state,
          claimTokenOf(input),
        )
        assertWritten(changed, delivery)
        input.onTerminal?.(tx, delivery)
        closeIntent(tx, delivery.deliveryKey)
      })
    },

    markUnknown(delivery: DecisionDelivery, input: DecisionDeliveryTerminalInput): void {
      if (input.reason === undefined) {
        throw new TypeError('dsh-mywork: an unknown delivery needs the reason it is unknown')
      }
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE}
              SET state = 'unknown', turn_seq = ?, attempts = ?, reason = ?, probe_at = NULL,
                  controller_epoch = ?, claim_token = NULL, claimed_at = NULL, updated_at = ?
            WHERE delivery_key = ? AND state = ? AND claim_token IS ?`,
          input.turnSeq ?? null,
          attemptsAfter(delivery, input.attempted),
          input.reason ?? null,
          input.epoch,
          input.at,
          delivery.deliveryKey,
          delivery.state,
          claimTokenOf(input),
        )
        assertWritten(changed, delivery)
        input.onTerminal?.(tx, delivery)
        closeIntent(tx, delivery.deliveryKey)
      })
    },

    markFailed(delivery: DecisionDelivery, input: DecisionDeliveryTerminalInput): void {
      if (input.reason === undefined) {
        throw new TypeError('dsh-mywork: a failed delivery needs the reason it failed')
      }
      store.transaction(tx => {
        const changed = tx.run(
          `UPDATE ${DECISION_DELIVERY_TABLE}
              SET state = 'failed', turn_seq = ?, attempts = ?, reason = ?, probe_at = NULL,
                  controller_epoch = ?, claim_token = NULL, claimed_at = NULL, updated_at = ?
            WHERE delivery_key = ? AND state = ? AND claim_token IS ?`,
          input.turnSeq ?? null,
          attemptsAfter(delivery, input.attempted),
          input.reason ?? null,
          input.epoch,
          input.at,
          delivery.deliveryKey,
          delivery.state,
          claimTokenOf(input),
        )
        assertWritten(changed, delivery)
        input.onTerminal?.(tx, delivery)
        closeIntent(tx, delivery.deliveryKey)
      })
    },
  })
}
