/**
 * The board's moves: what is being dragged and where it would land, the move
 * sheet, the moves in flight, and the last answer (B-34, B-35).
 *
 * Interaction state, not view state and not data. It is transient — a drag or
 * an open sheet must not survive a reload the way the focused lane does — so it
 * lives here, in an external store read through `useSyncExternalStore`, and not
 * in the persisted slot store or in component state.
 *
 * Nothing here writes a placement. A gesture becomes a {@link DropIntent}
 * (`board/moves.ts`), the intent is POSTed with a fresh `operationId`, and the
 * board changes only when the server's next snapshot says so. A card stays
 * "in flight" until that snapshot is in, so it never flickers back to where it
 * was; a refused move is shown with its code's words, and a stale one re-reads
 * the board.
 * @module
 */

import type {
  BoardCard,
  BoardMoveResult,
  BoardSnapshot,
  BoardZone,
  DropIntent,
  EpochMs,
  RezoneTarget,
  TaskState,
} from '@dsh-mywork/contracts'
import type { BoardFeed } from './feed.ts'
import {
  intentFor,
  isSamePlace,
  laneCardsOf,
  needsReason,
  pointInZone,
  stepPoint,
  zoneRevision,
  type DropPoint,
  type DropVerdict,
  type LaneSlot,
} from './board/moves.ts'
import {
  BATCH_OPERATION_ID_MAX_LENGTH,
  BOARD_MOVE_BATCH_MAX,
  bulkIntentsFor,
  bulkLegalTargets,
  observedZonesOf,
} from './board/selection.ts'
import { laneOfState } from './board/lanes.ts'

/** Move route, relative to the page base. */
export const MOVES_URL = 'api/mywork/v1/board/moves'

/**
 * How long the polite "moved" announcement stays in the live region. A refusal
 * stays until it is dismissed or the next move replaces it: an alert that
 * vanishes on a timer can be gone before it is read.
 */
export const NOTICE_MS = 8000

/**
 * How long a move request may take before its outcome is reported as unknown.
 * A move is several task-graph commands on the server, each allowed 30 s; with
 * Beads on Windows one command costs over a second, so a rezone legitimately
 * takes several. The deadline only bounds a hung request.
 */
export const MOVE_TIMEOUT_MS = 45_000

/** Codes the panel has words for; anything else reads as `other`. */
export const KNOWN_REFUSALS: readonly string[] = Object.freeze([
  'STALE_COLUMN_REVISION',
  'STALE_REVISION',
  'TASK_CONFLICT',
  'ADMISSION_REQUIRED',
  'TARGET_STATE_REQUIRED',
  'REASON_REQUIRED',
  'ADAPTER_UNAVAILABLE',
  'CONTRACT_MISMATCH',
  'LEASE_LOST',
  'auth',
  'offline',
  'partial',
])

/** Refusals after which the board the person saw is not the server's: re-read, and close the sheet. */
const STALE_REFUSALS: ReadonlySet<string> = new Set(['STALE_COLUMN_REVISION', 'STALE_REVISION', 'LEASE_LOST', 'partial'])

/** The move sheet: the keyboard's menu, or the step a drop needs to finish. */
export interface MoveSheet {
  /** Card being moved. */
  readonly taskId: string
  /** States to choose from; the whole menu, or the candidates of an ambiguous drop. */
  readonly states: readonly RezoneTarget[]
  /** Chosen target, once picked; the sheet then asks for the reason. */
  readonly chosen?: RezoneTarget
  /** The gap a drop named; the menu's moves have none (they land at the end of the target zone). */
  readonly slot?: LaneSlot
  /** True when the sheet came from the keyboard menu and offers the reorder steps too. */
  readonly menu: boolean
  /** Zone revision the gesture observed when the sheet opened; the intent carries it. */
  readonly observed: number
  /** Reason being typed. */
  readonly reason: string
  /** True while its move is in flight: the sheet stays, its buttons wait. */
  readonly sending?: boolean
  /** The refusal of its last attempt, shown inside the sheet so the typed reason is not lost. */
  readonly error?: string
}

/** The last answer of the server. */
export interface MoveNotice {
  /** `moved` is announced politely; `refused` is an alert. */
  readonly kind: 'moved' | 'refused'
  /** Positional feedback is allowed only for a confirmed pointer command. */
  readonly motion?: boolean
  /** Card the answer is about. */
  readonly taskId: string
  /** Refusal code (`KNOWN_REFUSALS`, else `other`); for `moved`, the state reached. */
  readonly code: string
  /** For a move inside the zone: the card's new position, 1-based, and the zone's size. */
  readonly position?: { readonly n: number; readonly of: number }
  /** Clock reading of the answer; a newer notice replaces it. */
  readonly at: EpochMs
}

/** What the components read. Replaced, never mutated. */
export interface MovesState {
  /** Card being dragged. */
  readonly dragging?: string
  /** The gap the dragged card is over, for the insertion line. */
  readonly hover?: LaneSlot
  /** The open sheet. */
  readonly sheet?: MoveSheet
  /** The open bulk move sheet. */
  readonly bulkSheet?: BulkSheet
  /** Per-card results of the latest bulk move, until dismissed or replaced. */
  readonly bulkReport?: BulkReport
  /** Summary announcement of the latest bulk move. */
  readonly bulkNotice?: BulkNotice
  /** Cards with a move in flight. */
  readonly pending: readonly string[]
  /** The last answer. */
  readonly notice?: MoveNotice
  /** Card that should take focus back, once it is where the board shows it. */
  readonly returnFocus?: string
  /** Which control of that card takes it: the move button (after the sheet), the title (after a key), or the card itself. */
  readonly returnTo?: 'move' | 'toggle' | 'card'
}

/** Per-card outcome status of a batch move. */
export type BulkMemberStatus = 'succeeded' | 'replayed' | 'refused' | 'unknown'

/** Per-card outcome inside a {@link BulkReport}. */
export interface BulkMemberOutcome {
  /** Participant task id. */
  readonly taskId: string
  /** Member idempotency key (`${batchOperationId}:${index}`). */
  readonly operationId: string
  /** Outcome classification for this card. */
  readonly status: BulkMemberStatus
  /** Folded refusal/unknown code (`KNOWN_REFUSALS` or `'other'`), when not succeeded/replayed. */
  readonly code?: string
  /** Card state before this batch move. */
  readonly fromState: TaskState
  /** Requested target state. */
  readonly toState: RezoneTarget
}

/** The bulk move sheet for a multiselected set of cards. */
export interface BulkSheet {
  /** Participant task ids, bounded by {@link BOARD_MOVE_BATCH_MAX}. */
  readonly taskIds: readonly string[]
  /** Exact intersection of legal targets across all participants. */
  readonly states: readonly RezoneTarget[]
  /** Chosen target, once picked when a reason is required. */
  readonly chosen?: RezoneTarget
  /** Zone revisions observed when the sheet opened, keyed by source zone. */
  readonly observed: ReadonlyMap<BoardZone, number>
  /** Reason being typed. */
  readonly reason: string
  /** True while the batch request is in flight. */
  readonly sending?: boolean
  /** Envelope or validation error shown inside the sheet. */
  readonly error?: string
  /** Present when the requested selection exceeded {@link BOARD_MOVE_BATCH_MAX} and was sliced. */
  readonly truncated?: { readonly max: number; readonly total: number }
}

/** Per-card report of a completed (or partially failed) batch move. */
export interface BulkReport {
  /** Request-level idempotency key reused on retry. */
  readonly batchOperationId: string
  /** Target state requested for the batch. */
  readonly target: RezoneTarget
  /** Reason sent with the batch, if any. */
  readonly reason?: string
  /** One outcome per participant in request order. */
  readonly outcomes: readonly BulkMemberOutcome[]
  /** True when at least one card was refused or unknown and the batch can be retried replay-safely. */
  readonly canRetry: boolean
  /** True while a retry of this batch is in flight. */
  readonly sending?: boolean
  /** Envelope-level refusal/unknown code if the HTTP request itself failed. */
  readonly error?: string
  /** Clock reading of the report. */
  readonly at: EpochMs
}

/** Live-region summary counts for a bulk move. */
export interface BulkNotice {
  readonly succeeded: number
  readonly replayed: number
  readonly refused: number
  readonly unknown: number
  readonly total: number
  readonly target: RezoneTarget
  readonly at: EpochMs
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
  /** The pointer is over a gap of a lane (or none). */
  hoverAt(slot: LaneSlot | undefined): void
  /** The drag ended, dropped or not. */
  endDrag(): void
  /**
   * A card was dropped in a gap of a lane, with what that lane would make of it.
   * A reorder or a single target that needs no reason is sent at once; a drop
   * back into its own place is nothing; otherwise the sheet asks.
   */
  drop(card: BoardCard, verdict: DropVerdict, slot: LaneSlot): void
  /** Open the move menu of a card (keyboard `M`, or its move button). */
  openMenu(card: BoardCard): void
  /** Close the sheet without moving. */
  closeSheet(): void
  /** Pick a target in the sheet; sends at once unless a reason is needed. */
  choose(state: RezoneTarget, motion?: boolean): void
  /** Type the reason. */
  setReason(text: string): void
  /** Send the sheet's move with its reason. */
  confirm(motion?: boolean): void
  /** Move a card one step up or down inside its zone. */
  step(card: BoardCard, laneCards: readonly BoardCard[], direction: -1 | 1, motion?: boolean): void
  /** Hide the notice; focus goes back to its card. */
  dismiss(): void
  /** The view moved focus back to the card; forget the request. */
  focusReturned(): void
  /** Open the bulk move menu for the given selected cards. */
  openBulkMenu(cards: readonly BoardCard[]): void
  /** Close the bulk move sheet without moving. */
  closeBulkSheet(): void
  /** Pick a target in the bulk move sheet; sends at once unless a reason is needed. */
  chooseBulk(state: RezoneTarget): void
  /** Type the reason in the bulk move sheet. */
  setBulkReason(text: string): void
  /** Send the bulk move sheet with its reason. */
  confirmBulk(): void
  /** Replay-safe retry of the last batch with the same `batchOperationId` and participant `intents`. */
  retryBulk(): void
  /** Dismiss the bulk move report and its notice. */
  dismissBulkReport(): void
  /** Read the moves clock (for monotonic live-region announcement ordering). */
  now?(): EpochMs
  /** Cancel timers and stop watching the feed; idempotent. */
  stop(): void
}

/**
 * A fresh idempotency key. `crypto.randomUUID` exists only in secure contexts
 * (an `http://` LAN address is not one); `getRandomValues` exists everywhere a
 * board can run.
 */
function freshKey(): string {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return `mw-${crypto.randomUUID()}`
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `mw-${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/** The browser's own facilities. */
export function browserMovesEnvironment(): MovesEnvironment {
  return {
    async post(url, body) {
      // A request that hangs would leave the card in flight forever; past the
      // deadline its outcome is unknown, which the panel says as such.
      const abort = new AbortController()
      const timer = globalThis.setTimeout(() => abort.abort(), MOVE_TIMEOUT_MS)
      try {
        const response = await globalThis.fetch(url, {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: abort.signal,
        })
        let parsed: unknown
        try {
          parsed = await response.json()
        } catch {
          parsed = undefined
        }
        return { status: response.status, body: parsed }
      } finally {
        globalThis.clearTimeout(timer)
      }
    },
    operationId: freshKey,
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as number),
  }
}

/**
 * The refusal code of an answer, folded onto the codes the panel has words for.
 *
 * - a refusal that says the state did change (`details.stateChanged`) is
 *   `partial`: the card moved and only its place was lost;
 * - the host's own refusals (`unauthorized`, `forbidden`) mean the session, not
 *   the move: `auth`;
 * - the board's "cannot serve" (`unavailable`) is the store or graph being away;
 * - a `5xx` without a typed body never reached the board's answer at all (a
 *   proxy, a crash): whether it landed is unknown — `offline`.
 */
function codeOf(status: number, body: unknown): string {
  const error = (body as { error?: { code?: unknown; details?: { stateChanged?: unknown } } } | undefined)?.error
  if (error === undefined) return status >= 500 || status === 0 ? 'offline' : 'other'
  if (error.details?.stateChanged === true) return 'partial'
  // The server says it cannot tell whether the move happened (a graph call ran
  // out of time; its records were unreadable), or it failed on its own: both are
  // an unknown outcome, which the next board settles.
  if ((error.details as { stateUnknown?: unknown } | undefined)?.stateUnknown === true || error.code === 'internal') return 'offline'
  const code = error.code
  if (code === 'unauthorized' || code === 'forbidden') return 'auth'
  if (code === 'unavailable') return 'ADAPTER_UNAVAILABLE'
  return typeof code === 'string' && KNOWN_REFUSALS.includes(code) ? code : 'other'
}

/** A card of a snapshot, by id. */
function cardOf(snapshot: BoardSnapshot | undefined, taskId: string): BoardCard | undefined {
  return snapshot?.zones.flatMap(zone => zone.cards).find(card => card.taskId === taskId)
}

/** A card's place in its zone, 1-based, and the zone's size. */
function positionOf(snapshot: BoardSnapshot | undefined, taskId: string): { readonly n: number; readonly of: number } | undefined {
  const zone = snapshot?.zones.find(entry => entry.cards.some(card => card.taskId === taskId))
  if (zone === undefined) return undefined
  return { n: zone.cards.findIndex(card => card.taskId === taskId) + 1, of: zone.cards.length }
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
  let bulkNoticeTimer: unknown
  let lastBatch: {
    readonly batchOperationId: string
    readonly target: RezoneTarget
    readonly reason?: string
    readonly participants: readonly { readonly taskId: string; readonly fromState: TaskState }[]
    readonly intents: readonly DropIntent[]
  } | undefined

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

  const notifyBulk = (bulkNotice: BulkNotice): void => {
    if (bulkNoticeTimer !== undefined) env.clearTimeout(bulkNoticeTimer)
    bulkNoticeTimer = undefined
    publish({ bulkNotice })
    if (bulkNotice.refused > 0 || bulkNotice.unknown > 0) return
    bulkNoticeTimer = env.setTimeout(() => {
      bulkNoticeTimer = undefined
      if (state.bulkNotice === bulkNotice) publish({ bulkNotice: undefined })
    }, NOTICE_MS)
  }

  // A sheet or a drag about a card the board no longer shows (moved by somebody
  // else, deleted) would otherwise come back with stale choices when it returns,
  // or keep the lanes dimmed: both end when the card leaves the snapshot.
  const unwatch = feed.subscribe(() => {
    const snapshot = feed.getState().snapshot
    if (snapshot === undefined) return
    const gone = (taskId: string | undefined): boolean => taskId !== undefined && cardOf(snapshot, taskId) === undefined
    if (gone(state.sheet?.taskId) && state.sheet?.sending !== true) publish({ sheet: undefined })
    if (gone(state.dragging)) publish({ dragging: undefined, hover: undefined })
    const currentBulk = state.bulkSheet
    if (currentBulk !== undefined && currentBulk.sending !== true) {
      const remaining = currentBulk.taskIds
        .map(id => cardOf(snapshot, id))
        .filter((card): card is BoardCard => card !== undefined && laneOfState(card.exactState) !== 'closed')
      if (remaining.length === 0) {
        publish({ bulkSheet: undefined, returnFocus: currentBulk.taskIds[0], returnTo: 'card' })
      } else {
        const nextStates = bulkLegalTargets(remaining, snapshot.moves)
        const statesChanged = nextStates.length !== currentBulk.states.length
          || nextStates.some((target, index) => target !== currentBulk.states[index])
        if (remaining.length < currentBulk.taskIds.length || statesChanged) {
          const chosen = currentBulk.chosen !== undefined && nextStates.includes(currentBulk.chosen)
            ? currentBulk.chosen
            : undefined
          const { chosen: _prevChosen, ...rest } = currentBulk
          publish({
            bulkSheet: Object.freeze({
              ...rest,
              taskIds: Object.freeze(remaining.map(card => card.taskId)),
              states: nextStates,
              ...(chosen === undefined ? {} : { chosen }),
            }),
          })
        }
      }
    }
  })

  /**
   * Send one move; the card stays where it is until the server's snapshot moves
   * it. `observed` is the zone revision the gesture saw; `returnTo` is which of
   * the card's controls takes focus once it lands (keyboard moves only).
   */
  const send = async (
    card: BoardCard,
    choice: { readonly toState?: RezoneTarget; readonly reason?: string } & DropPoint,
    options: { readonly observed?: number; readonly returnTo?: 'move' | 'toggle'; readonly motion?: boolean } = {},
  ): Promise<void> => {
    const snapshot = feed.getState().snapshot
    if (snapshot === undefined || state.pending.includes(card.taskId)) return
    const sheet = state.sheet?.taskId === card.taskId ? state.sheet : undefined
    let code: string | undefined
    publish({
      pending: Object.freeze([...state.pending, card.taskId]),
      ...(sheet === undefined ? {} : { sheet: Object.freeze({ ...sheet, sending: true }) }),
    })
    try {
      const operationId = env.operationId()
      const intent = intentFor(snapshot, card, choice, operationId, options.observed)
      const answer = await env.post(MOVES_URL, { operationId, intent })
      const ok = answer.status === 200 && (answer.body as { ok?: unknown } | undefined)?.ok === true
      code = ok ? undefined : codeOf(answer.status, answer.body)
    } catch {
      code = 'offline'
    }
    // Moved or refused, the board the person sees must be the server's now; the
    // card stays in flight until that board is in, so it never jumps back first.
    try {
      await feed.refresh()
    } catch {
      // The feed reports its own failure; the answer below still stands.
    }
    const landed = feed.getState().snapshot
    // An unknown outcome (no answer, a timeout) is settled by the board itself
    // when it can be: a card that now shows the state it was moved to did move.
    if (code === 'offline' && choice.toState !== undefined && cardOf(landed, card.taskId)?.exactState === choice.toState) {
      code = undefined
    }
    // A card the new board no longer shows takes its sheet with it, whatever the answer.
    const vanished = landed !== undefined && cardOf(landed, card.taskId) === undefined
    const otherSheet = state.sheet !== undefined && state.sheet.taskId !== card.taskId
    const keepSheet = code !== undefined && sheet !== undefined && state.sheet?.taskId === card.taskId && !STALE_REFUSALS.has(code) && !vanished
    publish({
      pending: Object.freeze(state.pending.filter(id => id !== card.taskId)),
      sheet: keepSheet && code !== undefined ? Object.freeze({ ...sheet, sending: false, error: code }) : (state.sheet?.taskId === card.taskId ? undefined : state.sheet),
      ...(options.returnTo === undefined || keepSheet || otherSheet ? {} : { returnFocus: card.taskId, returnTo: options.returnTo }),
    })
    // A refusal the open sheet shows (as an alert, beside the typed reason) is
    // not shown a second time below the lanes.
    if (keepSheet) return
    const reorder = choice.toState === undefined
    const position = code === undefined && reorder ? positionOf(landed, card.taskId) : undefined
    notify(Object.freeze({
      kind: code === undefined ? 'moved' : 'refused',
      ...(code === undefined && options.motion === true ? { motion: true } : {}),
      taskId: card.taskId,
      code: code ?? choice.toState ?? card.exactState,
      ...(position === undefined ? {} : { position }),
      at: env.now(),
    }))
  }

  /**
   * Execute a prepared batch (`lastBatch`) via a single POST and reconcile
   * per-card outcomes after refreshing the board snapshot.
   */
  const executeBatch = async (batch: NonNullable<typeof lastBatch>): Promise<void> => {
    const taskIds = batch.participants.map(p => p.taskId)
    if (taskIds.some(id => state.pending.includes(id))) return
    const nextPending = Object.freeze([...state.pending, ...taskIds])
    publish({
      pending: nextPending,
      ...(state.bulkSheet === undefined ? {} : { bulkSheet: Object.freeze({ ...state.bulkSheet, sending: true }) }),
      ...(state.bulkReport?.batchOperationId === batch.batchOperationId
        ? { bulkReport: Object.freeze({ ...state.bulkReport, sending: true }) }
        : {}),
    })

    let answer: { readonly status: number; readonly body: unknown } | undefined
    let threw = false
    try {
      answer = await env.post(MOVES_URL, { operationId: batch.batchOperationId, intents: batch.intents })
    } catch {
      threw = true
    }

    try {
      await feed.refresh()
    } catch {
      // The feed reports its own failure; the batch answer below still stands.
    }
    const landed = feed.getState().snapshot

    const bodyRecord = answer?.body as { ok?: unknown; value?: { results?: unknown } } | undefined
    const batchOk = !threw
      && answer?.status === 200
      && bodyRecord?.ok === true
      && Array.isArray(bodyRecord.value?.results)

    let topError: string | undefined
    const outcomes: BulkMemberOutcome[] = []

    if (batchOk) {
      const results = bodyRecord.value!.results as readonly unknown[]
      for (let i = 0; i < batch.participants.length; i += 1) {
        const participant = batch.participants[i]!
        const intent = batch.intents[i]!
        const entry = results[i] as { ok?: unknown; value?: BoardMoveResult; error?: unknown } | undefined
        if (entry?.ok === true) {
          outcomes.push(Object.freeze({
            taskId: participant.taskId,
            operationId: intent.operationId,
            status: entry.value?.replayed === true ? 'replayed' : 'succeeded',
            fromState: participant.fromState,
            toState: batch.target,
          }))
        } else if (entry?.ok === false) {
          const code = codeOf(200, entry)
          if (code === 'offline') {
            if (cardOf(landed, participant.taskId)?.exactState === batch.target) {
              outcomes.push(Object.freeze({
                taskId: participant.taskId,
                operationId: intent.operationId,
                status: 'succeeded',
                fromState: participant.fromState,
                toState: batch.target,
              }))
            } else {
              outcomes.push(Object.freeze({
                taskId: participant.taskId,
                operationId: intent.operationId,
                status: 'unknown',
                code: 'offline',
                fromState: participant.fromState,
                toState: batch.target,
              }))
            }
          } else {
            outcomes.push(Object.freeze({
              taskId: participant.taskId,
              operationId: intent.operationId,
              status: 'refused',
              code,
              fromState: participant.fromState,
              toState: batch.target,
            }))
          }
        } else {
          // Missing/malformed entry in results array: unknown unless snapshot settled it.
          const settled = cardOf(landed, participant.taskId)?.exactState === batch.target
          outcomes.push(Object.freeze({
            taskId: participant.taskId,
            operationId: intent.operationId,
            status: settled ? 'succeeded' : 'unknown',
            ...(settled ? {} : { code: 'offline' }),
            fromState: participant.fromState,
            toState: batch.target,
          }))
        }
      }
    } else {
      topError = threw || answer === undefined ? 'offline' : codeOf(answer.status, answer.body)
      for (let i = 0; i < batch.participants.length; i += 1) {
        const participant = batch.participants[i]!
        const intent = batch.intents[i]!
        if (topError === 'offline') {
          const settled = cardOf(landed, participant.taskId)?.exactState === batch.target
          outcomes.push(Object.freeze({
            taskId: participant.taskId,
            operationId: intent.operationId,
            status: settled ? 'succeeded' : 'unknown',
            ...(settled ? {} : { code: 'offline' }),
            fromState: participant.fromState,
            toState: batch.target,
          }))
        } else {
          outcomes.push(Object.freeze({
            taskId: participant.taskId,
            operationId: intent.operationId,
            status: 'refused',
            code: topError,
            fromState: participant.fromState,
            toState: batch.target,
          }))
        }
      }
    }

    const taskSet = new Set(taskIds)
    const at = env.now()
    let succeeded = 0
    let replayed = 0
    let refused = 0
    let unknown = 0
    for (const outcome of outcomes) {
      if (outcome.status === 'succeeded') succeeded += 1
      else if (outcome.status === 'replayed') replayed += 1
      else if (outcome.status === 'refused') refused += 1
      else unknown += 1
    }
    const canRetry = refused > 0 || unknown > 0
    const bulkReport: BulkReport = Object.freeze({
      batchOperationId: batch.batchOperationId,
      target: batch.target,
      ...(batch.reason === undefined ? {} : { reason: batch.reason }),
      outcomes: Object.freeze(outcomes),
      canRetry,
      ...(topError === undefined ? {} : { error: topError }),
      at,
    })

    const returningTaskId = batch.participants[0]?.taskId
    publish({
      pending: Object.freeze(state.pending.filter(id => !taskSet.has(id))),
      bulkSheet: undefined,
      bulkReport,
      ...(returningTaskId === undefined ? {} : { returnFocus: returningTaskId, returnTo: 'card' }),
    })
    notifyBulk(Object.freeze({
      succeeded,
      replayed,
      refused,
      unknown,
      total: outcomes.length,
      target: batch.target,
      at,
    }))
  }

  /** Build a new batch from the current snapshot and execute it. */
  const sendBulk = async (
    cards: readonly BoardCard[],
    target: RezoneTarget,
    reason: string | undefined,
    observed: ReadonlyMap<BoardZone, number>,
  ): Promise<void> => {
    const snapshot = feed.getState().snapshot
    if (snapshot === undefined || cards.length === 0) return
    const capped = cards.slice(0, BOARD_MOVE_BATCH_MAX)
    if (capped.some(card => state.pending.includes(card.taskId))) return

    let batchOperationId = ''
    try {
      batchOperationId = env.operationId().trim().slice(0, BATCH_OPERATION_ID_MAX_LENGTH)
    } catch {
      batchOperationId = ''
    }

    const trimmedReason = reason !== undefined && reason.trim() !== '' ? reason.trim() : undefined

    if (batchOperationId === '') {
      const at = env.now()
      const outcomes: readonly BulkMemberOutcome[] = Object.freeze(capped.map(card => Object.freeze({
        taskId: card.taskId,
        operationId: '',
        status: 'unknown' as const,
        code: 'offline',
        fromState: card.exactState,
        toState: target,
      })))
      const firstParticipant = capped[0]?.taskId
      publish({
        bulkSheet: undefined,
        ...(firstParticipant === undefined ? {} : { returnFocus: firstParticipant, returnTo: 'card' }),
        bulkReport: Object.freeze({
          batchOperationId: '',
          target,
          ...(trimmedReason === undefined ? {} : { reason: trimmedReason }),
          outcomes,
          canRetry: false,
          error: 'offline',
          at,
        }),
      })
      notifyBulk(Object.freeze({
        succeeded: 0,
        replayed: 0,
        refused: 0,
        unknown: outcomes.length,
        total: outcomes.length,
        target,
        at,
      }))
      return
    }

    const intents = bulkIntentsFor(
      snapshot,
      capped,
      { toState: target, ...(trimmedReason === undefined ? {} : { reason: trimmedReason }) },
      batchOperationId,
      observed,
    )
    const batch = {
      batchOperationId,
      target,
      ...(trimmedReason === undefined ? {} : { reason: trimmedReason }),
      participants: Object.freeze(capped.map(card => Object.freeze({ taskId: card.taskId, fromState: card.exactState }))),
      intents,
    }
    lastBatch = batch
    await executeBatch(batch)
  }

  /** The drop point of a gap for a card landing in `zone`. */
  const pointFor = (card: BoardCard, slot: LaneSlot | undefined, zone: string): DropPoint => {
    const snapshot = feed.getState().snapshot
    if (slot === undefined || snapshot === undefined) return {}
    return pointInZone(laneCardsOf(snapshot, slot.lane), slot.index, zone, card.taskId)
  }

  /** The zone a target state renders in, per the server. */
  const zoneOfTarget = (target: RezoneTarget, card: BoardCard): string =>
    feed.getState().snapshot?.moves?.targetZones[target] ?? card.zone

  const moves: BoardMoves = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    beginDrag(taskId) {
      publish({ dragging: taskId, hover: undefined, sheet: undefined, bulkSheet: undefined })
    },
    hoverAt(slot) {
      const now = state.hover
      if (now?.lane === slot?.lane && now?.index === slot?.index) return
      publish({ hover: slot })
    },
    endDrag() {
      if (state.dragging !== undefined || state.hover !== undefined) publish({ dragging: undefined, hover: undefined })
    },
    drop(card, verdict, slot) {
      publish({ dragging: undefined, hover: undefined })
      if (verdict.kind === 'refused') {
        notify(Object.freeze({ kind: 'refused', taskId: card.taskId, code: `drop.${verdict.reason}`, at: env.now() }))
        return
      }
      if (verdict.kind === 'reorder') {
        const snapshot = feed.getState().snapshot
        const point = pointFor(card, slot, card.zone)
        if (snapshot === undefined || isSamePlace(laneCardsOf(snapshot, laneOfState(card.exactState)), card, point)) return
        void send(card, point, { motion: true })
        return
      }
      const snapshot = feed.getState().snapshot
      const allowed = snapshot?.moves
      const [only] = verdict.states
      if (verdict.states.length === 1 && only !== undefined && !needsReason(allowed, only)) {
        void send(card, { ...pointFor(card, slot, zoneOfTarget(only, card)), toState: only }, { motion: true })
        return
      }
      publish({
        sheet: Object.freeze({
          taskId: card.taskId,
          states: verdict.states,
          ...(verdict.states.length === 1 && only !== undefined ? { chosen: only } : {}),
          slot,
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
        hover: undefined,
        bulkSheet: undefined,
        sheet: Object.freeze({
          taskId: card.taskId,
          states: targets,
          menu: true,
          reason: '',
          observed: snapshot === undefined ? card.columnRevision : zoneRevision(snapshot, card),
        }),
      })
    },
    closeSheet() {
      const sheet = state.sheet
      if (sheet !== undefined && sheet.sending !== true) publish({ sheet: undefined, returnFocus: sheet.taskId, returnTo: 'move' })
    },
    choose(target, motion = false) {
      const sheet = state.sheet
      if (sheet === undefined || sheet.sending === true || !sheet.states.includes(target)) return
      const card = cardOf(feed.getState().snapshot, sheet.taskId)
      if (card === undefined) {
        publish({ sheet: undefined })
        return
      }
      if (needsReason(feed.getState().snapshot?.moves, target)) {
        const { error: _shown, ...rest } = sheet
        publish({ sheet: Object.freeze({ ...rest, chosen: target }) })
        return
      }
      void send(card, { ...pointFor(card, sheet.slot, zoneOfTarget(target, card)), toState: target }, { observed: sheet.observed, returnTo: 'move', motion })
    },
    setReason(text) {
      if (state.sheet !== undefined && state.sheet.sending !== true) publish({ sheet: Object.freeze({ ...state.sheet, reason: text }) })
    },
    confirm(motion = false) {
      const sheet = state.sheet
      if (sheet?.chosen === undefined || sheet.sending === true || sheet.reason.trim() === '') return
      const card = cardOf(feed.getState().snapshot, sheet.taskId)
      if (card === undefined) {
        publish({ sheet: undefined })
        return
      }
      const target = sheet.chosen
      void send(
        card,
        { ...pointFor(card, sheet.slot, zoneOfTarget(target, card)), toState: target, reason: sheet.reason },
        { observed: sheet.observed, returnTo: 'move', motion },
      )
    },
    step(card, laneCards, direction, motion = false) {
      const point = stepPoint(laneCards, card, direction)
      if (point === undefined || feed.getState().snapshot?.moves === undefined) return
      void send(card, point, { returnTo: 'toggle', motion })
    },
    dismiss() {
      const notice = state.notice
      if (notice !== undefined) publish({ notice: undefined, ...(state.sheet === undefined ? { returnFocus: notice.taskId, returnTo: 'toggle' } : {}) })
    },
    focusReturned() {
      if (state.returnFocus !== undefined) publish({ returnFocus: undefined, returnTo: undefined })
    },
    openBulkMenu(cards) {
      const unique: BoardCard[] = []
      const seen = new Set<string>()
      for (const card of cards) {
        if (!seen.has(card.taskId)) {
          seen.add(card.taskId)
          unique.push(card)
        }
      }
      if (unique.length === 0) return
      const truncated = unique.length > BOARD_MOVE_BATCH_MAX
        ? Object.freeze({ max: BOARD_MOVE_BATCH_MAX, total: unique.length })
        : undefined
      const capped = unique.slice(0, BOARD_MOVE_BATCH_MAX)
      if (capped.some(card => state.pending.includes(card.taskId))) return
      const snapshot = feed.getState().snapshot
      const states = bulkLegalTargets(capped, snapshot?.moves)
      const observed: ReadonlyMap<BoardZone, number> = snapshot === undefined
        ? new Map(capped.map(card => [card.zone, card.columnRevision]))
        : observedZonesOf(snapshot, capped)
      publish({
        dragging: undefined,
        hover: undefined,
        sheet: undefined,
        bulkSheet: Object.freeze({
          taskIds: Object.freeze(capped.map(card => card.taskId)),
          states,
          observed,
          reason: '',
          ...(truncated === undefined ? {} : { truncated }),
        }),
      })
    },
    closeBulkSheet() {
      const bulk = state.bulkSheet
      if (bulk !== undefined && bulk.sending !== true) {
        const firstTaskId = bulk.taskIds[0]
        publish({
          bulkSheet: undefined,
          ...(firstTaskId === undefined ? {} : { returnFocus: firstTaskId, returnTo: 'card' }),
        })
      }
    },
    chooseBulk(target) {
      const bulk = state.bulkSheet
      if (bulk === undefined || bulk.sending === true || !bulk.states.includes(target)) return
      const snapshot = feed.getState().snapshot
      const cards = bulk.taskIds
        .map(id => cardOf(snapshot, id))
        .filter((card): card is BoardCard => card !== undefined)
      if (cards.length === 0) {
        publish({ bulkSheet: undefined })
        return
      }
      if (needsReason(snapshot?.moves, target)) {
        const { error: _shown, ...rest } = bulk
        publish({ bulkSheet: Object.freeze({ ...rest, chosen: target }) })
        return
      }
      void sendBulk(cards, target, undefined, bulk.observed)
    },
    setBulkReason(text) {
      if (state.bulkSheet !== undefined && state.bulkSheet.sending !== true) {
        publish({ bulkSheet: Object.freeze({ ...state.bulkSheet, reason: text }) })
      }
    },
    confirmBulk() {
      const bulk = state.bulkSheet
      if (bulk?.chosen === undefined || bulk.sending === true || bulk.reason.trim() === '') return
      const snapshot = feed.getState().snapshot
      const cards = bulk.taskIds
        .map(id => cardOf(snapshot, id))
        .filter((card): card is BoardCard => card !== undefined)
      if (cards.length === 0) {
        publish({ bulkSheet: undefined })
        return
      }
      void sendBulk(cards, bulk.chosen, bulk.reason, bulk.observed)
    },
    retryBulk() {
      if (lastBatch === undefined || state.bulkReport?.sending === true || state.bulkReport?.canRetry !== true) return
      void executeBatch(lastBatch)
    },
    dismissBulkReport() {
      if (state.bulkReport?.sending === true) return
      if (bulkNoticeTimer !== undefined) env.clearTimeout(bulkNoticeTimer)
      bulkNoticeTimer = undefined
      lastBatch = undefined
      const firstTaskId = state.bulkReport?.outcomes[0]?.taskId
      if (state.bulkReport !== undefined || state.bulkNotice !== undefined) {
        publish({
          bulkReport: undefined,
          bulkNotice: undefined,
          ...(firstTaskId === undefined ? {} : { returnFocus: firstTaskId, returnTo: 'card' }),
        })
      }
    },
    now: () => env.now(),
    stop() {
      if (noticeTimer !== undefined) env.clearTimeout(noticeTimer)
      noticeTimer = undefined
      if (bulkNoticeTimer !== undefined) env.clearTimeout(bulkNoticeTimer)
      bulkNoticeTimer = undefined
      unwatch()
    },
  }
  return moves
}
