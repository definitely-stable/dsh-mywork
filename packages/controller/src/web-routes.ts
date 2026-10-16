/**
 * HTTP and SSE routes of the live read-only board (ADR-029; B-15, B-20).
 *
 * The transport is the platform's `webServer`, and the platform's `webServer`
 * authenticates nothing: it matches a path and calls the handler. The fence is
 * therefore **this module's job**, and it is the first thing every handler does —
 * before the board service is touched, before a body is built, before a stream
 * is opened. The check itself is the platform's own: `connection.requestRejection`
 * applies Connection's Host/Origin and browser-token rules and answers `401`,
 * `403` or nothing, so MyWork carries no second copy of the loopback logic.
 *
 * Both routes are read-only (`GET`, plus `HEAD` for the snapshot), and every
 * response is `cache-control: no-store`: a board is live data and a cached copy
 * is a stale board. The module imports only Node's `http` *types*; the platform
 * services arrive through structural interfaces, so the controller still builds
 * and mounts without them (they are not a dependency, they are an opportunity).
 *
 * Wire contract, for the UI package:
 *
 * - `GET /api/mywork/v1/board/snapshot` → `{ ok: true, value: BoardSnapshot }`.
 * - `GET /api/mywork/v1/events` → `text/event-stream`; each event is
 *   `id: <cursor>` + `data: <BoardEventFrame json>`. A frame never carries cards.
 * - any failure → `{ ok: false, error: { code, message } }` with a stable `code`
 *   and a message that names no path, stack or secret.
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BoardEventFrame, BoardSnapshot } from '@dsh-mywork/contracts'
import type { BoardTimers } from './board-read.ts'

/** Path of the snapshot route. The page is served with `<base href="./">`, so clients drop the leading slash. */
export const BOARD_SNAPSHOT_PATH = '/api/mywork/v1/board/snapshot'

/** Path of the event-stream route. */
export const BOARD_EVENTS_PATH = '/api/mywork/v1/events'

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
}

/** Default cap on simultaneously open event streams. */
export const BOARD_MAX_STREAMS = 32

/** Stable error codes of the routes' failure envelope. */
type BoardRouteErrorCode = 'method-not-allowed' | 'unauthorized' | 'forbidden' | 'unavailable' | 'busy' | 'internal'

/** Plain messages, so no failure ever echoes a path, a header or a stack. */
const MESSAGES: Readonly<Record<BoardRouteErrorCode, string>> = Object.freeze({
  'method-not-allowed': 'this route only answers GET',
  unauthorized: 'the request is not authenticated',
  forbidden: 'the request is not allowed',
  unavailable: 'the board cannot authenticate requests right now',
  busy: 'too many board streams are open',
  internal: 'the board could not be read',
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
  /** The two routes, for `webServer.register`. */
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
      const write = (chunk: string): void => {
        if (closed) return
        try {
          res.write(chunk)
        } catch {
          close()
        }
      }
      const send = (frame: BoardEventFrame): void => {
        if (closed || frame.cursor === held) return
        held = frame.cursor
        write(`id: ${frame.cursor}\ndata: ${JSON.stringify(frame)}\n\n`)
      }

      req.once('close', close)
      res.once('close', close)
      write(`retry: ${String(BOARD_SSE_RETRY_MS)}\n\n`)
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

  return Object.freeze({
    routes: Object.freeze([snapshot, events]),
    closeAll(): void {
      for (const end of [...open]) end()
    },
    openStreams: () => open.size,
  })
}
