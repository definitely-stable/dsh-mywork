/**
 * The board's moves: what is being dragged, the move sheet, the moves in
 * flight, and the last answer (B-34, B-35).
 *
 * Interaction state, not view state and not data. It is transient — a drag or
 * an open sheet must not survive a reload the way the focused lane does — so it
 * lives here, in an external store read through `useSyncExternalStore`, and not
 * in the persisted slot store or in component state.
 *
 * Nothing here writes a placement. A gesture becomes a {@link DropIntent}
 * (`board/moves.ts`), the intent is POSTed with a fresh `operationId`, and the
 * board changes only when the server's next snapshot says so. A refused move is
 * shown with its code's words, and a stale one re-reads the board.
 * @module
 */

import type { BoardCard, BoardSnapshot, EpochMs, RezoneTarget } from '@dsh-mywork/contracts'
import type { BoardFeed } from './feed.ts'
import { intentFor, needsReason, stepPoint, zoneRevision, type DropPoint, type DropVerdict } from './board/moves.ts'

/** Move route, relative to the page base. */
export const MOVES_URL = 'api/mywork/v1/board/moves'

/**
 * How long the polite "moved" announcement stays in the live region. A refusal
 * stays until it is dismissed or the next move replaces it: an alert that
 * vanishes on a timer can be gone before it is read.
 */
export const NOTICE_MS = 8000

/** Codes the panel has words for; anything else reads as `other`. */
export const KNOWN_REFUSALS: readonly string[] = Object.freeze([
  'STALE_COLUMN_REVISION',
  'STALE_REVISION',
  'TASK_CONFLICT',
  'ADMISSION_REQUIRED',
  'TARGET_STATE_REQUIRED',
  'REASON_REQUIRED',
  'ADAPTER_UNAVAILABLE',
  'offline',
  'partial',
])

/** The move sheet: the keyboard's menu, or the step a drop needs to finish. */
export interface MoveSheet {
  /** Card being moved. */
  readonly taskId: string
  /** States to choose from; the whole menu, or the candidates of an ambiguous drop. */
  readonly states: readonly RezoneTarget[]
  /** Chosen target, once picked; the sheet then asks for the reason. */
  readonly chosen?: RezoneTarget
  /** Where the card lands, when a drop named it. */
  readonly point: DropPoint
  /** True when the sheet came from the keyboard menu and offers the reorder steps too. */
  readonly menu: boolean
  /** Zone revision the gesture observed when the sheet opened; the intent carries it. */
  readonly observed: number
  /** Reason being typed. */
  readonly reason: string
}

/** The last answer of the server. */
export interface MoveNotice {
  /** `moved` is announced politely; `refused` is an alert. */
  readonly kind: 'moved' | 'refused'
  /** Card the answer is about. */
  readonly taskId: string
  /** Refusal code (`KNOWN_REFUSALS`, else `other`); for `moved`, the state reached. */
  readonly code: string
  /** Clock reading of the answer; a newer notice replaces it. */
  readonly at: EpochMs
}

/** What the components read. Replaced, never mutated. */
export interface MovesState {
  /** Card being dragged. */
  readonly dragging?: string
  /** The open sheet. */
  readonly sheet?: MoveSheet
  /** Cards with a move in flight. */
  readonly pending: readonly string[]
  /** The last answer. */
  readonly notice?: MoveNotice
  /** Card whose move control should take focus back once its sheet is gone. */
  readonly returnFocus?: string
}

/** The browser facilities the moves need, injectable for tests. */
export interface MovesEnvironment {
  /** POST a JSON body; resolves with the status and the parsed body (or `undefined`). */
  readonly post: (url: string, body: unknown) => Promise<{ readonly status: number; readonly body: unknown }>
  /** A fresh idempotency key. */
  readonly operationId: () => string
  readonly now: () => EpochMs
  readonly setTimeout: (callback: () => void, ms: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

/** The moves' public face. */
export interface BoardMoves {
  getState(): MovesState
  subscribe(listener: () => void): () => void
  /** A drag started on a card. */
  beginDrag(taskId: string): void
  /** The drag ended, dropped or not. */
  endDrag(): void
  /**
   * A card was dropped where `verdict` says. A reorder or a single target that
   * needs no reason is sent at once; otherwise the sheet asks.
   */
  drop(card: BoardCard, verdict: DropVerdict, point: DropPoint): void
  /** Open the move menu of a card (keyboard `M`, or its move button). */
  openMenu(card: BoardCard): void
  /** Close the sheet without moving. */
  closeSheet(): void
  /** Pick a target in the sheet; sends at once unless a reason is needed. */
  choose(state: RezoneTarget): void
  /** Type the reason. */
  setReason(text: string): void
  /** Send the sheet's move with its reason. */
  confirm(): void
  /** Move a card one step up or down inside its zone. */
  step(card: BoardCard, laneCards: readonly BoardCard[], direction: -1 | 1): void
  /** Hide the notice. */
  dismiss(): void
  /** The view moved focus back to the card; forget the request. */
  focusReturned(): void
  /** Cancel timers; idempotent. */
  stop(): void
}

/** The browser's own facilities. */
export function browserMovesEnvironment(): MovesEnvironment {
  return {
    async post(url, body) {
      const response = await globalThis.fetch(url, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      let parsed: unknown
      try {
        parsed = await response.json()
      } catch {
        parsed = undefined
      }
      return { status: response.status, body: parsed }
    },
    operationId: () => `mw-${globalThis.crypto.randomUUID()}`,
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as number),
  }
}

/**
 * The refusal code of an answer body, folded onto the codes the panel has words
 * for. A refusal that says the state did change (`details.stateChanged`) is
 * `partial`: the card moved and only its place was lost, which "did not move"
 * would misreport.
 */
function codeOf(body: unknown): string {
  const error = (body as { error?: { code?: unknown; details?: { stateChanged?: unknown } } } | undefined)?.error
  if (error?.details?.stateChanged === true) return 'partial'
  const code = error?.code
  return typeof code === 'string' && KNOWN_REFUSALS.includes(code) ? code : 'other'
}

/**
 * Create the moves over a feed: the feed supplies the snapshot a gesture is
 * decided on, and is refreshed after every answer.
 * @param feed - the board's data feed.
 * @param env - browser facilities.
 */
export function createBoardMoves(feed: BoardFeed, env: MovesEnvironment): BoardMoves {
  let state: MovesState = Object.freeze({ pending: Object.freeze([]) })
  const listeners = new Set<() => void>()
  let noticeTimer: unknown

  const publish = (next: Partial<{ [K in keyof MovesState]: MovesState[K] | undefined }>): void => {
    const merged = Object.entries({ ...state, ...next }).filter(([, value]) => value !== undefined)
    state = Object.freeze(Object.fromEntries(merged)) as unknown as MovesState
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One broken subscriber must not starve the others.
      }
    }
  }

  const notify = (notice: MoveNotice): void => {
    if (noticeTimer !== undefined) env.clearTimeout(noticeTimer)
    noticeTimer = undefined
    publish({ notice })
    if (notice.kind !== 'moved') return
    noticeTimer = env.setTimeout(() => {
      noticeTimer = undefined
      if (state.notice === notice) publish({ notice: undefined })
    }, NOTICE_MS)
  }

  const cardOf = (snapshot: BoardSnapshot | undefined, taskId: string): BoardCard | undefined =>
    snapshot?.zones.flatMap(zone => zone.cards).find(card => card.taskId === taskId)

  /**
   * Send one move; the card stays where it is until the server's snapshot moves
   * it. `observed` is the zone revision the gesture saw.
   */
  const send = async (
    card: BoardCard,
    choice: { readonly toState?: RezoneTarget; readonly reason?: string } & DropPoint,
    observed?: number,
  ): Promise<void> => {
    const snapshot = feed.getState().snapshot
    if (snapshot === undefined || state.pending.includes(card.taskId)) return
    const operationId = env.operationId()
    const intent = intentFor(snapshot, card, choice, operationId, observed)
    const fromSheet = state.sheet !== undefined
    publish({
      sheet: undefined,
      pending: Object.freeze([...state.pending, card.taskId]),
      ...(fromSheet ? { returnFocus: card.taskId } : {}),
    })
    let code: string | undefined
    try {
      const answer = await env.post(MOVES_URL, { operationId, intent })
      const ok = answer.status === 200 && (answer.body as { ok?: unknown } | undefined)?.ok === true
      code = ok ? undefined : codeOf(answer.body)
    } catch {
      code = 'offline'
    }
    publish({ pending: Object.freeze(state.pending.filter(id => id !== card.taskId)) })
    notify(Object.freeze({
      kind: code === undefined ? 'moved' : 'refused',
      taskId: card.taskId,
      code: code ?? choice.toState ?? card.exactState,
      at: env.now(),
    }))
    // Moved or refused, the board the person sees must be the server's now: a
    // stale refusal means it is not.
    void feed.refresh()
  }

  const moves: BoardMoves = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    beginDrag(taskId) {
      publish({ dragging: taskId, sheet: undefined })
    },
    endDrag() {
      if (state.dragging !== undefined) publish({ dragging: undefined })
    },
    drop(card, verdict, point) {
      publish({ dragging: undefined })
      if (verdict.kind === 'refused') {
        notify(Object.freeze({ kind: 'refused', taskId: card.taskId, code: `drop.${verdict.reason}`, at: env.now() }))
        return
      }
      if (verdict.kind === 'reorder') {
        void send(card, point)
        return
      }
      const snapshot = feed.getState().snapshot
      const moves = snapshot?.moves
      const [only] = verdict.states
      if (verdict.states.length === 1 && only !== undefined && !needsReason(moves, only)) {
        void send(card, { ...point, toState: only })
        return
      }
      publish({
        sheet: Object.freeze({
          taskId: card.taskId,
          states: verdict.states,
          ...(verdict.states.length === 1 && only !== undefined ? { chosen: only } : {}),
          point,
          menu: false,
          reason: '',
          observed: snapshot === undefined ? card.columnRevision : zoneRevision(snapshot, card),
        }),
      })
    },
    openMenu(card) {
      const snapshot = feed.getState().snapshot
      const targets = snapshot?.moves?.rezoneTargets[card.exactState] ?? []
      publish({
        dragging: undefined,
        sheet: Object.freeze({
          taskId: card.taskId,
          states: targets,
          point: {},
          menu: true,
          reason: '',
          observed: snapshot === undefined ? card.columnRevision : zoneRevision(snapshot, card),
        }),
      })
    },
    closeSheet() {
      const sheet = state.sheet
      if (sheet !== undefined) publish({ sheet: undefined, returnFocus: sheet.taskId })
    },
    choose(target) {
      const sheet = state.sheet
      if (sheet === undefined || !sheet.states.includes(target)) return
      const card = cardOf(feed.getState().snapshot, sheet.taskId)
      if (card === undefined) {
        publish({ sheet: undefined })
        return
      }
      if (needsReason(feed.getState().snapshot?.moves, target)) {
        publish({ sheet: Object.freeze({ ...sheet, chosen: target }) })
        return
      }
      void send(card, { ...sheet.point, toState: target }, sheet.observed)
    },
    setReason(text) {
      if (state.sheet !== undefined) publish({ sheet: Object.freeze({ ...state.sheet, reason: text }) })
    },
    confirm() {
      const sheet = state.sheet
      if (sheet?.chosen === undefined || sheet.reason.trim() === '') return
      const card = cardOf(feed.getState().snapshot, sheet.taskId)
      if (card === undefined) {
        publish({ sheet: undefined })
        return
      }
      void send(card, { ...sheet.point, toState: sheet.chosen, reason: sheet.reason }, sheet.observed)
    },
    step(card, laneCards, direction) {
      const point = stepPoint(laneCards, card, direction)
      if (point === undefined || feed.getState().snapshot?.moves === undefined) return
      void send(card, point)
    },
    dismiss() {
      if (state.notice !== undefined) publish({ notice: undefined })
    },
    focusReturned() {
      if (state.returnFocus !== undefined) publish({ returnFocus: undefined })
    },
    stop() {
      if (noticeTimer !== undefined) env.clearTimeout(noticeTimer)
      noticeTimer = undefined
    },
  }
  return moves
}
