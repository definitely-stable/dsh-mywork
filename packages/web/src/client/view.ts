/**
 * The board page and its parts (B-30, B-31, B-33, B-34, B-35).
 *
 * The page reads three sources and owns none — the server's snapshot through
 * the feed, the view state (focused lane, expanded card) through the slot
 * store's `useStore`/`actions` (D18, B-28), and the transient interaction (the
 * drag, the move sheet, the last answer) through the moves store. No component
 * keeps state of its own, which is what lets the layout unmount the board when
 * another panel is selected and remount it without losing a thing.
 *
 * A move is never written here: a drop or a menu choice is handed to the moves
 * store, which sends an intent and waits for the server's snapshot. While a
 * card is dragged, only the lanes the server's `moves` allow are lit; every
 * other lane says why it refuses, before the card is let go.
 *
 * Anchors live in the panel's own `data-mw-*` namespace (B-27); their values are
 * machine words (lane ids, task states), never localised text.
 * @module
 */

import { createElement as h, useEffect, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import type { BoardCard, BoardMoves, BoardSnapshot, BoardZone, EpochMs, RezoneTarget } from '@dsh-mywork/contracts'
import { BOARD_LANES, EXIT_LANES, FLOW_LANES, LANE_TONES, laneOfState, type BoardLane, type LaneTone } from './board/lanes.ts'
import { gapAt, isFinal, laneVerdict, needsReason, stepPoint, type DropVerdict, type LaneSlot } from './board/moves.ts'
import type { BoardFeed, FeedLink, FeedState } from './feed.ts'
import { glyph } from './icons.ts'
import type { RefusalCode, Translate, WordKey } from './locales.ts'
import { KNOWN_REFUSALS, type BoardMoves as MovesHandle, type MovesState } from './moves.ts'

/** Refusal codes that have their own words; anything else reads as `other`. */
const KNOWN_REFUSAL_WORDS: ReadonlySet<string> = new Set(KNOWN_REFUSALS)

/** Panel id: the sidebar row's `id` and the `main` seat's `key` (B-26). */
export const MYWORK_PANEL_ID = 'mywork'

/** Id of the hidden keyboard hint movable cards describe themselves with. */
const MOVE_KEYS_ID = 'mw-move-keys'

/** View state held in the slot store. */
export interface BoardViewState {
  /** Lane the person narrowed the board to, or `null` for every lane. */
  readonly focusLane: BoardLane | null
  /** Card whose details are open, or `null`. */
  readonly expandedCardId: string | null
}

/** The store's baked actions, as the seat hands them to the page. */
export interface BoardViewActions {
  /** Narrow to one lane; the same lane again, or `null`, shows every lane. */
  focusLane(lane: BoardLane | null): void
  /** Open or close one card's details. */
  toggleCard(cardId: string): void
}

/** Everything the page receives from the seat. */
export interface BoardPanelProps {
  /** Store read, from the seat. */
  readonly useStore: <T>(selector: (state: BoardViewState) => T) => T
  /** Store writes, from the seat. */
  readonly actions: BoardViewActions
  /** The data feed, from the registration's `inject`. */
  readonly feed: BoardFeed
  /** The moves, from the registration's `inject`. */
  readonly moves: MovesHandle
  /** Translate, from the registration's `inject`. */
  readonly t: Translate
}

/** What the lanes and cards need to take part in a move. */
interface MoveContext {
  /** The moves store. */
  readonly moves: MovesHandle
  /** Its current state. */
  readonly interaction: MovesState
  /** The server's moves; absent on a read-only board. */
  readonly allowed: BoardMoves | undefined
  /** The card being dragged, if any. */
  readonly dragged: BoardCard | undefined
}

/** Cards of one lane, in board order. */
export interface LaneGroup {
  /** The lane. */
  readonly lane: BoardLane
  /** Its cards: zones in contract reading order, then each zone's own order. */
  readonly cards: readonly BoardCard[]
  /** True when a zone feeding this lane is stale in a degraded snapshot. */
  readonly stale: boolean
}

/**
 * Fold a snapshot's zones into the seven lanes. Pure: the same snapshot gives
 * the same groups, and every card lands in exactly one lane because the lane is
 * a function of the card's exact state.
 * @param snapshot - the server's snapshot.
 */
export function groupByLane(snapshot: BoardSnapshot): readonly LaneGroup[] {
  const cards = new Map<BoardLane, BoardCard[]>(BOARD_LANES.map(lane => [lane, []]))
  const staleZones = new Set<BoardZone>(snapshot.degraded?.staleZones ?? [])
  const staleLanes = new Set<BoardLane>()
  for (const zone of snapshot.zones) {
    for (const card of zone.cards) {
      const lane = laneOfState(card.exactState)
      cards.get(lane)?.push(card)
      if (staleZones.has(zone.zone)) staleLanes.add(lane)
    }
  }
  return Object.freeze(BOARD_LANES.map(lane => Object.freeze({
    lane,
    cards: Object.freeze(cards.get(lane) ?? []),
    stale: staleLanes.has(lane) || [...staleZones].some(zone => laneHasZone(lane, zone)),
  })))
}

/** Whether a stale zone feeds a lane even when it holds no cards right now. */
function laneHasZone(lane: BoardLane, zone: BoardZone): boolean {
  switch (zone) {
    case 'backlog': return lane === 'queue'
    case 'blocked': return lane === 'queue' || lane === 'error'
    case 'ready': return lane === 'ready'
    case 'in-progress': return lane === 'active'
    case 'review': return lane === 'review'
    case 'error': return lane === 'error'
    case 'done': return lane === 'done'
    case 'cancelled': return lane === 'closed'
    case 'ideas': return false
  }
}

/**
 * A short relative age ("3 min ago").
 * @param at - the past clock reading.
 * @param now - the current clock reading.
 * @param t - translate.
 */
export function relativeAge(at: EpochMs, now: EpochMs, t: Translate): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return t('time.now')
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hours', { n: hours })
  return t('time.days', { n: Math.floor(hours / 24) })
}

/** Tone of an exact state's chip: its lane's tone. */
function toneOfCard(card: BoardCard): LaneTone {
  return LANE_TONES[laneOfState(card.exactState)]
}

/** Whether a card is live work an agent is doing right now. */
function isLive(card: BoardCard): boolean {
  return card.exactState === 'executing' || card.exactState === 'reviewing' || card.exactState === 'integrating'
}

/**
 * The page. Retains the feed while mounted, so the stream is open only while
 * someone is looking at the board.
 * @param props - the seat's share plus the registration's face.
 */
export function BoardPanel(props: BoardPanelProps): ReactElement {
  const { feed, t, actions, moves } = props
  const state = useSyncExternalStore(feed.subscribe, feed.getState)
  const interaction = useSyncExternalStore(moves.subscribe, moves.getState)
  const view = props.useStore(snapshot => snapshot)
  useEffect(() => feed.retain(), [feed])
  // The end of a drag reaches the document in most browsers even when its card
  // unmounted mid-way; where it does not, the moves store ends the drag itself
  // once the card leaves the snapshot. Either way the dimmed lanes never
  // outlive it.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const end = (): void => moves.endDrag()
    document.addEventListener('dragend', end)
    document.addEventListener('drop', end)
    return () => {
      document.removeEventListener('dragend', end)
      document.removeEventListener('drop', end)
    }
  }, [moves])
  // Focus follows the card (B-34). After a keyboard move the card is rendered
  // anew where the server put it — often in another lane, so its old node and
  // the focus on it are gone — and the sheet's buttons left with the sheet. The
  // store asks for focus only once the moved card is in the snapshot, so this
  // runs after the card is where the person sees it.
  const returnFocus = interaction.returnFocus
  const returnTo = interaction.returnTo
  useEffect(() => {
    if (returnFocus === undefined || typeof document === 'undefined') return
    const card = [...document.querySelectorAll<HTMLElement>('[data-mw-card]')].find(node => node.getAttribute('data-mw-card') === returnFocus)
    const move = card?.querySelector<HTMLElement>('.mw-card-move')
    const toggle = card?.querySelector<HTMLElement>('.mw-card-toggle')
    const target = returnTo === 'move' ? move ?? toggle : toggle ?? move
    target?.focus()
    moves.focusReturned()
  }, [returnFocus, returnTo, moves])

  const snapshot = state.snapshot
  // `offline` is the panel's own word: the controller did not answer at all,
  // which is not the contract's `unavailable` (answered, but no task graph).
  const panelState = snapshot?.panelState ?? (state.link === 'offline' ? 'offline' : 'loading')
  const allCards = snapshot?.zones.flatMap(zone => zone.cards) ?? []
  const context: MoveContext = {
    moves,
    interaction,
    allowed: snapshot?.moves,
    dragged: interaction.dragging === undefined ? undefined : allCards.find(card => card.taskId === interaction.dragging),
  }
  const children: ReactNode[] = [
    h(Header, { key: 'head', state, t, view, actions, context }),
    // The keyboard hint every movable card points at with `aria-describedby`.
    h('span', { key: 'keys', id: MOVE_KEYS_ID, className: 'mw-visually-hidden' }, t('move.keys')),
  ]

  if (snapshot === undefined) {
    children.push(state.link === 'offline'
      ? h(BoardState, { key: 'state', kind: 'offline', t, onRetry: () => void feed.refresh() })
      : h(Skeleton, { key: 'state', t }))
  } else if (snapshot.panelState === 'unavailable') {
    children.push(h(BoardState, { key: 'state', kind: 'unavailable', t, onRetry: () => void feed.refresh() }))
  } else {
    const banner = bannerOf(snapshot, state.now, t)
    if (banner !== undefined) children.push(h(Banner, { key: 'banner', ...banner, t, onRetry: () => void feed.refresh() }))
    // The polite region is always in the document, so a screen reader announces
    // the text put into it rather than missing a region that arrived with it.
    children.push(h(Announcer, { key: 'announce', notice: interaction.notice, snapshot, t }))
    if (interaction.notice?.kind === 'refused') {
      children.push(h(Notice, { key: 'notice', notice: interaction.notice, snapshot, moves, t }))
    }
    if (snapshot.panelState === 'empty') {
      children.push(h(BoardState, { key: 'state', kind: 'empty', t }))
    } else {
      const cards = allCards
      const groups = groupByLane(snapshot)
      children.push(h(Lanes, { key: 'lanes', groups, view, actions, t, now: state.now, context }))
      const sheet = interaction.sheet
      const sheetCard = sheet === undefined ? undefined : cards.find(card => card.taskId === sheet.taskId)
      if (sheet !== undefined && sheetCard !== undefined) {
        const laneCards = groups.find(group => group.lane === laneOfState(sheetCard.exactState))?.cards ?? []
        children.push(h(MoveSheetView, { key: 'sheet', card: sheetCard, laneCards, context, t }))
      }
    }
  }

  return h('section', {
    'data-mw-panel': MYWORK_PANEL_ID,
    'data-mw-board': '',
    'data-mw-panel-state': panelState,
    'data-mw-dragging': interaction.dragging === undefined ? undefined : '',
    'aria-label': t('board.title'),
  }, ...children)
}

/** Header: title, live status, and the flow rail. */
function Header(props: {
  readonly state: FeedState
  readonly view: BoardViewState
  readonly actions: BoardViewActions
  readonly t: Translate
  readonly context: MoveContext
}): ReactElement {
  const { state, t, view, actions, context } = props
  const snapshot = state.snapshot
  return h('header', { className: 'mw-head' },
    h('div', { className: 'mw-head-row' },
      h('div', null,
        h('h1', { className: 'mw-title' }, t('board.title')),
        h('p', { className: 'mw-subtitle' }, t('board.subtitle'))),
      h(Status, { link: state.link, snapshot, now: state.now, t })),
    snapshot !== undefined && snapshot.panelState !== 'unavailable'
      ? h(FlowRail, { groups: groupByLane(snapshot), focus: view.focusLane, actions, t, context })
      : null)
}

/** Connection status: link state, revision, freshness. */
function Status(props: {
  readonly link: FeedLink
  readonly snapshot: BoardSnapshot | undefined
  readonly now: EpochMs
  readonly t: Translate
}): ReactElement {
  const { link, snapshot, now, t } = props
  const tone: LaneTone = link === 'live' ? 'success' : link === 'offline' ? 'danger' : 'warn'
  const words = link === 'live'
    ? t('status.live')
    : link === 'reconnecting'
      ? t('status.reconnecting')
      : link === 'offline' ? t('status.offline') : t('status.connecting')
  // Only the link state is announced: the age ticks every half minute and
  // would otherwise be re-read to a screen-reader user each time.
  return h('div', { className: 'mw-status', 'data-mw-link': link, 'data-mw-tone': tone },
    h('span', { className: 'mw-link-state', role: 'status', 'aria-live': 'polite' }, h('span', { className: 'mw-pulse', 'aria-hidden': 'true' }), words),
    snapshot === undefined ? null : h('span', { className: 'mw-status-sep', 'aria-hidden': 'true' }),
    snapshot === undefined ? null : h('span', null, t('status.revision', { n: snapshot.boardRevision })),
    snapshot === undefined ? null : h('span', { className: 'mw-status-sep', 'aria-hidden': 'true' }),
    snapshot === undefined ? null : h('span', null, t('status.updated', { t: relativeAge(snapshot.generatedAt, now, t) })))
}

/**
 * The flow rail: every lane as a segment whose width follows its count, the
 * forward flow as one track and the two exits beside it. Each segment is a
 * toggle that narrows the board to its lane.
 */
function FlowRail(props: {
  readonly groups: readonly LaneGroup[]
  readonly focus: BoardLane | null
  readonly actions: BoardViewActions
  readonly t: Translate
  readonly context: MoveContext
}): ReactElement {
  const { groups, focus, actions, t, context } = props
  const byLane = new Map(groups.map(group => [group.lane, group]))
  const dragged = context.dragged
  const segment = (lane: BoardLane): ReactElement => {
    const group = byLane.get(lane)
    const count = group?.cards.length ?? 0
    const pressed = focus === lane
    // While a card is dragged, a segment is a drop target for another lane the
    // card may go to — at the end of that lane. With one lane focused, this is
    // the only way a drag reaches the others. Its own lane is not a target here:
    // "the end of my own lane" from the rail would be a surprise, not a choice.
    const verdict = dragged === undefined || laneOfState(dragged.exactState) === lane
      ? undefined
      : laneVerdict(dragged, lane, context.allowed)
    const target = verdict?.kind === 'rezone' ? verdict : undefined
    return h('button', {
      key: lane,
      type: 'button',
      className: 'mw-seg',
      'data-mw-lane': lane,
      'data-mw-tone': LANE_TONES[lane],
      'data-mw-empty': count === 0 ? '' : undefined,
      'data-mw-live': group?.cards.some(isLive) === true ? '' : undefined,
      'data-mw-drop': verdict === undefined ? undefined : dropMark(verdict),
      'aria-pressed': pressed ? 'true' : 'false',
      'aria-label': `${t('lane.count', { n: count, lane: t(`lane.${lane}`) })}. ${pressed ? t('lane.unfocus') : t('lane.focus', { lane: t(`lane.${lane}`) })}`,
      title: t(`lane.${lane}.hint`),
      style: { '--mw-weight': String(Math.max(1, count)) },
      onClick: () => actions.focusLane(pressed ? null : lane),
      onDragOver: (event: BoardDragEvent) => {
        if (target === undefined) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      },
      onDrop: (event: BoardDragEvent) => {
        if (target === undefined || dragged === undefined) return
        event.preventDefault()
        context.moves.drop(dragged, target, { lane, index: Number.MAX_SAFE_INTEGER })
      },
    },
    h('span', { className: 'mw-seg-top' },
      h('span', { className: 'mw-seg-label' }, t(`lane.${lane}`)),
      h('span', { className: 'mw-seg-count' }, String(count))),
    h('span', { className: 'mw-seg-bar' }))
  }
  return h('nav', { className: 'mw-rail', 'aria-label': t('flow.label'), 'data-mw-focus': focus ?? undefined },
    h('div', { className: 'mw-rail-track' }, ...FLOW_LANES.map(segment)),
    h('div', { className: 'mw-rail-exits', 'aria-label': t('flow.exits'), role: 'group' }, ...EXIT_LANES.map(segment)))
}

/** What a banner says, derived from the snapshot (B-33). */
interface BannerSpec {
  readonly kind: 'degraded' | 'recovery' | 'paused'
  readonly tone: LaneTone
  readonly title: string
  readonly body: string
}

/** The banner a snapshot calls for, if any. */
function bannerOf(snapshot: BoardSnapshot, now: EpochMs, t: Translate): BannerSpec | undefined {
  if (snapshot.panelState === 'degraded' && snapshot.degraded !== undefined) {
    const when = relativeAge(snapshot.degraded.snapshotAt, now, t)
    const empty = snapshot.zones.every(zone => zone.cards.length === 0)
    const body = empty && snapshot.degraded.reason !== 'partial-read'
      // Nothing was ever read: "cards as of …" over no cards would be a claim
      // about data the board does not have.
      ? t('banner.degraded.never')
      : snapshot.degraded.reason === 'partial-read'
      ? t('banner.partial.body')
      : snapshot.degraded.reason === 'reconciliation-pending'
        ? t('banner.reconcile.body', { t: when })
        : t('banner.degraded.body', { t: when })
    return { kind: 'degraded', tone: 'warn', title: t('banner.degraded.title'), body }
  }
  if (snapshot.panelState === 'recovery') {
    return { kind: 'recovery', tone: 'info', title: t('banner.recovery.title'), body: t('banner.recovery.body') }
  }
  if (snapshot.panelState === 'paused') {
    return { kind: 'paused', tone: 'idle', title: t('banner.paused.title'), body: t('banner.paused.body') }
  }
  return undefined
}

/** A board-wide banner; reachable by Tab through its retry button. */
function Banner(props: BannerSpec & { readonly t: Translate; readonly onRetry: () => void }): ReactElement {
  return h('div', {
    className: 'mw-banner',
    role: 'status',
    'data-mw-banner': props.kind,
    'data-mw-tone': props.tone,
  },
  h('span', { className: 'mw-banner-icon' }, glyph('alert', 18)),
  h('div', null,
    h('div', { className: 'mw-banner-title' }, props.title),
    h('div', { className: 'mw-banner-body' }, props.body)),
  props.kind === 'degraded'
    ? h('button', { type: 'button', className: 'mw-button', onClick: props.onRetry }, glyph('refresh', 14), props.t('banner.retry'))
    : null)
}

/** The lanes. With a focused lane only that lane renders, at full width. */
function Lanes(props: {
  readonly groups: readonly LaneGroup[]
  readonly view: BoardViewState
  readonly actions: BoardViewActions
  readonly t: Translate
  readonly now: EpochMs
  readonly context: MoveContext
}): ReactElement {
  const { groups, view, actions, t, now, context } = props
  // The focus is persisted; a value from an older build that names no lane
  // must not hide the whole board.
  const focus = view.focusLane !== null && BOARD_LANES.includes(view.focusLane) ? view.focusLane : null
  const shown = focus === null ? groups : groups.filter(group => group.lane === focus)
  return h('div', {
    className: 'mw-lanes',
    'data-mw-lanes': '',
    style: { '--mw-lane-count': String(shown.length) },
  }, ...shown.map(group => h(Lane, { key: group.lane, group, view, actions, t, now, context })))
}

/** A drag event, as much of it as the board uses (named apart from the DOM's own `DragEvent`). */
interface BoardDragEvent {
  preventDefault(): void
  stopPropagation(): void
  readonly clientY?: number
  readonly currentTarget?: { querySelectorAll?(selector: string): ArrayLike<{ getAttribute(name: string): string | null; getBoundingClientRect(): { readonly top: number; readonly height: number } }> } | null
  readonly dataTransfer?: { dropEffect?: string; effectAllowed?: string; setData?(type: string, data: string): void } | null
}

/**
 * The gap of a lane the pointer is over, measured against the middles of the
 * cards the lane renders (the dragged card left out). Without a layout to
 * measure — no DOM — the gap is the end of the lane.
 * @param event - the drag event on the lane.
 * @param lane - the lane.
 * @param draggedId - the card being dragged.
 * @param fallback - the gap when nothing can be measured.
 */
function slotOfEvent(event: BoardDragEvent, lane: BoardLane, draggedId: string, fallback: number): LaneSlot {
  const nodes = event.currentTarget?.querySelectorAll?.('[data-mw-card]')
  if (nodes === undefined || typeof event.clientY !== 'number') return { lane, index: fallback }
  const middles: number[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (node === undefined || node.getAttribute('data-mw-card') === draggedId) continue
    const box = node.getBoundingClientRect()
    middles.push(box.top + box.height / 2)
  }
  return { lane, index: gapAt(middles, event.clientY) }
}

/** The anchor value a lane or card shows for a verdict. */
function dropMark(verdict: DropVerdict): 'home' | 'legal' | 'refused' {
  return verdict.kind === 'reorder' ? 'home' : verdict.kind === 'rezone' ? 'legal' : 'refused'
}

/** One lane: header with tone cap, count and hint; then its cards. */
function Lane(props: {
  readonly group: LaneGroup
  readonly view: BoardViewState
  readonly actions: BoardViewActions
  readonly t: Translate
  readonly now: EpochMs
  readonly context: MoveContext
}): ReactElement {
  const { group, view, actions, t, now, context } = props
  const headingId = `mw-lane-${group.lane}`
  const dragged = context.dragged
  const verdict = dragged === undefined ? undefined : laneVerdict(dragged, group.lane, context.allowed)
  /** The lane's cards other than the dragged one: the gaps are counted among them. */
  const others = dragged === undefined ? group.cards : group.cards.filter(card => card.taskId !== dragged.taskId)
  const hover = context.interaction.hover
  const lineAt = dragged !== undefined && verdict !== undefined && verdict.kind !== 'refused' && hover?.lane === group.lane
    ? Math.min(hover.index, others.length)
    : undefined
  /** The cards as rendered, with the insertion line in the gap the pointer is over. */
  const body: ReactNode[] = []
  let gap = 0
  for (const card of group.cards) {
    const moving = card.taskId === dragged?.taskId
    if (!moving && gap === lineAt) body.push(h('div', { key: 'drop-line', className: 'mw-drop-line', 'aria-hidden': 'true' }))
    body.push(h(Card, {
      key: card.taskId,
      card,
      laneCards: group.cards,
      expanded: view.expandedCardId === card.taskId,
      onToggle: () => actions.toggleCard(card.taskId),
      t,
      now,
      context,
    }))
    if (!moving) gap += 1
  }
  if (lineAt !== undefined && lineAt >= others.length) body.push(h('div', { key: 'drop-line', className: 'mw-drop-line', 'aria-hidden': 'true' }))
  return h('section', {
    className: 'mw-lane',
    'data-mw-lane': group.lane,
    'data-mw-tone': LANE_TONES[group.lane],
    'data-mw-stale': group.stale ? '' : undefined,
    'data-mw-drop': verdict === undefined ? undefined : dropMark(verdict),
    'aria-labelledby': headingId,
    onDragOver: (event: BoardDragEvent) => {
      // Only a lit lane accepts the drop; elsewhere the browser shows "no".
      if (dragged === undefined || verdict === undefined || verdict.kind === 'refused') return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      context.moves.hoverAt(slotOfEvent(event, group.lane, dragged.taskId, others.length))
    },
    onDragLeave: (event: BoardDragEvent & { readonly relatedTarget?: unknown }) => {
      // Leaving for a child of the lane is not leaving the lane.
      const into = event.relatedTarget as { closest?(selector: string): unknown } | null | undefined
      const inside = into?.closest?.(`section[data-mw-lane="${group.lane}"]`)
      if ((inside === null || inside === undefined) && context.interaction.hover?.lane === group.lane) context.moves.hoverAt(undefined)
    },
    onDrop: (event: BoardDragEvent) => {
      event.preventDefault()
      if (dragged === undefined || verdict === undefined) return
      context.moves.drop(dragged, verdict, slotOfEvent(event, group.lane, dragged.taskId, others.length))
    },
  },
  h('header', { className: 'mw-lane-head' },
    h('span', { className: 'mw-lane-glyph' }, glyph(group.lane)),
    h('h2', { className: 'mw-lane-label', id: headingId }, t(`lane.${group.lane}`)),
    h('span', { className: 'mw-lane-count', 'aria-label': t('lane.count', { n: group.cards.length, lane: t(`lane.${group.lane}`) }) }, String(group.cards.length)),
    // The lane's meaning is the rail segment's tooltip; under the header only
    // the fact that changes how the cards should be read: they are stale.
    group.stale ? h('span', { className: 'mw-lane-hint' }, glyph('clock', 12), t('lane.stale')) : null,
    verdict?.kind === 'refused'
      ? h('span', { className: 'mw-drop-note' }, glyph('alert', 12), t(`drop.${verdict.reason}`))
      : verdict?.kind === 'rezone'
        ? h('span', { className: 'mw-drop-note' }, glyph('move', 12), verdict.states.map(state => t(`state.${state}`)).join(' · '))
        : null),
  h('div', { className: 'mw-lane-body', role: 'list' },
    group.cards.length === 0 && lineAt === undefined
      ? h('p', { className: 'mw-lane-empty' }, t('lane.empty'))
      : body))
}

/** Highest priority MyWork stores (Beads `P0` inverted, ADR023). */
const PRIORITY_MAX = 4

/**
 * Priority as four bars. MyWork orders priority higher-first (`Task.priority`,
 * ADR023: Beads `P0` arrives as `4`), so the bar count is the value itself and
 * the top value is marked urgent.
 */
function Priority(props: { readonly priority: number; readonly t: Translate }): ReactElement {
  const level = Math.min(PRIORITY_MAX, Math.max(0, Math.round(props.priority)))
  return h('span', {
    className: 'mw-priority',
    role: 'img',
    'aria-label': props.t('card.priority', { n: level, max: PRIORITY_MAX }),
    'data-mw-urgent': level >= PRIORITY_MAX ? '' : undefined,
  }, ...[0, 1, 2, 3].map(index => h('i', { key: index, 'data-mw-on': index < level ? '' : undefined })))
}

/** A key event, as much of it as a card uses. */
interface KeyEvent {
  readonly key: string
  /** The physical key, independent of the keyboard layout. */
  readonly code?: string
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  preventDefault(): void
}

/** One card (B-31), draggable and keyboard-movable on a board that can write (B-34, B-35). */
function Card(props: {
  readonly card: BoardCard
  readonly laneCards: readonly BoardCard[]
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly t: Translate
  readonly now: EpochMs
  readonly context: MoveContext
}): ReactElement {
  const { card, laneCards, expanded, onToggle, t, now, context } = props
  const { moves, interaction, allowed, dragged } = context
  const pending = interaction.pending.includes(card.taskId)
  const movable = allowed !== undefined && !pending
  // Where a dragged card lands is the lane's to decide, from the pointer's gap
  // between cards (`Lane`); a card is not a drop target of its own.
  const detailsId = `mw-card-details-${card.taskId}`
  const meta: ReactNode[] = [h('span', { key: 'id', className: 'mw-card-id' }, card.taskId)]
  if (card.roleId !== undefined) meta.push(h('span', { key: 'role', className: 'mw-meta-item' }, glyph('role', 12), card.roleId))
  if (card.attemptCount !== undefined && card.attemptCount > 0) {
    meta.push(h('span', { key: 'attempts', className: 'mw-meta-item' }, glyph('attempt', 12), t('card.attempts', { n: card.attemptCount })))
  }
  if (card.dependsOn.length > 0) meta.push(h('span', { key: 'deps', className: 'mw-meta-item' }, glyph('link', 12), t('card.waiting', { n: card.dependsOn.length })))
  if (card.completedAt !== undefined) {
    meta.push(h('span', { key: 'done', className: 'mw-meta-item' }, glyph('clock', 12), t('card.finished', { t: relativeAge(card.completedAt, now, t) })))
  }
  const title = card.title === '' ? card.taskId : card.title

  return h('article', {
    className: 'mw-card',
    role: 'listitem',
    'data-mw-card': card.taskId,
    'data-mw-state': card.exactState,
    'data-mw-tone': toneOfCard(card),
    'data-mw-card-expanded': expanded ? '' : undefined,
    'data-mw-live': isLive(card) ? '' : undefined,
    'data-mw-attention': card.attention?.reason,
    'data-mw-pending': pending ? '' : undefined,
    'data-mw-dragging': dragged?.taskId === card.taskId ? '' : undefined,
    'aria-busy': pending ? 'true' : undefined,
    draggable: movable ? 'true' : undefined,
    onClick: onToggle,
    onDragStart: (event: BoardDragEvent) => {
      if (!movable) return
      event.dataTransfer?.setData?.('text/plain', card.taskId)
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      // The browser takes the drag image after this handler returns; marking the
      // card as dragged (it dims) right now would put the dimmed card in it.
      const begin = (): void => moves.beginDrag(card.taskId)
      if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(begin)
      else globalThis.setTimeout(begin, 0)
    },
    onDragEnd: () => moves.endDrag(),
    onKeyDown: (event: KeyEvent) => {
      if (!movable || event.ctrlKey || event.metaKey) return
      // By the physical key as well as the character: on a Russian layout the
      // M key types "ь".
      const isM = event.code === 'KeyM' || event.key === 'm' || event.key === 'M'
      if (isM && !event.altKey && !event.shiftKey) {
        event.preventDefault()
        moves.openMenu(card)
      } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault()
        moves.step(card, laneCards, event.key === 'ArrowUp' ? -1 : 1)
      }
    },
  },
  h('div', { className: 'mw-card-top' },
    h('span', { className: 'mw-chip' }, h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }), t(`state.${card.exactState}`)),
    h('span', { className: 'mw-card-tools' },
      card.priority === undefined ? null : h(Priority, { priority: card.priority, t }),
      movable
        ? h('button', {
          type: 'button',
          className: 'mw-icon-button mw-card-move',
          'aria-label': t('move.open', { title }),
          'aria-keyshortcuts': 'M',
          title: t('move.hint'),
          onClick: (event: { stopPropagation(): void }) => {
            event.stopPropagation()
            moves.openMenu(card)
          },
        }, glyph('move', 14))
        : null)),
  h('h3', { className: 'mw-card-title' },
    h('button', {
      type: 'button',
      className: 'mw-card-toggle',
      'aria-expanded': expanded ? 'true' : 'false',
      'aria-controls': detailsId,
      'aria-describedby': movable ? MOVE_KEYS_ID : undefined,
      'aria-keyshortcuts': movable ? 'M Alt+ArrowUp Alt+ArrowDown' : undefined,
      title: expanded ? t('card.collapse') : t('card.expand'),
      onClick: (event: { stopPropagation(): void }) => {
        event.stopPropagation()
        onToggle()
      },
    }, title)),
  card.attention === undefined
    ? null
    : h('div', { className: 'mw-attention' }, h('span', null, glyph('alert', 14)), t(`attention.${card.attention.reason}`)),
  card.moveReason === undefined
    ? null
    : h('p', { className: 'mw-move-reason' }, h('span', { className: 'mw-move-reason-label' }, t('card.reason')), card.moveReason),
  h('div', { className: 'mw-card-meta' }, ...meta),
  expanded ? h(CardDetails, { card, id: detailsId, t }) : null)
}

/** The facts behind a card, shown when it is expanded. */
function CardDetails(props: { readonly card: BoardCard; readonly id: string; readonly t: Translate }): ReactElement {
  const { card, id, t } = props
  const rows: ReactNode[] = []
  const row = (key: string, label: string, value: string): void => {
    rows.push(h('dt', { key: `${key}-t` }, label), h('dd', { key: `${key}-d` }, value))
  }
  row('state', t('details.state'), t(`state.${card.exactState}`))
  if (card.roleId !== undefined) row('role', t('card.role'), card.roleId)
  if (card.assignee !== undefined) row('holder', t('details.holder'), card.assignee)
  if (card.activeAttemptId !== undefined) row('attempt', t('details.attempt'), card.activeAttemptId)
  if (card.dependsOn.length > 0) row('deps', t('card.dependsOn'), card.dependsOn.join(', '))
  if (card.epicId !== undefined) row('epic', t('details.epic'), card.epicId)
  return h('div', { className: 'mw-details', id }, h('dl', null, ...rows))
}

/** The name a notice uses for its card: the title, or the id. */
function nameOf(snapshot: BoardSnapshot, taskId: string): string {
  const card = snapshot.zones.flatMap(zone => zone.cards).find(entry => entry.taskId === taskId)
  return card === undefined || card.title === '' ? taskId : card.title
}

/**
 * The polite live region. Always present; it holds the words of the last move
 * that landed — the card moving is the visible answer, this is the audible one.
 */
function Announcer(props: {
  readonly notice: MovesState['notice']
  readonly snapshot: BoardSnapshot
  readonly t: Translate
}): ReactElement {
  const { notice, snapshot, t } = props
  const words = notice?.kind !== 'moved'
    ? ''
    : notice.position !== undefined
      ? t('notice.reordered', { title: nameOf(snapshot, notice.taskId), n: notice.position.n, of: notice.position.of })
      : t('notice.moved', { title: nameOf(snapshot, notice.taskId), state: t(`state.${notice.code}` as WordKey) })
  // The words sit in a child keyed by the answer, so the same words for a second
  // answer (Alt+Down twice) are a new node — and are announced again.
  return h('div', { className: 'mw-visually-hidden', role: 'status', 'aria-live': 'polite' },
    words === '' ? null : h('span', { key: String(notice?.at ?? 0) }, words))
}

/** A refusal: an alert with its reason, until dismissed or replaced by the next answer. */
function Notice(props: {
  readonly notice: NonNullable<MovesState['notice']>
  readonly snapshot: BoardSnapshot
  readonly moves: MovesHandle
  readonly t: Translate
}): ReactElement {
  const { notice, snapshot, moves, t } = props
  const name = nameOf(snapshot, notice.taskId)
  const reason = notice.code.startsWith('drop.')
    ? t(notice.code as WordKey)
    : t(`refusal.${(KNOWN_REFUSAL_WORDS.has(notice.code) ? notice.code : 'other') as RefusalCode}`)
  return h('div', { className: 'mw-notice', role: 'alert', 'data-mw-refusal': notice.code, 'data-mw-tone': 'danger' },
    h('span', { className: 'mw-banner-icon' }, glyph('alert', 18)),
    h('div', null,
      h('div', { className: 'mw-banner-title' }, t(notice.code === 'partial' ? 'notice.partial' : 'notice.refused', { title: name })),
      h('div', { className: 'mw-banner-body' }, reason)),
    h('button', { type: 'button', className: 'mw-icon-button', 'aria-label': t('notice.dismiss'), onClick: () => moves.dismiss() }, glyph('close', 14)))
}

/**
 * The move sheet (B-34): the keyboard's whole menu, or the one step a drop
 * needs to finish — choosing between states, or giving the reason a target asks
 * for. Every target listed is one the server offers; a card with none says so.
 */
function MoveSheetView(props: {
  readonly card: BoardCard
  readonly laneCards: readonly BoardCard[]
  readonly context: MoveContext
  readonly t: Translate
}): ReactElement {
  const { card, laneCards, context, t } = props
  const { moves, allowed } = context
  const sheet = context.interaction.sheet
  const headingId = `mw-sheet-${card.taskId}`
  const title = card.title === '' ? card.taskId : card.title
  const sending = sheet?.sending === true
  const body: ReactNode[] = []
  // A refusal of this sheet's move is shown here, where the typed reason still
  // is, instead of closing the sheet and losing it.
  if (sheet?.error !== undefined) {
    const code = sheet.error
    body.push(h('p', { key: 'error', className: 'mw-sheet-error', role: 'alert', 'data-mw-refusal': code },
      glyph('alert', 14),
      code.startsWith('drop.') ? t(code as WordKey) : t(`refusal.${(KNOWN_REFUSAL_WORDS.has(code) ? code : 'other') as RefusalCode}`)))
  }
  if (sheet?.chosen !== undefined) {
    const chosen = sheet.chosen
    const reasonId = `mw-sheet-reason-${card.taskId}`
    body.push(
      h('p', { key: 'target', className: 'mw-sheet-target', 'data-mw-tone': LANE_TONES[laneOfState(chosen)] },
        h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }), t('move.to', { state: t(`state.${chosen}`) })),
      h('label', { key: 'label', className: 'mw-sheet-label', htmlFor: reasonId }, t('move.reason')),
      h('textarea', {
        key: 'reason',
        id: reasonId,
        className: 'mw-reason',
        rows: 3,
        maxLength: 500,
        autoFocus: true,
        value: sheet.reason,
        placeholder: t(`move.reason.${chosen}`),
        onChange: (event: { readonly target: { readonly value: string } }) => moves.setReason(event.target.value),
        onKeyDown: (event: KeyEvent) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            moves.confirm()
          }
        },
      }),
      h('div', { key: 'actions', className: 'mw-sheet-actions' },
        h('button', { type: 'button', className: 'mw-button', onClick: () => moves.closeSheet() }, t('move.cancel')),
        h('button', {
          type: 'button',
          className: 'mw-button mw-button-primary',
          disabled: sending || sheet.reason.trim() === '',
          'aria-busy': sending ? 'true' : undefined,
          onClick: () => moves.confirm(),
        }, sending ? t('move.sending') : t('move.confirm'))),
    )
  } else {
    const states = sheet?.states ?? []
    if (states.length === 0) {
      body.push(h('p', { key: 'none', className: 'mw-sheet-empty' }, t(allowed === undefined ? 'drop.read-only' : isFinal(card) ? 'move.final' : 'move.none')))
    } else {
      body.push(h('div', { key: 'targets', className: 'mw-sheet-targets', role: 'group', 'aria-label': t('move.targets') },
        ...states.map((state: RezoneTarget, index: number) => h('button', {
          key: state,
          type: 'button',
          className: 'mw-target',
          'data-mw-target': state,
          'data-mw-tone': LANE_TONES[laneOfState(state)],
          autoFocus: index === 0,
          disabled: sending,
          onClick: () => moves.choose(state),
        },
        h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'mw-target-state' }, t(`state.${state}`)),
        h('span', { className: 'mw-target-lane' }, t(`lane.${laneOfState(state)}`)),
        needsReason(allowed, state) ? h('span', { className: 'mw-target-note' }, t('move.needsReason')) : null))))
    }
    if (sheet?.menu === true) {
      const up = stepPoint(laneCards, card, -1)
      const down = stepPoint(laneCards, card, 1)
      body.push(h('div', { key: 'order', className: 'mw-sheet-order', role: 'group', 'aria-label': t('move.order') },
        h('button', { type: 'button', className: 'mw-button', disabled: up === undefined, 'aria-keyshortcuts': 'Alt+ArrowUp', onClick: () => moves.step(card, laneCards, -1) }, t('move.up')),
        h('button', { type: 'button', className: 'mw-button', disabled: down === undefined, 'aria-keyshortcuts': 'Alt+ArrowDown', onClick: () => moves.step(card, laneCards, 1) }, t('move.down'))))
    }
    body.push(h('div', { key: 'actions', className: 'mw-sheet-actions' },
      h('button', { type: 'button', className: 'mw-button', autoFocus: states.length === 0, onClick: () => moves.closeSheet() }, t('move.cancel'))))
  }
  return h('div', {
    className: 'mw-sheet',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-labelledby': headingId,
    'data-mw-move-menu': sheet?.chosen !== undefined ? 'reason' : sheet?.menu === true ? 'menu' : 'choose',
    onKeyDown: (event: KeyEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        moves.closeSheet()
      }
    },
  },
  h('header', { className: 'mw-sheet-head' },
    h('span', { className: 'mw-sheet-kicker' }, glyph('move', 14), t('move.title')),
    h('h2', { className: 'mw-sheet-title', id: headingId }, title),
    h('span', { className: 'mw-card-id' }, `${card.taskId} · ${t(`state.${card.exactState}`)}`)),
  ...body)
}

/** Whole-board states that replace the lanes. */
function BoardState(props: {
  readonly kind: 'unavailable' | 'offline' | 'empty'
  readonly t: Translate
  readonly onRetry?: () => void
}): ReactElement {
  const { kind, t, onRetry } = props
  const tone: LaneTone = kind === 'empty' ? 'success' : kind === 'offline' ? 'danger' : 'idle'
  const art = kind === 'empty' ? 'inbox' : 'plug'
  return h('div', { className: 'mw-state', 'data-mw-tone': tone, 'data-mw-board-state': kind },
    h('span', { className: 'mw-state-art' }, glyph(art, 40)),
    h('h2', { className: 'mw-state-title' }, t(`state.${kind}.title`)),
    h('p', { className: 'mw-state-body' }, t(`state.${kind}.body`)),
    onRetry === undefined ? null : h('button', { type: 'button', className: 'mw-button', onClick: onRetry }, glyph('refresh', 14), t('banner.retry')))
}

/** First paint before the snapshot arrives: the lane silhouettes. */
function Skeleton(props: { readonly t: Translate }): ReactElement {
  return h('div', { className: 'mw-skeleton', role: 'status', 'aria-busy': 'true' },
    h('span', { className: 'mw-visually-hidden' }, props.t('state.loading')),
    ...BOARD_LANES.map(lane => h('div', { key: lane })))
}

/**
 * The sidebar glyph (B-26): the shell draws the button and its active state;
 * the registration supplies only the mark. Seven bars of rising and falling
 * height — the flow rail in miniature.
 * @param props - the shell's icon share.
 */
export function BoardGlyph(props: { readonly size?: number }): ReactElement {
  return glyph('board', props.size ?? 16)
}
