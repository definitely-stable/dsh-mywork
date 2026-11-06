/**
 * The `task.resolve-attention` HTTP route (T08-F, plan 24 §T08:413).
 *
 * One route, in its own module (D-47): `web-routes.ts` gains an option field and
 * a spread, and this file owns the envelope, exactly as it owns nothing else.
 * The handler order is the module's contract and the security argument — the
 * same order `web-routes.ts` states for every owner command:
 *
 * method → fence → media type → size → JSON object → operationId → closed shape
 * → availability → the command.
 *
 * No state is read before the handler is called: the shape checks decide against
 * the body alone, and availability is the commands' own answer. A failure is the
 * shared `{ok:false,error}` envelope with a stable code; `details` carries ids
 * and closed tokens only — never a path, a stack or a secret.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  API_BODY_MAX_BYTES,
  API_OPERATION_ID_MAX_LENGTH,
  ATTENTION_ACTIONS,
  ATTENTION_IDENTIFIER_MAX_LENGTH,
  ATTENTION_NOTE_MAX_LENGTH,
  NEEDS_ATTENTION_REASONS,
  type ResolveAttentionRequest,
  type Result,
} from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'

import type { AttentionCommands } from './attention-commands.ts'
import type { BoardRouteConnection, BoardWebRoute } from './web-routes.ts'

/** Path of the resolve-attention route. The page is served with `<base href="./">`, so clients drop the leading slash. */
export const BOARD_ATTENTION_RESOLVE_PATH = '/api/mywork/v1/board/attention/resolve'

/** Options accepted by {@link createAttentionRoutes}. */
export interface AttentionRoutesOptions {
  /** The platform connection. Absent means the fence cannot run, so every request is refused with `503`. */
  readonly connection: BoardRouteConnection | undefined
  /** The operator commands; absent (or unavailable) answers `503` after the envelope passed. */
  readonly attention: AttentionCommands
}

/** Stable error codes of the routes' failure envelope (the same vocabulary the board routes use). */
type AttentionRouteErrorCode =
  | 'method-not-allowed'
  | 'unauthorized'
  | 'forbidden'
  | 'unavailable'
  | 'internal'
  | 'unsupported-media-type'
  | 'payload-too-large'
  | 'invalid-request'
  | 'idempotency-key-required'

/** Plain messages, so no failure ever echoes a path, a header or a stack. */
const MESSAGES: Readonly<Record<AttentionRouteErrorCode, string>> = Object.freeze({
  'method-not-allowed': 'this route does not answer that method',
  unauthorized: 'the request is not authenticated',
  forbidden: 'the request is not allowed',
  unavailable: 'MyWork cannot serve this request right now',
  internal: 'MyWork could not complete this request',
  'unsupported-media-type': 'the body must be application/json',
  'payload-too-large': 'the body exceeds the request size limit',
  'invalid-request': 'the request is malformed',
  'idempotency-key-required': 'the command needs an operationId',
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
function sendFailure(res: ServerResponse, status: number, code: AttentionRouteErrorCode, extra: Readonly<Record<string, string>> = {}): void {
  sendJson(res, status, { ok: false, error: { code, message: MESSAGES[code] } }, extra)
}

/** Header value as a single string. */
function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : (value as string | undefined)
}

/** Why a body could not be read. */
type BodyFailure = 'payload-too-large' | 'invalid-request'

/**
 * Read a request body up to `limit` bytes. A declared length past the limit is
 * refused before a byte is read; a stream that grows past it stops being read at
 * once — the caller answers `413` with `connection: close` and then drops the
 * connection, so a client that keeps streaming costs nothing more.
 */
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

/** How much of an oversize body is drained after the `413` before the connection is dropped. */
const OVERSIZE_DRAIN_MAX_BYTES = 1024 * 1024

/** Answer `413`, discard a bounded rest of the body, then drop the connection. */
function refuseOversize(req: IncomingMessage, res: ServerResponse): void {
  sendFailure(res, 413, 'payload-too-large', { connection: 'close' })
  let drained = 0
  req.on('data', (chunk: Buffer | string) => {
    drained += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
    if (drained > OVERSIZE_DRAIN_MAX_BYTES) req.destroy()
  })
  req.resume()
}

/** Read and parse a JSON object body, answering `415`/`413`/`400` itself. */
async function readJsonObject(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  const type = (headerOf(req, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (type !== 'application/json') {
    sendFailure(res, 415, 'unsupported-media-type')
    return undefined
  }
  const text = await readBody(req, API_BODY_MAX_BYTES)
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

/**
 * The fence: run the platform's trust check before anything else. Fails closed
 * with `503` when no connection service exists; a check that throws is a check
 * that did not pass.
 */
function passesFence(connection: BoardRouteConnection | undefined, req: IncomingMessage, res: ServerResponse): boolean {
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

/** HTTP status of a commands' answer: `503` unreachable, `400` malformed, `409` refused by the domain. */
function statusOf(outcome: Result<unknown>): number {
  if (outcome.ok) return 200
  if (outcome.error.code === 'ADAPTER_UNAVAILABLE') return 503
  return outcome.error.code === 'CONTRACT_MISMATCH' ? 400 : 409
}

/** Whether a value is a usable identifier of an attention request. */
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= ATTENTION_IDENTIFIER_MAX_LENGTH
}

/** The keys one `command` object may carry: the request's own fields, minus the actor it may not name. */
const COMMAND_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'workspaceId',
  'expectedRevision',
  'controllerEpoch',
  'action',
  'reason',
  'note',
])

/**
 * Validate the closed shape of the request body (AF design §6.2 step 5).
 * @param command - the `command` member, already known to be an object.
 * @returns the request, or `undefined` when the shape is not the documented one.
 */
function parseCommand(command: Record<string, unknown>): ResolveAttentionRequest | undefined {
  if (Object.keys(command).some(key => !COMMAND_KEYS.has(key))) return undefined
  if (!isIdentifier(command.taskId) || !isIdentifier(command.workspaceId)) return undefined
  if (!(ATTENTION_ACTIONS as readonly string[]).includes(command.action as string)) return undefined
  if (command.reason !== undefined && !(NEEDS_ATTENTION_REASONS as readonly string[]).includes(command.reason as string)) return undefined
  if (!Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 1) return undefined
  if (!Number.isSafeInteger(command.controllerEpoch)) return undefined
  if (command.note !== undefined && (typeof command.note !== 'string' || command.note.length > ATTENTION_NOTE_MAX_LENGTH)) return undefined
  return command as unknown as ResolveAttentionRequest
}

/**
 * Build the resolve-attention route.
 *
 * The route is mounted only when the composition supplies the commands (the
 * decisions pattern in `web-routes.ts`); without them a deployment has no
 * operator surface and the board publishes no `commands`.
 * @param options - the connection fence and the operator commands.
 * @returns the route set `web-routes.ts` spreads.
 */
export function createAttentionRoutes(options: AttentionRoutesOptions): readonly BoardWebRoute[] {
  const resolve: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: BOARD_ATTENTION_RESOLVE_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      // 1. Method.
      if (req.method !== 'POST') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'POST' })
        return
      }
      // 2. Fence.
      if (!passesFence(options.connection, req, res)) return
      // 3. Media type, size and JSON object.
      const body = await readJsonObject(req, res)
      if (body === undefined) return
      // 4. Idempotency key.
      const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : ''
      if (operationId === '') {
        sendFailure(res, 400, 'idempotency-key-required')
        return
      }
      if (operationId.length > API_OPERATION_ID_MAX_LENGTH) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      // 5. The closed envelope: exactly `{operationId, command}`, and `command`
      //    exactly the request's own fields — a body that names an actor or a
      //    second operation id is refused before any state is read.
      if (Object.keys(body).some(key => key !== 'operationId' && key !== 'command')) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const raw = body.command
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const request = parseCommand(raw as Record<string, unknown>)
      if (request === undefined) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      // 6. Availability, before the handler and after the envelope.
      if (!options.attention.available()) {
        sendFailure(res, 503, 'unavailable')
        return
      }
      // 7. The command. The actor is the server's: Connection authenticated this
      //    owner route, and the body cannot name a principal.
      try {
        const outcome = await options.attention.resolveAttention(request, { kind: 'owner', id: 'owner' },
          defineOperationMeta({ operationId, correlationId: 'attention-http' }))
        const status = !outcome.ok && outcome.error.code === 'SECURITY_DENIED' ? 403 : statusOf(outcome)
        sendJson(res, status, outcome.ok ? outcome : {
          ok: false,
          error: { code: outcome.error.code, message: outcome.error.message, details: outcome.error.details },
        })
      } catch {
        sendFailure(res, 500, 'internal')
      }
    },
  })
  return Object.freeze([resolve])
}
