/**
 * The board page and its parts (B-30, B-31, B-33).
 *
 * Read-only by construction: nothing here issues a command. The page reads two
 * sources and owns neither — the server's snapshot through the feed, and the
 * view state (focused lane, expanded card) through the slot store's
 * `useStore`/`actions` (D18, B-28). No component keeps state of its own, which
 * is what lets the layout unmount the board when another panel is selected and
 * remount it without losing a thing.
 *
 * Anchors live in the panel's own `data-mw-*` namespace (B-27); their values are
 * machine words (lane ids, task states), never localised text.
 * @module
 */

import { createElement as h, useEffect, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import type { BoardCard, BoardSnapshot, BoardZone, EpochMs } from '@dsh-mywork/contracts'
import { BOARD_LANES, EXIT_LANES, FLOW_LANES, LANE_TONES, laneOfState, type BoardLane, type LaneTone } from './board/lanes.ts'
import type { BoardFeed, FeedLink, FeedState } from './feed.ts'
import { glyph } from './icons.ts'
import type { Translate } from './locales.ts'

/** Panel id: the sidebar row's `id` and the `main` seat's `key` (B-26). */
export const MYWORK_PANEL_ID = 'mywork'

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
  /** Translate, from the registration's `inject`. */
  readonly t: Translate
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
  const { feed, t, actions } = props
  const state = useSyncExternalStore(feed.subscribe, feed.getState)
  const view = props.useStore(snapshot => snapshot)
  useEffect(() => feed.retain(), [feed])

  const snapshot = state.snapshot
  // `offline` is the panel's own word: the controller did not answer at all,
  // which is not the contract's `unavailable` (answered, but no task graph).
  const panelState = snapshot?.panelState ?? (state.link === 'offline' ? 'offline' : 'loading')
  const children: ReactNode[] = [h(Header, { key: 'head', state, t, view, actions })]

  if (snapshot === undefined) {
    children.push(state.link === 'offline'
      ? h(BoardState, { key: 'state', kind: 'offline', t, onRetry: () => void feed.refresh() })
      : h(Skeleton, { key: 'state', t }))
  } else if (snapshot.panelState === 'unavailable') {
    children.push(h(BoardState, { key: 'state', kind: 'unavailable', t, onRetry: () => void feed.refresh() }))
  } else {
    const banner = bannerOf(snapshot, state.now, t)
    if (banner !== undefined) children.push(h(Banner, { key: 'banner', ...banner, t, onRetry: () => void feed.refresh() }))
    if (snapshot.panelState === 'empty') {
      children.push(h(BoardState, { key: 'state', kind: 'empty', t }))
    } else {
      children.push(h(Lanes, { key: 'lanes', groups: groupByLane(snapshot), view, actions, t, now: state.now }))
    }
  }

  return h('section', {
    'data-mw-panel': MYWORK_PANEL_ID,
    'data-mw-board': '',
    'data-mw-panel-state': panelState,
    'aria-label': t('board.title'),
  }, ...children)
}

/** Header: title, live status, and the flow rail. */
function Header(props: {
  readonly state: FeedState
  readonly view: BoardViewState
  readonly actions: BoardViewActions
  readonly t: Translate
}): ReactElement {
  const { state, t, view, actions } = props
  const snapshot = state.snapshot
  return h('header', { className: 'mw-head' },
    h('div', { className: 'mw-head-row' },
      h('div', null,
        h('h1', { className: 'mw-title' }, t('board.title')),
        h('p', { className: 'mw-subtitle' }, t('board.subtitle'))),
      h(Status, { link: state.link, snapshot, now: state.now, t })),
    snapshot !== undefined && snapshot.panelState !== 'unavailable'
      ? h(FlowRail, { groups: groupByLane(snapshot), focus: view.focusLane, actions, t })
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
}): ReactElement {
  const { groups, focus, actions, t } = props
  const byLane = new Map(groups.map(group => [group.lane, group]))
  const segment = (lane: BoardLane): ReactElement => {
    const group = byLane.get(lane)
    const count = group?.cards.length ?? 0
    const pressed = focus === lane
    return h('button', {
      key: lane,
      type: 'button',
      className: 'mw-seg',
      'data-mw-lane': lane,
      'data-mw-tone': LANE_TONES[lane],
      'data-mw-empty': count === 0 ? '' : undefined,
      'data-mw-live': group?.cards.some(isLive) === true ? '' : undefined,
      'aria-pressed': pressed ? 'true' : 'false',
      'aria-label': `${t('lane.count', { n: count, lane: t(`lane.${lane}`) })}. ${pressed ? t('lane.unfocus') : t('lane.focus', { lane: t(`lane.${lane}`) })}`,
      title: t(`lane.${lane}.hint`),
      style: { '--mw-weight': String(Math.max(1, count)) },
      onClick: () => actions.focusLane(pressed ? null : lane),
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
}): ReactElement {
  const { groups, view, actions, t, now } = props
  // The focus is persisted; a value from an older build that names no lane
  // must not hide the whole board.
  const focus = view.focusLane !== null && BOARD_LANES.includes(view.focusLane) ? view.focusLane : null
  const shown = focus === null ? groups : groups.filter(group => group.lane === focus)
  return h('div', {
    className: 'mw-lanes',
    'data-mw-lanes': '',
    style: { '--mw-lane-count': String(shown.length) },
  }, ...shown.map(group => h(Lane, { key: group.lane, group, view, actions, t, now })))
}

/** One lane: header with tone cap, count and hint; then its cards. */
function Lane(props: {
  readonly group: LaneGroup
  readonly view: BoardViewState
  readonly actions: BoardViewActions
  readonly t: Translate
  readonly now: EpochMs
}): ReactElement {
  const { group, view, actions, t, now } = props
  const headingId = `mw-lane-${group.lane}`
  return h('section', {
    className: 'mw-lane',
    'data-mw-lane': group.lane,
    'data-mw-tone': LANE_TONES[group.lane],
    'data-mw-stale': group.stale ? '' : undefined,
    'aria-labelledby': headingId,
  },
  h('header', { className: 'mw-lane-head' },
    h('span', { className: 'mw-lane-glyph' }, glyph(group.lane)),
    h('h2', { className: 'mw-lane-label', id: headingId }, t(`lane.${group.lane}`)),
    h('span', { className: 'mw-lane-count', 'aria-label': t('lane.count', { n: group.cards.length, lane: t(`lane.${group.lane}`) }) }, String(group.cards.length)),
    // The lane's meaning is the rail segment's tooltip; under the header only
    // the fact that changes how the cards should be read: they are stale.
    group.stale ? h('span', { className: 'mw-lane-hint' }, glyph('clock', 12), t('lane.stale')) : null),
  h('div', { className: 'mw-lane-body', role: 'list' },
    group.cards.length === 0
      ? h('p', { className: 'mw-lane-empty' }, t('lane.empty'))
      : group.cards.map(card => h(Card, {
        key: card.taskId,
        card,
        expanded: view.expandedCardId === card.taskId,
        onToggle: () => actions.toggleCard(card.taskId),
        t,
        now,
      }))))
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

/** One card (B-31). */
function Card(props: {
  readonly card: BoardCard
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly t: Translate
  readonly now: EpochMs
}): ReactElement {
  const { card, expanded, onToggle, t, now } = props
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

  return h('article', {
    className: 'mw-card',
    role: 'listitem',
    'data-mw-card': card.taskId,
    'data-mw-state': card.exactState,
    'data-mw-tone': toneOfCard(card),
    'data-mw-card-expanded': expanded ? '' : undefined,
    'data-mw-live': isLive(card) ? '' : undefined,
    'data-mw-attention': card.attention?.reason,
    onClick: onToggle,
  },
  h('div', { className: 'mw-card-top' },
    h('span', { className: 'mw-chip' }, h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }), t(`state.${card.exactState}`)),
    card.priority === undefined ? null : h(Priority, { priority: card.priority, t })),
  h('h3', { className: 'mw-card-title' },
    h('button', {
      type: 'button',
      className: 'mw-card-toggle',
      'aria-expanded': expanded ? 'true' : 'false',
      'aria-controls': detailsId,
      title: expanded ? t('card.collapse') : t('card.expand'),
      onClick: (event: { stopPropagation(): void }) => {
        event.stopPropagation()
        onToggle()
      },
    }, card.title === '' ? card.taskId : card.title)),
  card.attention === undefined
    ? null
    : h('div', { className: 'mw-attention' }, h('span', null, glyph('alert', 14)), t(`attention.${card.attention.reason}`)),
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
