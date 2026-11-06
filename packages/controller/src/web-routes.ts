/**
 * HTTP and SSE routes of the board and owner decisions (ADR-029; B-15, B-20; T07-C).
 *
 * The transport is the platform's `webServer`, and the platform's `webServer`
 * authenticates nothing: it matches a path and calls the handler. The fence is
 * therefore **this module's job**, and it is the first thing every handler does —
 * before the board service is touched, before a body is built, before a stream
 * is opened. The check itself is the platform's own: `connection.requestRejection`
 * applies Connection's Host/Origin and browser-token rules and answers `401`,
 * `403` or nothing, so MyWork carries no second copy of the loopback logic.
 *
 * Two board routes read (`GET`, plus `HEAD` for the snapshot) and one writes
 * (`POST …/moves`, B-19); optional owner routes read the pending inbox and answer
 * a decision. Every response is `cache-control: no-store`: a board
 * is live data and a cached copy is a stale board. The write route checks its
 * envelope after the fence and before the board: `415` for a body that is not
 * JSON, `413` past {@link API_BODY_MAX_BYTES}, `400 idempotency-key-required`
 * for a request without an `operationId` — none of them reads any state. The module imports only Node's `http` *types*; the platform
 * services arrive through structural interfaces, so the controller still builds
 * and mounts without them (they are not a dependency, they are an opportunity).
 *
 * Wire contract, for the UI package:
 *
 * - `GET /api/mywork/v1/board/snapshot` → `{ ok: true, value: BoardSnapshot }`.
 * - `GET /api/mywork/v1/events` → `text/event-stream`; each event is
 *   `id: <cursor>` + `data: <BoardEventFrame json>`. A frame never carries cards.
 * - `POST /api/mywork/v1/board/moves` with a `BoardMoveRequest` → `200 { ok:
 *   true, value: BoardMoveResult }` for one drop, `200 { ok: true, value: {
 *   results } }` for a batch (one outcome per drop, B-34); a refused single
 *   drop is `409` (`503` when the board cannot write) with the domain's code.
 * - any failure → `{ ok: false, error: { code, message } }` with a stable `code`
 *   and a message that names no path, stack or secret.
 * - `GET /api/mywork/v1/decisions/pending?workspaceId=...&taskId=...` reads the
 *   owner's scoped inbox; `POST …/decisions/answer` takes `{operationId, command}`.
 *   A competing answer names the already committed winner in `error.details`.
 * - `GET /api/mywork/v1/board/evidence?workspaceId=...&taskId=...&artifactId=...`
 *   (T10) reads one artifact body on demand, after the same fence: the artifact
 *   must belong to the named task **and workspace**, its kind must be on the
 *   reader's text allowlist and its size under the served byte bound. Bodies never
 *   travel in the snapshot.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  API_BODY_MAX_BYTES,
  API_OPERATION_ID_MAX_LENGTH,
  BOARD_MOVE_BATCH_MAX,
  type BoardEventFrame,
  type BoardSnapshot,
  type DropIntent,
  type HumanDecisionCommand,
  type Result,
} from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'
import { parseDropIntent, type BoardMoveOutcome } from './board-commands.ts'
import type { BoardTimers } from './board-read.ts'
import { BOARD_EVIDENCE_ID_MAX_LENGTH, type BoardEvidenceReads } from './board-facts.ts'
import type { AttentionCommands } from './attention-commands.ts'
import { createAttentionRoutes } from './attention-routes.ts'
import { createDecisionDeliveryRoutes } from './decision-delivery-routes.ts'
import type { DecisionDeliveryReads } from './decision-delivery.ts'
import type { HumanDecisionCommands } from './human-decision-commands.ts'

/** Path of the snapshot route. The page is served with `<base href="./">`, so clients drop the leading slash. */
export const BOARD_SNAPSHOT_PATH = '/api/mywork/v1/board/snapshot'

/** Path of the event-stream route. */
export const BOARD_EVENTS_PATH = '/api/mywork/v1/events'

/** Path of the move route (B-19). */
export const BOARD_MOVES_PATH = '/api/mywork/v1/board/moves'
/** Path of the on-demand evidence body read (T10). */
export const BOARD_EVIDENCE_PATH = '/api/mywork/v1/board/evidence'
/** Owner inbox and answer routes (T07-C). */
export const HUMAN_DECISIONS_PENDING_PATH = '/api/mywork/v1/decisions/pending'
export const HUMAN_DECISIONS_ANSWER_PATH = '/api/mywork/v1/decisions/answer'

/** Interval of the SSE keep-alive comment. */
export const BOARD_HEARTBEAT_MS = 15_000

/** Reconnect delay the stream asks the browser for. */
export const BOARD_SSE_RETRY_MS = 5000

/** The slice of the board service the routes use. */
export interface BoardRouteService {
  /** See `BoardReadService.snapshot`. */
  snapshot(): Promise<BoardSnapshot>
  /** See `BoardReadService.current`. */
  current(): BoardEventFrame | undefined
  /** See `BoardReadService.subscribe`. */
  subscribe(listener: (frame: BoardEventFrame) => void, onEnd?: () => void): () => void
}

/** The slice of the command service the move route uses. */
export interface BoardRouteCommands {
  /** Whether the board can write right now. */
  available(): boolean
  /** See `BoardCommandService.move`. */
  move(intent: DropIntent): Promise<BoardMoveOutcome>
  /** See `BoardCommandService.moveMany`. */
  moveMany(intents: readonly DropIntent[]): Promise<readonly BoardMoveOutcome[]>
}

/**
 * The slice of the platform's `connection` service the fence uses.
 *
 * Structural on purpose: the controller may import nothing from the platform but
 * `@deepseek-ai/cordis`, and `HostConnectionHandle.requestRejection` is a plain
 * `(request: { headers }) => 401 | 403 | undefined`.
 */
export interface BoardRouteConnection {
  /**
   * Apply Connection's Host/Origin checks and browser authentication.
   * @param request - the request headers.
   * @returns the rejection status, or `undefined` when the request may proceed.
   */
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** One route, in the shape the platform's `webServer.register` takes. */
export interface BoardWebRoute {
  /** Matched against the pathname verbatim. */
  readonly kind: 'exact'
  /** Absolute pathname. */
  readonly path: string
  /** Owns the whole response, including a held-open stream. */
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

/** Options accepted by {@link createBoardRoutes}. */
export interface BoardRoutesOptions {
  /** The board to serve. It is not touched until the fence has passed. */
  readonly board: BoardRouteService
  /** The platform connection. Absent means the fence cannot run, so every request is refused with `503`. */
  readonly connection: BoardRouteConnection | undefined
  /** Keep-alive interval; default {@link BOARD_HEARTBEAT_MS}. */
  readonly heartbeatMs?: number
  /** Timer seam, so a test drives the keep-alive without real time. */
  readonly timers?: BoardTimers
  /** Most event streams open at once; default {@link BOARD_MAX_STREAMS}. */
  readonly maxStreams?: number
  /** The moves; absent means the board is read-only and the move route answers `503`. */
  readonly commands?: BoardRouteCommands
  /** The same decision commands used by the application; absent leaves these routes unmounted. */
  readonly decisions?: HumanDecisionCommands
  /**
   * The operator attention commands (T08-A); absent leaves the resolve route
   * unmounted, exactly as an absent `decisions` leaves the inbox unmounted.
   */
  readonly attention?: AttentionCommands
  /**
   * The delivery reads the delivery-status route serves (T08-D); absent leaves
   * the route unmounted, like the two surfaces above.
   */
  readonly delivery?: DecisionDeliveryReads
  /**
   * The on-demand evidence body read (T10); absent leaves the evidence route
   * unmounted, so a deployment with no artifact store serves no evidence body.
   */
  readonly evidence?: BoardEvidenceReads
}

/** Default cap on simultaneously open event streams. */
export const BOARD_MAX_STREAMS = 32

/** Stable error codes of the routes' failure envelope. */
type BoardRouteErrorCode =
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

/**
 * Room a batch member's key suffix (`:<index>`) takes, for the largest index a
 * batch can have.
 */
const BATCH_KEY_SUFFIX_LENGTH = `:${String(BOARD_MOVE_BATCH_MAX - 1)}`.length

/** Plain messages, so no failure ever echoes a path, a header or a stack. */
const MESSAGES: Readonly<Record<BoardRouteErrorCode, string>> = Object.freeze({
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

/** The platform timers; the interval is unref'd so an open stream never pins the process. */
const platformTimers: BoardTimers = Object.freeze({
  setInterval(callback: () => void, ms: number): unknown {
    const handle = setInterval(callback, ms)
    handle.unref()
    return handle
  },
  clearInterval(handle: unknown): void {
    clearInterval(handle as NodeJS.Timeout)
  },
})

/** Send a JSON body with the headers every route shares. */
function sendJson(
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

/** Send the failure envelope. */
function sendFailure(
  res: ServerResponse,
  status: number,
  code: BoardRouteErrorCode,
  extra: Readonly<Record<string, string>> = {},
  headOnly = false,
): void {
  sendJson(res, status, { ok: false, error: { code, message: MESSAGES[code] } }, extra, headOnly)
}

/** Why a body could not be read. */
type BodyFailure = 'payload-too-large' | 'invalid-request'

/**
 * Read a request body up to `limit` bytes. A declared length past the limit is
 * refused before a byte is read; a stream that grows past it stops being read
 * at once — the caller answers `413` with `connection: close` and then drops
 * the connection, so a client that keeps streaming costs nothing more.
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

/**
 * How much of an oversize body is still read — and thrown away — after the
 * `413`. Reading a little lets an ordinary client that sent a too-large body
 * get the answer instead of a reset (it is still writing when the answer
 * leaves); stopping at a bound keeps a client that streams forever from costing
 * anything more.
 */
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

/** The JSON envelope shared by owner commands, after their authentication fence. */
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
 * HTTP status of a move's answer: `503` when the board cannot write, `400` for
 * an intent that contradicts itself (the client built it wrong), `409` for a
 * move the board's state refuses.
 */
function statusOf(outcome: BoardMoveOutcome | Result<unknown>): number {
  if (outcome.ok) return 200
  if (outcome.error.code === 'ADAPTER_UNAVAILABLE') return 503
  return outcome.error.code === 'CONTRACT_MISMATCH' ? 400 : 409
}

/** Header value as a single string. */
function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : (value as string | undefined)
}

/** The cursor the client already holds: `?after=` first, then the `Last-Event-ID` the browser resends. */
function resumeCursorOf(req: IncomingMessage): string | undefined {
  try {
    const after = new URL(req.url ?? '/', 'http://localhost').searchParams.get('after')
    if (after !== null && after !== '') return after
  } catch {
    // An unparsable URL carries no cursor.
  }
  const last = headerOf(req, 'last-event-id')
  return last === undefined || last === '' ? undefined : last
}

/**
 * The fence: run the platform's trust check before anything else.
 *
 * Fails **closed**: with no connection service there is nothing to authenticate
 * against, and a check that throws is a check that did not pass. Returns `true`
 * only when the request may proceed; otherwise the response is already sent.
 */
function passesFence(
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

/**
 * Build the board's two routes.
 *
 * Handler order is fixed, and the order is the security argument:
 * method → fence → board. A request that is not a `GET` (or snapshot `HEAD`) is
 * answered `405` before anything else; a request the platform would reject is
 * answered `401`/`403` before the board service is called even once; only then
 * does the board run.
 *
 * The stream is written so that nothing is lost between "what the client has"
 * and "what is live now": the listener is attached **before** the initial frame
 * is chosen, and a frame is written only when its cursor differs from the last
 * one the client holds, so the same cursor is never sent twice and a reconnect
 * with `?after=<current cursor>` (or `Last-Event-ID`) receives no initial frame.
 * Teardown is one idempotent function wired to both the request's and the
 * response's `close`, so the interval is cleared and the subscription released
 * exactly once however the connection ends.
 * @param options - the board, the connection and optional seams.
 */
export function createBoardRoutes(options: BoardRoutesOptions): readonly BoardWebRoute[] {
  return createBoardRouteSet(options).routes
}

/** The routes plus the handle that ends every stream they hold open. */
export interface BoardRouteSet {
  /** The routes, for `webServer.register`. */
  readonly routes: readonly BoardWebRoute[]
  /**
   * End every open event stream now. Unregistering a route only removes it from
   * the server's table; a response already held open would otherwise keep its
   * keep-alive running against a board that no longer publishes.
   */
  closeAll(): void
  /** Number of event streams currently open. */
  openStreams(): number
}

/**
 * Build the routes with a registry of their open streams (see
 * {@link createBoardRoutes} for the handler contract).
 * @param options - the board, the connection and optional seams.
 */
export function createBoardRouteSet(options: BoardRoutesOptions): BoardRouteSet {
  const { board, connection } = options
  const heartbeatMs = options.heartbeatMs ?? BOARD_HEARTBEAT_MS
  const timers = options.timers ?? platformTimers
  const maxStreams = options.maxStreams ?? BOARD_MAX_STREAMS
  /** Each open stream's ending function. */
  const open = new Set<() => void>()

  const snapshot: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: BOARD_SNAPSHOT_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const head = req.method === 'HEAD'
      if (req.method !== 'GET' && !head) {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'GET, HEAD' })
        return
      }
      if (!passesFence(connection, req, res, head)) return
      try {
        const value = await board.snapshot()
        sendJson(res, 200, { ok: true, value }, {}, head)
      } catch {
        // The service turns an unreadable graph into a degraded snapshot, so an
        // exception here is a defect; it is reported without its message.
        sendFailure(res, 500, 'internal', {}, head)
      }
    },
  })

  const events: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: BOARD_EVENTS_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'GET') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'GET' })
        return
      }
      if (!passesFence(connection, req, res, false)) return
      if (open.size >= maxStreams) {
        // One person's tabs need a handful; an unbounded count is a resource leak
        // waiting for a client in a loop.
        sendFailure(res, 503, 'busy')
        return
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })

      let closed = false
      let held = resumeCursorOf(req)
      let heartbeat: unknown
      let unsubscribe: (() => void) | undefined

      const close = (): void => {
        if (closed) return
        closed = true
        open.delete(end)
        if (heartbeat !== undefined) timers.clearInterval(heartbeat)
        unsubscribe?.()
        unsubscribe = undefined
      }
      /** End the stream from this side: the browser sees the close and reconnects. */
      const end = (): void => {
        close()
        try {
          res.end()
        } catch {
          // A response that is already gone has nothing left to end.
        }
      }
      open.add(end)
      const write = (chunk: string): boolean => {
        if (closed) return false
        try {
          if (res.write(chunk) !== false) return true
        } catch {
          // A failed or backpressured stream reconnects through the current snapshot.
        }
        close()
        res.destroy()
        return false
      }
      const send = (frame: BoardEventFrame): void => {
        if (closed || frame.cursor === held) return
        held = frame.cursor
        write(`id: ${frame.cursor}\ndata: ${JSON.stringify(frame)}\n\n`)
      }

      req.once('close', close)
      res.once('close', close)
      if (!write(`retry: ${String(BOARD_SSE_RETRY_MS)}\n\n`)) return
      // A board that stops (the controller unloading) ends the stream with it.
      unsubscribe = board.subscribe(send, end)
      // `subscribe` may have run listeners synchronously or the stream may have
      // closed in between; keep the invariant that a closed stream holds nothing.
      if (closed) {
        unsubscribe()
        unsubscribe = undefined
        return
      }
      heartbeat = timers.setInterval(() => write(': ping\n\n'), heartbeatMs)

      let frame = board.current()
      if (frame === undefined) {
        // Nothing has been read yet: the first read produces the first frame.
        try {
          await board.snapshot()
        } catch {
          // The listener or a later poll delivers whatever becomes available.
        }
        frame = board.current()
      }
      if (frame !== undefined) send(frame)
    },
  })

  const moves: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: BOARD_MOVES_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'POST') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'POST' })
        return
      }
      if (!passesFence(connection, req, res, false)) return
      const body = await readJsonObject(req, res)
      if (body === undefined) return
      const request = body as { operationId?: unknown; intent?: unknown; intents?: unknown }
      const operationId = typeof request.operationId === 'string' ? request.operationId.trim() : ''
      if (operationId === '') {
        sendFailure(res, 400, 'idempotency-key-required')
        return
      }
      // One drop or a batch, never both.
      const single = request.intent !== undefined
      const raw = single ? [request.intent] : request.intents
      if (single === (request.intents !== undefined) || !Array.isArray(raw) || raw.length === 0 || raw.length > BOARD_MOVE_BATCH_MAX) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      // A batch member is keyed `<request key>:<index>`, so the request key must
      // leave room for the longest suffix: a member key past the limit would be
      // refused as malformed after the batch was half accepted.
      const room = single ? API_OPERATION_ID_MAX_LENGTH : API_OPERATION_ID_MAX_LENGTH - BATCH_KEY_SUFFIX_LENGTH
      if (operationId.length > room) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const intents: DropIntent[] = []
      for (const [index, item] of raw.entries()) {
        // The request's key IS the idempotency key: an intent may repeat it (or,
        // in a batch, its own member key), never name a different one — a second
        // key would be the real one, and the request's would never be recorded.
        const expected = single ? operationId : `${operationId}:${String(index)}`
        const own = item !== null && typeof item === 'object' && !Array.isArray(item)
          ? (item as { operationId?: unknown }).operationId
          : undefined
        if (own !== undefined && (typeof own !== 'string' || own.trim() !== expected)) {
          sendFailure(res, 400, 'operation-id-mismatch')
          return
        }
        const keyed = item !== null && typeof item === 'object' && !Array.isArray(item)
          ? { ...(item as object), operationId: expected }
          : item
        const intent = parseDropIntent(keyed)
        if (intent === undefined) {
          sendFailure(res, 400, 'invalid-request')
          return
        }
        intents.push(intent)
      }
      const commands = options.commands
      if (commands === undefined || !commands.available()) {
        sendFailure(res, 503, 'unavailable')
        return
      }
      try {
        if (single) {
          const [intent] = intents
          const outcome = await commands.move(intent as DropIntent)
          sendJson(res, statusOf(outcome), outcome)
          return
        }
        const results = await commands.moveMany(intents)
        sendJson(res, 200, { ok: true, value: { results } })
      } catch {
        sendFailure(res, 500, 'internal')
      }
    },
  })

  // The on-demand evidence body read (T10). One artifact per request, scoped to
  // the task the caller names, limited to a text-kind allowlist and to a byte
  // bound inside the reader; the fence runs before the store is touched, exactly
  // as on every other route. Unmounted when the deployment composed no reader, so
  // a deployment with no artifact store keeps the envelope it had.
  const evidenceRoutes: readonly BoardWebRoute[] = options.evidence === undefined
    ? []
    : [Object.freeze({
        kind: 'exact' as const,
        path: BOARD_EVIDENCE_PATH,
        async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
          if (req.method !== 'GET') {
            sendFailure(res, 405, 'method-not-allowed', { allow: 'GET' })
            return
          }
          if (!passesFence(connection, req, res, false)) return
          const evidence = options.evidence
          if (evidence === undefined) {
            sendFailure(res, 503, 'unavailable')
            return
          }
          let params: URLSearchParams
          try {
            params = new URL(req.url ?? '/', 'http://localhost').searchParams
          } catch {
            sendFailure(res, 400, 'invalid-request')
            return
          }
          // Exactly one value per parameter: a duplicated parameter is ambiguous,
          // and an id past the stored-id bound cannot name an artifact. The
          // workspace is required too (T10, review fix F5): the evidence store is
          // shared per DSH home, so a task id alone is not a sufficient scope.
          if (
            params.getAll('artifactId').length !== 1
            || params.getAll('taskId').length !== 1
            || params.getAll('workspaceId').length !== 1
          ) {
            sendFailure(res, 400, 'invalid-request')
            return
          }
          const artifactId = params.get('artifactId') ?? ''
          const taskId = params.get('taskId') ?? ''
          const workspaceId = params.get('workspaceId') ?? ''
          if (
            artifactId === '' || taskId === '' || workspaceId === ''
            || artifactId.length > BOARD_EVIDENCE_ID_MAX_LENGTH
            || taskId.length > BOARD_EVIDENCE_ID_MAX_LENGTH
            || workspaceId.length > BOARD_EVIDENCE_ID_MAX_LENGTH
          ) {
            sendFailure(res, 400, 'invalid-request')
            return
          }
          let outcome: ReturnType<BoardEvidenceReads['read']>
          try {
            outcome = evidence.read({ taskId, workspaceId, artifactId })
          } catch {
            sendFailure(res, 500, 'internal')
            return
          }
          if (outcome.ok) {
            sendJson(res, 200, { ok: true, value: outcome.value })
            return
          }
          switch (outcome.code) {
            case 'not-found': sendFailure(res, 404, 'not-found'); return
            case 'forbidden': sendFailure(res, 403, 'forbidden'); return
            case 'kind-not-allowed': sendFailure(res, 403, 'evidence-kind-not-allowed'); return
            case 'payload-too-large': sendFailure(res, 413, 'payload-too-large'); return
            case 'not-text': sendFailure(res, 415, 'unsupported-media-type'); return
            case 'unavailable': sendFailure(res, 503, 'unavailable'); return
          }
        },
      })]

  const decisionRoutes: BoardWebRoute[] = []
  const decisions = options.decisions
  if (decisions !== undefined) {
    decisionRoutes.push(Object.freeze({
      kind: 'exact', path: HUMAN_DECISIONS_PENDING_PATH,
      async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (req.method !== 'GET') {
          sendFailure(res, 405, 'method-not-allowed', { allow: 'GET' })
          return
        }
        if (!passesFence(connection, req, res, false)) return
        try {
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams
          const workspaceId = params.get('workspaceId') ?? ''
          if (params.getAll('workspaceId').length !== 1 || params.getAll('taskId').length > 1) {
            sendFailure(res, 400, 'invalid-request')
            return
          }
          const outcome = decisions.pending(workspaceId, defineOperationMeta({
            operationId: 'human-decisions:pending', correlationId: 'human-decisions-http',
          }), params.get('taskId') ?? undefined)
          sendJson(res, statusOf(outcome), outcome)
        } catch {
          sendFailure(res, 500, 'internal')
        }
      },
    }), Object.freeze({
      kind: 'exact', path: HUMAN_DECISIONS_ANSWER_PATH,
      async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (req.method !== 'POST') {
          sendFailure(res, 405, 'method-not-allowed', { allow: 'POST' })
          return
        }
        if (!passesFence(connection, req, res, false)) return
        const body = await readJsonObject(req, res)
        if (body === undefined) return
        const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : ''
        if (operationId === '') {
          sendFailure(res, 400, 'idempotency-key-required')
          return
        }
        if (operationId.length > API_OPERATION_ID_MAX_LENGTH
          || Object.keys(body).some(key => key !== 'operationId' && key !== 'command')
          || body.command === null || typeof body.command !== 'object' || Array.isArray(body.command)) {
          sendFailure(res, 400, 'invalid-request')
          return
        }
        try {
          // Connection authenticates this owner route; the body cannot name its principal.
          const outcome = await decisions.answer(body.command as HumanDecisionCommand, { kind: 'owner', id: 'owner' },
            defineOperationMeta({ operationId, correlationId: 'human-decisions-http' }))
          const status = !outcome.ok && outcome.error.code === 'SECURITY_DENIED' ? 403 : statusOf(outcome)
          sendJson(res, status, outcome.ok ? outcome : { ok: false, error: {
            code: outcome.error.code, message: outcome.error.message,
            ...(outcome.error.code === 'GATE_ALREADY_ANSWERED' ? { details: outcome.error.details } : {}),
          } })
        } catch {
          sendFailure(res, 500, 'internal')
        }
      },
    }))
  }

  // The operator attention route (T08-A): one handler, HTTP as its adapter.
  // Unmounted when the deployment composed no attention command surface, so a
  // read-only board keeps the three-route envelope it had.
  const attentionRoutes: readonly BoardWebRoute[] = options.attention === undefined
    ? []
    : createAttentionRoutes({ connection, attention: options.attention })
  // The delivery-status read (T08-D): the operator's view of one answer's
  // delivery row. Unmounted when the deployment composed no delivery pass, so a
  // deployment that never delivers an answer keeps no route that could report one.
  const deliveryRoutes: readonly BoardWebRoute[] = options.delivery === undefined
    ? []
    : createDecisionDeliveryRoutes({ connection, deliveries: options.delivery })

  return Object.freeze({
    routes: Object.freeze([snapshot, events, moves, ...evidenceRoutes, ...decisionRoutes, ...attentionRoutes, ...deliveryRoutes]),
    closeAll(): void {
      for (const end of [...open]) end()
    },
    openStreams: () => open.size,
  })
}
