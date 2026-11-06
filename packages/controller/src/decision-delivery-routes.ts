/**
 * The decision-delivery read route (T08-D, plan 24 §T08 `:412`).
 *
 * One route, in its own module (D-47): `web-routes.ts` gains an option field and a
 * spread, and this file owns the envelope, exactly as it owns nothing else.
 *
 *   `GET /api/mywork/v1/decisions/delivery?workspaceId=…&decisionId=…`
 *   → `{ ok: true, value: DecisionDelivery | null }`
 *
 * The answer command keeps its shape and its reply: an answer must not wait on
 * delivery (plan 24 `:254`), and the inbox is the right place to see what happened
 * to it, not the write. The handler order is the module's contract — method →
 * fence → query shape → workspace scope → the read — and no state is read before
 * the shape checks pass. A decision reachable only in another workspace is
 * reported as not found, never as a foreign record.
 *
 * The module follows the transport conventions of `web-routes.ts` and
 * `attention-routes.ts`: the platform's `connection` fence first (it authenticates
 * nothing by itself), the shared `{ok,error}` failure envelope with stable codes,
 * `cache-control: no-store`, and prose that names no path, stack or secret.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import type { DecisionDelivery, Result } from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'

import type { DecisionDeliveryReads } from './decision-delivery.ts'
import type { BoardRouteConnection, BoardWebRoute } from './web-routes.ts'

/** Path of the delivery read route. The page is served with `<base href="./">`, so clients drop the leading slash. */
export const DECISION_DELIVERY_PATH = '/api/mywork/v1/decisions/delivery'

/** Longest identifier the query accepts; the decision store refuses longer ones too. */
const IDENTIFIER_MAX_LENGTH = 128

/** The correlation every read of this route is recorded under. */
const READ_CORRELATION_ID = 'decision-delivery-http'

/** Options accepted by {@link createDecisionDeliveryRoutes}. */
export interface DecisionDeliveryRoutesOptions {
  /** The platform connection. Absent means the fence cannot run, so every request is refused with `503`. */
  readonly connection: BoardRouteConnection | undefined
  /** The delivery reads the application publishes. */
  readonly deliveries: DecisionDeliveryReads
}

/** Stable error codes of this route's failure envelope (the board routes' vocabulary). */
type DeliveryRouteErrorCode =
  | 'method-not-allowed'
  | 'unauthorized'
  | 'forbidden'
  | 'unavailable'
  | 'internal'
  | 'invalid-request'

/** Plain messages, so no failure ever echoes a path, a header or a stack. */
const MESSAGES: Readonly<Record<DeliveryRouteErrorCode, string>> = Object.freeze({
  'method-not-allowed': 'this route does not answer that method',
  unauthorized: 'the request is not authenticated',
  forbidden: 'the request is not allowed',
  unavailable: 'MyWork cannot serve this request right now',
  internal: 'MyWork could not complete this request',
  'invalid-request': 'the request is malformed',
})

/** Send a JSON body with the headers every route shares. */
function sendJson(res: ServerResponse, status: number, body: unknown, extra: Readonly<Record<string, string>> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(text)),
    ...extra,
  })
  res.end(text)
}

/** Send the failure envelope. */
function sendFailure(res: ServerResponse, status: number, code: DeliveryRouteErrorCode, extra: Readonly<Record<string, string>> = {}): void {
  sendJson(res, status, { ok: false, error: { code, message: MESSAGES[code] } }, extra)
}

/**
 * The fence: run the platform's trust check before anything else.
 *
 * Fails **closed**: with no connection service there is nothing to authenticate
 * against, and a check that throws is a check that did not pass.
 */
function passesFence(
  connection: BoardRouteConnection | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  if (connection === undefined) {
    sendFailure(res, 503, 'unavailable')
    return false
  }
  let status: 401 | 403 | undefined
  try {
    status = connection.requestRejection(req)
  } catch {
    sendFailure(res, 503, 'unavailable')
    return false
  }
  if (status === undefined) return true
  sendFailure(res, status, status === 401 ? 'unauthorized' : 'forbidden')
  return false
}

/** HTTP status of a read's answer: `503` when the store cannot be served, `400` for a contract mismatch. */
function statusOf(outcome: Result<unknown>): number {
  if (outcome.ok) return 200
  if (outcome.error.code === 'ADAPTER_UNAVAILABLE') return 503
  return outcome.error.code === 'CONTRACT_MISMATCH' ? 400 : 409
}

/** One query identifier: present exactly once, non-blank and bounded. */
function queryId(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name)
  if (values.length !== 1) return undefined
  const value = values[0] ?? ''
  return value.trim() !== '' && value.length <= IDENTIFIER_MAX_LENGTH ? value : undefined
}

/**
 * Build the delivery read route.
 *
 * Handler order, fixed: method → fence → query shape → read. A malformed or
 * duplicated query parameter is answered `400` before the delivery store is
 * touched; the workspace in the query is part of the scope, so a delivery of
 * another workspace is answered as absent rather than as a foreign record.
 * @param options - the connection fence and the delivery reads.
 * @returns the frozen route, in the shape `webServer.register` takes.
 */
export function createDecisionDeliveryRoutes(options: DecisionDeliveryRoutesOptions): readonly BoardWebRoute[] {
  const { connection, deliveries } = options
  return Object.freeze([Object.freeze({
    kind: 'exact' as const,
    path: DECISION_DELIVERY_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'GET') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'GET' })
        return
      }
      if (!passesFence(connection, req, res)) return
      let params: URLSearchParams
      try {
        params = new URL(req.url ?? '/', 'http://localhost').searchParams
      } catch {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const workspaceId = queryId(params, 'workspaceId')
      const decisionId = queryId(params, 'decisionId')
      if (workspaceId === undefined || decisionId === undefined) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const outcome: Result<DecisionDelivery | undefined> = deliveries.ofDecision(decisionId, defineOperationMeta({
        operationId: 'decision-delivery:read',
        correlationId: READ_CORRELATION_ID,
      }))
      if (!outcome.ok) {
        sendJson(res, statusOf(outcome), outcome)
        return
      }
      const delivery = outcome.value
      // The query names the workspace; a record of another workspace is not
      // reachable through it. "Absent" is the only answer that reveals nothing.
      const scoped = delivery !== undefined && delivery.workspaceId === workspaceId ? delivery : null
      sendJson(res, 200, { ok: true, value: scoped })
    },
  })])
}
