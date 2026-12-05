/**
 * The publish runtime: operator-attested evidence and non-Git deliverable
 * publications (ADR028; full T09, plan 28 §C3).
 *
 * Two seams share one ledger and one transaction shape:
 *
 * - {@link createEvidencePublisher} is the **application command** an operator
 *   (or a test acting as the operator) uses to publish an immutable piece of
 *   evidence — a design document, a manual receipt, a command receipt, a cited
 *   source. The command body is the UTF-8 JSON serialization of the kind's typed
 *   payload (`serializePublishEvidenceBody` in the contracts): those exact bytes
 *   are the stored document, the publisher parses them, validates them with the
 *   contracts' pure `publishEvidencePayloadProblems` checker, verifies that the
 *   payload's identity fields agree with the command and the server-established
 *   actor, and hashes **the bytes it stores** as the output identity. The actor
 *   is passed next to the command, never trusted from the body; a body naming
 *   another principal is refused. The write is fenced against the controller
 *   lease and compare-and-sets the task revision.
 * - {@link createArtifactPublication} is the **port** the non-Git integrator
 *   calls (`ArtifactPublishPort`): it publishes the source artifact of the
 *   approved deliverable kind (already produced by the worker or by the evidence
 *   command) as the task's versioned publication. No bytes travel through the
 *   port — the artifact is resolved from the evidence store and verified.
 *
 * Both write **one transaction**: the immutable artifact (evidence store
 * `putArtifact`), the `artifact_publish` row (version + replay identity + actor +
 * task revision), and an `artifact.published` audit row naming the artifact. The
 * publication ledger, not the artifact table, is what distinguishes "a worker
 * happened to write bytes" from "the deployment published a result"; `artifacts`
 * is untouched and every existing evidence read keeps working.
 *
 * Four rules are load-bearing:
 *
 * - **Replay is by operation id.** A retried command answers the record its own
 *   operation already wrote; a different request under a used operation id is
 *   `OPERATION_ID_REUSED`, never a second version.
 * - **Publishing the same bytes twice is idempotent.** `UNIQUE (task, kind,
 *   content_hash)` is the ledger's statement of that: the first record stands and
 *   a re-publish — including an integration publication of bytes an operator
 *   already published — answers that record instead of inventing a second
 *   version. It also means an integration operation that re-publishes existing
 *   bytes has no replay row of its own: `publicationOf` answers `undefined` for
 *   it, and the publication **returned by `publishDeliverable` is the record**.
 *   An integrator's replay/finalize path MUST use that returned publication (the
 *   call is idempotent); it must not rely on `publicationOf(integrationOperationId)`
 *   for a deliverable whose bytes an operator already published (Lead-accepted
 *   cross-slice rule, C-review F1).
 * - **A version is allocated, not chosen.** `MAX(version) + 1` for the task's
 *   kind inside the transaction, with `UNIQUE (task, kind, version)` as the
 *   structural CAS; two writers can never silently share a version.
 * - **No outbox event is written.** The publication is a durable fact the
 *   completion path reads, not a scheduler wake-up: adding a `published` event
 *   type would be new event vocabulary this slice does not need (the plan's
 *   boundary). The audit row is the record of the act.
 *
 * A deliverable publication is not a human attestation: the port carries no
 * actor, so the composition supplies the server-established owner identity
 * (`{kind: 'owner', id}`) once, and the producing attempt travels in the row's
 * `attempt_id`. An operator evidence publish passes its actor per call.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  ATTEMPT_TERMINAL_STATES,
  AUDIT_SCHEMA,
  DECISION_ACTOR_KINDS,
  MYWORK_ERROR_CODES,
  PUBLICATION_KINDS,
  PUBLISH_ACTOR_ID_MAX_LENGTH,
  PUBLISH_EVIDENCE_BODY_MAX_BYTES,
  evidenceDisplayKindOf,
  isDeliverableKind,
  isPublicationKind,
  isPublishEvidenceKind,
  publishEvidencePayloadProblems,
  type Artifact,
  type ArtifactKind,
  type ArtifactPublication,
  type ArtifactPublishPort,
  type AttemptId,
  type ClockPort,
  type ControllerEpoch,
  type DecisionActor,
  type DeliverablePublishRequest,
  type EvidenceSummary,
  type MyWorkErrorShape,
  type OperationId,
  type OperationMeta,
  type PublicationKind,
  type PublishEvidenceCommand,
  type PublishedEvidence,
  type Result,
  type Revision,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import {
  appendAuditEntry,
  evidenceIdentifier,
  findArtifact,
  isEvidenceError,
  putArtifact,
  sha256Hex,
  type ArtifactPutResult,
} from '@dsh-mywork/evidence'
import type { MyWorkStore, MyWorkTransaction, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { ARTIFACT_PUBLISH_TABLE } from './artifact-publish-schema.ts'

/** Prefix of every deterministic publication id. */
export const ARTIFACT_PUBLISH_ID_PREFIX = 'publish:'

/** Longest operation identifier a publish may carry, in characters. */
export const ARTIFACT_PUBLISH_ID_MAX_LENGTH = 256

/** Longest task/attempt/workspace identifier a publish may carry, in characters. */
const TASK_IDENTIFIER_MAX_LENGTH = 128

/** The audit type every publication records. */
export const ARTIFACT_PUBLISHED_AUDIT_TYPE = 'artifact.published' as const

/** The subset of the storage kernel the publish runtime writes through. */
export interface PublicationRuntimeDeps {
  /**
   * The open controller store, resolved per call.
   *
   * A resolver rather than an instance: the store exists only while this
   * controller leads, and the runtime outlives one leadership. `undefined` is
   * `ADAPTER_UNAVAILABLE`, never "nothing to publish".
   */
  readonly store: () => MyWorkStore | undefined
  /**
   * The task graph, resolved per call, read for the task's workspace and the
   * revision the publish is a compare-and-set against.
   */
  readonly graph: () => TaskGraphPort | undefined
  /** Time source of every write (`published_at`, artifact `createdAt`, audit). */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * When the getter is provided and answers `undefined`, a publish is refused
   * `LEASE_LOST` before it writes: a superseded controller must not stamp a
   * publication the new leader will not honour. A deployment that states no epoch
   * is not gated. Reads (`publicationOf`) never need it.
   */
  readonly currentEpoch?: () => ControllerEpoch | undefined
}

/** Dependencies of {@link createEvidencePublisher}. */
export type EvidencePublisherDeps = PublicationRuntimeDeps

/** Dependencies of {@link createArtifactPublication}. */
export interface ArtifactPublicationDeps extends PublicationRuntimeDeps {
  /**
   * Who the ledger records as the publisher of an integration publication.
   *
   * A deliverable publication is not a human attestation and the port carries no
   * actor, so the composition establishes the deployment's owner identity once
   * (`{kind: 'owner', id: 'owner'}` in the embedded deployment, the same identity
   * the operator routes stamp). The producing attempt travels in `attemptId`.
   */
  readonly publisher: DecisionActor
}

/** The application command surface of the evidence publish. */
export interface EvidencePublisher {
  /**
   * Publish one piece of operator-attested evidence.
   * @param command - operation, task/attempt, kind, media type and the serialized
   *   payload bytes.
   * @param actor - who published, as the server established it.
   * @param meta - operation identity carried by the answer.
   */
  publishEvidence(
    command: PublishEvidenceCommand,
    actor: DecisionActor,
    meta: OperationMeta,
  ): Promise<Result<PublishedEvidence>>
}

/** The deterministic publication id of one publish operation. */
export function artifactPublishId(operationId: OperationId): string {
  const digest = createHash('sha256').update(`artifact-publish:${operationId}`).digest('hex')
  return `${ARTIFACT_PUBLISH_ID_PREFIX}${digest}`
}

/**
 * The deterministic artifact id of one published body.
 *
 * Derived from the operation and the kind so a retried command finds the bytes it
 * already wrote instead of minting a second artifact for the same publish.
 * @param operationId - the publish operation's identity.
 * @param kind - the artifact kind being published.
 */
export function publishArtifactId(operationId: OperationId, kind: ArtifactKind): string {
  return evidenceIdentifier(`publish-${kind}-${operationId}`)
}

/** The deterministic audit id of one publication. */
export function publicationAuditId(operationId: OperationId): string {
  return evidenceIdentifier(`audit-artifact-publish-${operationId}`)
}

/** A publication row as this module reads it. */
interface PublicationRow {
  readonly publishId: string
  readonly operationId: string
  readonly workspaceId: string
  readonly taskId: string
  readonly attemptId?: string
  readonly kind: PublicationKind
  readonly artifactId: string
  readonly contentHash: string
  readonly version: number
  readonly taskRevision: number
  readonly actor: DecisionActor
  readonly contentType: string
  readonly size: number
  readonly publishedAt: number
}

/** A refusal of this runtime's own, in the §42 vocabulary. */
function refusal<T>(
  code: MyWorkError['code'],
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
 * The typed shape of a domain refusal raised across a package boundary.
 *
 * A task-graph adapter is a separate bundle: its `MyWorkError` is not an
 * `instanceof` this bundle's class even though it carries the same §42 shape. A
 * refusal is recognised by its closed code and re-raised as a typed failure, so
 * "no such task" stays `TASK_CONFLICT` instead of becoming an adapter error.
 */
function domainErrorShapeOf(error: unknown): MyWorkErrorShape | undefined {
  if (error instanceof MyWorkError) return error
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { readonly code?: unknown; readonly message?: unknown; readonly details?: unknown }
  if (typeof candidate.code !== 'string' || !(MYWORK_ERROR_CODES as readonly string[]).includes(candidate.code)) {
    return undefined
  }
  return {
    code: candidate.code as MyWorkError['code'],
    message: typeof candidate.message === 'string' ? candidate.message : candidate.code,
    details: typeof candidate.details === 'object' && candidate.details !== null
      ? candidate.details as Readonly<Record<string, unknown>>
      : Object.freeze({}),
  }
}

/** Whether a value is an identifier of at most `maxLength` characters. */
function isIdentifier(value: unknown, maxLength = TASK_IDENTIFIER_MAX_LENGTH): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength
}

/** Whether a value is the closed server-established actor shape. */
function isDecisionActor(value: unknown): value is DecisionActor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const actor = value as Record<string, unknown>
  if (Object.keys(actor).length !== 2) return false
  if (!(DECISION_ACTOR_KINDS as readonly unknown[]).includes(actor['kind'])) return false
  return isIdentifier(actor['id'], PUBLISH_ACTOR_ID_MAX_LENGTH)
}

/** Whether a value is a positive safe integer. */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** The §42 code an evidence-layer failure maps to at this boundary. */
function evidenceRefusalCode(code: string): MyWorkError['code'] {
  switch (code) {
    case 'artifact-conflict':
    case 'audit-conflict':
      return 'OPERATION_ID_REUSED'
    case 'invalid-input':
    case 'secret-material':
      return 'CONTRACT_MISMATCH'
    default:
      return 'ADAPTER_UNAVAILABLE'
  }
}

/** A row of `artifact_publish`, validated into this module's shape. */
function publicationRowOf(row: SqlRow): PublicationRow {
  const kind = row['kind']
  if (typeof kind !== 'string' || !isPublicationKind(kind)) {
    throw new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: publication "${String(row['publish_id'])}" carries an unreadable kind`, {
      details: { publishId: row['publish_id'], kind },
    })
  }
  const actorKind = row['actor_kind']
  if (typeof actorKind !== 'string' || !(DECISION_ACTOR_KINDS as readonly string[]).includes(actorKind)) {
    throw new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: publication "${String(row['publish_id'])}" carries an unreadable actor`, {
      details: { publishId: row['publish_id'], actorKind },
    })
  }
  return Object.freeze({
    publishId: String(row['publish_id']),
    operationId: String(row['operation_id']),
    workspaceId: String(row['workspace_id']),
    taskId: String(row['task_id']),
    ...(row['attempt_id'] === null || row['attempt_id'] === undefined ? {} : { attemptId: String(row['attempt_id']) }),
    kind,
    artifactId: String(row['artifact_id']),
    contentHash: String(row['content_hash']),
    version: Number(row['version']),
    taskRevision: Number(row['task_revision']),
    actor: Object.freeze({ kind: actorKind as DecisionActor['kind'], id: String(row['actor_id']) }),
    contentType: String(row['content_type']),
    size: Number(row['size']),
    publishedAt: Number(row['published_at']),
  })
}

/** The ledger record the contracts expose for one row. */
function publicationOfRow(row: PublicationRow): ArtifactPublication {
  return Object.freeze({
    publishId: row.publishId,
    operationId: row.operationId,
    taskId: row.taskId,
    ...(row.attemptId === undefined ? {} : { attemptId: row.attemptId }),
    kind: row.kind,
    artifactId: row.artifactId,
    hash: row.contentHash,
    version: row.version,
    taskRevision: row.taskRevision,
    actor: row.actor,
    createdAt: row.publishedAt,
  })
}

/** Columns of `artifact_publish`, in the order every statement below binds them. */
const PUBLICATION_COLUMNS =
  'publish_id, operation_id, workspace_id, task_id, attempt_id, kind, artifact_id, content_hash, version, task_revision, actor_kind, actor_id, content_type, size, published_at'

/** The stored row of one operation's publication, when there is one. */
function rowOfOperation(reader: SqlReader, operationId: OperationId): PublicationRow | undefined {
  const row = reader.get(`SELECT ${PUBLICATION_COLUMNS} FROM ${ARTIFACT_PUBLISH_TABLE} WHERE operation_id = ?`, operationId)
  return row === undefined ? undefined : publicationRowOf(row)
}

/** The stored row of one `(task, kind, content)` publication, when there is one. */
function rowOfContent(
  reader: SqlReader,
  taskId: TaskId,
  kind: PublicationKind,
  contentHash: string,
): PublicationRow | undefined {
  const row = reader.get(
    `SELECT ${PUBLICATION_COLUMNS} FROM ${ARTIFACT_PUBLISH_TABLE} WHERE task_id = ? AND kind = ? AND content_hash = ?`,
    taskId,
    kind,
    contentHash,
  )
  return row === undefined ? undefined : publicationRowOf(row)
}

/** The next version of one `(task, kind)` pair, inside the publishing transaction. */
function nextVersion(tx: MyWorkTransaction, taskId: TaskId, kind: PublicationKind): number {
  const row = tx.get(
    `SELECT COALESCE(MAX(version), 0) + 1 AS next FROM ${ARTIFACT_PUBLISH_TABLE} WHERE task_id = ? AND kind = ?`,
    taskId,
    kind,
  )
  const next = Number(row?.['next'])
  if (!Number.isSafeInteger(next) || next < 1) {
    throw new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the publication ledger did not answer a usable version', {
      details: { taskId, kind },
    })
  }
  return next
}

/** The one statement that records a publication. */
function insertPublication(tx: MyWorkTransaction, row: PublicationRow): void {
  tx.run(
    `INSERT INTO ${ARTIFACT_PUBLISH_TABLE} (${PUBLICATION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.publishId,
    row.operationId,
    row.workspaceId,
    row.taskId,
    row.attemptId ?? null,
    row.kind,
    row.artifactId,
    row.contentHash,
    row.version,
    row.taskRevision,
    row.actor.kind,
    row.actor.id,
    row.contentType,
    row.size,
    row.publishedAt,
  )
}

/**
 * Write the audit row of one publication.
 *
 * The row names the artifact, which is what makes a published artifact
 * undeletable by the retention job: an audit entry pointing at bytes nobody can
 * read any more is a hole in the record (§34, r4 §6). Deliberate.
 */
function auditPublication(tx: MyWorkTransaction, row: PublicationRow, meta: OperationMeta): void {
  appendAuditEntry(tx, {
    schema: AUDIT_SCHEMA,
    auditId: publicationAuditId(row.operationId),
    type: ARTIFACT_PUBLISHED_AUDIT_TYPE,
    workspaceId: row.workspaceId as WorkspaceId,
    correlationId: meta.correlationId,
    occurredAt: row.publishedAt,
    taskId: row.taskId,
    ...(row.attemptId === undefined ? {} : { attemptId: row.attemptId }),
    artifactId: row.artifactId,
  })
}

/** The stored artifact a publication binds, verified against the hash it recorded. */
function artifactOfPublication(
  reader: SqlReader,
  row: PublicationRow,
  meta: OperationMeta,
): Result<Artifact> {
  let artifact: Artifact | undefined
  try {
    artifact = findArtifact(reader, row.artifactId)
  } catch (error) {
    return refusal('ADAPTER_UNAVAILABLE', `artifact "${row.artifactId}" of publication "${row.publishId}" could not be read: ${messageOf(error)}`, {
      publishId: row.publishId,
      artifactId: row.artifactId,
      reason: 'artifact-unreadable',
    }, meta)
  }
  if (artifact === undefined) {
    return refusal('ADAPTER_UNAVAILABLE', `artifact "${row.artifactId}" of publication "${row.publishId}" is not stored`, {
      publishId: row.publishId,
      artifactId: row.artifactId,
      reason: 'artifact-missing',
    }, meta)
  }
  if (artifact.ref.hash !== row.contentHash) {
    return refusal('ADAPTER_UNAVAILABLE', `artifact "${row.artifactId}" no longer matches publication "${row.publishId}"`, {
      publishId: row.publishId,
      artifactId: row.artifactId,
      recordedHash: row.contentHash,
      storedHash: artifact.ref.hash,
      reason: 'artifact-hash-mismatch',
    }, meta)
  }
  return ok(artifact, meta)
}

/** The published-evidence answer of one stored row. */
function publishedOfRow(reader: SqlReader, row: PublicationRow, meta: OperationMeta): Result<PublishedEvidence> {
  const artifact = artifactOfPublication(reader, row, meta)
  if (!artifact.ok) return artifact
  return ok(Object.freeze({ artifact: artifact.value.ref, publication: publicationOfRow(row) }), meta)
}

/** The body hash a publish command carries: the SHA-256 of the exact stored bytes. */
function bodyHashOf(command: PublishEvidenceCommand): string {
  return sha256Hex(command.body)
}

/**
 * Parse and validate one publish command body: the carrier rule of the contract.
 *
 * The body is the UTF-8 JSON serialization of the kind's typed payload; those
 * exact bytes are the artifact. The publisher validates the payload's closed
 * shape and bounds with the contracts' pure checker, and then verifies that the
 * payload's identity fields are the command's and the server-established actor's:
 * an immutable document that named another task, operation, attempt or principal
 * would be evidence of something nobody asked it to publish, so it is refused
 * rather than stored.
 */
function payloadRefusal(
  command: PublishEvidenceCommand,
  actor: DecisionActor,
  meta: OperationMeta,
): Result<never> | undefined {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(command.body)
  } catch {
    return refusal('CONTRACT_MISMATCH', 'a publish body must be UTF-8 text', {
      kind: command.kind,
      reason: 'body-not-utf8',
    }, meta)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return refusal('CONTRACT_MISMATCH', `a ${command.kind} publish body must be a JSON document`, {
      kind: command.kind,
      reason: 'body-not-json',
    }, meta)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return refusal('CONTRACT_MISMATCH', `a ${command.kind} publish body must be a JSON object`, {
      kind: command.kind,
      reason: 'body-not-object',
    }, meta)
  }
  const problems = publishEvidencePayloadProblems(command.kind, parsed)
  if (problems.length > 0) {
    return refusal('CONTRACT_MISMATCH', `the ${command.kind} publish payload is not the closed shape of its kind`, {
      kind: command.kind,
      problems: problems.slice(0, 8),
      reason: 'payload-invalid',
    }, meta)
  }
  // Identity is compared field by field, never as serialized JSON: the order of
  // an object's properties is not part of the closed payload schema, so a
  // schema-valid `actor: {id, kind}` must not be refused for its key order
  // (C-review F3). The payload's actor was already shape-checked by the pure
  // validator above; only its values are compared here.
  const payload = parsed as Record<string, unknown>
  const mismatched: string[] = []
  if (payload['taskId'] !== command.taskId) mismatched.push('taskId')
  if (payload['operationId'] !== command.operationId) mismatched.push('operationId')
  if (payload['attemptId'] !== command.attemptId) mismatched.push('attemptId')
  const payloadActor = payload['actor'] as { readonly kind?: unknown; readonly id?: unknown } | undefined
  if (payloadActor === undefined || payloadActor.kind !== actor.kind || payloadActor.id !== actor.id) {
    mismatched.push('actor')
  }
  if (mismatched.length > 0) {
    return refusal('CONTRACT_MISMATCH', `the ${command.kind} publish payload names an identity the command did not establish`, {
      kind: command.kind,
      fields: mismatched,
      reason: 'payload-identity-mismatch',
    }, meta)
  }
  return undefined
}

/** Whether a stored row answers the same publish command (replay) or a different one. */
function samePublishRequest(
  row: PublicationRow,
  command: PublishEvidenceCommand,
  actor: DecisionActor,
  contentHash: string,
): boolean {
  return row.taskId === command.taskId
    && row.attemptId === command.attemptId
    && row.kind === command.kind
    && row.contentHash === contentHash
    && row.contentType === command.contentType
    && row.size === command.body.byteLength
    && row.actor.kind === actor.kind
    && row.actor.id === actor.id
}

/** Open the store or answer the deployment's refusal. */
function openStore(deps: PublicationRuntimeDeps, meta: OperationMeta): Result<MyWorkStore> {
  const store = deps.store()
  return store === undefined
    ? refusal('ADAPTER_UNAVAILABLE', 'the controller store is not open, so nothing can be published', {
        reason: 'store-unavailable',
      }, meta)
    : ok(store, meta)
}

/** Fail closed when the deployment states its lease and this controller is not the writer. */
function leaseRefusal(deps: PublicationRuntimeDeps, meta: OperationMeta): Result<never> | undefined {
  const epochOf = deps.currentEpoch
  if (epochOf === undefined) return undefined
  let epoch: ControllerEpoch | undefined
  try {
    epoch = epochOf()
  } catch (error) {
    return refusal('LEASE_LOST', `the controller lease could not be read: ${messageOf(error)}`, {
      reason: 'lease-lost',
    }, meta)
  }
  if (epoch === undefined) {
    return refusal('LEASE_LOST', 'no controller holds the lease, so nothing is published', {
      reason: 'lease-lost',
    }, meta)
  }
  return undefined
}

/** Read the task from the graph without throwing out of the runtime. */
async function readTask(
  deps: PublicationRuntimeDeps,
  taskId: TaskId,
  meta: OperationMeta,
): Promise<Result<Task>> {
  const graph = deps.graph()
  if (graph === undefined) {
    return refusal('ADAPTER_UNAVAILABLE', 'the task graph is not available, so nothing can be published', {
      reason: 'graph-unavailable',
    }, meta)
  }
  try {
    return ok(await graph.get(taskId), meta)
  } catch (error) {
    const domain = domainErrorShapeOf(error)
    if (domain !== undefined) return fail(domain, meta)
    return refusal('ADAPTER_UNAVAILABLE', `task "${taskId}" could not be read: ${messageOf(error)}`, {
      taskId,
      reason: 'task-unreadable',
    }, meta)
  }
}

/**
 * The attempt row a publication claims, as the ledger will attribute it.
 *
 * The publication record names the attempt whose result was published, so the
 * attempt is not decoration: a row that does not exist, belongs to another
 * task/workspace, or is still live would make the durable record lie about who
 * produced the deliverable (C-review F4).
 */
interface AttemptScope {
  readonly attemptId: string
  readonly taskId: string
  readonly workspaceId: string
  readonly state: string
}

/** Read the attempt a publish claims; `undefined` when no row carries the id. */
function attemptScopeOf(
  store: MyWorkStore,
  attemptId: AttemptId,
  meta: OperationMeta,
): Result<AttemptScope | undefined> {
  try {
    const row = store.read(reader => reader.get(
      'SELECT attempt_id, task_id, workspace_id, state FROM attempt WHERE attempt_id = ?',
      attemptId,
    ))
    if (row === undefined) return ok(undefined, meta)
    return ok(Object.freeze({
      attemptId: String(row['attempt_id']),
      taskId: String(row['task_id']),
      workspaceId: String(row['workspace_id']),
      state: String(row['state']),
    }), meta)
  } catch (error) {
    return refusal('ADAPTER_UNAVAILABLE', `attempt "${attemptId}" could not be read: ${messageOf(error)}`, {
      attemptId,
      reason: 'attempt-unreadable',
    }, meta)
  }
}

/**
 * The stored answer of a replayed evidence publish, or `undefined` for a new
 * operation.
 *
 * The replay lookup runs **before** the task-revision CAS (C-review F6): a retry
 * of an already-published operation answers the record it wrote even when the
 * task has moved past the revision the retry still carries. The CAS is the
 * witness of a *new* publication only.
 */
function replayEvidence(
  store: MyWorkStore,
  command: PublishEvidenceCommand,
  actor: DecisionActor,
  meta: OperationMeta,
): Result<PublishedEvidence | undefined> {
  try {
    return store.read(reader => {
      const row = rowOfOperation(reader, command.operationId)
      if (row === undefined) return ok(undefined, meta)
      if (!samePublishRequest(row, command, actor, bodyHashOf(command))) {
        return refusal('OPERATION_ID_REUSED', `operation "${command.operationId}" already published another request`, {
          operationId: command.operationId,
          publicationId: row.publishId,
          reason: 'operation-reused',
        }, meta)
      }
      return publishedOfRow(reader, row, meta)
    })
  } catch (error) {
    if (error instanceof MyWorkError) return fail(error, meta)
    return refusal('ADAPTER_UNAVAILABLE', `operation "${command.operationId}" could not be replayed: ${messageOf(error)}`, {
      operationId: command.operationId,
      reason: 'replay-unreadable',
    }, meta)
  }
}

/** The stored answer of a replayed deliverable publication, or `undefined` for a new operation. */
function replayDeliverable(
  store: MyWorkStore,
  request: DeliverablePublishRequest,
  kind: PublicationKind,
  meta: OperationMeta,
): Result<ArtifactPublication | undefined> {
  try {
    return store.read(reader => {
      const row = rowOfOperation(reader, request.operationId)
      if (row === undefined) return ok(undefined, meta)
      if (
        row.taskId !== request.taskId
        || row.attemptId !== request.attemptId
        || row.kind !== kind
        || row.workspaceId !== request.workspaceId
      ) {
        return refusal('TASK_CONFLICT', `operation "${request.operationId}" already published another deliverable`, {
          operationId: request.operationId,
          publicationId: row.publishId,
          reason: 'operation-reused',
        }, meta)
      }
      return ok(publicationOfRow(row), meta)
    })
  } catch (error) {
    if (error instanceof MyWorkError) return fail(error, meta)
    return refusal('ADAPTER_UNAVAILABLE', `operation "${request.operationId}" could not be replayed: ${messageOf(error)}`, {
      operationId: request.operationId,
      reason: 'replay-unreadable',
    }, meta)
  }
}

/** Run a transaction body, mapping its thrown domain and evidence failures. */
function inTransaction<T>(
  store: MyWorkStore,
  meta: OperationMeta,
  body: (tx: MyWorkTransaction) => Result<T>,
): Result<T> {
  try {
    return store.transaction(body)
  } catch (error) {
    if (error instanceof MyWorkError) return fail(error, meta)
    if (isEvidenceError(error)) {
      return refusal(evidenceRefusalCode(error.code), `the evidence store refused the publication: ${error.message}`, {
        evidenceCode: error.code,
        ...error.details,
      }, meta)
    }
    return refusal('ADAPTER_UNAVAILABLE', `the publication store could not be written: ${messageOf(error)}`, {
      reason: 'store-write-failed',
    }, meta)
  }
}

/** A command-shape refusal, or `undefined` when the command is well-shaped. */
function publishCommandRefusal(command: PublishEvidenceCommand, actor: DecisionActor, meta: OperationMeta): Result<never> | undefined {
  if (command === null || typeof command !== 'object') {
    return refusal('CONTRACT_MISMATCH', 'a publish command must be an object', { reason: 'bad-command' }, meta)
  }
  if (!isIdentifier(command.operationId, ARTIFACT_PUBLISH_ID_MAX_LENGTH)) {
    return refusal('CONTRACT_MISMATCH', 'a publish command needs an operation id of at most 256 characters', {
      field: 'operationId',
    }, meta)
  }
  if (!isIdentifier(command.taskId)) {
    return refusal('CONTRACT_MISMATCH', 'a publish command needs a task id of at most 128 characters', {
      field: 'taskId',
    }, meta)
  }
  if (command.attemptId !== undefined && !isIdentifier(command.attemptId)) {
    return refusal('CONTRACT_MISMATCH', 'a publish attempt id must be at most 128 characters when given', {
      field: 'attemptId',
    }, meta)
  }
  if (!isPublishEvidenceKind(command.kind)) {
    return refusal('CONTRACT_MISMATCH', 'the publish kind is not one of the four publishable evidence kinds', {
      field: 'kind',
      kind: command.kind,
      allowed: PUBLICATION_KINDS.filter(kind => kind !== 'worker-report'),
      reason: 'kind-not-allowed',
    }, meta)
  }
  if (typeof command.contentType !== 'string' || command.contentType.trim().length === 0) {
    return refusal('CONTRACT_MISMATCH', 'a publish command needs a media type', { field: 'contentType' }, meta)
  }
  if (!(command.body instanceof Uint8Array)) {
    return refusal('CONTRACT_MISMATCH', 'a publish command needs its bytes as a Uint8Array', { field: 'body' }, meta)
  }
  const bodySize: number = command.body.byteLength
  if (bodySize === 0) {
    return refusal('CONTRACT_MISMATCH', 'a publish command needs a non-empty body', {
      field: 'body',
      reason: 'empty-body',
    }, meta)
  }
  if (bodySize > PUBLISH_EVIDENCE_BODY_MAX_BYTES) {
    return refusal('CONTRACT_MISMATCH', `a publish body is bounded to ${String(PUBLISH_EVIDENCE_BODY_MAX_BYTES)} bytes`, {
      field: 'body',
      size: bodySize,
      maxBytes: PUBLISH_EVIDENCE_BODY_MAX_BYTES,
      reason: 'body-too-large',
    }, meta)
  }
  if (command.expectedTaskRevision !== undefined && !isPositiveInteger(command.expectedTaskRevision)) {
    return refusal('CONTRACT_MISMATCH', 'an expected task revision must be a positive integer when given', {
      field: 'expectedTaskRevision',
    }, meta)
  }
  if (!isDecisionActor(actor)) {
    return refusal('SECURITY_DENIED', 'a publish command needs the server-established owner who published it', {
      reason: 'actor-not-established',
    }, meta)
  }
  return undefined
}

/** A deliverable-request shape refusal, or `undefined` when the request is well-shaped. */
function deliverableRequestRefusal(
  request: DeliverablePublishRequest,
  meta: OperationMeta,
): Result<never> | undefined {
  if (request === null || typeof request !== 'object') {
    return refusal('CONTRACT_MISMATCH', 'a deliverable publish request must be an object', { reason: 'bad-request' }, meta)
  }
  if (!isIdentifier(request.operationId, ARTIFACT_PUBLISH_ID_MAX_LENGTH)) {
    return refusal('CONTRACT_MISMATCH', 'a deliverable publish needs an operation id of at most 256 characters', {
      field: 'operationId',
    }, meta)
  }
  if (!isIdentifier(request.taskId) || !isIdentifier(request.attemptId) || !isIdentifier(request.workspaceId)) {
    return refusal('CONTRACT_MISMATCH', 'a deliverable publish needs task, attempt and workspace identifiers of at most 128 characters', {
      reason: 'bad-identity',
    }, meta)
  }
  // The request kind is a `DeliverableKind`; `diff` is the code deliverable and
  // lands through Git, so it is never a publication and is refused here.
  if (!isDeliverableKind(request.kind) || !isPublicationKind(request.kind)) {
    return refusal('CONTRACT_MISMATCH', 'the deliverable kind is not a kind a publication may carry', {
      field: 'kind',
      kind: request.kind,
      allowed: PUBLICATION_KINDS,
      reason: 'kind-not-allowed',
    }, meta)
  }
  return undefined
}

/** Resolve and verify the source artifact of one deliverable, inside the transaction. */
function sourceArtifactOf(
  tx: MyWorkTransaction,
  request: DeliverablePublishRequest,
  meta: OperationMeta,
): Result<Artifact> {
  const row = tx.get(
    `SELECT artifact_id, hash FROM artifacts
      WHERE kind = ? AND task_id = ? AND (attempt_id = ? OR attempt_id IS NULL)
      ORDER BY (attempt_id = ?) DESC, created_at DESC, artifact_id DESC
      LIMIT 1`,
    request.kind,
    request.taskId,
    request.attemptId,
    request.attemptId,
  )
  if (row === undefined) {
    return refusal('CONTRACT_MISMATCH', `no ${request.kind} artifact is stored for task "${request.taskId}" and attempt "${request.attemptId}"`, {
      kind: request.kind,
      taskId: request.taskId,
      attemptId: request.attemptId,
      reason: 'source-artifact-missing',
    }, meta)
  }
  let artifact: Artifact | undefined
  try {
    artifact = findArtifact(tx, String(row['artifact_id']))
  } catch (error) {
    return refusal('ADAPTER_UNAVAILABLE', `source artifact "${String(row['artifact_id'])}" could not be read: ${messageOf(error)}`, {
      artifactId: String(row['artifact_id']),
      reason: 'source-artifact-unreadable',
    }, meta)
  }
  if (artifact === undefined) {
    return refusal('ADAPTER_UNAVAILABLE', `source artifact "${String(row['artifact_id'])}" is not stored`, {
      artifactId: String(row['artifact_id']),
      reason: 'source-artifact-missing',
    }, meta)
  }
  const metadata = artifact.metadata
  if (metadata.kind !== request.kind || metadata.taskId !== request.taskId) {
    return refusal('CONTRACT_MISMATCH', `source artifact "${artifact.ref.artifactId}" is not the ${request.kind} deliverable of task "${request.taskId}"`, {
      artifactId: artifact.ref.artifactId,
      reason: 'source-artifact-foreign',
    }, meta)
  }
  if (metadata.attemptId !== undefined && metadata.attemptId !== request.attemptId) {
    return refusal('CONTRACT_MISMATCH', `source artifact "${artifact.ref.artifactId}" belongs to another attempt`, {
      artifactId: artifact.ref.artifactId,
      reason: 'source-artifact-foreign',
    }, meta)
  }
  if (metadata.workspaceId !== request.workspaceId) {
    return refusal('SECURITY_DENIED', `source artifact "${artifact.ref.artifactId}" belongs to another workspace`, {
      artifactId: artifact.ref.artifactId,
      reason: 'foreign-workspace',
    }, meta)
  }
  return ok(artifact, meta)
}

/**
 * Create the application command that publishes operator-attested evidence.
 * @param deps - the store, graph, clock and optional lease fence.
 * @returns the publisher the composition root exposes as `publishEvidence`.
 * @throws {TypeError} when a dependency is missing or not the shape it declares.
 */
export function createEvidencePublisher(deps: EvidencePublisherDeps): EvidencePublisher {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: an evidence publisher needs a store resolver')
  }
  if (typeof deps.graph !== 'function') {
    throw new TypeError('dsh-mywork: an evidence publisher needs a task-graph resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an evidence publisher needs a clock with now()')
  }
  if (deps.currentEpoch !== undefined && typeof deps.currentEpoch !== 'function') {
    throw new TypeError('dsh-mywork: an evidence publisher currentEpoch must be a function when given')
  }

  return Object.freeze({
    async publishEvidence(
      command: PublishEvidenceCommand,
      actor: DecisionActor,
      meta: OperationMeta,
    ): Promise<Result<PublishedEvidence>> {
      const shape = publishCommandRefusal(command, actor, meta)
      if (shape !== undefined) return shape
      const opened = openStore(deps, meta)
      if (!opened.ok) return opened
      const lease = leaseRefusal(deps, meta)
      if (lease !== undefined) return lease

      // Replay first: a retried operation answers the record it already wrote,
      // even when the task revision moved past the retry's observation (F6).
      const replayed = replayEvidence(opened.value, command, actor, meta)
      if (!replayed.ok) return replayed
      if (replayed.value !== undefined) return ok(replayed.value, meta)

      const task = await readTask(deps, command.taskId, meta)
      if (!task.ok) return task

      // The command's own observation is the CAS witness; a caller that names
      // none publishes at whatever revision the task is at and the row records it.
      const expected = command.expectedTaskRevision ?? meta.expectedRevision
      if (expected !== undefined && task.value.revision !== expected) {
        return refusal('STALE_REVISION', `task "${command.taskId}" is at revision ${task.value.revision}, not the observed ${expected}`, {
          taskId: command.taskId,
          expected,
          actual: task.value.revision,
          reason: 'task-revision-moved',
        }, meta)
      }
      const at = deps.clock.now()
      const contentHash = bodyHashOf(command)

      return inTransaction(opened.value, meta, tx => {
        // A racing writer may have published the same operation between the
        // replay read above and this write; its record is this caller's answer.
        const raced = rowOfOperation(tx, command.operationId)
        if (raced !== undefined) {
          if (!samePublishRequest(raced, command, actor, contentHash)) {
            return refusal('OPERATION_ID_REUSED', `operation "${command.operationId}" already published another request`, {
              operationId: command.operationId,
              publicationId: raced.publishId,
              reason: 'operation-reused',
            }, meta)
          }
          return publishedOfRow(tx, raced, meta)
        }

        // The carrier check runs before the same-content shortcut (F5): a body
        // that names another operation/attempt/actor must never be laundered
        // through an already-published row. Only byte-identical documents can
        // reach the shortcut, and those already carry this command's identity.
        const payload = payloadRefusal(command, actor, meta)
        if (payload !== undefined) return payload

        // The same bytes already published for this task and kind are one fact:
        // the first record stands and this operation answers it. That is the
        // `UNIQUE (task_id, kind, content_hash)` rule the ledger states, checked
        // before the write so the answer is a record, not a constraint error.
        const sameContent = rowOfContent(tx, command.taskId, command.kind, contentHash)
        if (sameContent !== undefined) return publishedOfRow(tx, sameContent, meta)

        const artifactId = publishArtifactId(command.operationId, command.kind)
        let stored: ArtifactPutResult
        try {
          stored = putArtifact(tx, {
            artifactId,
            kind: command.kind,
            workspaceId: task.value.workspaceId,
            correlationId: meta.correlationId,
            contentType: command.contentType,
            bytes: command.body,
            taskId: command.taskId,
            ...(command.attemptId === undefined ? {} : { attemptId: command.attemptId }),
          }, at)
        } catch (error) {
          if (isEvidenceError(error)) {
            return refusal(evidenceRefusalCode(error.code), `the evidence store refused artifact "${artifactId}": ${error.message}`, {
              artifactId,
              evidenceCode: error.code,
            }, meta)
          }
          throw error
        }

        const row: PublicationRow = Object.freeze({
          publishId: artifactPublishId(command.operationId),
          operationId: command.operationId,
          workspaceId: task.value.workspaceId,
          taskId: command.taskId,
          ...(command.attemptId === undefined ? {} : { attemptId: command.attemptId }),
          kind: command.kind,
          artifactId: stored.ref.artifactId,
          contentHash,
          version: nextVersion(tx, command.taskId, command.kind),
          taskRevision: task.value.revision,
          actor: Object.freeze({ kind: actor.kind, id: actor.id }),
          contentType: command.contentType,
          size: command.body.byteLength,
          publishedAt: at,
        })
        insertPublication(tx, row)
        auditPublication(tx, row, meta)
        return publishedOfRow(tx, row, meta)
      })
    },
  })
}

/**
 * Create the publication port of the non-Git integrator.
 * @param deps - the store, graph, clock, optional lease fence and publisher identity.
 * @returns the `ArtifactPublishPort` the integrator publishes and replays through.
 * @throws {TypeError} when a dependency is missing or not the shape it declares.
 */
export function createArtifactPublication(deps: ArtifactPublicationDeps): ArtifactPublishPort {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: an artifact publication needs a store resolver')
  }
  if (typeof deps.graph !== 'function') {
    throw new TypeError('dsh-mywork: an artifact publication needs a task-graph resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an artifact publication needs a clock with now()')
  }
  if (deps.currentEpoch !== undefined && typeof deps.currentEpoch !== 'function') {
    throw new TypeError('dsh-mywork: an artifact publication currentEpoch must be a function when given')
  }
  if (!isDecisionActor(deps.publisher)) {
    throw new TypeError('dsh-mywork: an artifact publication needs the server-established owner as its publisher')
  }
  const publisher = deps.publisher

  return Object.freeze({
    async publishDeliverable(
      request: DeliverablePublishRequest,
      meta: OperationMeta,
    ): Promise<Result<ArtifactPublication>> {
      const shape = deliverableRequestRefusal(request, meta)
      if (shape !== undefined) return shape
      // The shape refusal above admits only publication kinds; narrow the value
      // for the ledger writes below (a `diff` is refused there).
      if (!isPublicationKind(request.kind)) {
        return refusal('CONTRACT_MISMATCH', 'the deliverable kind is not a kind a publication may carry', {
          field: 'kind',
          reason: 'kind-not-allowed',
        }, meta)
      }
      const kind: PublicationKind = request.kind
      const opened = openStore(deps, meta)
      if (!opened.ok) return opened
      const lease = leaseRefusal(deps, meta)
      if (lease !== undefined) return lease

      // Replay first: a retried integration operation answers the publication it
      // already recorded, even when the task revision moved past the retry's
      // observation (F6). The CAS below is the witness of a new publication only.
      const replayed = replayDeliverable(opened.value, request, kind, meta)
      if (!replayed.ok) return replayed
      if (replayed.value !== undefined) return ok(replayed.value, meta)

      const task = await readTask(deps, request.taskId, meta)
      if (!task.ok) return task
      if (task.value.workspaceId !== request.workspaceId) {
        return refusal('SECURITY_DENIED', `task "${request.taskId}" is not in workspace "${request.workspaceId}"`, {
          taskId: request.taskId,
          reason: 'foreign-workspace',
        }, meta)
      }
      // The publication attributes the result to an attempt: the claimed attempt
      // must exist, belong to this task/workspace, and be settled (F4). A live
      // attempt's result is not a deliverable yet, and a foreign/missing attempt
      // would make the durable record lie.
      const attempt = attemptScopeOf(opened.value, request.attemptId, meta)
      if (!attempt.ok) return attempt
      if (attempt.value === undefined) {
        return refusal('CONTRACT_MISMATCH', `attempt "${request.attemptId}" is not recorded`, {
          taskId: request.taskId,
          attemptId: request.attemptId,
          reason: 'attempt-not-found',
        }, meta)
      }
      if (attempt.value.taskId !== request.taskId) {
        return refusal('SECURITY_DENIED', `attempt "${request.attemptId}" belongs to task "${attempt.value.taskId}", not "${request.taskId}"`, {
          attemptId: request.attemptId,
          reason: 'foreign-attempt',
        }, meta)
      }
      if (attempt.value.workspaceId !== request.workspaceId) {
        return refusal('SECURITY_DENIED', `attempt "${request.attemptId}" belongs to workspace "${attempt.value.workspaceId}", not "${request.workspaceId}"`, {
          attemptId: request.attemptId,
          reason: 'foreign-workspace',
        }, meta)
      }
      if (!(ATTEMPT_TERMINAL_STATES as readonly string[]).includes(attempt.value.state)) {
        return refusal('TASK_CONFLICT', `attempt "${request.attemptId}" is "${attempt.value.state}", not settled; only a settled attempt's result is published`, {
          taskId: request.taskId,
          attemptId: request.attemptId,
          state: attempt.value.state,
          reason: 'attempt-not-settled',
        }, meta)
      }
      const expected: Revision | undefined = meta.expectedRevision
      if (expected !== undefined && task.value.revision !== expected) {
        return refusal('STALE_REVISION', `task "${request.taskId}" is at revision ${task.value.revision}, not the observed ${expected}`, {
          taskId: request.taskId,
          expected,
          actual: task.value.revision,
          reason: 'task-revision-moved',
        }, meta)
      }
      const at = deps.clock.now()

      return inTransaction(opened.value, meta, tx => {
        // A racing writer may have published the same operation between the
        // replay read above and this write; its record is this caller's answer.
        const raced = rowOfOperation(tx, request.operationId)
        if (raced !== undefined) {
          if (
            raced.taskId !== request.taskId
            || raced.attemptId !== request.attemptId
            || raced.kind !== kind
            || raced.workspaceId !== request.workspaceId
          ) {
            return refusal('TASK_CONFLICT', `operation "${request.operationId}" already published another deliverable`, {
              operationId: request.operationId,
              publicationId: raced.publishId,
              reason: 'operation-reused',
            }, meta)
          }
          return ok(publicationOfRow(raced), meta)
        }

        const source = sourceArtifactOf(tx, request, meta)
        if (!source.ok) return source

        // Bytes already published for this task and kind are one fact: the first
        // record stands. This is also the normal path for a `document`/`manual`
        // deliverable the operator published through the evidence command before
        // integrating — the integration must not mint a second version of the
        // same immutable artifact. The integration operation therefore has no
        // ledger row of its own: its replay/finalize path MUST use this returned
        // publication (idempotent call), not `publicationOf(integrationOperationId)`
        // (C-review F1).
        const sameContent = rowOfContent(tx, request.taskId, kind, source.value.ref.hash)
        if (sameContent !== undefined) return ok(publicationOfRow(sameContent), meta)

        const row: PublicationRow = Object.freeze({
          publishId: artifactPublishId(request.operationId),
          operationId: request.operationId,
          workspaceId: request.workspaceId,
          taskId: request.taskId,
          attemptId: request.attemptId,
          kind,
          artifactId: source.value.ref.artifactId,
          contentHash: source.value.ref.hash,
          version: nextVersion(tx, request.taskId, kind),
          taskRevision: task.value.revision,
          actor: publisher,
          contentType: source.value.metadata.contentType,
          size: source.value.metadata.size,
          publishedAt: at,
        })
        insertPublication(tx, row)
        auditPublication(tx, row, meta)
        return ok(publicationOfRow(row), meta)
      })
    },

    // Read-only replay read: it answers the publication **whose operation id is
    // this one**. An integration operation that re-published bytes an operator
    // already published has no row of its own (the first publication stands), so
    // this read answers `undefined` for it — replay/finalize must use the
    // publication returned by `publishDeliverable` in that case (C-review F1).
    async publicationOf(
      operationId: OperationId,
      meta: OperationMeta,
    ): Promise<Result<ArtifactPublication | undefined>> {
      if (!isIdentifier(operationId, ARTIFACT_PUBLISH_ID_MAX_LENGTH)) {
        return refusal('CONTRACT_MISMATCH', 'a publication read needs an operation id of at most 256 characters', {
          field: 'operationId',
        }, meta)
      }
      const opened = openStore(deps, meta)
      if (!opened.ok) return opened
      try {
        const row = opened.value.read(reader => {
          const stored = reader.get(
            `SELECT ${PUBLICATION_COLUMNS} FROM ${ARTIFACT_PUBLISH_TABLE} WHERE operation_id = ?`,
            operationId,
          )
          return stored === undefined ? undefined : publicationOfRow(publicationRowOf(stored))
        })
        return ok(row, meta)
      } catch (error) {
        if (error instanceof MyWorkError) return fail(error, meta)
        return refusal('ADAPTER_UNAVAILABLE', `publication "${operationId}" could not be read: ${messageOf(error)}`, {
          operationId,
          reason: 'publication-unreadable',
        }, meta)
      }
    },
  })
}

/**
 * Batch-read published evidence summaries per task from `artifact_publish` (T10).
 * One SQL query (`task_id IN (...)`); safely returns empty if the store is closed
 * or the publication table has not yet been initialized.
 * @param store - the open controller store.
 * @param taskIds - bounded task identifiers to read.
 */
export function readPublishedEvidenceForTasks(
  store: MyWorkStore | undefined,
  taskIds: readonly TaskId[],
): ReadonlyMap<TaskId, readonly EvidenceSummary[]> {
  if (store === undefined || taskIds.length === 0) return new Map()
  return store.read(reader => {
    const hasTable = reader.get(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      ARTIFACT_PUBLISH_TABLE,
    )
    if (hasTable === undefined) return new Map()
    const placeholders = taskIds.map(() => '?').join(', ')
    const rows = reader.all(
      `SELECT task_id, artifact_id, kind, published_at
       FROM ${ARTIFACT_PUBLISH_TABLE}
       WHERE task_id IN (${placeholders})
       ORDER BY published_at DESC, artifact_id DESC`,
      ...taskIds,
    )
    const grouped = new Map<TaskId, EvidenceSummary[]>()
    for (const row of rows) {
      const taskId = String(row['task_id'])
      const kindLabel = String(row['kind'])
      const list = grouped.get(taskId) ?? []
      list.push(Object.freeze({
        artifactId: String(row['artifact_id']),
        kind: evidenceDisplayKindOf(kindLabel),
        label: kindLabel,
        at: Number(row['published_at']),
        available: true,
      }))
      grouped.set(taskId, list)
    }
    const frozen = new Map<TaskId, readonly EvidenceSummary[]>()
    for (const [taskId, items] of grouped) frozen.set(taskId, Object.freeze(items))
    return frozen
  })
}
