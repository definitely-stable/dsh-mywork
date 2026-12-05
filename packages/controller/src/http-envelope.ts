/**
 * Shared HTTP fence, JSON body envelope, and status helpers for controller web routes.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { API_BODY_MAX_BYTES, type Result } from '@dsh-mywork/contracts'

/**
 * Structural slice of the platform's `connection` service used for Host/Origin
 * and browser-token checks without importing platform code.
 */
export interface BoardRouteConnection {
  /** Apply Connection's Host/Origin checks and browser authentication. */
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** Stable error codes of the routes' failure envelope. */
export type BoardRouteErrorCode =
  | 'method-not-allowed'
  | 'unauthorized'
  | 'forbidden'
  | 'unavailable'
  | 'busy'
  | 'internal'
  | 'unsupported-media-type'
  | 'payload-too-large'
  | 'invalid-request'
  | 'idempotency-key-required'
  | 'operation-id-mismatch'
  | 'not-found'
  | 'evidence-kind-not-allowed'

/** Plain messages so no failure ever leaks a path, header, or stack. */
export const ROUTE_ERROR_MESSAGES: Readonly<Record<BoardRouteErrorCode, string>> = Object.freeze({
  'method-not-allowed': 'this route does not answer that method',
  unauthorized: 'the request is not authenticated',
  forbidden: 'the request is not allowed',
  unavailable: 'MyWork cannot serve this request right now',
  busy: 'too many board streams are open',
  internal: 'MyWork could not complete this request',
  'unsupported-media-type': 'the body must be application/json',
  'payload-too-large': 'the body exceeds the request size limit',
  'invalid-request': 'the request is malformed',
  'idempotency-key-required': 'the command needs an operationId',
  'operation-id-mismatch': 'an intent names a different operationId than its request',
  'not-found': 'no such evidence',
  'evidence-kind-not-allowed': 'this evidence kind is not readable',
})

/** Maximum extra body drained after answering `413` before dropping socket. */
const OVERSIZE_DRAIN_MAX_BYTES = 1024 * 1024

/** Read a single HTTP header value as a string. */
export function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : (value as string | undefined)
}

/** Send a JSON response with shared `no-store` headers. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Readonly<Record<string, string>> = {},
  headOnly = false,
): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(text)),
    ...extra,
  })
  if (headOnly) res.end()
  else res.end(text)
}

/** Send the shared `{ok:false, error}` failure envelope. */
export function sendFailure(
  res: ServerResponse,
  status: number,
  code: BoardRouteErrorCode,
  extra: Readonly<Record<string, string>> = {},
  headOnly = false,
): void {
  sendJson(res, status, { ok: false, error: { code, message: ROUTE_ERROR_MESSAGES[code] } }, extra, headOnly)
}

type BodyFailure = 'payload-too-large' | 'invalid-request'

function readBody(req: IncomingMessage, limit: number): Promise<string | BodyFailure> {
  const declared = Number(headerOf(req, 'content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) return Promise.resolve('payload-too-large')
  return new Promise(settle => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const done = (value: string | BodyFailure): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      settle(value)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buffer.length
      if (size > limit) {
        req.pause()
        done('payload-too-large')
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => done(Buffer.concat(chunks).toString('utf8'))
    const onError = (): void => done('invalid-request')
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
  })
}

function refuseOversize(req: IncomingMessage, res: ServerResponse): void {
  sendFailure(res, 413, 'payload-too-large', { connection: 'close' })
  let drained = 0
  req.on('data', (chunk: Buffer | string) => {
    drained += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
    if (drained > OVERSIZE_DRAIN_MAX_BYTES) req.destroy()
  })
  req.resume()
}

/** Parse an `application/json` object body within `limit`, sending `415`/`413`/`400` itself. */
export async function readJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  limit = API_BODY_MAX_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const type = (headerOf(req, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (type !== 'application/json') {
    sendFailure(res, 415, 'unsupported-media-type')
    return undefined
  }
  const text = await readBody(req, limit)
  if (text === 'payload-too-large') {
    refuseOversize(req, res)
    return undefined
  }
  let body: unknown
  try {
    body = text === 'invalid-request' ? undefined : JSON.parse(text)
  } catch {
    body = undefined
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    sendFailure(res, 400, 'invalid-request')
    return undefined
  }
  return body as Record<string, unknown>
}

/** Fail closed unless the platform `connection` fence accepts the request. */
export function passesFence(
  connection: BoardRouteConnection | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  headOnly: boolean,
): boolean {
  if (connection === undefined) {
    sendFailure(res, 503, 'unavailable', {}, headOnly)
    return false
  }
  let status: 401 | 403 | undefined
  try {
    status = connection.requestRejection(req)
  } catch {
    sendFailure(res, 503, 'unavailable', {}, headOnly)
    return false
  }
  if (status === undefined) return true
  sendFailure(res, status, status === 401 ? 'unauthorized' : 'forbidden', {}, headOnly)
  return false
}

/** Map domain outcome codes to HTTP status (`200`, `400`, `403`, `409`, `503`). */
export function statusOfOutcome(outcome: { readonly ok: boolean; readonly error?: { readonly code: string } }): number {
  if (outcome.ok) return 200
  switch (outcome.error?.code) {
    case 'SECURITY_DENIED': return 403
    case 'ADAPTER_UNAVAILABLE':
    case 'LEASE_LOST': return 503
    case 'CONTRACT_MISMATCH': return 400
    default: return 409
  }
}

export type DomainResultStatus = Result<unknown>
