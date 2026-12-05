/**
 * The T09 operator route for an expired work-acceptance question.
 *
 * `POST /api/mywork/v1/work-acceptance/rerequest`
 *
 * The body is closed: `{ operationId, taskId, attemptId, workType }`. The
 * application already validates the durable attempt and work type; this module
 * owns only the envelope and the status mapping. It is mounted only when the
 * composition passes the handler, so a deployment without the acceptance port
 * does not publish a route that cannot work.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  API_BODY_MAX_BYTES,
  API_OPERATION_ID_MAX_LENGTH,
  WORK_TYPES,
  type AttemptId,
  type OperationMeta,
  type Result,
  type TaskId,
  type WorkAcceptanceState,
  type WorkType,
} from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'

import {
  passesFence,
  readJsonObject,
  sendFailure,
  sendJson,
  type BoardRouteConnection,
} from './http-envelope.ts'
import type { BoardWebRoute } from './web-routes.ts'

/** Path of the work-acceptance re-request route. */
export const WORK_ACCEPTANCE_REREQUEST_PATH = '/api/mywork/v1/work-acceptance/rerequest'

/** Longest task or attempt identifier the route accepts. */
const IDENTIFIER_MAX_LENGTH = 128

/** Correlation every route call is recorded under. */
const REREQUEST_CORRELATION_ID = 'work-acceptance-rerequest-http'

/** Closed body keys. */
const BODY_KEYS: ReadonlySet<string> = new Set(['operationId', 'taskId', 'attemptId', 'workType'])

/** Handler the application exposes for one re-request. */
export type WorkAcceptanceRerequestHandler = (
  command: { readonly taskId: TaskId; readonly attemptId: AttemptId; readonly workType: WorkType },
  meta: OperationMeta,
) => Promise<Result<WorkAcceptanceState>>

/** Options accepted by {@link createWorkAcceptanceRoutes}. */
export interface WorkAcceptanceRoutesOptions {
  /** Platform connection fence; absent fails closed with `503`. */
  readonly connection: BoardRouteConnection | undefined
  /** Application handler. */
  readonly rerequest: WorkAcceptanceRerequestHandler
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= IDENTIFIER_MAX_LENGTH
}

function isWorkType(value: unknown): value is WorkType {
  return typeof value === 'string' && (WORK_TYPES as readonly string[]).includes(value)
}

function statusOf(outcome: Result<unknown>): number {
  if (outcome.ok) return 200
  switch (outcome.error.code) {
    case 'SECURITY_DENIED': return 403
    case 'ADAPTER_UNAVAILABLE':
    case 'LEASE_LOST': return 503
    case 'CONTRACT_MISMATCH': return 400
    default: return 409
  }
}

/**
 * Build the `POST /api/mywork/v1/work-acceptance/rerequest` route.
 * @param options - connection fence and application handler.
 */
export function createWorkAcceptanceRoutes(options: WorkAcceptanceRoutesOptions): readonly BoardWebRoute[] {
  const route: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: WORK_ACCEPTANCE_REREQUEST_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'POST') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'POST' })
        return
      }
      if (!passesFence(options.connection, req, res, false)) return
      const body = await readJsonObject(req, res, API_BODY_MAX_BYTES)
      if (body === undefined) return
      if (Object.keys(body).some(key => !BODY_KEYS.has(key))) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const operationId = typeof body['operationId'] === 'string' ? body['operationId'].trim() : ''
      if (operationId === '') {
        sendFailure(res, 400, 'idempotency-key-required')
        return
      }
      if (operationId.length > API_OPERATION_ID_MAX_LENGTH
        || !identifier(body['taskId'])
        || !identifier(body['attemptId'])
        || !isWorkType(body['workType'])) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      try {
        const outcome = await options.rerequest(
          { taskId: body['taskId'], attemptId: body['attemptId'], workType: body['workType'] },
          defineOperationMeta({ operationId, correlationId: REREQUEST_CORRELATION_ID }),
        )
        sendJson(res, statusOf(outcome), outcome.ok ? outcome : {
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
  return Object.freeze([route])
}
