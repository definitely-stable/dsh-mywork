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
 * - `GET /api/mywork/v1/board/task?taskId=...` → `{ ok: true, value:
 *   BoardTaskAvailability }`; the graph's own `archived`/`absent`/`unknown`
 *   answer for a deep-linked task outside the snapshot (D-31-4).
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
  API_OPERATION_ID_MAX_LENGTH,
  BOARD_MOVE_BATCH_MAX,
  type BoardEventFrame,
  type BoardSnapshot,
  type BoardTaskAvailability,
  type DiagnosticReport,
  type DropIntent,
  type HumanDecisionCommand,
} from '@dsh-mywork/contracts'
import { defineOperationMeta } from '@dsh-mywork/core'
import { parseDropIntent, type BoardMoveOutcome } from './board-commands.ts'
import type { BoardTimers } from './board-read.ts'
import { isTimerBudget } from './board-read.ts'
import { BOARD_EVIDENCE_ID_MAX_LENGTH, type BoardEvidenceReads } from './board-facts.ts'
import type { AttentionCommands } from './attention-commands.ts'
import { createAttentionRoutes } from './attention-routes.ts'
import { createDecisionDeliveryRoutes } from './decision-delivery-routes.ts'
import {
  headerOf,
  passesFence,
  readJsonObject,
  sendFailure,
  sendJson,
  statusOfOutcome as statusOf,
  type BoardRouteConnection,
} from './http-envelope.ts'
import {
  createPublishRoutes,
  type EvidencePublishCommandHandler,
} from './publish-routes.ts'
import {
  createWorkAcceptanceRoutes,
  type WorkAcceptanceRerequestHandler,
} from './work-acceptance-routes.ts'
import type { DecisionDeliveryReads } from './decision-delivery.ts'
import type { HumanDecisionCommands } from './human-decision-commands.ts'

export type { BoardRouteConnection } from './http-envelope.ts'
export { EVIDENCE_PUBLISH_PATH, type EvidencePublishCommandHandler } from './publish-routes.ts'
export {
  WORK_ACCEPTANCE_REREQUEST_PATH,
  type WorkAcceptanceRerequestHandler,
} from './work-acceptance-routes.ts'

/** Path of the snapshot route. The page is served with `<base href="./">`, so clients drop the leading slash. */
export const BOARD_SNAPSHOT_PATH = '/api/mywork/v1/board/snapshot'

/** Path of the event-stream route. */
export const BOARD_EVENTS_PATH = '/api/mywork/v1/events'

/** Path of the deep-linked task availability route (T10, D-31-4). */
export const BOARD_TASK_PATH = '/api/mywork/v1/board/task'

/** Path of the move route (B-19). */
export const BOARD_MOVES_PATH = '/api/mywork/v1/board/moves'
/** Path of the on-demand evidence body read (T10). */
export const BOARD_EVIDENCE_PATH = '/api/mywork/v1/board/evidence'
/** Owner inbox and answer routes (T07-C). */
export const HUMAN_DECISIONS_PENDING_PATH = '/api/mywork/v1/decisions/pending'
export const HUMAN_DECISIONS_ANSWER_PATH = '/api/mywork/v1/decisions/answer'

/** Read-only controller diagnostics (T17). */
export const DOCTOR_PATH = '/api/mywork/v1/doctor'

/** Interval of the SSE keep-alive comment. */
export const BOARD_HEARTBEAT_MS = 15_000

/** Reconnect delay the stream asks the browser for. */
export const BOARD_SSE_RETRY_MS = 5000

/**
 * How long a stream may stay blocked before it is ended so the client
 * reconnects to a fresh snapshot (T11). While blocked, at most one latest
 * invalidation frame is kept: bytes are bounded by that frame and time by this
 * budget, instead of an unbounded response buffer or an immediate close.
 */
export const BOARD_SSE_MAX_STALL_MS = 30_000

/**
 * The slice of the board service the routes use.
 */
export interface BoardRouteService {
  /** See `BoardReadService.snapshot`. */
  snapshot(): Promise<BoardSnapshot>
  /** See `BoardReadService.current`. */
  current(): BoardEventFrame | undefined
  /** See `BoardReadService.subscribe`. */
  subscribe(listener: (frame: BoardEventFrame) => void, onEnd?: () => void): () => void
  /** See `BoardReadService.taskAvailability`; absent in a read-only test double. */
  taskAvailability?(taskId: string): Promise<BoardTaskAvailability>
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
  /**
   * How long a blocked event stream waits for `drain` before it is ended;
   * default {@link BOARD_SSE_MAX_STALL_MS}. A test may shorten it; production
   * uses the constant.
   */
  readonly maxStallMs?: number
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
  /** Live findings from the controller's read-only doctor. */
  readonly doctor?: () => readonly DiagnosticReport[]
  /** Operator evidence publish command handler (T17). */
  readonly publish?: EvidencePublishCommandHandler
  /** Operator work-acceptance re-request handler (T09); absent means no route. */
  readonly rerequest?: WorkAcceptanceRerequestHandler
}

/** Default cap on simultaneously open event streams. */
export const BOARD_MAX_STREAMS = 32

/**
 * Room a batch member's key suffix (`:<index>`) takes, for the largest index a
 * batch can have.
 */
const BATCH_KEY_SUFFIX_LENGTH = `:${String(BOARD_MOVE_BATCH_MAX - 1)}`.length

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
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms)
    handle.unref()
    return handle
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout)
  },
})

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
  // A one-shot handle must go back to the timer that minted it. A seam with
  // only one of the pair gets the platform pair, exactly as board-read does.
  const oneShot = timers.setTimeout !== undefined && timers.clearTimeout !== undefined ? timers : platformTimers
  const maxStreams = options.maxStreams ?? BOARD_MAX_STREAMS
  const maxStallMs = options.maxStallMs ?? BOARD_SSE_MAX_STALL_MS
  if (!isTimerBudget(maxStallMs)) {
    throw new TypeError(`dsh-mywork: maxStallMs must be a positive timer budget, received ${JSON.stringify(options.maxStallMs)}`)
  }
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

  // D-31-4: a deep link outside the snapshot asks the graph where the task
  // stands. The route is read-only and never implies `archived`: only the
  // graph's optional `lookup` can say that.
  const task: BoardWebRoute = Object.freeze({
    kind: 'exact',
    path: BOARD_TASK_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'GET') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'GET' })
        return
      }
      if (!passesFence(connection, req, res, false)) return
      let params: URLSearchParams
      try {
        params = new URL(req.url ?? '/', 'http://localhost').searchParams
      } catch {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      if (params.getAll('taskId').length !== 1) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      const taskId = (params.get('taskId') ?? '').trim()
      if (taskId === '' || taskId.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(taskId)) {
        sendFailure(res, 400, 'invalid-request')
        return
      }
      try {
        const value = board.taskAvailability === undefined
          ? Object.freeze({ taskId, state: 'unknown', source: 'none', reason: 'lookup-unsupported' })
          : await board.taskAvailability(taskId)
        sendJson(res, 200, { ok: true, value })
      } catch {
        sendFailure(res, 500, 'internal')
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
      /**
       * Backpressure (T11): a stream that pushed past its high-water mark keeps
       * at most one latest invalidation. The response buffer already holds the
       * chunk whose `write()` returned false; replacing that one pending frame
       * bounds our own queue to one frame. `stall` ends the stream when the
       * client has not drained within {@link BOARD_SSE_MAX_STALL_MS}.
       */
      let blocked = false
      let pending: { readonly cursor: string; readonly chunk: string } | undefined
      let stall: unknown

      const clearStall = (): void => {
        if (stall === undefined) return
        oneShot.clearTimeout?.(stall)
        stall = undefined
      }
      const close = (): void => {
        if (closed) return
        closed = true
        pending = undefined
        open.delete(end)
        clearStall()
        if (heartbeat !== undefined) timers.clearInterval(heartbeat)
        res.off?.('drain', flush)
        unsubscribe?.()
        unsubscribe = undefined
      }
      /** End the stream from this side: the browser sees the close and reconnects. */
      const end = (): void => {
        const wasBlocked = blocked
        close()
        try {
          res.end()
        } catch {
          // A response that is already gone has nothing left to end.
        }
        if (wasBlocked) {
          // A peer that never reads would otherwise keep the FD after `end()`
          // queued its FIN. Disposal (`closeAll`) and the stall path both take
          // this branch (T11 review).
          try {
            res.destroy()
          } catch {
            // Already gone.
          }
        }
      }
      open.add(end)
      const armStall = (): void => {
        if (stall !== undefined || closed) return
        const set = oneShot.setTimeout
        if (set === undefined) return
        stall = set(() => {
          stall = undefined
          end()
          // `end()` queues a FIN behind bytes the peer never reads; a stalled
          // socket must be released too, or a slow authenticated client could
          // hold an FD after the stream left `openStreams()` (T11 review M4).
          try {
            res.destroy()
          } catch {
            // Already gone.
          }
        }, maxStallMs)
      }
      const write = (chunk: string): boolean => {
        if (closed) return false
        try {
          if (res.write(chunk) !== false) {
            clearStall()
            blocked = false
            return true
          }
        } catch {
          // A failed stream reconnects through the current snapshot.
          close()
          res.destroy()
          return false
        }
        // The chunk is accepted into the response buffer; from here on we do not
        // grow it. `drain` sends the one frame that arrived meanwhile.
        blocked = true
        armStall()
        return false
      }
      /**
       * Deliver the one frame kept while blocked. A `write()` that answers false
       * again only re-arms the same bound: the chunk it accepted is already in
       * the buffer and is not queued twice.
       */
      const flush = (): void => {
        if (closed || !blocked) return
        blocked = false
        clearStall()
        const next = pending
        pending = undefined
        if (next === undefined) return
        held = next.cursor
        write(next.chunk)
      }
      const send = (frame: BoardEventFrame): void => {
        if (closed || frame.cursor === held) return
        const chunk = `id: ${frame.cursor}\ndata: ${JSON.stringify(frame)}\n\n`
        if (blocked) {
          // One latest invalidation, not a queue: the next cursor replaces the
          // previous pending one, so bytes stay bounded by a single frame.
          pending = { cursor: frame.cursor, chunk }
          return
        }
        held = frame.cursor
        write(chunk)
      }

      req.once('close', close)
      res.once('close', close)
      res.on?.('drain', flush)
      if (!write(`retry: ${String(BOARD_SSE_RETRY_MS)}\n\n`) && closed) return
      // A board that stops (the controller unloading) ends the stream with it.
      unsubscribe = board.subscribe(send, end)
      // `subscribe` may have run listeners synchronously or the stream may have
      // closed in between; keep the invariant that a closed stream holds nothing.
      if (closed) {
        unsubscribe()
        unsubscribe = undefined
        return
      }
      heartbeat = timers.setInterval(() => {
        // A blocked stream has no room for a keep-alive; its stall timer is the
        // only thing that should decide its fate.
        if (!blocked) write(': ping\n\n')
      }, heartbeatMs)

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
  const doctor = options.doctor
  const doctorRoutes: readonly BoardWebRoute[] = doctor === undefined ? [] : [Object.freeze({
    kind: 'exact',
    path: DOCTOR_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'GET') {
        sendFailure(res, 405, 'method-not-allowed', { allow: 'GET' })
        return
      }
      if (!passesFence(connection, req, res, false)) return
      try {
        sendJson(res, 200, { ok: true, value: doctor() })
      } catch {
        sendFailure(res, 500, 'internal')
      }
    },
  })]

  const publishRoutes: readonly BoardWebRoute[] = options.publish === undefined
    ? []
    : createPublishRoutes({ connection, publish: options.publish })
  const rerequestRoutes: readonly BoardWebRoute[] = options.rerequest === undefined
    ? []
    : createWorkAcceptanceRoutes({ connection, rerequest: options.rerequest })

  return Object.freeze({
    routes: Object.freeze([snapshot, task, events, moves, ...evidenceRoutes, ...decisionRoutes, ...attentionRoutes, ...deliveryRoutes, ...doctorRoutes, ...publishRoutes, ...rerequestRoutes]),
    closeAll(): void {
      for (const end of [...open]) end()
    },
    openStreams: () => open.size,
  })
}
