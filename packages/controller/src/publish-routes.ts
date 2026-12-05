/**
 * The HTTP evidence-publish route (T17, `POST /api/mywork/v1/evidence/publish`).
 *
 * Bridges operator HTTP requests to `app.publishEvidence(command, meta)`,
 * where the composition attaches the server-established owner actor and writes
 * the artifact + `artifact_publish` ledger + audit event atomically.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  API_OPERATION_ID_MAX_LENGTH,
  PUBLISH_EVIDENCE_BODY_MAX_BYTES,
  PUBLISH_EVIDENCE_KINDS,
  PUBLISH_ID_MAX_LENGTH,
  type OperationMeta,
  type PublishEvidenceCommand,
  type PublishEvidenceKind,
  type PublishedEvidence,
  type Result,
} from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'

import {
  passesFence,
  readJsonObject,
  sendFailure,
  sendJson,
  statusOfOutcome,
  type BoardRouteConnection,
} from './http-envelope.ts'
import type { BoardWebRoute } from './web-routes.ts'

/** Path of the operator evidence publish route (T17). */
export const EVIDENCE_PUBLISH_PATH = '/api/mywork/v1/evidence/publish'

/** Application handler contract matching `MyWorkApplication.publishEvidence`. */
export type EvidencePublishCommandHandler = (
  command: PublishEvidenceCommand,
  meta: OperationMeta,
) => Promise<Result<PublishedEvidence>>

/** Options accepted by {@link createPublishRoutes}. */
export interface PublishRoutesOptions {
  /** Platform connection fence; absent fails closed with `503`. */
  readonly connection: BoardRouteConnection | undefined
  /** Application publish handler. */
  readonly publish: EvidencePublishCommandHandler
}

/** Envelope slack above the 256 KiB serialized payload document limit. */
const PUBLISH_HTTP_ENVELOPE_MAX_BYTES = PUBLISH_EVIDENCE_BODY_MAX_BYTES * 6 + 8192
const COMMAND_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'attemptId',
  'kind',
  'contentType',
  'body',
  'expectedTaskRevision',
])

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= PUBLISH_ID_MAX_LENGTH
}

function parseCommand(
  raw: Record<string, unknown>,
  operationId: string,
): PublishEvidenceCommand | undefined {
  if (Object.keys(raw).some(key => !COMMAND_KEYS.has(key))) return undefined
  if (!isIdentifier(raw.taskId)) return undefined
  if (raw.attemptId !== undefined && !isIdentifier(raw.attemptId)) return undefined
  if (!(PUBLISH_EVIDENCE_KINDS as readonly string[]).includes(raw.kind as string)) return undefined
  if (typeof raw.contentType !== 'string' || raw.contentType.trim() === '' || raw.contentType.length > 128) {
    return undefined
  }
  if (typeof raw.body !== 'string' || raw.body === '') return undefined
  const body = new TextEncoder().encode(raw.body)
  if (body.byteLength === 0 || body.byteLength > PUBLISH_EVIDENCE_BODY_MAX_BYTES) return undefined
  if (raw.expectedTaskRevision !== undefined
    && (!Number.isSafeInteger(raw.expectedTaskRevision) || (raw.expectedTaskRevision as number) < 1)) {
    return undefined
  }
  return {
    operationId,
    taskId: raw.taskId,
    ...(raw.attemptId === undefined ? {} : { attemptId: raw.attemptId }),
    kind: raw.kind as PublishEvidenceKind,
    contentType: raw.contentType,
    body,
    ...(raw.expectedTaskRevision === undefined ? {} : { expectedTaskRevision: raw.expectedTaskRevision as number }),
  }
}

/**
 * Build the `POST /api/mywork/v1/evidence/publish` route.
 * @param options - connection fence and application publish handler.
 */
export function createPublishRoutes(options: PublishRoutesOptions): readonly BoardWebRoute[] {
  const publishRoute: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: EVIDENCE_PUBLISH_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'POST') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'POST' })
        return
      }
      if (!passesFence(options.connection, req, res, false)) return
      const envelope = await readJsonObject(req, res, PUBLISH_HTTP_ENVELOPE_MAX_BYTES)
      if (envelope === undefined) return

      const operationId = typeof envelope.operationId === 'string' ? envelope.operationId.trim() : ''
      if (operationId === '') {
        sendFailure(res, 400, 'idempotency-key-required')
        return
      }
      if (operationId.length > API_OPERATION_ID_MAX_LENGTH
        || Object.keys(envelope).some(key => key !== 'operationId' && key !== 'command')
        || envelope.command === null || typeof envelope.command !== 'object' || Array.isArray(envelope.command)) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const command = parseCommand(envelope.command as Record<string, unknown>, operationId)
      if (command === undefined) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      try {
        const outcome = await options.publish(
          command,
          defineOperationMeta({ operationId, correlationId: 'evidence-publish-http' }),
        )
        const status = statusOfOutcome(outcome)
        sendJson(res, status, outcome.ok ? outcome : {
          ok: false,
          error: {
            code: outcome.error.code,
            message: outcome.error.message,
            ...(outcome.error.details === undefined ? {} : { details: outcome.error.details }),
          },
        })
      } catch {
        sendFailure(res, 500, 'internal')
      }
    },
  })
  return Object.freeze([publishRoute])
}
