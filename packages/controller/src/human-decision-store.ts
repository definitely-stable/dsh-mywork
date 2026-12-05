/**
 * The durable human decision (ADR-034, MW-030, T07): open, answer, withdraw and
 * expire decisions in MyWork's database.
 *
 * Every write is one local transaction holding four things together — the row,
 * an immutable `gate-decision` artifact of the record at its new revision, the
 * audit entry naming that artifact, and the outbox event — so a decision is
 * never answered without its audit, nor audited without being answered. No
 * transaction is held across anything but these statements.
 *
 * An answer runs in the order Q-14 fixes:
 *
 * 1. the decision exists and is in the caller's workspace;
 * 2. the operation id is looked up with the request's digest: the same request
 *    again is answered from the record — after a lost reply, a restart or a new
 *    leader alike — and a different request under the same id is
 *    `OPERATION_ID_REUSED`;
 * 3. only then is a **new** operation checked: actor, state (a closed decision
 *    names its winner), revision, epoch, head and deadline.
 *
 * The actor is the server's: an answer command that names one is refused by the
 * domain, and the actor stored is the one the caller passed next to it.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  AUDIT_SCHEMA,
  HUMAN_DECISION_STATES,
  type ClockPort,
  type ControllerEpoch,
  type DecisionActor,
  type HumanDecision,
  type HumanDecisionCommand,
  type HumanDecisionRequest,
  type HumanGate,
  type OperationMeta,
  type Result,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  answerHumanDecision,
  cancelHumanDecision,
  expireHumanDecision,
  fail,
  ok,
  openHumanDecision,
  type HumanDecisionWithdrawal,
} from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, findArtifact, putArtifact } from '@dsh-mywork/evidence'
import type { MyWorkStore, MyWorkTransaction, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { HUMAN_DECISION_TABLE } from './human-decision-schema.ts'
import { recordAnswerDelivery } from './decision-delivery-store.ts'

/** What the decision store needs. */
export interface HumanDecisionStoreOptions {
  /** The MyWork store that holds the table, the evidence and the outbox. */
  readonly store: Pick<MyWorkStore, 'transaction' | 'read'>
  /** Time source of every transition. */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   * An answer from a view of another epoch is `LEASE_LOST`, and no answer is
   * taken while nobody holds the lease.
   */
  readonly currentEpoch: () => ControllerEpoch | undefined
}

/** What an answer is checked against besides the record. */
export interface HumanDecisionAnswerSite {
  /** Head of the work the decision is bound to, as it stands now; omit when it cannot be read. */
  readonly currentHeadSha?: string
}

/** The decision store. */
export interface HumanDecisionStore {
  /**
   * Open a decision. The same request under the same operation id answers the
   * record it opened.
   * @param request - what to ask.
   * @param meta - operation identity of the request.
   */
  requestDecision(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision>
  /**
   * Answer a decision for the actor the server established.
   * @param command - the person's command; it names no actor.
   * @param actor - who answered.
   * @param meta - operation identity of the answer.
   * @param site - the head as it stands, when the caller can read it.
   */
  decideDecision(command: HumanDecisionCommand, actor: DecisionActor, meta: OperationMeta, site?: HumanDecisionAnswerSite): Result<HumanDecision>
  /**
   * Withdraw a pending decision.
   * @param decisionId - the decision.
   * @param withdrawal - why, and the replacement if any.
   * @param meta - operation identity of the withdrawal.
   */
  cancelDecision(decisionId: string, withdrawal: HumanDecisionWithdrawal, meta: OperationMeta): Result<HumanDecision>
  /**
   * Expire every pending decision whose deadline is reached, each in its own
   * transaction. The expiry's operation id derives from the decision, so two
   * sweeps racing on one decision expire it once.
   * @param correlationId - correlation the expiries are recorded under.
   * @returns the decisions this call expired.
   */
  expireDueDecisions(correlationId: string): readonly HumanDecision[]
  /** One decision, or `undefined` when there is none or its row cannot be read. */
  getDecision(decisionId: string): HumanDecision | undefined
  /**
   * The task's latest decision: a pending one first, else the most recently
   * created closed one. `undefined` when the task has no decision at all.
   *
   * This is the one read the board's attention facts and the resolve handler
   * share (`packages/controller/src/board-attention.ts`); it is deliberately a
   * single statement over the existing `human_decision_task` index, so the
   * controller never issues SQL against the table itself.
   * @param taskId - the task whose latest decision is wanted.
   */
  latestDecision(taskId: string): HumanDecision | undefined
  /**
   * The newest decision of one gate for a task, or `undefined` when the task has
   * none of that gate.
   *
   * The gate-filtered form of {@link latestDecision}, added by full T09 for the
   * work-acceptance projection (plan 28 §C2): a task can carry decisions of
   * several gates at once (a `release` approval and a `work-acceptance`
   * question), so "the task's latest decision" is the wrong question for the
   * completion path — it must read the newest decision **of the acceptance
   * gate**. One statement over the existing `human_decision_task` index; no
   * migration and no new column. The ordering is newest-created-first, not the
   * pending-first precedence of {@link latestDecision}: the acceptance reader
   * wants the state of the newest question, and a question that is still open is
   * the one a person is looking at.
   * @param taskId - the task whose gate decision is wanted.
   * @param gate - the §28 gate to filter by.
   */
  latestDecisionOfGate(taskId: string, gate: HumanGate): HumanDecision | undefined
  /**
   * The latest decision of each given task, in **one statement** (T10).
   *
   * The batched form of {@link latestDecision}, for the board's facts read: the
   * same precedence (pending first, then the newest created) is resolved in memory
   * for the whole bounded batch, so a board read costs one statement over the
   * `human_decision_task` index instead of one per card. A task with no decision
   * has no entry.
   * @param taskIds - tasks whose latest decision is wanted.
   */
  latestDecisionsForTasks(taskIds: readonly string[]): ReadonlyMap<string, HumanDecision>
  /**
   * Pending decisions, oldest deadline first.
   * @param filter - workspace and task to keep.
   */
  pendingDecisions(filter?: { readonly workspaceId?: string; readonly taskId?: string }): readonly HumanDecision[]
}

/** Canonical JSON of a value: object keys sorted, so a digest does not depend on key order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => inner !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

/** The digest an operation is matched against on a retry. */
function digestOf(kind: string, body: unknown): string {
  return createHash('sha256').update(`${kind}\n${canonical(body)}`).digest('hex')
}

/** A refusal with the store's shape. */
function refusal<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** The record a row holds, or `undefined` when the row is not this build's shape. */
function decisionOf(row: SqlRow | undefined): HumanDecision | undefined {
  if (row === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(String(row.document))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const decision = parsed as HumanDecision
  if (
    decision.decisionId !== row.decision_id
    || decision.state !== row.state
    || decision.revision !== Number(row.revision)
    || !HUMAN_DECISION_STATES.includes(decision.state)
  ) {
    return undefined
  }
  return Object.freeze(decision)
}

/** Prefix of the operation ids the expiry sweep writes; refused from any caller. */
const EXPIRY_OPERATION_PREFIX = 'expire:'

/** A caller's operation id in the sweep's namespace, which would collide with an expiry. */
function reservedOperationRefusal<T>(meta: OperationMeta): Result<T> | undefined {
  if (typeof meta?.operationId !== 'string' || !meta.operationId.startsWith(EXPIRY_OPERATION_PREFIX)) return undefined
  return refusal('CONTRACT_MISMATCH', `operation ids starting "${EXPIRY_OPERATION_PREFIX}" belong to the expiry sweep`, {
    operationId: meta.operationId,
    reason: 'reserved-operation-id',
  }, meta)
}

/** The artifact id of one revision of a decision. */
function revisionArtifactId(decisionId: string, revision: number): string {
  return evidenceIdentifier(`human-decision-${decisionId}-r${revision}`)
}

/** The row of one decision. */
function rowOf(reader: SqlReader, decisionId: string): SqlRow | undefined {
  return reader.get(`SELECT * FROM ${HUMAN_DECISION_TABLE} WHERE decision_id = ?`, decisionId)
}

/** The row an operation id opened or closed, with which of the two it was. */
function operationRow(reader: SqlReader, operationId: string): { readonly row: SqlRow; readonly as: 'request' | 'close' } | undefined {
  const opened = reader.get(`SELECT * FROM ${HUMAN_DECISION_TABLE} WHERE request_operation_id = ?`, operationId)
  if (opened !== undefined) return { row: opened, as: 'request' }
  const closed = reader.get(`SELECT * FROM ${HUMAN_DECISION_TABLE} WHERE close_operation_id = ?`, operationId)
  return closed === undefined ? undefined : { row: closed, as: 'close' }
}

/**
 * Write the evidence of one revision: the record as an immutable artifact, the
 * audit entry naming it, and the outbox event. Prose — question, reason — stays
 * in the artifact; the event carries identities, the state and the choice.
 */
function recordRevision(tx: MyWorkTransaction, decision: HumanDecision, meta: OperationMeta, at: number): void {
  const type = decision.state === 'pending' ? 'gate.asked' : 'gate.decided'
  const artifactId = revisionArtifactId(decision.decisionId, decision.revision)
  putArtifact(tx, {
    artifactId,
    kind: 'gate-decision',
    workspaceId: decision.workspaceId,
    correlationId: meta.correlationId,
    contentType: 'application/json',
    bytes: new TextEncoder().encode(JSON.stringify(decision)),
    taskId: decision.bindings.taskId,
    ...(decision.bindings.attemptId === undefined ? {} : { attemptId: decision.bindings.attemptId }),
  }, at)
  const auditId = evidenceIdentifier(`audit-human-decision-${decision.decisionId}-r${decision.revision}`)
  appendAuditEntry(tx, {
    schema: AUDIT_SCHEMA,
    auditId,
    type,
    workspaceId: decision.workspaceId,
    correlationId: meta.correlationId,
    occurredAt: at,
    taskId: decision.bindings.taskId,
    ...(decision.bindings.attemptId === undefined ? {} : { attemptId: decision.bindings.attemptId }),
    artifactId,
  })
  tx.outbox.append({
    event: {
      type,
      payload: {
        decisionId: decision.decisionId,
        gate: decision.gate,
        state: decision.state,
        revision: decision.revision,
        taskId: decision.bindings.taskId,
        attemptId: decision.bindings.attemptId ?? null,
        choice: decision.answer?.choice ?? null,
        deadlineAt: decision.deadlineAt,
      },
    },
    workspaceId: decision.workspaceId,
    correlationId: meta.correlationId,
    eventId: auditId,
  })
  // T08-D: the answer owes its waiting attempt exactly one continuation, and the
  // delivery row plus its intent are committed with the answer or not at all
  // (§48; plan 24 :412). The call decides inside *this* transaction whether the
  // decision is bound to an attempt that is still live; a `gate.asked` revision,
  // a decision with no attempt, and a settled attempt all owe nothing.
  recordAnswerDelivery(tx, decision, meta, at)
}

/** Move a decision to its next revision under compare-and-set, with its evidence. */
function writeTransition(tx: MyWorkTransaction, before: HumanDecision, after: HumanDecision, digest: string, meta: OperationMeta, at: number): void {
  const changed = tx.run(
    `UPDATE ${HUMAN_DECISION_TABLE}
       SET state = ?, revision = ?, closed_at = ?, close_operation_id = ?, close_digest = ?, document = ?
     WHERE decision_id = ? AND revision = ? AND state = 'pending'`,
    after.state,
    after.revision,
    after.closedAt ?? null,
    after.closeOperationId ?? null,
    digest,
    JSON.stringify(after),
    before.decisionId,
    before.revision,
  )
  if (changed !== 1) {
    throw new MyWorkError('STALE_REVISION', `dsh-mywork: decision "${before.decisionId}" moved past revision ${before.revision}`, {
      details: { decisionId: before.decisionId, expected: before.revision },
    })
  }
  recordRevision(tx, after, meta, at)
}

/**
 * Create the decision store over one MyWork store.
 * @param options - the store, the clock and the lease epoch.
 */
export function createHumanDecisionStore(options: HumanDecisionStoreOptions): HumanDecisionStore {
  const { store, clock, currentEpoch } = options

  /** Run a body in a transaction and turn a thrown domain error into its refusal. */
  const inTransaction = <T>(meta: OperationMeta, body: (tx: MyWorkTransaction) => Result<T>): Result<T> => {
    try {
      return store.transaction(body)
    } catch (error) {
      if (error instanceof MyWorkError) return fail(error, meta)
      return refusal('ADAPTER_UNAVAILABLE', 'the decision store could not be written', {
        cause: error instanceof Error ? error.message : String(error),
      }, meta)
    }
  }

  /** Read one decision for a write, refusing an absent or unreadable row. */
  const readForWrite = (tx: MyWorkTransaction, decisionId: string, meta: OperationMeta): Result<HumanDecision> => {
    const row = rowOf(tx, decisionId)
    if (row === undefined) return refusal('CONTRACT_MISMATCH', `no decision "${decisionId}"`, { decisionId, reason: 'decision-not-found' }, meta)
    const decision = decisionOf(row)
    if (decision === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', `decision "${decisionId}" is stored in a shape this build cannot read`, { decisionId, reason: 'decision-unreadable' }, meta)
    }
    return ok(decision, meta)
  }

  /** The stored answer to a retried operation, or the refusal of a reused id; `undefined` for a new operation. */
  const replay = (tx: MyWorkTransaction, as: 'request' | 'close', digest: string, meta: OperationMeta): Result<HumanDecision> | undefined => {
    const found = operationRow(tx, meta.operationId)
    if (found === undefined) return undefined
    const stored = found.as === 'request' ? found.row.request_digest : found.row.close_digest
    if (found.as !== as || stored !== digest) {
      return refusal('OPERATION_ID_REUSED', `operation "${meta.operationId}" was already used for another request`, {
        operationId: meta.operationId,
        decisionId: String(found.row.decision_id),
      }, meta)
    }
    const current = decisionOf(found.row)
    // A retry answers the revision its own operation produced, even when later
    // operations moved the record on: what this caller is owed is its outcome.
    // A close is the last revision, so the row holds it; an opening is the
    // first, and once the decision moved on only its artifact still does.
    const decision = found.as === 'close' || current?.revision === 1 ? current : openingOf(tx, String(found.row.decision_id))
    if (decision === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', `decision "${String(found.row.decision_id)}" is stored in a shape this build cannot read`, {
        decisionId: String(found.row.decision_id),
        reason: 'decision-unreadable',
      }, meta)
    }
    return ok(decision, meta)
  }

  /** The decision as its opening wrote it, read back from that revision's artifact. */
  const openingOf = (tx: MyWorkTransaction, decisionId: string): HumanDecision | undefined => {
    const artifact = findArtifact(tx, revisionArtifactId(decisionId, 1))
    if (artifact === undefined) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder().decode(artifact.bytes))
    } catch {
      return undefined
    }
    const opening = parsed as HumanDecision
    if (parsed === null || typeof parsed !== 'object' || opening.decisionId !== decisionId || opening.revision !== 1 || opening.state !== 'pending') {
      return undefined
    }
    return Object.freeze(opening)
  }

  /** Persist the expiry of a pending decision that is due, inside the caller's transaction. */
  const expireIn = (tx: MyWorkTransaction, decision: HumanDecision, at: number, correlationId: string): HumanDecision | undefined => {
    const meta: OperationMeta = { operationId: `${EXPIRY_OPERATION_PREFIX}${decision.decisionId}`, correlationId }
    const expired = expireHumanDecision(decision, at, meta)
    if (!expired.ok) return undefined
    writeTransition(tx, decision, expired.value, digestOf('expire', { decisionId: decision.decisionId }), meta, at)
    return expired.value
  }

  return Object.freeze({
    requestDecision(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision> {
      const at = clock.now()
      const digest = digestOf('request', request)
      const reserved = reservedOperationRefusal<HumanDecision>(meta)
      if (reserved !== undefined) return reserved
      return inTransaction(meta, tx => {
        const replayed = replay(tx, 'request', digest, meta)
        if (replayed !== undefined) return replayed
        const opened = openHumanDecision(request, at, meta)
        if (!opened.ok) return opened
        const decision = opened.value
        if (rowOf(tx, decision.decisionId) !== undefined) {
          return refusal('TASK_CONFLICT', `decision "${decision.decisionId}" already exists`, {
            decisionId: decision.decisionId,
            reason: 'decision-exists',
          }, meta)
        }
        tx.run(
          `INSERT INTO ${HUMAN_DECISION_TABLE}
             (decision_id, workspace_id, task_id, attempt_id, gate, state, revision, deadline_at, created_at,
              closed_at, request_operation_id, request_digest, close_operation_id, close_digest, document)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
          decision.decisionId,
          decision.workspaceId,
          decision.bindings.taskId,
          decision.bindings.attemptId ?? null,
          decision.gate,
          decision.revision,
          decision.deadlineAt,
          decision.createdAt,
          meta.operationId,
          digest,
          JSON.stringify(decision),
        )
        recordRevision(tx, decision, meta, at)
        return ok(decision, meta)
      })
    },

    decideDecision(command: HumanDecisionCommand, actor: DecisionActor, meta: OperationMeta, site: HumanDecisionAnswerSite = {}): Result<HumanDecision> {
      const at = clock.now()
      // The actor is part of what was decided: the same body from another
      // principal is a different request, never a retry of this one.
      const digest = digestOf('answer', { command, actor })
      const reserved = reservedOperationRefusal<HumanDecision>(meta)
      if (reserved !== undefined) return reserved
      return inTransaction(meta, tx => {
        const read = readForWrite(tx, String(command?.decisionId), meta)
        if (!read.ok) return read
        const decision = read.value
        if (command.workspaceId !== decision.workspaceId) {
          return refusal('SECURITY_DENIED', `decision "${decision.decisionId}" is not in workspace "${String(command.workspaceId)}"`, {
            decisionId: decision.decisionId,
            reason: 'foreign-workspace',
          }, meta)
        }
        const replayed = replay(tx, 'close', digest, meta)
        if (replayed !== undefined) return replayed
        // "No leader" is refused at the epoch step, after state and revision (Q-14).
        const answered = answerHumanDecision(decision, command, actor, at, {
          currentEpoch: currentEpoch(),
          ...(site.currentHeadSha === undefined ? {} : { currentHeadSha: site.currentHeadSha }),
        }, meta)
        if (!answered.ok) {
          // A late answer does not become an answer; the decision it was late for
          // is recorded as expired by the same transaction that refused it.
          if (answered.error.code === 'GATE_EXPIRED' && decision.state === 'pending') expireIn(tx, decision, at, meta.correlationId)
          return answered
        }
        writeTransition(tx, decision, answered.value, digest, meta, at)
        return answered
      })
    },

    cancelDecision(decisionId: string, withdrawal: HumanDecisionWithdrawal, meta: OperationMeta): Result<HumanDecision> {
      const at = clock.now()
      const digest = digestOf('cancel', { decisionId, withdrawal })
      const reserved = reservedOperationRefusal<HumanDecision>(meta)
      if (reserved !== undefined) return reserved
      return inTransaction(meta, tx => {
        const read = readForWrite(tx, decisionId, meta)
        if (!read.ok) return read
        if (withdrawal.workspaceId !== read.value.workspaceId) {
          return refusal('SECURITY_DENIED', `decision "${decisionId}" is not in workspace "${String(withdrawal.workspaceId)}"`, {
            decisionId,
            reason: 'foreign-workspace',
          }, meta)
        }
        const replayed = replay(tx, 'close', digest, meta)
        if (replayed !== undefined) return replayed
        const cancelled = cancelHumanDecision(read.value, withdrawal, at, meta)
        if (!cancelled.ok) return cancelled
        writeTransition(tx, read.value, cancelled.value, digest, meta, at)
        return cancelled
      })
    },

    expireDueDecisions(correlationId: string): readonly HumanDecision[] {
      const at = clock.now()
      const due = store.read(reader => reader.all(
        `SELECT decision_id FROM ${HUMAN_DECISION_TABLE} WHERE state = 'pending' AND deadline_at <= ? ORDER BY deadline_at, decision_id`,
        at,
      ).map(row => String(row.decision_id)))
      const expired: HumanDecision[] = []
      for (const decisionId of due) {
        const done = store.transaction(tx => {
          const decision = decisionOf(rowOf(tx, decisionId))
          // Answered or withdrawn since the scan, or unreadable: not this sweep's.
          if (decision === undefined || decision.state !== 'pending') return undefined
          return expireIn(tx, decision, at, correlationId)
        })
        if (done !== undefined) expired.push(done)
      }
      return Object.freeze(expired)
    },

    getDecision(decisionId: string): HumanDecision | undefined {
      return store.read(reader => decisionOf(rowOf(reader, decisionId)))
    },

    latestDecision(taskId: string): HumanDecision | undefined {
      // Pending wins, then the newest closed one: a card's open question is the
      // one its capability must name, and otherwise the last closed one is the
      // provenance the result reports.
      return store.read(reader => decisionOf(reader.get(
        `SELECT * FROM ${HUMAN_DECISION_TABLE}
          WHERE task_id = ?
          ORDER BY (state = 'pending') DESC, created_at DESC, decision_id DESC
          LIMIT 1`,
        taskId,
      )))
    },

    latestDecisionOfGate(taskId: string, gate: HumanGate): HumanDecision | undefined {
      // The newest question of this gate, whatever its state: the acceptance
      // projection reads where the newest question stands. A different gate's
      // decision for the same task is never this answer — that is the whole
      // reason the filter exists.
      return store.read(reader => decisionOf(reader.get(
        `SELECT * FROM ${HUMAN_DECISION_TABLE}
          WHERE task_id = ? AND gate = ?
          ORDER BY created_at DESC, rowid DESC, decision_id DESC
          LIMIT 1`,
        taskId,
        gate,
      )))
    },

    latestDecisionsForTasks(taskIds: readonly string[]): ReadonlyMap<string, HumanDecision> {
      const ids = [...new Set(taskIds)]
      const latest = new Map<string, HumanDecision>()
      if (ids.length === 0) return latest
      const placeholders = ids.map(() => '?').join(', ')
      return store.read(reader => {
        const rows = reader.all(
          `SELECT * FROM ${HUMAN_DECISION_TABLE}
            WHERE task_id IN (${placeholders})
            ORDER BY task_id, (state = 'pending') DESC, created_at DESC, decision_id DESC`,
          ...ids,
        )
        // The first row per task is the answer, readable or not (review fix N2):
        // falling back to a lower-priority row after an unreadable one would
        // publish a decision the single-task read refuses, i.e. claim "latest" for
        // a row that is not. `seen` is recorded before the row is parsed.
        const seen = new Set<string>()
        for (const row of rows) {
          const taskId = String(row['task_id'])
          if (seen.has(taskId)) continue
          seen.add(taskId)
          const decision = decisionOf(row)
          if (decision !== undefined) latest.set(taskId, decision)
        }
        return latest
      })
    },

    pendingDecisions(filter: { readonly workspaceId?: string; readonly taskId?: string } = {}): readonly HumanDecision[] {
      return store.read(reader => Object.freeze(reader.all(
        `SELECT * FROM ${HUMAN_DECISION_TABLE}
         WHERE state = 'pending' AND (? IS NULL OR workspace_id = ?) AND (? IS NULL OR task_id = ?)
         ORDER BY deadline_at, decision_id`,
        filter.workspaceId ?? null,
        filter.workspaceId ?? null,
        filter.taskId ?? null,
        filter.taskId ?? null,
      ).map(decisionOf).filter((decision): decision is HumanDecision => decision !== undefined)))
    },
  })
}
