/**
 * Publish/receipt vocabulary for non-Git work (T09 full; ADR028; plan 28 §A2).
 *
 * Five of the six ADR028 work types cannot be finished by merging a patch: their
 * approved result is an immutable, versioned publication — a design document, a
 * manual receipt, a command receipt, or cited sources — and completion reads the
 * publication instead of a Git head. This module fixes the words that path uses,
 * so the application command that publishes, the evidence store that keeps the
 * bytes, the integrator that records the publication, and the finish criteria
 * that require it all agree on one closed shape.
 *
 * **The payload carrier rule.** One rule, stated once and enforced in one place:
 * {@link PublishEvidenceCommand.body} is the **UTF-8 JSON serialization of the
 * kind's typed payload** ({@link PublishEvidencePayload}), and those exact bytes
 * are the published document — the artifact the evidence store keeps. The
 * publisher parses the body as JSON, validates it with
 * {@link publishEvidencePayloadProblems}, hashes **the exact bytes it stores**
 * and records that hash as the output identity
 * ({@link PublishedEvidence.artifact} / {@link ArtifactPublication.hash}).
 * `contentHash` is therefore deliberately **not** an input field: it is the
 * artifact's identity, produced by hashing the stored bytes, and a payload that
 * carried its own hash would be self-referential. {@link serializePublishEvidenceBody}
 * is the canonical encoder a producer (or a test) uses, so the rule is executable
 * rather than paraphrase.
 *
 * Three properties follow from that rule and are load-bearing:
 *
 * - **The kind vocabulary is closed at four.** {@link PUBLISH_EVIDENCE_KINDS} is
 *   exactly the four additive `ArtifactKind`s T09 added; a diff, a test report
 *   or a worker report is evidence, not a publishable receipt. A fifth receipt
 *   kind is a contract change with its own payload schema, not a value a caller
 *   invents. A **publication record** may additionally carry `worker-report`
 *   (a research/analysis deliverable) — see {@link PUBLICATION_KINDS}.
 * - **A payload's shape is closed and content-bearing.** Every kind names its
 *   fields in a frozen list, and the content fields are where the deliverable
 *   travels (a document's title and body, a receipt's checklist or command and
 *   observed result, a citation's URL and content). An unknown field is refused
 *   rather than stored, and the bounds are enforced as data.
 * - **A publication is an act, not a file.** {@link ArtifactPublication} records
 *   the publish — operation, artifact id plus hash, version per `(task, kind)`,
 *   the graph revision it was decided against, and the server-established
 *   publisher — so a retried command is recognised from the record and the same
 *   bytes are never published as a second version.
 *
 * The two ports below cross the package boundary exactly as `FinishCriteriaPort`
 * does: `packages/execution` owns no evidence store and no decision store, so
 * the deployment that owns them supplies the answers. They are declarations —
 * this package carries no I/O and no implementation.
 * @module
 */

import type { ArtifactRef } from './artifact.ts'
import { DECISION_ACTOR_KINDS, type DecisionActor } from './human-decision.ts'
import type {
  ArtifactId,
  AttemptId,
  EpochMs,
  OperationId,
  Revision,
  TaskId,
  WorkspaceId,
} from './ids.ts'
import type { OperationMeta, Result } from './operation.ts'

// ---------------------------------------------------------------------------
// The closed publish kind vocabularies
// ---------------------------------------------------------------------------

/**
 * The evidence kinds a publish command may carry (ADR028's non-Git receipts).
 *
 * Closed at the four kinds T09 added to `ArtifactKind`: design documents,
 * manual-operation receipts, command receipts, and web citations.
 */
export type PublishEvidenceKind =
  /** The design document of `document` work. */
  | 'design-doc'
  /** The operator-attested receipt of a `manual` operation. */
  | 'manual-receipt'
  /** The receipt of a command run for `non-git-ops` work. */
  | 'command-receipt'
  /** A web source cited by `research`/`analysis` work. */
  | 'web-citation'

/** Every publishable evidence kind, in the order T09 added them. */
export const PUBLISH_EVIDENCE_KINDS: readonly PublishEvidenceKind[] = Object.freeze([
  'design-doc',
  'manual-receipt',
  'command-receipt',
  'web-citation',
])

/**
 * Whether a value is one of the four publishable evidence kinds.
 * @param value - the value to test.
 */
export function isPublishEvidenceKind(value: unknown): value is PublishEvidenceKind {
  return typeof value === 'string' && (PUBLISH_EVIDENCE_KINDS as readonly string[]).includes(value)
}

/**
 * The artifact kind a non-Git integration publishes as its deliverable.
 *
 * Closed at exactly the non-`undefined` outputs of `deliverableKindFor` in
 * `@dsh-mywork/core`: `code` names a `diff` (its integration is `git-merge`, not
 * a publication, so no publication row carries a diff), `research`/`analysis`
 * publish their `worker-report`, `document` its `design-doc`, and `manual` its
 * `manual-receipt`. `non-git-ops` maps to no deliverable kind and is not
 * representable here — its integration strategy is `none`.
 */
export type DeliverableKind =
  /** `code`'s deliverable (review evidence; never published through a port). */
  | 'diff'
  /** `research`/`analysis`: the report the worker already wrote. */
  | 'worker-report'
  /** `document`: the design document. */
  | 'design-doc'
  /** `manual`: the operator receipt. */
  | 'manual-receipt'

/** Every deliverable kind, in the order `deliverableKindFor` names them. */
export const DELIVERABLE_KINDS: readonly DeliverableKind[] = Object.freeze([
  'diff',
  'worker-report',
  'design-doc',
  'manual-receipt',
])

/**
 * Whether a value is a kind a deliverable publish request may name.
 * @param value - the value to test.
 */
export function isDeliverableKind(value: unknown): value is DeliverableKind {
  return typeof value === 'string' && (DELIVERABLE_KINDS as readonly string[]).includes(value)
}

/**
 * The artifact kinds one recorded publication may carry.
 *
 * The four operator-publishable evidence kinds (a manual receipt is itself a
 * publication) plus `worker-report`, the deliverable a research/analysis
 * integration publishes. This is the closed set the publication ledger's kind
 * CHECK mirrors; `diff` is absent because the code path lands through Git rather
 * than publishing.
 */
export type PublicationKind = PublishEvidenceKind | 'worker-report'

/** Every publication kind, in the order the ledger's frozen CHECK lists them. */
export const PUBLICATION_KINDS: readonly PublicationKind[] = Object.freeze([
  'design-doc',
  'manual-receipt',
  'command-receipt',
  'web-citation',
  'worker-report',
])

/**
 * Whether a value is a kind a recorded publication may carry.
 * @param value - the value to test.
 */
export function isPublicationKind(value: unknown): value is PublicationKind {
  return typeof value === 'string' && (PUBLICATION_KINDS as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// One typed payload schema per kind
// ---------------------------------------------------------------------------

/** Schema identifier carried by every `design-doc` publish payload. */
export const DESIGN_DOC_SCHEMA = 'mywork.publish.design-doc/v1'

/** Schema identifier carried by every `manual-receipt` publish payload. */
export const MANUAL_RECEIPT_SCHEMA = 'mywork.publish.manual-receipt/v1'

/** Schema identifier carried by every `command-receipt` publish payload. */
export const COMMAND_RECEIPT_SCHEMA = 'mywork.publish.command-receipt/v1'

/** Schema identifier carried by every `web-citation` publish payload. */
export const WEB_CITATION_SCHEMA = 'mywork.publish.web-citation/v1'

/** Any of the four schema identifiers. */
export type PublishEvidenceSchema =
  | typeof DESIGN_DOC_SCHEMA
  | typeof MANUAL_RECEIPT_SCHEMA
  | typeof COMMAND_RECEIPT_SCHEMA
  | typeof WEB_CITATION_SCHEMA

/** Schema each kind's payload carries, so a reader checks one record without a switch. */
export const PUBLISH_EVIDENCE_SCHEMAS: Readonly<Record<PublishEvidenceKind, PublishEvidenceSchema>> = Object.freeze({
  'design-doc': DESIGN_DOC_SCHEMA,
  'manual-receipt': MANUAL_RECEIPT_SCHEMA,
  'command-receipt': COMMAND_RECEIPT_SCHEMA,
  'web-citation': WEB_CITATION_SCHEMA,
})

/**
 * The envelope fields every publish payload carries, in fingerprint order.
 *
 * `attemptId` is the one optional envelope field: a receipt may be task-level
 * when the evidence was produced outside a live attempt, and the field's
 * presence says which one it is. Everything else is required for every kind.
 */
export const PUBLISH_EVIDENCE_TRACE_FIELDS: readonly string[] = Object.freeze([
  'schema',
  'taskId',
  'attemptId',
  'operationId',
  'actor',
  'at',
])

/**
 * The `design-doc` publish payload: a document deliverable.
 *
 * The document content travels **inside the payload** (`title` plus the document
 * `body`); the serialized payload's bytes are the stored artifact.
 */
export interface DesignDocPayload {
  /** Always {@link DESIGN_DOC_SCHEMA}. */
  readonly schema: typeof DESIGN_DOC_SCHEMA
  /** Task the document belongs to. */
  readonly taskId: TaskId
  /** Attempt that produced it, when one did. */
  readonly attemptId?: AttemptId
  /** Operation identity of the publish that wrote it. */
  readonly operationId: OperationId
  /** Who published, as the server established it — never as the body claims. */
  readonly actor: DecisionActor
  /** Title of the document. */
  readonly title: string
  /** The document's own content (the deliverable). */
  readonly body: string
  /** Clock reading the payload was written at. */
  readonly at: EpochMs
}

/** Fields of {@link DesignDocPayload}; the shape is closed. */
export const DESIGN_DOC_FIELDS: readonly string[] = Object.freeze([
  'schema',
  'taskId',
  'attemptId',
  'operationId',
  'actor',
  'title',
  'body',
  'at',
])

/**
 * The `manual-receipt` publish payload (ADR028's `manual` work).
 *
 * `checklist` is the operator-attested checklist — the closed `VerificationName`
 * `operator-attested-checklist` says a person attested it, and these are the
 * attested items. `note` is the optional human note that belongs with them.
 */
export interface ManualReceiptPayload {
  /** Always {@link MANUAL_RECEIPT_SCHEMA}. */
  readonly schema: typeof MANUAL_RECEIPT_SCHEMA
  /** Task the receipt belongs to. */
  readonly taskId: TaskId
  /** Attempt that produced it, when one did. */
  readonly attemptId?: AttemptId
  /** Operation identity of the publish that wrote it. */
  readonly operationId: OperationId
  /** Who attested, as the server established it. */
  readonly actor: DecisionActor
  /** The attested checklist items, in the order they were attested. */
  readonly checklist: readonly string[]
  /** Optional note the operator attaches to the receipt. */
  readonly note?: string
  /** Clock reading the payload was written at. */
  readonly at: EpochMs
}

/** Fields of {@link ManualReceiptPayload}; the shape is closed. */
export const MANUAL_RECEIPT_FIELDS: readonly string[] = Object.freeze([
  'schema',
  'taskId',
  'attemptId',
  'operationId',
  'actor',
  'checklist',
  'note',
  'at',
])

/**
 * The `command-receipt` publish payload (ADR028's `non-git-ops` work).
 *
 * `command` is the attested command text and `result` the observed result it
 * answered. Nothing here executes the command — the deployment never gains a
 * general shell from a receipt (plan 24 §T09).
 */
export interface CommandReceiptPayload {
  /** Always {@link COMMAND_RECEIPT_SCHEMA}. */
  readonly schema: typeof COMMAND_RECEIPT_SCHEMA
  /** Task the receipt belongs to. */
  readonly taskId: TaskId
  /** Attempt that produced it, when one did. */
  readonly attemptId?: AttemptId
  /** Operation identity of the publish that wrote it. */
  readonly operationId: OperationId
  /** Who attested the command, as the server established it. */
  readonly actor: DecisionActor
  /** The command text the receipt answers for, as it was run. */
  readonly command: string
  /** The observed result of that command, verbatim (empty when it printed nothing). */
  readonly result: string
  /** Clock reading the payload was written at. */
  readonly at: EpochMs
}

/** Fields of {@link CommandReceiptPayload}; the shape is closed. */
export const COMMAND_RECEIPT_FIELDS: readonly string[] = Object.freeze([
  'schema',
  'taskId',
  'attemptId',
  'operationId',
  'actor',
  'command',
  'result',
  'at',
])

/**
 * The `web-citation` publish payload (`research`/`analysis` provenance).
 *
 * `url` names the source and `content` the quoted or fetched material the claim
 * rests on. A citation is a reference plus the evidence it points at, never an
 * executable or a shell.
 */
export interface WebCitationPayload {
  /** Always {@link WEB_CITATION_SCHEMA}. */
  readonly schema: typeof WEB_CITATION_SCHEMA
  /** Task the citation belongs to. */
  readonly taskId: TaskId
  /** Attempt that produced it, when one did. */
  readonly attemptId?: AttemptId
  /** Operation identity of the publish that wrote it. */
  readonly operationId: OperationId
  /** Who published, as the server established it. */
  readonly actor: DecisionActor
  /** The cited source URL. */
  readonly url: string
  /** The quoted or fetched content of that source. */
  readonly content: string
  /** Clock reading the payload was written at. */
  readonly at: EpochMs
}

/** Fields of {@link WebCitationPayload}; the shape is closed. */
export const WEB_CITATION_FIELDS: readonly string[] = Object.freeze([
  'schema',
  'taskId',
  'attemptId',
  'operationId',
  'actor',
  'url',
  'content',
  'at',
])

/** Any of the four typed publish payloads. */
export type PublishEvidencePayload =
  | DesignDocPayload
  | ManualReceiptPayload
  | CommandReceiptPayload
  | WebCitationPayload

/** Closed field list of each kind's payload, keyed by kind. */
export const PUBLISH_EVIDENCE_PAYLOAD_FIELDS: Readonly<Record<PublishEvidenceKind, readonly string[]>> = Object.freeze({
  'design-doc': DESIGN_DOC_FIELDS,
  'manual-receipt': MANUAL_RECEIPT_FIELDS,
  'command-receipt': COMMAND_RECEIPT_FIELDS,
  'web-citation': WEB_CITATION_FIELDS,
})

// ---------------------------------------------------------------------------
// The carrier: serialized payload bytes, output identity, and bounds
// ---------------------------------------------------------------------------

/** Length of the lowercase hex SHA-256 an artifact or publication hash carries. */
export const PUBLISH_CONTENT_HASH_LENGTH = 64

/**
 * Shape of the lowercase hex SHA-256 an artifact or publication hash carries.
 *
 * This is an **output** identity: the publisher computes it over the exact bytes
 * it stores. It is not a payload input field.
 */
export const PUBLISH_CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/

/**
 * Whether a value is a lowercase hex SHA-256, as an artifact/publication hash
 * carries it.
 * @param value - the value to test.
 */
export function isPublishContentHash(value: unknown): value is string {
  return typeof value === 'string' && PUBLISH_CONTENT_HASH_PATTERN.test(value)
}

/**
 * Largest publish body a command carries, in bytes.
 *
 * The layering is deliberate and documented here rather than inferred:
 *
 * - **The application command** (`publishEvidence`) accepts a body of at most
 *   this size; the publisher refuses anything larger before parsing, hashing or
 *   storing (slice C).
 * - **The board evidence-body read** serves one stored artifact of at most the
 *   same 256 KiB (`BOARD_EVIDENCE_MAX_BYTES` in the controller, T10), so every
 *   published document is readable on the card it is evidence for. A command
 *   bound above the reader bound would let a producer publish evidence the board
 *   can never show.
 * - **The HTTP publish route** (`POST /api/mywork/v1/evidence/publish`, T17)
 *   accepts an envelope sized for worst-case JSON escaping of this payload; the
 *   API envelope's 64 KiB (`API_BODY_MAX_BYTES`) applies only to the other routes.
 *
 * The per-field bounds below are **UTF-16 code-unit** caps; the byte bound is the
 * composition envelope over them. The worst case of a schema-valid payload is
 * bounded by its character caps (the 32 000-character document body is the
 * largest field, three UTF-8 bytes per CJK code unit, up to six bytes per
 * JSON-escaped control unit) and fits this bound with headroom — pinned by the
 * suite's composition test. The publisher enforces this number; it is exported so
 * the command, its tests and the publisher share one value.
 */
export const PUBLISH_EVIDENCE_BODY_MAX_BYTES = 256 * 1024

/**
 * Whether a value is a publishable body within {@link PUBLISH_EVIDENCE_BODY_MAX_BYTES}.
 *
 * A body is the UTF-8 JSON serialization of the kind's payload, so it is never
 * empty; the publisher refuses an empty body rather than storing a zero-byte
 * "document".
 * @param body - the value to test.
 */
export function isWithinPublishBodyBound(body: unknown): body is Uint8Array {
  return body instanceof Uint8Array && body.byteLength > 0 && body.byteLength <= PUBLISH_EVIDENCE_BODY_MAX_BYTES
}

/** Longest task/attempt/operation identifier a payload carries. */
export const PUBLISH_ID_MAX_LENGTH = 256

/** Longest actor identity a payload carries. */
export const PUBLISH_ACTOR_ID_MAX_LENGTH = 256

/** Most checklist items one manual receipt may attest. */
export const PUBLISH_MAX_CHECKLIST_ITEMS = 32

/** Longest one checklist item may be. */
export const PUBLISH_MAX_LIST_ITEM_LENGTH = 1_000

/** Longest command text one command receipt may carry. */
export const PUBLISH_MAX_COMMAND_LENGTH = 2_000

/** Longest observed result one command receipt may carry. */
export const PUBLISH_MAX_RESULT_LENGTH = 16_000

/** Longest title one design document may carry. */
export const PUBLISH_MAX_DOCUMENT_TITLE_LENGTH = 200

/** Longest design-document body one payload may carry, in characters. */
export const PUBLISH_MAX_DOCUMENT_LENGTH = 32_000

/** Longest optional note one manual receipt may carry. */
export const PUBLISH_MAX_NOTE_LENGTH = 2_000

/** Longest citation URL one web citation may carry. */
export const PUBLISH_MAX_URL_LENGTH = 2_000

/** Longest quoted/fetched content one web citation may carry, in characters. */
export const PUBLISH_MAX_CITATION_CONTENT_LENGTH = 16_000

/** Shape of a cited web source: an absolute http(s) URL without whitespace. */
export const PUBLISH_CITATION_URL_PATTERN = /^https?:\/\/\S+$/

/**
 * Whether a value is a cited web source URL.
 * @param value - the value to test.
 */
export function isPublishCitationUrl(value: unknown): value is string {
  return typeof value === 'string' && PUBLISH_CITATION_URL_PATTERN.test(value)
}

/**
 * A deterministic JSON value: object keys sorted recursively, array order kept.
 *
 * Two payloads with the same fields but different key insertion order are the
 * same document; canonicalizing before encoding is what makes their bytes
 * identical. Arrays are order-bearing (a checklist's order is part of the
 * receipt), so they are never sorted.
 * @param value - the value to canonicalize.
 */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) sorted[key] = canonicalValue(source[key])
    return sorted
  }
  return value
}

/**
 * Encode one typed payload into the exact bytes a publish command carries.
 *
 * The contract's one carrier rule made executable: `PublishEvidenceCommand.body`
 * is `serializePublishEvidenceBody(payload)`, those bytes are the stored artifact,
 * and their SHA-256 is the output identity. The encoder is **canonical**: object
 * keys are sorted recursively (array order is kept), so two payloads with the
 * same fields in a different insertion order serialize to identical bytes. The
 * publisher still hashes the exact bytes it is handed, so a producer that
 * assembles equivalent JSON by hand stores the same content under a different
 * hash — using this function is what makes the hash reproducible from the typed
 * payload. A producer never assembles the JSON by hand, so the encoding cannot
 * drift between producer and test.
 * @param payload - the typed payload of the kind being published.
 * @returns the canonical UTF-8 JSON bytes of the payload.
 */
export function serializePublishEvidenceBody(payload: PublishEvidencePayload): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(canonicalValue(payload)))
}

// ---------------------------------------------------------------------------
// The pure payload check
// ---------------------------------------------------------------------------

/** Every problem code a publish payload check can answer with. */
export type PublishPayloadProblemCode =
  /** The payload is not a plain object at all. */
  | 'not-an-object'
  /** The payload carries a field its kind does not declare. */
  | 'unknown-field'
  /** A required field is absent. */
  | 'missing-field'
  /** A field's value has the wrong type. */
  | 'wrong-type'
  /** The payload's schema id is not its kind's schema id. */
  | 'schema-mismatch'
  /** The actor is not the closed `{kind: 'owner', id}` shape. */
  | 'bad-actor'
  /** A list field is not a non-empty list of non-empty strings. */
  | 'bad-list'
  /** A required string field is empty (or an optional note is empty when present). */
  | 'empty-value'
  /** A field exceeds its declared bound. */
  | 'too-long'
  /** A list field carries more items than its declared bound. */
  | 'too-many-items'
  /** A citation URL is not an absolute http(s) URL. */
  | 'bad-url'

/** Every problem code, so a caller can prove it handles the closed set. */
export const PUBLISH_PAYLOAD_PROBLEM_CODES: readonly PublishPayloadProblemCode[] = Object.freeze([
  'not-an-object',
  'unknown-field',
  'missing-field',
  'wrong-type',
  'schema-mismatch',
  'bad-actor',
  'bad-list',
  'empty-value',
  'too-long',
  'too-many-items',
  'bad-url',
])

/** One violation {@link publishEvidencePayloadProblems} found. */
export interface PublishPayloadProblem {
  /** The declared field the problem is about; empty when the payload itself is not an object. */
  readonly field: string
  /** What is wrong with it. */
  readonly code: PublishPayloadProblemCode
}

/** Fields of {@link PublishPayloadProblem}; the shape is closed. */
export const PUBLISH_PAYLOAD_PROBLEM_FIELDS: readonly string[] = Object.freeze(['field', 'code'])

/** The fields a kind's payload may leave absent (`attemptId` envelope, `note` content). */
const OPTIONAL_PAYLOAD_FIELDS: readonly string[] = Object.freeze(['attemptId', 'note'])

/** Whether a value is a non-empty string. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Whether a value is a non-empty identifier within `maxLength`. */
function isBoundedIdentifier(value: unknown, maxLength: number): value is string {
  return isNonEmptyString(value) && value.length <= maxLength
}

/** Whether a value is the closed `{kind:'owner', id}` actor shape. */
function isDecisionActor(value: unknown): value is DecisionActor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const actor = value as Record<string, unknown>
  if (Object.keys(actor).length !== 2) return false
  if (!(DECISION_ACTOR_KINDS as readonly unknown[]).includes(actor['kind'])) return false
  return isBoundedIdentifier(actor['id'], PUBLISH_ACTOR_ID_MAX_LENGTH)
}

/**
 * The problem one list field answers with, or `undefined` when it is well-shaped.
 * @param value - the field's value.
 * @param maxItems - the kind's declared item bound.
 */
function listProblem(value: unknown, maxItems: number): PublishPayloadProblemCode | undefined {
  if (!Array.isArray(value) || value.length === 0) return 'bad-list'
  if (value.length > maxItems) return 'too-many-items'
  for (const item of value) {
    if (!isNonEmptyString(item)) return 'bad-list'
    if (item.length > PUBLISH_MAX_LIST_ITEM_LENGTH) return 'too-long'
  }
  return undefined
}

/**
 * The problem one bounded text field answers with, or `undefined` when it is
 * well-shaped.
 * @param value - the field's value.
 * @param maxLength - the field's declared character bound.
 * @param allowEmpty - whether the empty string is a legible value for the field.
 */
function textProblem(
  value: unknown,
  maxLength: number,
  allowEmpty: boolean,
): PublishPayloadProblemCode | undefined {
  if (typeof value !== 'string') return 'wrong-type'
  if (!allowEmpty && value.length === 0) return 'empty-value'
  if (value.length > maxLength) return 'too-long'
  return undefined
}

/**
 * Check one publish payload of one kind against its closed schema and bounds.
 *
 * Pure and total: it reads the payload only and answers every violation it
 * finds, so a producer (or the publisher after parsing the command body — the
 * contract's one carrier rule) can refuse before writing, and a test can pin
 * the schema as data. An empty answer is the only acceptance.
 * @param kind - the publish kind the payload claims to be.
 * @param payload - the value a producer is about to publish; never trusted.
 * @returns the violations, empty when the payload is well-shaped.
 */
export function publishEvidencePayloadProblems(
  kind: PublishEvidenceKind,
  payload: unknown,
): readonly PublishPayloadProblem[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return Object.freeze([{ field: '', code: 'not-an-object' }])
  }
  const record = payload as Record<string, unknown>
  const fields = PUBLISH_EVIDENCE_PAYLOAD_FIELDS[kind]
  const expectedSchema = PUBLISH_EVIDENCE_SCHEMAS[kind]
  const problems: PublishPayloadProblem[] = []

  for (const key of Object.keys(record)) {
    if (!fields.includes(key)) problems.push({ field: key, code: 'unknown-field' })
  }

  for (const field of fields) {
    const value = record[field]
    if (value === undefined) {
      if (OPTIONAL_PAYLOAD_FIELDS.includes(field)) continue
      problems.push({ field, code: 'missing-field' })
      continue
    }
    switch (field) {
      case 'schema':
        if (value !== expectedSchema) problems.push({ field, code: 'schema-mismatch' })
        break
      case 'taskId':
      case 'operationId':
        if (typeof value !== 'string') problems.push({ field, code: 'wrong-type' })
        else if (value.length === 0) problems.push({ field, code: 'empty-value' })
        else if (value.length > PUBLISH_ID_MAX_LENGTH) problems.push({ field, code: 'too-long' })
        break
      case 'attemptId':
        if (!isBoundedIdentifier(value, PUBLISH_ID_MAX_LENGTH)) {
          problems.push({ field, code: isNonEmptyString(value) ? 'too-long' : 'wrong-type' })
        }
        break
      case 'actor':
        if (!isDecisionActor(value)) problems.push({ field, code: 'bad-actor' })
        break
      case 'at':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
          problems.push({ field, code: 'wrong-type' })
        }
        break
      case 'title': {
        const problem = textProblem(value, PUBLISH_MAX_DOCUMENT_TITLE_LENGTH, false)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      case 'body': {
        const problem = textProblem(value, PUBLISH_MAX_DOCUMENT_LENGTH, false)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      case 'checklist': {
        const problem = listProblem(value, PUBLISH_MAX_CHECKLIST_ITEMS)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      case 'note': {
        const problem = textProblem(value, PUBLISH_MAX_NOTE_LENGTH, false)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      case 'command': {
        const problem = textProblem(value, PUBLISH_MAX_COMMAND_LENGTH, false)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      case 'result': {
        // A command that printed nothing has an empty, but legible, result.
        const problem = textProblem(value, PUBLISH_MAX_RESULT_LENGTH, true)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      case 'url': {
        const problem = textProblem(value, PUBLISH_MAX_URL_LENGTH, false)
        if (problem !== undefined) problems.push({ field, code: problem })
        else if (!isPublishCitationUrl(value)) problems.push({ field, code: 'bad-url' })
        break
      }
      case 'content': {
        const problem = textProblem(value, PUBLISH_MAX_CITATION_CONTENT_LENGTH, false)
        if (problem !== undefined) problems.push({ field, code: problem })
        break
      }
      default:
        break
    }
  }
  return Object.freeze(problems)
}

// ---------------------------------------------------------------------------
// The publish command and what it answers
// ---------------------------------------------------------------------------

/**
 * The application command that publishes one piece of evidence or receipt
 * (plan 28 §C3).
 *
 * **The carrier rule (top of this module) applies here:** `body` is the UTF-8
 * JSON serialization of the kind's typed payload — {@link serializePublishEvidenceBody}
 * produces exactly those bytes — and those bytes are the published document the
 * publisher hashes and stores immutably. The command carries no actor: the
 * server establishes the actor next to the command and the producer stamps it
 * into the payload — a body that names one is refused, exactly like
 * `HumanDecisionCommand`.
 */
export interface PublishEvidenceCommand {
  /** Operation identity of the publish; replay by this id answers the same result. */
  readonly operationId: OperationId
  /** Task the evidence belongs to. */
  readonly taskId: TaskId
  /** Attempt the evidence belongs to, when the producer is a worker run. */
  readonly attemptId?: AttemptId
  /** Which of the four kinds this publish carries. */
  readonly kind: PublishEvidenceKind
  /** Media type of the body (the payload document's own media type). */
  readonly contentType: string
  /** UTF-8 JSON serialization of the kind's typed payload; exactly the stored bytes. */
  readonly body: Uint8Array
  /**
   * Task revision the caller observed, when the publish is a compare-and-set.
   *
   * Optional by design: when present the publisher must still be at that task
   * revision (`STALE_REVISION` otherwise); when absent the publisher reads the
   * current revision inside its own transaction and records it. The publication
   * always records the revision it was decided against.
   */
  readonly expectedTaskRevision?: Revision
}

/** Fields of {@link PublishEvidenceCommand}; the shape is closed. */
export const PUBLISH_EVIDENCE_COMMAND_FIELDS: readonly string[] = Object.freeze([
  'operationId',
  'taskId',
  'attemptId',
  'kind',
  'contentType',
  'body',
  'expectedTaskRevision',
])

/**
 * What one publish recorded: the immutable artifact, and the publication row
 * when the deployment keeps one.
 *
 * `artifact.ref` is the **output identity** of the publish — the artifact id and
 * the SHA-256 of the exact bytes that were stored, computed by the publisher;
 * there is no content-hash input field anywhere in the contract. `publication`
 * is the integration-level record of the delivery (`artifact-publish`/
 * `manual-receipt` strategies, and the ledger row an operator evidence publish
 * writes); a replay of the same operation answers the same pair rather than
 * publishing again.
 */
export interface PublishedEvidence {
  /** Identity of the stored artifact (id plus the hash its bytes must still match). */
  readonly artifact: ArtifactRef
  /** The publication record, when this publish produced one. */
  readonly publication?: ArtifactPublication
}

/** Fields of {@link PublishedEvidence}; the shape is closed. */
export const PUBLISHED_EVIDENCE_FIELDS: readonly string[] = Object.freeze(['artifact', 'publication'])

// ---------------------------------------------------------------------------
// Deliverable publication: the non-Git integrator's record
// ---------------------------------------------------------------------------

/**
 * One recorded publish act: an immutable artifact, versioned per `(task, kind)`
 * (plan 28 §C3).
 *
 * Every field is a recorded fact, not a decision: `operationId` is the replay
 * identity of the command that published, `artifactId`/`hash` bind the exact
 * bytes, `version` orders the publications of one task and kind, `taskRevision`
 * is the graph revision the publish was decided against (the CAS witness), and
 * `actor` is **who published** as the server established it — for an
 * operator-attested receipt the owner; the producing attempt, when there is one,
 * travels in `attemptId` (absent on a task-level publication). A later publish
 * of the same `(task, kind)` gets the next version; the same operation replays
 * to the same record.
 */
export interface ArtifactPublication {
  /** Durable identity of the publication row. */
  readonly publishId: string
  /** Operation that published; repeated delivery replays this record. */
  readonly operationId: OperationId
  /** Task the publication belongs to. */
  readonly taskId: TaskId
  /** Attempt whose result was published; absent on a task-level publication. */
  readonly attemptId?: AttemptId
  /** Which artifact kind was published, from the closed {@link PUBLICATION_KINDS}. */
  readonly kind: PublicationKind
  /** Stored artifact the publication binds. */
  readonly artifactId: ArtifactId
  /** Lowercase hex SHA-256 the stored artifact bytes must still match (output identity). */
  readonly hash: string
  /** Monotonic version of this `(task, kind)` pair, starting at 1. */
  readonly version: number
  /** Graph revision the publish was a compare-and-set against (the CAS witness). */
  readonly taskRevision: Revision
  /** Who published, as the server established it. */
  readonly actor: DecisionActor
  /** Clock reading the publication was recorded at. */
  readonly createdAt: EpochMs
}

/** Fields of {@link ArtifactPublication}; the shape is closed. */
export const PUBLICATION_FIELDS: readonly string[] = Object.freeze([
  'publishId',
  'operationId',
  'taskId',
  'attemptId',
  'kind',
  'artifactId',
  'hash',
  'version',
  'taskRevision',
  'actor',
  'createdAt',
])

/**
 * What one non-Git integration asks the deployment to publish.
 *
 * The request names the work (operation, task, attempt, workspace) and the
 * deliverable artifact kind — which the integrator takes from
 * `deliverableKindFor(plan.workType)`, a member of the closed
 * {@link DELIVERABLE_KINDS} — and the implementation reads the source artifact
 * of that kind from its evidence store and publishes it, so the bytes never
 * travel through this contract. `meta` is deliberately not duplicated here: the
 * port takes the caller's `OperationMeta` as its second argument, the project's
 * port convention (cf. `FinishCriteriaPort.factsFor`), and `meta.expectedRevision`
 * is the task revision the publish must still be at.
 */
export interface DeliverablePublishRequest {
  /** Operation identity of the integration; the publication's replay identity. */
  readonly operationId: OperationId
  /** Task the deliverable belongs to. */
  readonly taskId: TaskId
  /** Attempt whose result is being published. */
  readonly attemptId: AttemptId
  /** Workspace the task belongs to; the publish stays inside it. */
  readonly workspaceId: WorkspaceId
  /**
   * Artifact kind of the approved deliverable: the `deliverableKindFor(plan.workType)`
   * output, a member of the closed {@link DELIVERABLE_KINDS}.
   *
   * Two memberships apply, at two seams: the **contract** closes the requested
   * kind to `DELIVERABLE_KINDS` (the `deliverableKindFor` codomain, `diff`
   * included because `code`'s deliverable is its diff); a deployment that
   * records publications additionally requires {@link PUBLICATION_KINDS}
   * membership — `diff` is a deliverable kind but never a publication, because
   * the `code` path lands through Git. The publisher (slice C's
   * `publishDeliverable`) is the seam that checks both and refuses `diff` with
   * `CONTRACT_MISMATCH`; a caller can pre-check with `isDeliverableKind` and
   * `isPublicationKind`.
   */
  readonly kind: DeliverableKind
}

/** Fields of {@link DeliverablePublishRequest}; the shape is closed. */
export const DELIVERABLE_PUBLISH_REQUEST_FIELDS: readonly string[] = Object.freeze([
  'operationId',
  'taskId',
  'attemptId',
  'workspaceId',
  'kind',
])

/**
 * Where the integrator publishes a non-Git result and reads a publication back
 * (ADR028's `artifact-publish`/`manual-receipt` strategies; plan 28 §C3).
 *
 * A port rather than a store read for the same reason every other integration
 * dependency is a port: `packages/execution` owns no evidence store, so the
 * deployment that does owns the publication ledger. **Required** in
 * `IntegratorDeps` and `IntegrationCompositionDeps` and asserted where the
 * composition is wired — a non-Git strategy that cannot publish fails at wiring,
 * never at `done` with an unreadable publication. There is deliberately no
 * fallback implementation: a fake or a second writer would be a second truth
 * about what was published.
 */
export interface ArtifactPublishPort {
  /**
   * Publish one approved deliverable as an immutable, versioned publication.
   *
   * Idempotent by operation: the same `operationId` answers the same
   * publication, and a different request under it is a typed conflict, never a
   * second version. The implementation records the publication in the same
   * transaction as its audit trail.
   *
   * **Kind memberships — which seam checks what.** The request's typed shape
   * closes `request.kind` to {@link DELIVERABLE_KINDS} (the
   * `deliverableKindFor(plan.workType)` codomain). The implementation of this
   * port is also a publication recorder, so it must additionally require
   * {@link PUBLICATION_KINDS} membership: `diff` is a deliverable kind for
   * `code`, but the `code` path lands through Git and a diff publication would
   * be a second completion path, so it is a `CONTRACT_MISMATCH` — never a
   * widened read. The intersection is `worker-report`, `design-doc`, and
   * `manual-receipt`; that is the set this port may ever be asked to publish.
   * @param request - the work being published and the deliverable kind.
   * @param meta - operation identity carried by the answer; its
   * `expectedRevision` is the task revision the publish must still be at.
   */
  publishDeliverable(
    request: DeliverablePublishRequest,
    meta: OperationMeta,
  ): Promise<Result<ArtifactPublication>>
  /**
   * Read the publication of one integration operation.
   *
   * `undefined` is the honest answer for "no publication recorded yet": a
   * continuation pass uses it to decide between replaying, finalizing, and
   * starting, instead of publishing blind.
   * @param operationId - integration operation whose publication is read.
   * @param meta - operation identity carried by the answer.
   */
  publicationOf(
    operationId: OperationId,
    meta: OperationMeta,
  ): Promise<Result<ArtifactPublication | undefined>>
}
