/**
 * The `/v1` request and response envelope (B-19).
 *
 * One shape for every transport: a mutation carries its idempotency key next to
 * its body, and every answer is `{ ok, value }` or `{ ok, error }`. The prefix
 * (`/api/mywork` under the platform web server) belongs to the transport, not
 * to the contract.
 *
 * Two families of failure codes meet in `error.code`, and they are kept apart on
 * purpose:
 *
 * - {@link ApiEnvelopeErrorCode} — lower-case, about the *request*: it never
 *   reached the domain, so no state was read or written;
 * - `MyWorkErrorCode` — upper-case, the domain's typed refusal (§42), answered
 *   after the request was understood.
 * @module
 */

import type { Revision } from './ids.ts'
import type { DropIntent } from './board.ts'

/** A mutation request. `operationId` is required on every non-GET route. */
export interface ApiRequest<T> {
  /** The body the route acts on. */
  readonly body: T
  /** Idempotency key: a retry with the same key gets the first outcome. */
  readonly operationId: string
  /** Revision the caller observed, for routes that compare one. */
  readonly expectedRevision?: Revision
}

/** Every answer, success or failure. */
export interface ApiResponse<T> {
  /** True for a success; then `value` is set and `error` is not. */
  readonly ok: boolean
  /** The value, on success. */
  readonly value?: T
  /** The failure, otherwise. */
  readonly error?: {
    /** An {@link ApiEnvelopeErrorCode} or a `MyWorkErrorCode`. */
    readonly code: string
    /** Plain text for a person; never parsed, never a path or a stack. */
    readonly message: string
    /** Machine-readable detail the caller can act on (legal targets, say). */
    readonly details?: unknown
  }
}

/** Failures of the request itself, decided before the domain is touched. */
export type ApiEnvelopeErrorCode =
  /** A mutation arrived without an `operationId` (400). */
  | 'idempotency-key-required'
  /** The `operationId` was used before for a different request (409). */
  | 'idempotency-key-reused'
  /** The body is not `application/json` (415). */
  | 'unsupported-media-type'
  /** The body is larger than the route accepts (413). */
  | 'payload-too-large'
  /** The body is not JSON, or not the shape the route takes (400). */
  | 'invalid-request'

/** Every envelope failure code. */
export const API_ENVELOPE_ERROR_CODES: readonly ApiEnvelopeErrorCode[] = Object.freeze([
  'idempotency-key-required',
  'idempotency-key-reused',
  'unsupported-media-type',
  'payload-too-large',
  'invalid-request',
])

/** Longest `operationId` the API accepts. */
export const API_OPERATION_ID_MAX_LENGTH = 128

/** Largest mutation body the API reads, in bytes. */
export const API_BODY_MAX_BYTES = 64 * 1024

/**
 * Most moves one batch request may carry (B-34 bulk). Each member is decided
 * against a fresh read of the graph and holds the board's single move queue
 * while it runs, so a batch is kept to what a person selects by hand.
 */
export const BOARD_MOVE_BATCH_MAX = 20

/**
 * Body of `POST …/v1/board/moves`: one drop, or a batch.
 *
 * A batch is not all-or-nothing: each move is resolved and applied on its own,
 * and the answer carries one outcome per move, in request order (B-34). Each
 * move's own `operationId` is its idempotency key; the request's key covers the
 * whole batch.
 */
export interface BoardMoveRequest {
  /** Idempotency key of the request. */
  readonly operationId: string
  /** A single drop. Exactly one of `intent` and `intents` is present. */
  readonly intent?: DropIntent
  /** A batch of drops. */
  readonly intents?: readonly DropIntent[]
}
